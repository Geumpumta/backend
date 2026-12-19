package com.gpt.geumpumtabackend.rank.daily;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.gpt.geumpumtabackend.study.config.StudyProperties;
import jakarta.persistence.EntityManager;
import lombok.RequiredArgsConstructor;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.context.annotation.DependsOn;
import org.springframework.context.event.EventListener;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;
import java.time.Clock;
import java.time.LocalDate;
import java.util.TreeMap;
import java.util.TreeSet;

@Component
@RequiredArgsConstructor
@DependsOn("dailyRankSchema")
@ConditionalOnProperty(name = "ranking.daily.enabled", havingValue = "true")
public class DailyRankOutbox {
    private final EntityManager em;
    private final DailyRankSource source;
    private final JdbcTemplate db;
    private final Clock clock;
    private final StudyProperties study;
    private final ObjectMapper json;

    @EventListener
    @Transactional(propagation = Propagation.MANDATORY)
    public void record(RankChanged event) {
        em.flush(); // JDBC must see this transaction's dirty JPA entities, including soft deletes.
        var today = LocalDate.now(clock);
        var days = new TreeSet<LocalDate>();
        days.add(today);
        days.add(today.plusDays(1));
        if (event.sessionStart() != null && event.sessionEnd() != null) {
            var cap = event.sessionStart().plusHours(study.getMaxFocusHours());
            var end = event.sessionEnd().isBefore(cap) ? event.sessionEnd() : cap;
            for (var d = event.sessionStart().toLocalDate(); !d.isAfter(end.toLocalDate()); d = d.plusDays(1)) days.add(d);
        }
        var totals = new TreeMap<LocalDate, Long>();
        DailyState current = null;
        for (var day : days) {
            var rows = source.states(day, event.userId());
            long total = rows.isEmpty() ? 0 : rows.getFirst().completed();
            totals.put(day, total);
            if (day.equals(today) && !rows.isEmpty()) current = rows.getFirst();
            db.update("""
                    INSERT INTO ranking_day_total (rank_date,user_id,completed_millis) VALUES (?,?,?)
                    ON DUPLICATE KEY UPDATE completed_millis=VALUES(completed_millis)
                    """, day, event.userId(), total);
        }
        boolean eligible = current != null;
        if (!eligible) current = new DailyState(event.userId(), null, null, null, null, 0);
        var change = new DailyState.Change(event.userId(), current.nickname(), current.picture(), current.department(),
                current.started(), eligible, totals);
        db.update("""
                INSERT INTO ranking_user_state(user_id,state_version,eligible,active_start,nickname,picture,department)
                VALUES (?,1,?,?,?,?,?) ON DUPLICATE KEY UPDATE state_version=state_version+1,
                eligible=VALUES(eligible),active_start=VALUES(active_start),nickname=VALUES(nickname),
                picture=VALUES(picture),department=VALUES(department)
                """, event.userId(), eligible, current.started(), current.nickname(), current.picture(), current.department());
        if (db.update("UPDATE ranking_change_clock SET last_sequence=last_sequence+1 WHERE scope_id='kumoh'") != 1) {
            throw new IllegalStateException("Daily rank sequence missing");
        }
        db.update("""
                INSERT INTO ranking_outbox(change_sequence,user_id,state_version,payload)
                SELECT c.last_sequence,u.user_id,u.state_version,? FROM ranking_user_state u
                JOIN ranking_change_clock c ON c.scope_id='kumoh' WHERE u.user_id=?
                """, encode(json, change), event.userId());
    }

    static String encode(ObjectMapper json, Object value) {
        try {
            return json.writeValueAsString(value);
        } catch (JsonProcessingException e) {
            throw new IllegalStateException("Cannot serialize daily rank state", e);
        }
    }
}
