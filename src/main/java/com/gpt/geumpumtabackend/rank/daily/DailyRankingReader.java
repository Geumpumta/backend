package com.gpt.geumpumtabackend.rank.daily;

import com.gpt.geumpumtabackend.global.exception.BusinessException;
import com.gpt.geumpumtabackend.global.exception.ExceptionType;
import com.gpt.geumpumtabackend.rank.dto.response.PersonalRankingResponse;
import io.micrometer.core.instrument.MeterRegistry;
import jakarta.annotation.PreDestroy;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;
import lombok.extern.slf4j.Slf4j;
import java.time.Clock;
import java.time.LocalDateTime;
import java.util.concurrent.*;

@Slf4j
@Service
public class DailyRankingReader {
    private final DailyRankSource mysql;
    private final ObjectProvider<DailyRankRedis> redis;
    private final ObjectProvider<DailyRankWorker> worker;
    private final Clock clock;
    private final MeterRegistry metrics;
    private final boolean readRedis;
    private final ThreadPoolExecutor fallback = new ThreadPoolExecutor(0, 1, 30, TimeUnit.SECONDS,
            new SynchronousQueue<>(), Thread.ofPlatform().name("daily-rank-fallback").factory());
    private long nextFallback;

    DailyRankingReader(DailyRankSource mysql, ObjectProvider<DailyRankRedis> redis, ObjectProvider<DailyRankWorker> worker,
                       Clock clock, MeterRegistry metrics, @Value("${ranking.daily.read-redis:false}") boolean readRedis) {
        this.mysql = mysql;
        this.redis = redis;
        this.worker = worker;
        this.clock = clock;
        this.metrics = metrics;
        this.readRedis = readRedis;
    }

    public PersonalRankingResponse get(long user) {
        long deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(500);
        LocalDateTime now = LocalDateTime.now(clock);
        if (!readRedis || redis.getIfAvailable() == null) return record("mysql", mysql.ranking(user, now, false));
        var publisher = worker.getObject();
        var approval = publisher.approved(now.toLocalDate());
        if (approval != null) {
            try {
                var result = redis.getObject().read(user, now, approval);
                if (result != null) return record("redis", result);
            } catch (RuntimeException ex) {
                metrics.counter("ranking.redis.errors", "reason", "read").increment();
                publisher.invalidate(now.toLocalDate(), approval);
            }
        }
        if (!reserveFallback()) throw unavailable();
        Future<PersonalRankingResponse> task = null;
        try {
            task = fallback.submit(() -> mysql.ranking(user, now, true));
            return record("mysql", task.get(deadline - System.nanoTime(), TimeUnit.NANOSECONDS));
        } catch (ExecutionException e) {
            if (e.getCause() instanceof BusinessException business) throw business;
            throw unavailable();
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw unavailable();
        } catch (TimeoutException | RejectedExecutionException e) {
            throw unavailable();
        } finally {
            if (task != null && !task.isDone()) task.cancel(true);
        }
    }

    private synchronized boolean reserveFallback() {
        long now = System.nanoTime();
        if (now < nextFallback) return false;
        nextFallback = now + TimeUnit.SECONDS.toNanos(1);
        return true;
    }

    private PersonalRankingResponse record(String path, PersonalRankingResponse response) {
        log.debug("daily-rank path={} result=success", path);
        metrics.counter("ranking.read", "period", "daily", "path", path, "result", "success").increment();
        return response;
    }

    private BusinessException unavailable() {
        log.debug("daily-rank path=none result=unavailable");
        metrics.counter("ranking.read", "period", "daily", "path", "none", "result", "unavailable").increment();
        return new BusinessException(ExceptionType.DAILY_RANK_UNAVAILABLE);
    }

    @PreDestroy
    void stop() { fallback.shutdownNow(); }
}
