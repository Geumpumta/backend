package com.gpt.geumpumtabackend.rank.daily;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.gpt.geumpumtabackend.rank.dto.response.PersonalRankingEntryResponse;
import com.gpt.geumpumtabackend.rank.dto.response.PersonalRankingResponse;
import com.gpt.geumpumtabackend.study.config.StudyProperties;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.core.io.ClassPathResource;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.core.script.DefaultRedisScript;
import org.springframework.stereotype.Component;
import java.time.LocalDate;
import java.time.LocalDateTime;
import java.util.List;
import java.util.Locale;


@Component
@ConditionalOnProperty(name = "ranking.daily.enabled", havingValue = "true")
class DailyRankRedis {
    private final StringRedisTemplate redis;
    private final ObjectMapper json;
    private final StudyProperties study;
    private static final DefaultRedisScript<List> METADATA = script("metadata", List.class);
    private static final DefaultRedisScript<Long> APPLY = script("apply", Long.class);
    private static final DefaultRedisScript<Long> VERIFY = script("verify", Long.class);
    private static final DefaultRedisScript<String> READ = script("read", String.class);

    DailyRankRedis(@Qualifier("rankingRedis") StringRedisTemplate redis, ObjectMapper json, StudyProperties study) {
        this.redis = redis;
        this.json = json;
        this.study = study;
    }

    private static <T> DefaultRedisScript<T> script(String name, Class<T> type) {
        var script = new DefaultRedisScript<T>();
        script.setLocation(new ClassPathResource("ranking/" + name + ".lua"));
        script.setResultType(type);
        return script;
    }

    static String key(LocalDate day) {
        return "rank:kumoh:daily:" + day + ":published";
    }

    @JsonInclude(JsonInclude.Include.NON_NULL)
    record Row(String member, String profile, boolean running, long value, long deadline) {}

    Row row(DailyState state, boolean eligible, LocalDate day, long elapsed) {
        var score = state.score(day, elapsed, study.getMaxFocusHours());
        return new Row(state.member(), eligible ? DailyRankOutbox.encode(json, state.profile()) : null,
                score.running(), score.value(), score.deadline());
    }

    record Metadata(String generation, long sequence, long certified, String savedServer, String server) {}

    Metadata meta(LocalDate day) {
        List<?> values = redis.execute(METADATA, List.of(key(day)));
        if (values == null || values.size() != 5) throw new IllegalStateException("Missing Redis server identity");
        String saved = values.get(3).toString();
        String server = values.get(4).toString();
        String generation = values.get(0) == null ? "" : values.get(0).toString();
        try {
            return new Metadata(generation, Long.parseLong(String.valueOf(values.get(1))),
                    Long.parseLong(String.valueOf(values.get(2))), saved, server);
        } catch (NumberFormatException invalidCursor) {
            return new Metadata(generation, -1, 0, saved, server);
        }
    }

    boolean apply(LocalDate day, String generation, String previous, long from, long to, long certified,
                  long elapsed, List<Row> rows, boolean build, String server) {
        return Long.valueOf(1).equals(redis.execute(APPLY, List.of(key(day)), generation, Long.toString(from),
                build ? "build" : "apply", Long.toString(to), Long.toString(certified), Long.toString(elapsed),
                DailyRankOutbox.encode(json, rows), previous, server));
    }

    boolean verified(LocalDate day, String generation, long sequence, List<Row> rows, int total) {
        return Long.valueOf(1).equals(redis.execute(VERIFY, List.of(key(day)), generation, Long.toString(sequence),
                DailyRankOutbox.encode(json, rows), Integer.toString(total)));
    }

    record Entry(String member, long score, long rank, DailyState.Profile profile) {
        PersonalRankingEntryResponse response() {
            return new PersonalRankingEntryResponse(Long.parseLong(member), score, rank,
                    profile.nickname(), profile.picture(), profile.department());
        }
    }
    record Result(List<Entry> top, Entry own) {}

    PersonalRankingResponse read(long user, LocalDateTime now, DailyRankWorker.Approval approval) {
        var raw = redis.execute(READ, List.of(key(now.toLocalDate())),
                Long.toString(now.atZone(DailyRankConfig.SEOUL).toInstant().toEpochMilli()),
                Long.toString(now.toLocalTime().toNanoOfDay() / 1_000_000),
                String.format(Locale.ROOT, "%019d", user), approval.generation(), Long.toString(approval.sequence()));
        if (raw == null) return null;
        try {
            var result = json.readValue(raw, Result.class);
            return new PersonalRankingResponse(result.top().stream().map(Entry::response).toList(), result.own().response());
        } catch (JsonProcessingException e) {
            throw new IllegalStateException("Invalid daily rank response", e);
        }
    }
}
