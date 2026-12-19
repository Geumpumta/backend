package com.gpt.geumpumtabackend.rank.daily;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.event.EventListener;
import jakarta.annotation.PreDestroy;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.context.annotation.DependsOn;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;
import java.time.Clock;
import java.time.LocalDate;
import java.time.LocalDateTime;
import java.util.ArrayList;
import java.util.concurrent.ConcurrentHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

@Slf4j
@Component
@DependsOn("dailyRankSchema")
@ConditionalOnProperty(name = "ranking.daily.enabled", havingValue = "true")
public class DailyRankWorker {
    private final JdbcTemplate db;
    private final DailyRankSource source;
    private final DailyRankRedis redis;
    private final ObjectMapper json;
    private final Clock clock;
    private final TransactionTemplate transaction;
    private final long interval;
    record Approval(String generation, long sequence, long checkedAtNanos) {}
    private record Checkpoint(String generation, long sequence) {}
    private final Map<LocalDate, Approval> validated = new ConcurrentHashMap<>();
    private final java.util.concurrent.ScheduledExecutorService scheduler =
            Executors.newSingleThreadScheduledExecutor(Thread.ofPlatform().name("daily-rank-worker").factory());
    private long retryDelay;
    private long retryAt;
    private long nextPrune;
    private static final int BATCH_SIZE = 100;

    DailyRankWorker(JdbcTemplate db, DailyRankSource source, DailyRankRedis redis, ObjectMapper json, Clock clock,
                    PlatformTransactionManager manager, @Value("${ranking.daily.poll-ms:100}") long interval) {
        this.db = db;
        this.source = source;
        this.redis = redis;
        this.json = json;
        this.clock = clock;
        this.interval = interval;
        transaction = new TransactionTemplate(manager);
        transaction.setIsolationLevel(TransactionDefinition.ISOLATION_REPEATABLE_READ);
    }

    Approval approved(LocalDate day) { return validated.get(day); }

    void invalidate(LocalDate day, Approval approval) { validated.remove(day, approval); }

    @EventListener(ApplicationReadyEvent.class)
    void start() {
        scheduler.scheduleWithFixedDelay(this::tick, interval, interval, TimeUnit.MILLISECONDS);
    }

    @PreDestroy
    void stop() {
        scheduler.shutdownNow();
    }

    public synchronized void tick() {
        if (retryDelay > 0 && System.nanoTime() - retryAt < 0) return;
        try {
            var now = LocalDateTime.now(clock);
            var today = now.toLocalDate();
            validated.keySet().removeIf(day -> day.isBefore(today));
            refresh(today);
            if (now.toLocalTime().toSecondOfDay() >= 86_340) refresh(today.plusDays(1));
            pruneOutbox(today);
            retryDelay = 0;
        } catch (RuntimeException ex) {
            validated.clear();
            if (retryDelay == 0) log.warn("Daily ranking refresh failed", ex);
            retryDelay = Math.min(2000, Math.max(interval, retryDelay * 2));
            retryAt = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(retryDelay);
        }
    }

    private void pruneOutbox(LocalDate today) {
        long now = System.nanoTime();
        if (nextPrune != 0 && now - nextPrune < 0) return;
        int removed = db.update("""
                DELETE FROM ranking_outbox
                WHERE recorded_at < CURRENT_TIMESTAMP(6) - INTERVAL 7 DAY
                  AND change_sequence <= (SELECT MIN(applied_sequence) FROM ranking_consumer_checkpoint
                                          WHERE rank_date BETWEEN ? AND ?)
                ORDER BY change_sequence LIMIT 1000
                """, today, today.plusDays(1));
        nextPrune = now + (removed == 1000 ? TimeUnit.SECONDS.toNanos(1) : TimeUnit.HOURS.toNanos(1));
    }

    private void refresh(LocalDate day) {
        boolean more;
        do {
            more = Boolean.TRUE.equals(transaction.execute(status -> update(day)));
        } while (more && !Thread.currentThread().isInterrupted());
    }

    private record Event(long sequence, DailyState.Change change) {}

    private boolean update(LocalDate day) {
        db.update("INSERT INTO ranking_consumer_checkpoint VALUES (?, '', 0) ON DUPLICATE KEY UPDATE generation=generation", day);
        var checkpoint = db.queryForObject("""
                SELECT generation, applied_sequence FROM ranking_consumer_checkpoint WHERE rank_date=? FOR UPDATE
                """, (rs, n) -> new Checkpoint(rs.getString(1), rs.getLong(2)), day);
        long certified = clock.millis();
        long target = db.queryForObject("SELECT last_sequence FROM ranking_change_clock WHERE scope_id='kumoh'", Long.class);
        long elapsed = Math.max(0, certified - day.atStartOfDay(DailyRankConfig.SEOUL).toInstant().toEpochMilli());
        var meta = redis.meta(day);
        String previous = meta.generation();
        String generation = previous;
        long from = meta.sequence();
        long lastCertificate = meta.certified();
        boolean rebuild = previous.isEmpty() || from < 0 || from > target || !previous.equals(checkpoint.generation());
        var approval = validated.get(day);
        boolean audit = approval == null || !previous.equals(approval.generation()) || !meta.server().equals(meta.savedServer())
                || lastCertificate <= 0 || certified < lastCertificate
                || System.nanoTime() - approval.checkedAtNanos() > TimeUnit.SECONDS.toNanos(1)
                || from != checkpoint.sequence();
        long to = from;
        if (!rebuild) {
            var changes = new ArrayList<DailyRankRedis.Row>();
            if (from < target) {
                var events = changesAfter(from, target);
                for (var event : events) {
                    if (event.sequence() != to + 1 || event.change() == null) {
                        rebuild = true;
                        break;
                    }
                    to = event.sequence();
                    var state = event.change();
                    changes.add(redis.row(state.forDay(day), state.eligible(), day, elapsed));
                }
                if (events.isEmpty()) rebuild = true;
            }
            if (!rebuild) {
                long publishTime = to == target && !audit ? certified : 0;
                rebuild = !redis.apply(day, generation, previous, from, to, publishTime, elapsed, changes, false, meta.server());
            }
        }
        if (rebuild || (audit && to == target)) {
            List<DailyRankRedis.Row> expected = source.states(day, null).stream()
                    .map(row -> redis.row(row, true, day, elapsed)).toList();
            if (rebuild || !verified(day, generation, to, expected)) {
                generation = rebuild(day, meta, target, elapsed, expected);
            }
            require(redis.apply(day, generation, generation, target, target, certified, elapsed, List.of(), false, meta.server()));
            to = target;
        }
        if (!generation.equals(checkpoint.generation()) || to != checkpoint.sequence()) {
            db.update("UPDATE ranking_consumer_checkpoint SET generation=?,applied_sequence=? WHERE rank_date=?", generation, to, day);
        }
        if (to == target) validated.put(day, new Approval(generation, to, System.nanoTime()));
        return to < target;
    }

    private List<Event> changesAfter(long from, long target) {
        return db.query("""
                SELECT change_sequence, payload, user_id FROM ranking_outbox WHERE change_sequence>? AND change_sequence<=?
                ORDER BY change_sequence LIMIT ?
                """, (rs, n) -> {
            long sequence = rs.getLong(1);
            try {
                var change = json.readValue(rs.getString(2), DailyState.Change.class);
                if (change != null && change.id() == rs.getLong(3) && change.totals() != null) {
                    return new Event(sequence, change);
                }
            } catch (java.io.IOException ignored) {
                // The authoritative study and user tables can repair an unreadable event.
            }
            log.warn("Rebuilding daily ranking after invalid outbox sequence {}", sequence);
            return new Event(sequence, null);
        }, from, target, BATCH_SIZE);
    }

    private String rebuild(LocalDate day, DailyRankRedis.Metadata meta, long target, long elapsed,
                           List<DailyRankRedis.Row> expected) {
        String generation = UUID.randomUUID().toString();
        int first = Math.min(expected.size(), BATCH_SIZE);
        require(redis.apply(day, generation, meta.generation(), 0, target, 0, elapsed,
                expected.subList(0, first), true, meta.server()));
        for (int i = first; i < expected.size(); i += BATCH_SIZE) {
            var batch = expected.subList(i, Math.min(i + BATCH_SIZE, expected.size()));
            require(redis.apply(day, generation, generation, target, target, 0, elapsed, batch, false, meta.server()));
        }
        require(verified(day, generation, target, expected));
        return generation;
    }

    private boolean verified(LocalDate day, String generation, long sequence, List<DailyRankRedis.Row> expected) {
        // Verify cardinality even when the MySQL snapshot has no eligible users.
        int offset = 0;
        do {
            int end = Math.min(offset + BATCH_SIZE, expected.size());
            if (!redis.verified(day, generation, sequence, expected.subList(offset, end), expected.size())) return false;
            offset = end;
        } while (offset < expected.size());
        return true;
    }

    private static void require(boolean ok) {
        if (!ok) throw new IllegalStateException("Daily ranking changed during recovery");
    }
}
