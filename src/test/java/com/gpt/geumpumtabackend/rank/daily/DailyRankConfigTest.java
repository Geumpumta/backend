package com.gpt.geumpumtabackend.rank.daily;

import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.springframework.data.redis.connection.RedisNode;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatIllegalArgumentException;

class DailyRankConfigTest {
    private final DailyRankConfig.Projection config = new DailyRankConfig.Projection();

    @Test
    @DisplayName("Sentinel 설정이 없으면 랭킹 전용 단일 Redis에 연결한다")
    void standaloneByDefault() {
        var factory = config.rankingConnectionFactory("localhost", 6381, "", "", "", "");

        assertThat(factory.isRedisSentinelAware()).isFalse();
        assertThat(factory.getStandaloneConfiguration().getHostName()).isEqualTo("localhost");
        assertThat(factory.getStandaloneConfiguration().getPort()).isEqualTo(6381);
    }

    @Test
    @DisplayName("그룹과 주소가 있으면 Sentinel을 사용하고 중복 주소를 제거한다")
    void sentinelWithDistinctNodes() {
        var factory = config.rankingConnectionFactory("localhost", 6381, "", "ranking",
                "one:26379, two:26379,one:26379", "");
        var sentinel = factory.getSentinelConfiguration();

        assertThat(factory.isRedisSentinelAware()).isTrue();
        assertThat(sentinel.getMaster().getName()).isEqualTo("ranking");
        assertThat(sentinel.getSentinels()).extracting(RedisNode::getHost)
                .containsExactlyInAnyOrder("one", "two");
    }

    @Test
    @DisplayName("그룹이나 유효한 주소가 빠진 경우 단일 Redis로 잘못 연결하지 않는다")
    void rejectIncompleteSettings() {
        assertThatIllegalArgumentException().isThrownBy(() ->
                config.rankingConnectionFactory("localhost", 6381, "", "ranking", "", ""));
        assertThatIllegalArgumentException().isThrownBy(() ->
                config.rankingConnectionFactory("localhost", 6381, "", "", "one:26379", ""));
        assertThatIllegalArgumentException().isThrownBy(() ->
                config.rankingConnectionFactory("localhost", 6381, "", "ranking", " , ", ""));
    }
}
