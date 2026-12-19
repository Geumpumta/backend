package com.gpt.geumpumtabackend.rank.daily;

import java.time.LocalDateTime;

/** Synchronous domain event. The outbox listener participates in the caller's transaction. */
public record RankChanged(long userId, LocalDateTime sessionStart, LocalDateTime sessionEnd) {
    public RankChanged(long userId) {
        this(userId, null, null);
    }
}
