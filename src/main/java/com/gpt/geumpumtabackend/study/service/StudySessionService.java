package com.gpt.geumpumtabackend.study.service;

import com.gpt.geumpumtabackend.rank.daily.RankChanged;
import java.time.Clock;
import com.gpt.geumpumtabackend.global.exception.BusinessException;
import com.gpt.geumpumtabackend.global.exception.ExceptionType;
import com.gpt.geumpumtabackend.study.config.StudyProperties;
import com.gpt.geumpumtabackend.study.domain.StudySession;
import com.gpt.geumpumtabackend.study.domain.StudyStatus;
import com.gpt.geumpumtabackend.study.dto.request.StudyEndRequest;
import com.gpt.geumpumtabackend.study.dto.request.StudyStartRequest;
import com.gpt.geumpumtabackend.study.dto.response.StudySessionResponse;
import com.gpt.geumpumtabackend.study.dto.response.StudyStartResponse;
import com.gpt.geumpumtabackend.study.event.StudySessionEndedEvent;
import com.gpt.geumpumtabackend.study.repository.StudySessionRepository;
import com.gpt.geumpumtabackend.user.domain.User;
import com.gpt.geumpumtabackend.user.repository.UserRepository;
import com.gpt.geumpumtabackend.wifi.dto.WiFiValidationResult;
import com.gpt.geumpumtabackend.wifi.service.CampusWiFiValidationService;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.annotation.Isolation;
import java.time.LocalDate;
import java.time.LocalDateTime;
import java.util.List;

@Service
@RequiredArgsConstructor
@Slf4j
public class StudySessionService {

    private final ExpiredSessionCloser expiredSessionCloser;
    private final Clock clock;
    private final StudySessionRepository studySessionRepository;
    private final UserRepository userRepository;
    private final CampusWiFiValidationService wifiValidationService;
    private final StudyProperties studyProperties;
    private final ApplicationEventPublisher eventPublisher;

    /*
    메인 홈
     */
    public StudySessionResponse getTodayStudySession(Long userId) {
        LocalDateTime startOfDay = LocalDate.now(clock).atStartOfDay();
        LocalDateTime now = LocalDateTime.now(clock);
        StudySession activeSession = studySessionRepository.findByUser_IdAndStatus(userId, StudyStatus.STARTED)
                .orElse(null);
        boolean isStudying = activeSession != null;
        LocalDateTime startTime = isStudying ? activeSession.getStartTime() : null;
        Long totalStudySession = studySessionRepository.sumCompletedStudySessionByUserId(userId, startOfDay, now);
        return StudySessionResponse.of(totalStudySession, isStudying, startTime);
    }

    /*
    공부 시작
     */
    @Transactional(isolation = Isolation.READ_COMMITTED)
    public StudyStartResponse startStudySession(StudyStartRequest request, Long userId) {
        verifyCampusWifiConnection(request, userId);
        StudySession savedSession = makeStudySession(userId);
        eventPublisher.publishEvent(new RankChanged(userId));
        return StudyStartResponse.fromEntity(savedSession);
    }

    /*
    공부 종료
     */
    @Transactional
    public void endStudySession(StudyEndRequest endRequest, Long userId) {
        userRepository.findByIdForUpdate(userId);
        StudySession studysession = studySessionRepository.findByIdAndUser_Id(endRequest.studySessionId(), userId)
                .orElseThrow(()->new BusinessException(ExceptionType.STUDY_SESSION_NOT_FOUND));
        if (studysession.getStatus() != StudyStatus.STARTED) return;
        LocalDateTime endTime = LocalDateTime.now(clock);
        studysession.endStudySession(endTime);
        eventPublisher.publishEvent(new RankChanged(userId, studysession.getStartTime(), endTime));
        eventPublisher.publishEvent(new StudySessionEndedEvent(userId));
    }

    private BusinessException mapWiFiValidationException(WiFiValidationResult result) {
        return switch (result.getStatus()) {
            case INVALID -> new BusinessException(ExceptionType.WIFI_NOT_CAMPUS_NETWORK);
            case ERROR -> new BusinessException(ExceptionType.WIFI_VALIDATION_ERROR);
            default -> new BusinessException(ExceptionType.WIFI_INVALID_FORMAT);
        };
    }
    public void verifyCampusWifiConnection(StudyStartRequest request, Long userId) {
        WiFiValidationResult validationResult = wifiValidationService.validateCampusWiFi(
                request.gatewayIp(), request.clientIp()
        );

        if (!validationResult.isValid()) {
            log.warn("Wi-Fi validation failed for user {}: {}", userId, validationResult.getMessage());
            throw mapWiFiValidationException(validationResult);
        }
    }
    private StudySession makeStudySession(Long userId){
        User user = userRepository.findByIdForUpdate(userId)
                .orElseThrow(() -> new BusinessException(ExceptionType.USER_NOT_FOUND));
        // 현재 진행 중인 세션(STARTED 상태)만 체크
        studySessionRepository.findByUser_IdAndStatus(userId, StudyStatus.STARTED)
                .ifPresent(session -> {
                    throw new BusinessException(ExceptionType.ALREADY_STUDY_SESSION);
                });


        StudySession newStudySession = new StudySession();
        LocalDateTime startTime = LocalDateTime.now(clock);
        newStudySession.startStudySession(startTime, user);
        return studySessionRepository.save(newStudySession);
    }

    public void endExpiredMaxFocusSessions() {
        int maxFocusHours = studyProperties.getMaxFocusHours();
        LocalDateTime cutoffTime = LocalDateTime.now(clock).minusHours(maxFocusHours);

        List<StudySession> expiredSessions = studySessionRepository.findAllByStatusAndStartTimeBefore(
                StudyStatus.STARTED, cutoffTime
        );

        for (StudySession expiredSession : expiredSessions) {
            expiredSessionCloser.close(expiredSession.getUser().getId(), expiredSession.getId(),
                    cutoffTime, maxFocusHours);
        }
    }
}
