package com.gpt.geumpumtabackend.rank.daily;

import java.time.Clock;
import java.time.Duration;
import java.time.ZoneId;
import java.util.Arrays;
import java.util.stream.Collectors;
import org.springframework.data.redis.connection.RedisPassword;
import org.springframework.data.redis.connection.RedisSentinelConfiguration;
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
                @Value("${ranking.daily.password:}") String password,
                @Value("${ranking.daily.sentinel.master:}") String master,
                @Value("${ranking.daily.sentinel.nodes:}") String nodes,
                @Value("${ranking.daily.sentinel.password:}") String sentinelPassword) {

            var timeout = Duration.ofMillis(50);
            var options = ClientOptions.builder()
                    .disconnectedBehavior(ClientOptions.DisconnectedBehavior.REJECT_COMMANDS)
                    .socketOptions(SocketOptions.builder().connectTimeout(timeout).build())
                    .build();
            var client = LettuceClientConfiguration.builder()
                    .clientOptions(options)
                    .commandTimeout(timeout)
                    .build();

            if (master.isBlank() && nodes.isBlank()) {
                var standalone = new RedisStandaloneConfiguration(host, port);
                if (!password.isBlank()) standalone.setPassword(password);
                return new LettuceConnectionFactory(standalone, client);
            }
            if (master.isBlank() || nodes.isBlank()) {
                throw new IllegalArgumentException("랭킹 Sentinel 그룹과 주소를 함께 설정하세요.");
            }
            var addresses = Arrays.stream(nodes.split(","))
                    .map(String::trim)
                    .filter(node -> !node.isEmpty())
                    .collect(Collectors.toSet());
            if (addresses.isEmpty()) throw new IllegalArgumentException("랭킹 Sentinel 주소가 비어 있습니다.");

            var sentinel = new RedisSentinelConfiguration(master, addresses);
            if (!password.isBlank()) sentinel.setPassword(RedisPassword.of(password));
            if (!sentinelPassword.isBlank()) {
                sentinel.setSentinelPassword(RedisPassword.of(sentinelPassword));
            }
            return new LettuceConnectionFactory(sentinel, client);
        }

        @Bean
        StringRedisTemplate rankingRedis(@Qualifier("rankingConnectionFactory") LettuceConnectionFactory factory) {
            return new StringRedisTemplate(factory);
        }

    }
}
