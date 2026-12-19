package com.gpt.geumpumtabackend.rank.daily;

import java.time.LocalDate;
import java.time.LocalDateTime;
import java.time.temporal.ChronoUnit;
import java.util.Locale;
import java.util.Map;
import com.gpt.geumpumtabackend.user.domain.Department;

record DailyState(long id, String nickname, String picture, String department, LocalDateTime started, long completed) {
    String member() {
        return String.format(Locale.ROOT, "%019d", id);
    }

    record Profile(String nickname, String picture, String department) {}

    Profile profile() {
        return new Profile(nickname, picture, department == null ? null : Department.valueOf(department).getKoreanName());
    }

    record Score(boolean running, long value, long deadline) {}

    Score score(LocalDate day, long elapsed, int hours) {
        if (started == null) return new Score(false, completed, 0);
        long start = Math.max(0, ChronoUnit.MILLIS.between(day.atStartOfDay(), started));
        long end = Math.clamp(ChronoUnit.MILLIS.between(day.atStartOfDay(), started.plusHours(hours)), 0, 86_400_000);
        if (start >= 86_400_000 || end <= start) return new Score(false, completed, 0);
        if (end <= elapsed) return new Score(false, completed + end - start, 0);
        return new Score(true, completed - start, end);
    }

    record Change(long id, String nickname, String picture, String department, LocalDateTime started,
                  boolean eligible, Map<LocalDate, Long> totals) {
        DailyState forDay(LocalDate day) {
            return new DailyState(id, nickname, picture, department, started, totals.getOrDefault(day, 0L));
        }
    }
}
