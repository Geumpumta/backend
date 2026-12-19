package lab.rank;

import com.gpt.geumpumtabackend.GeumpumtaBackendApplication;
import com.gpt.geumpumtabackend.global.jwt.JwtHandler;
import com.gpt.geumpumtabackend.global.jwt.JwtUserClaim;
import com.gpt.geumpumtabackend.global.oauth.user.OAuth2Provider;
import com.gpt.geumpumtabackend.token.service.UserSessionService;
import com.gpt.geumpumtabackend.user.domain.Department;
import com.gpt.geumpumtabackend.user.domain.User;
import com.gpt.geumpumtabackend.user.domain.UserRole;
import com.gpt.geumpumtabackend.user.repository.UserRepository;
import com.zaxxer.hikari.HikariDataSource;
import jakarta.servlet.Filter;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.PrintWriter;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.List;
import org.aspectj.lang.ProceedingJoinPoint;
import org.aspectj.lang.annotation.Around;
import org.aspectj.lang.annotation.Aspect;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.jdbc.DataSourceProperties;
import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.boot.web.servlet.FilterRegistrationBean;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.Ordered;
import org.springframework.core.annotation.Order;

/** Explicit test-only entry point. Production component scanning does not include lab.rank. */
@Configuration(proxyBeanMethods = false)
public class SessionTimingFixture {
    private static final Path DIR = Path.of("/run/rank-test");
    private static final ThreadLocal<Timing> CURRENT = new ThreadLocal<>();
    private static PrintWriter rows;

    public static void main(String[] args) throws Exception {
        if (!"test,rank-ha".equals(System.getenv("SPRING_PROFILES_ACTIVE"))) throw new IllegalStateException("lab only");
        rows = new PrintWriter(Files.newBufferedWriter(DIR.resolve("times.csv")), true);
        var app = SpringApplication.run(new Class<?>[]{GeumpumtaBackendApplication.class, SessionTimingFixture.class}, args);
        var users = app.getBean(UserRepository.class);
        var sessions = app.getBean(UserSessionService.class);
        var jwt = app.getBean(JwtHandler.class);
        var tokens = new ArrayList<String>();
        for (int i = 0; i < 25; i++) {
            var user = users.save(User.builder().name("Trial " + i).email("trial" + i + "@example.test")
                    .role(UserRole.USER).provider(OAuth2Provider.GOOGLE).providerId("trial-" + i)
                    .department(Department.SOFTWARE).build());
            var session = sessions.createNewSession(user.getId(), 3600);
            tokens.add(jwt.createTokens(JwtUserClaim.create(user, session.getSessionId()), session.getRefreshToken()).getAccessToken());
        }
        Files.write(DIR.resolve("arms"), tokens);
        Files.write(DIR.resolve("access"), List.of(tokens.getFirst()));
    }

    private static final class Timing {
        long sessionNs, connectionNs, redisNs;
        int sessions, connections, reads, redisHits;
        boolean inSession;
    }

    public static class MeasuredPool extends HikariDataSource {
        @Override public Connection getConnection() throws SQLException {
            Timing t = CURRENT.get();
            if (t == null || !t.inSession) return super.getConnection();
            long at = System.nanoTime();
            try { return super.getConnection(); }
            finally { t.connections++; t.connectionNs += System.nanoTime() - at; }
        }
    }

    @Bean @ConfigurationProperties("spring.datasource.hikari")
    MeasuredPool dataSource(DataSourceProperties properties) {
        return properties.initializeDataSourceBuilder().type(MeasuredPool.class).build();
    }

    @Bean FilterRegistrationBean<Filter> timingFilter() {
        Filter filter = (request, response, chain) -> {
            String id = ((HttpServletRequest) request).getHeader("X-Lab-Request");
            if (id == null || !id.matches("[0-9]{1,10}")) {
                chain.doFilter(request, response);
                return;
            }
            var t = new Timing();
            CURRENT.set(t);
            long start = System.nanoTime();
            try { chain.doFilter(request, response); }
            finally {
                CURRENT.remove();
                rows.println(String.join(",", id, String.valueOf(((HttpServletResponse) response).getStatus()),
                        String.valueOf(System.nanoTime() - start), String.valueOf(t.sessions), String.valueOf(t.sessionNs),
                        String.valueOf(t.connections), String.valueOf(t.connectionNs), String.valueOf(t.reads),
                        String.valueOf(t.redisNs), String.valueOf(t.redisHits)));
            }
        };
        var registration = new FilterRegistrationBean<>(filter);
        registration.setOrder(Ordered.HIGHEST_PRECEDENCE + 1);
        registration.addUrlPatterns("/api/v1/rank/personal/daily");
        return registration;
    }

    @Bean Probes sessionTrialProbes() { return new Probes(); }

    @Aspect @Order(-100)
    public static class Probes {
        private String certifiedServer;

        @Around("execution(* com.gpt.geumpumtabackend.token.service.UserSessionService.validateActiveSession(..))")
        public Object session(ProceedingJoinPoint call) throws Throwable {
            Timing t = CURRENT.get();
            if (t == null) return call.proceed();
            long at = System.nanoTime();
            t.inSession = true;
            try { return call.proceed(); }
            finally { t.inSession = false; t.sessions++; t.sessionNs += System.nanoTime() - at; }
        }

        @Around("execution(* com.gpt.geumpumtabackend.rank.daily.DailyRankRedis.read(..))")
        public Object redis(ProceedingJoinPoint call) throws Throwable {
            Timing t = CURRENT.get();
            if (t == null) return call.proceed();
            long at = System.nanoTime();
            try {
                Object result = call.proceed();
                if (result != null) t.redisHits++;
                return result;
            } finally { t.reads++; t.redisNs += System.nanoTime() - at; }
        }

        @Around("execution(* com.gpt.geumpumtabackend.rank.daily.DailyRankRedis.apply(..))")
        public Object certify(ProceedingJoinPoint call) throws Throwable {
            Object result = call.proceed();
            Object[] args = call.getArgs();
            if (Boolean.TRUE.equals(result) && ((Long) args[5]) > 0 && !args[9].equals(certifiedServer)) {
                certifiedServer = (String) args[9];
                rows.println("certified," + System.currentTimeMillis());
            }
            return result;
        }
    }
}
