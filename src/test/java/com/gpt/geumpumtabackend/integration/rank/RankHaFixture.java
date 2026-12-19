package com.gpt.geumpumtabackend.integration.rank;

import com.gpt.geumpumtabackend.GeumpumtaBackendApplication;
import com.gpt.geumpumtabackend.global.jwt.JwtHandler;
import com.gpt.geumpumtabackend.global.jwt.JwtUserClaim;
import com.gpt.geumpumtabackend.global.oauth.user.OAuth2Provider;
import com.gpt.geumpumtabackend.token.service.UserSessionService;
import com.gpt.geumpumtabackend.user.domain.Department;
import com.gpt.geumpumtabackend.user.domain.User;
import com.gpt.geumpumtabackend.user.domain.UserRole;
import com.gpt.geumpumtabackend.user.repository.UserRepository;
import org.springframework.boot.SpringApplication;

import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;

/** Loaded from the test classpath only by the disposable Compose verification project. */
public class RankHaFixture {
    public static void main(String[] args) throws Exception {
        if (!"test,rank-ha".equals(System.getenv("SPRING_PROFILES_ACTIVE"))) {
            throw new IllegalStateException("Rank HA fixture requires test,rank-ha");
        }
        var context = SpringApplication.run(GeumpumtaBackendApplication.class, args);
        var user = context.getBean(UserRepository.class).save(User.builder()
                .name("HA Test").email("ha@example.test").role(UserRole.USER)
                .provider(OAuth2Provider.GOOGLE).providerId("ha-test").department(Department.SOFTWARE).build());
        var session = context.getBean(UserSessionService.class).createNewSession(user.getId(), 3600);
        var token = context.getBean(JwtHandler.class).createTokens(
                JwtUserClaim.create(user, session.getSessionId()), session.getRefreshToken());
        Files.writeString(Path.of("/run/rank-test/access"), token.getAccessToken(), StandardOpenOption.CREATE_NEW);
    }
}
