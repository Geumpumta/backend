package com.gpt.geumpumtabackend.rank.daily;

import java.time.Clock;
import java.time.Duration;
import java.time.ZoneId;
import io.lettuce.core.ClientOptions;
import io.lettuce.core.SocketOptions;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.io.ClassPathResource;
import org.springframework.data.redis.connection.RedisStandaloneConfiguration;
import org.springframework.data.redis.connection.lettuce.LettuceClientConfiguration;
import org.springframework.data.redis.connection.lettuce.LettuceConnectionFactory;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.jdbc.datasource.init.DataSourceInitializer;
import org.springframework.jdbc.datasource.init.ResourceDatabasePopulator;
import javax.sql.DataSource;

@Configuration(proxyBeanMethods = false)
public class DailyRankConfig {
    public static final ZoneId SEOUL = ZoneId.of("Asia/Seoul");

    @Bean
    public Clock rankingClock() {
        return Clock.system(SEOUL);
    }

    @Configuration(proxyBeanMethods = false)
    @ConditionalOnProperty(name = "ranking.daily.enabled", havingValue = "true")
    static class Projection {
        @Bean
        DataSourceInitializer dailyRankSchema(DataSource dataSource) {
            var initializer = new DataSourceInitializer();
            initializer.setDataSource(dataSource);
            initializer.setDatabasePopulator(new ResourceDatabasePopulator(new ClassPathResource("ranking/V1__daily_rank.sql")));
            return initializer;
        }

        @Bean
        LettuceConnectionFactory rankingConnectionFactory(
                @Value("${ranking.daily.host:localhost}") String host,
                @Value("${ranking.daily.port:6381}") int port,
                @Value("${ranking.daily.password:}") String password) {

            var timeout = Duration.ofMillis(50);
            var options = ClientOptions.builder()
                    .disconnectedBehavior(ClientOptions.DisconnectedBehavior.REJECT_COMMANDS)
                    .socketOptions(SocketOptions.builder().connectTimeout(timeout).build())
                    .build();
            var client = LettuceClientConfiguration.builder()
                    .clientOptions(options)
                    .commandTimeout(timeout)
                    .build();

            var standalone = new RedisStandaloneConfiguration(host, port);
            if (!password.isBlank()) standalone.setPassword(password);
            return new LettuceConnectionFactory(standalone, client);
        }

        @Bean
        StringRedisTemplate rankingRedis(@Qualifier("rankingConnectionFactory") LettuceConnectionFactory factory) {
            return new StringRedisTemplate(factory);
        }

    }
}
