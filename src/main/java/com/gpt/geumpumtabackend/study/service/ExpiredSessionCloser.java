package com.gpt.geumpumtabackend.study.service;

import com.gpt.geumpumtabackend.rank.daily.RankChanged;
import com.gpt.geumpumtabackend.study.domain.StudyStatus;
import com.gpt.geumpumtabackend.study.repository.StudySessionRepository;
import com.gpt.geumpumtabackend.fcm.outbox.NotificationOutboxCommandService;
import com.gpt.geumpumtabackend.user.repository.UserRepository;
import lombok.RequiredArgsConstructor;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import java.time.LocalDateTime;

@Service
@RequiredArgsConstructor
public class ExpiredSessionCloser {
    private final UserRepository users;
    private final StudySessionRepository sessions;
    private final ApplicationEventPublisher events;

    private final NotificationOutboxCommandService notifications;

    // A candidate can be manually closed between the scheduler scan and this transaction.
    @Transactional
    public void close(long userId, long sessionId, LocalDateTime cutoff, int maxHours) {
        var user = users.findByIdForUpdate(userId);
        if (user.isEmpty()) return;
        var session = sessions.findByIdAndUser_Id(sessionId, userId).orElse(null);
        if (session == null || session.getStatus() != StudyStatus.STARTED || session.getStartTime().isAfter(cutoff)) return;
        session.endMaxFocusStudySession(maxHours);
        events.publishEvent(new RankChanged(userId, session.getStartTime(), session.getEndTime()));
        notifications.createMaxFocusOutbox(sessionId, userId, maxHours);
    }
}
