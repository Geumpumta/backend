package com.gpt.geumpumtabackend.rank.daily;

import com.gpt.geumpumtabackend.global.exception.BusinessException;
import com.gpt.geumpumtabackend.global.exception.ExceptionType;
import com.gpt.geumpumtabackend.rank.dto.response.PersonalRankingEntryResponse;
import com.gpt.geumpumtabackend.rank.dto.response.PersonalRankingResponse;
import com.gpt.geumpumtabackend.study.config.StudyProperties;
import com.gpt.geumpumtabackend.user.domain.Department;
import lombok.RequiredArgsConstructor;
import org.springframework.jdbc.core.namedparam.MapSqlParameterSource;
import org.springframework.jdbc.core.namedparam.NamedParameterJdbcTemplate;
import org.springframework.stereotype.Repository;
import java.time.LocalDate;
import java.time.LocalDateTime;
import java.util.List;

@Repository
@RequiredArgsConstructor
public class DailyRankSource {
    private final NamedParameterJdbcTemplate db;
    private final StudyProperties study;
    private static final String USERS = """
            FROM user u LEFT JOIN study_session s ON s.user_id = u.id
               AND s.start_time < :end AND (s.end_time IS NULL OR s.end_time > :start)
            WHERE u.role = 'USER' AND u.deleted_at IS NULL
            """;
    private static final String GROUP = " GROUP BY u.id, u.nickname, u.picture, u.department ";
    private static final String CLIPPED = """
            GREATEST(0, (TIMESTAMPDIFF(MICROSECOND, :start,
                LEAST(COALESCE(s.end_time, :end), :end, TIMESTAMPADD(HOUR, :hours, s.start_time))) DIV 1000)
                - (TIMESTAMPDIFF(MICROSECOND, :start, GREATEST(s.start_time, :start)) DIV 1000))
            """;

    private MapSqlParameterSource parameters(LocalDate day) {
        return new MapSqlParameterSource("start", day.atStartOfDay()).addValue("end", day.plusDays(1).atStartOfDay())
                .addValue("hours", study.getMaxFocusHours());
    }

    List<DailyState> states(LocalDate day, Long onlyUser) {
        String sql = """
                SELECT u.id, u.nickname, u.picture, u.department,
                    MAX(CASE WHEN s.end_time IS NULL THEN s.start_time END) started,
                    COALESCE(SUM(CASE WHEN s.end_time IS NOT NULL THEN
                """ + CLIPPED + " ELSE 0 END),0) completed " + USERS + (onlyUser == null ? "" : " AND u.id=:id ") + GROUP;
        return db.query(sql, parameters(day).addValue("id", onlyUser), (rs, n) ->
                new DailyState(rs.getLong("id"), rs.getString("nickname"), rs.getString("picture"),
                        rs.getString("department"), rs.getObject("started", LocalDateTime.class), rs.getLong("completed")));
    }

    public PersonalRankingResponse ranking(long id, LocalDateTime now, boolean fallback) {
        // Rank the whole population before selecting the response rows.
        String sql = """
                WITH scores AS (
                    SELECT u.id, u.nickname, u.picture, u.department, COALESCE(SUM(
                """ + CLIPPED + "),0) score " + USERS + GROUP + """
                ), ranked AS (
                    SELECT scores.*, RANK() OVER (ORDER BY score DESC) pos,
                        ROW_NUMBER() OVER (ORDER BY score DESC, id DESC) display_pos FROM scores
                )
                SELECT %s * FROM ranked
                WHERE display_pos <= 100 OR id=:id ORDER BY display_pos
                """.formatted(fallback ? "/*+ MAX_EXECUTION_TIME(300) */" : "");
        var rows = db.query(sql, parameters(now.toLocalDate()).addValue("end", now).addValue("id", id), (rs, n) -> {
            String department = rs.getString("department");
            return new PersonalRankingEntryResponse(rs.getLong("id"), rs.getLong("score"), rs.getLong("pos"),
                    rs.getString("nickname"), rs.getString("picture"),
                    department == null ? null : Department.valueOf(department).getKoreanName());
        });
        var own = rows.stream().filter(entry -> entry.userId() == id).findFirst()
                .orElseThrow(() -> new BusinessException(ExceptionType.USER_NOT_FOUND));
        return new PersonalRankingResponse(rows.stream().limit(100).toList(), own);
    }
}
