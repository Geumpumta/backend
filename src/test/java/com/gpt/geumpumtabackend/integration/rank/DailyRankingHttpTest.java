package com.gpt.geumpumtabackend.integration.rank;

import com.fasterxml.jackson.databind.JsonNode;
import com.gpt.geumpumtabackend.global.jwt.JwtHandler;
import com.gpt.geumpumtabackend.global.jwt.JwtUserClaim;
import com.gpt.geumpumtabackend.global.oauth.user.OAuth2Provider;
import com.gpt.geumpumtabackend.integration.config.BaseIntegrationTest;
import com.gpt.geumpumtabackend.rank.daily.DailyRankConfig;
import com.gpt.geumpumtabackend.rank.daily.DailyRankWorker;
import com.gpt.geumpumtabackend.token.service.UserSessionService;
import com.gpt.geumpumtabackend.study.service.StudySessionService;
import com.gpt.geumpumtabackend.study.dto.request.StudyEndRequest;
import com.gpt.geumpumtabackend.rank.daily.DailyRankSource;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import com.gpt.geumpumtabackend.user.domain.*;
import com.gpt.geumpumtabackend.user.repository.UserRepository;
import com.gpt.geumpumtabackend.user.service.UserService;
import com.gpt.geumpumtabackend.user.dto.request.ProfileUpdateRequest;
import io.micrometer.core.instrument.MeterRegistry;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.DisplayName;
import org.springframework.http.client.JdkClientHttpRequestFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.boot.test.web.client.TestRestTemplate;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Primary;
import org.springframework.http.*;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.testcontainers.containers.GenericContainer;
import org.testcontainers.junit.jupiter.Container;
import java.time.*;
import java.util.*;
import static org.assertj.core.api.Assertions.assertThat;

@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT, properties = {
        "study.max-focus-hours=3", "ranking.daily.enabled=true", "ranking.daily.read-redis=true", "ranking.daily.poll-ms=100",
        "spring.jpa.hibernate.ddl-auto=create-drop"})
class DailyRankingHttpTest extends BaseIntegrationTest {
    @Container
    static final GenericContainer<?> ranking = new GenericContainer<>("redis:7.2-alpine")
            .withExposedPorts(6379)
            // Keep the advertised port stable while the Redis process restarts.
            .withCommand("sh", "-c", "while redis-server; do sleep 1; done");

    @DynamicPropertySource
    static void rankingProperties(DynamicPropertyRegistry registry) {
        registry.add("ranking.daily.host", ranking::getHost);
        registry.add("ranking.daily.port", () -> ranking.getMappedPort(6379));
    }

    static class TestClock extends Clock {
        private volatile Instant value = Instant.parse("2026-11-23T12:00:00Z");
        void at(String local) { value = LocalDateTime.parse(local).atZone(getZone()).toInstant(); }
        public Instant instant() { return value; }
        public ZoneId getZone() { return DailyRankConfig.SEOUL; }
        public Clock withZone(ZoneId zone) { return Clock.fixed(value, zone); }
    }

    @TestConfiguration
    static class TimeConfig {
        @Bean @Primary TestClock controlledRankClock() { return new TestClock(); }
    }

    @Autowired TestClock clock;
    @Autowired TestRestTemplate http;
    @Autowired UserRepository users;
    @Autowired UserService profiles;
    @Autowired UserSessionService sessions;
    @Autowired JwtHandler jwt;
    @Autowired JdbcTemplate db;
    @Autowired MeterRegistry meters;
    @Autowired DailyRankWorker worker;
    @Autowired DailyRankSource mysql;
    @Autowired StudySessionService study;
    @Autowired PlatformTransactionManager transactions;

    @BeforeEach
    void prepare() {
        // The shared integration fixture truncates all MySQL tables between tests.
        db.update("INSERT IGNORE INTO ranking_change_clock VALUES ('kumoh',0)");
        // Observe the first HTTP status; a retry would conceal rate-limited responses.
        http.getRestTemplate().setRequestFactory(new JdkClientHttpRequestFactory());
    }

    @Test
    @DisplayName("자정을 넘겨 공부하고 장애 중 종료하면 복구 후에도 오늘 점수는 30분이다")
    void authenticatedApiRecoversAnEndCommittedDuringOutage() throws Exception {
        var student = createUser("midnight");
        String token = token(student);
        clock.at("2026-11-25T23:50:00");
        worker.tick();
        var started = post(token, "/api/v1/study/start", Map.of("gatewayIp","172.30.64.1","clientIp","172.30.64.100"));
        assertThat(started.getStatusCode()).isEqualTo(HttpStatus.OK);
        long session = started.getBody().at("/data/studySessionId").asLong();
        assertThat(session).isPositive();
        worker.tick();
        clock.at("2026-11-25T23:59:30");
        worker.tick(); // prepare tomorrow from the live, pre-existing session
        clock.at("2026-11-26T00:15:00");
        worker.tick();
        awaitRedis(token, 900_000);

        String liveGeneration = generation();
        var docker = ranking.getDockerClient();
        String id = ranking.getContainerId();
        docker.pauseContainerCmd(id).exec();
        try {
            clock.at("2026-11-26T00:30:00");
            assertThat(post(token,"/api/v1/study/end",Map.of("studySessionId",session)).getStatusCode()).isEqualTo(HttpStatus.OK);
            assertThat(post(token,"/api/v1/study/end",Map.of("studySessionId",session)).getStatusCode()).isEqualTo(HttpStatus.OK);
            assertThat(db.queryForObject("SELECT COUNT(*) FROM ranking_outbox WHERE user_id=?",Long.class,student.getId()))
                    .isEqualTo(2); // start, end, and no second end
            assertThat(db.queryForObject("SELECT completed_millis FROM ranking_day_total WHERE user_id=? AND rank_date='2026-11-25'",
                    Long.class, student.getId())).isEqualTo(600_000);
            clock.at("2026-11-26T00:35:00");
            awaitMySqlFallback(token, 1_800_000);
            var limited = get(token);
            assertThat(limited.getStatusCode()).isEqualTo(HttpStatus.SERVICE_UNAVAILABLE);
            assertThat(limited.getBody().path("code").asText()).isEqualTo("RK001");
        } finally {
            docker.unpauseContainerCmd(id).exec();
        }
        awaitRedis(token,1_800_000);

        assertThat(generation()).isEqualTo(liveGeneration);
        String originalServer = redisServer();
        assertThat(ranking.execInContainer("redis-cli", "SHUTDOWN", "SAVE").getExitCode()).isZero();
        awaitRedis(token, 1_800_000);
        assertThat(redisServer()).isNotEqualTo(originalServer);

        ranking.execInContainer("redis-cli","FLUSHDB"); // only the disposable ranking container
        worker.tick();
        awaitRedis(token,1_800_000);
        assertThat(generation()).isNotEqualTo(liveGeneration);
        assertThat(db.queryForObject("SELECT applied_sequence FROM ranking_consumer_checkpoint WHERE rank_date='2026-11-26'",Long.class))
                .isEqualTo(db.queryForObject("SELECT last_sequence FROM ranking_change_clock WHERE scope_id='kumoh'",Long.class));
    }

    @Test
    @DisplayName("103명이 공동 1위인 경우 목록 밖 사용자의 내 순위는 104위다")
    void topHundredAndOwnRankUseAllEligibleUsers() throws Exception {
        var student = createUser("outside");
        var batch = new ArrayList<User>();
        for (int i=0; i<103; i++) batch.add(user("ahead"+i));
        users.saveAll(batch);
        db.batchUpdate("INSERT INTO study_session(user_id,start_time,end_time,total_millis,status) VALUES (?, '2026-12-01 08:00:00', '2026-12-01 08:02:00',120000,'FINISHED')",
                batch.stream().map(u -> new Object[]{u.getId()}).toList());
        clock.at("2026-12-01T12:00:00");
        worker.tick();
        var access = token(student);
        awaitRedis(access, 0);
        var response = get(access);
        assertThat(response.getStatusCode()).isEqualTo(HttpStatus.OK);
        var data = response.getBody().get("data");
        assertThat(data.get("topRanks").size()).isEqualTo(100);
        assertThat(data.at("/topRanks/0/rank").asLong()).isEqualTo(1);
        assertThat(data.at("/topRanks/0/userId").asLong()).isEqualTo(batch.getLast().getId());
        assertThat(data.at("/myRanking/rank").asLong()).isEqualTo(104);
        var source = mysql.ranking(student.getId(), LocalDateTime.now(clock), false);
        assertThat(source.myRanking().rank()).isEqualTo(104);
        assertThat(source.topRanks().getFirst().userId()).isEqualTo(batch.getLast().getId());
    }

    @Test
    @DisplayName("종료가 롤백되면 세션과 Outbox가 함께 복원되고 최대 집중 시각에 점수가 멈춘다")
    void rolledBackEndAndFocusLimit() throws Exception {
        var student = createUser("focus");
        String access = token(student);
        clock.at("2026-12-04T22:00:00.000800");
        var response = post(access, "/api/v1/study/start",
                Map.of("gatewayIp", "172.30.64.1", "clientIp", "172.30.64.100"));
        assertThat(response.getStatusCode()).isEqualTo(HttpStatus.OK);
        long session = response.getBody().at("/data/studySessionId").asLong();
        clock.at("2026-12-05T00:10:00");
        new TransactionTemplate(transactions).executeWithoutResult(status -> {
            study.endStudySession(new StudyEndRequest(session), student.getId());
            status.setRollbackOnly();
        });
        assertThat(db.queryForObject("SELECT end_time IS NULL FROM study_session WHERE id=?", Boolean.class, session)).isTrue();
        assertThat(db.queryForObject("SELECT COUNT(*) FROM ranking_outbox WHERE user_id=?", Long.class, student.getId())).isOne();
        worker.tick();
        awaitRedis(access, 600_000);

        clock.at("2026-12-05T01:20:00");
        worker.tick();
        awaitRedis(access, 3_600_000);
        assertThat(mysql.ranking(student.getId(), LocalDateTime.now(clock), true).myRanking().totalMillis())
                .isEqualTo(3_600_000);
        study.endExpiredMaxFocusSessions();
        worker.tick();
        awaitRedis(access, 3_600_000);
        assertThat(db.queryForObject("SELECT COUNT(*) FROM ranking_outbox WHERE user_id=?", Long.class, student.getId())).isEqualTo(2);
    }

    @Test
    @DisplayName("내일 키를 만든 후 자정 전에 종료하면 내일 점수는 0이고 변경한 닉네임이 보인다")
    void endWhilePreparingTomorrow() throws Exception {
        var student = createUser("early-end");
        String access = token(student);
        clock.at("2026-12-08T23:50:00");
        var started = post(access, "/api/v1/study/start",
                Map.of("gatewayIp", "172.30.64.1", "clientIp", "172.30.64.100"));
        assertThat(started.getStatusCode()).isEqualTo(HttpStatus.OK);
        long session = started.getBody().at("/data/studySessionId").asLong();
        clock.at("2026-12-08T23:59:10");
        worker.tick();
        String prepared = awaitCheckpoint(LocalDate.parse("2026-12-09"));
        clock.at("2026-12-08T23:59:45");
        assertThat(post(access, "/api/v1/study/end", Map.of("studySessionId", session)).getStatusCode()).isEqualTo(HttpStatus.OK);
        profiles.updateUserProfile(new ProfileUpdateRequest(null, null, "새닉네임"), student.getId());
        assertThat(awaitCheckpoint(LocalDate.parse("2026-12-09"))).isEqualTo(prepared);
        clock.at("2026-12-09T00:15:00");
        worker.tick();
        awaitRedis(access, 0);
        assertThat(generation()).isEqualTo(prepared);
        assertThat(get(access).getBody().at("/data/myRanking/username").asText()).isEqualTo("새닉네임");
    }

    private String awaitCheckpoint(LocalDate day) throws InterruptedException {
        for (int attempt = 0; attempt < 60; attempt++) {
            var generations = db.queryForList("""
                    SELECT p.generation FROM ranking_consumer_checkpoint p JOIN ranking_change_clock c
                    ON c.scope_id='kumoh' AND c.last_sequence=p.applied_sequence
                    WHERE p.rank_date=? AND p.generation<>''
                    """, String.class, day);
            if (!generations.isEmpty()) return generations.getFirst();
            Thread.sleep(100);
        }
        throw new AssertionError("Worker did not catch up for " + day);
    }

    private String redisServer() throws Exception {
        String info = ranking.execInContainer("redis-cli", "INFO", "server").getStdout();
        return info.lines().filter(line -> line.startsWith("run_id:")).findFirst().orElseThrow();
    }

    private String generation() {
        return db.queryForObject("SELECT generation FROM ranking_consumer_checkpoint WHERE rank_date=?",
                String.class, LocalDate.now(clock));
    }

    private void awaitRedis(String token, long expected) throws Exception {
        for (int attempt=0; attempt<60; attempt++) {
            double before = successes("redis");
            var response = get(token);
            if (successes("redis") > before) {
                assertThat(response.getBody().at("/data/myRanking/totalMillis").asLong()).isEqualTo(expected);
                return;
            }
            Thread.sleep(100);
        }
        throw new AssertionError("Redis path did not recover");
    }

    private void awaitMySqlFallback(String token, long expected) throws InterruptedException {
        // A readiness probe can have used this instance's single permit less than a second ago.
        double before = successes("mysql");
        for (int attempt = 0; attempt < 30; attempt++) {
            var response = get(token);
            if (response.getStatusCode() == HttpStatus.OK) {
                assertThat(response.getBody().at("/data/myRanking/totalMillis").asLong()).isEqualTo(expected);
                assertThat(successes("mysql")).isEqualTo(before + 1);
                return;
            }
            assertThat(response.getStatusCode()).isEqualTo(HttpStatus.SERVICE_UNAVAILABLE);
            Thread.sleep(100);
        }
        throw new AssertionError("No MySQL fallback response within the retry window");
    }

    private double successes(String path) {
        return meters.counter("ranking.read","period","daily","path",path,"result","success").count();
    }

    private ResponseEntity<JsonNode> post(String token,String path,Object body) {
        return http.exchange(path,HttpMethod.POST,new HttpEntity<>(body,headers(token)),JsonNode.class);
    }

    private ResponseEntity<JsonNode> get(String token) {
        return http.exchange("/api/v1/rank/personal/daily",HttpMethod.GET,new HttpEntity<>(headers(token)),JsonNode.class);
    }

    private HttpHeaders headers(String token) {
        var headers = new HttpHeaders();
        headers.setBearerAuth(token);
        headers.setContentType(MediaType.APPLICATION_JSON);
        return headers;
    }

    private User user(String name) {
        return User.builder().name(name).email(name+"@example.test").role(UserRole.USER)
                .provider(OAuth2Provider.GOOGLE).providerId(name).department(Department.SOFTWARE).build();
    }

    private User createUser(String name) { return users.save(user(name)); }

    private String token(User user) {
        var session = sessions.createNewSession(user.getId(),3600);
        return jwt.createTokens(JwtUserClaim.create(user,session.getSessionId()),session.getRefreshToken()).getAccessToken();
    }
}
