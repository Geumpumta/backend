CREATE TABLE IF NOT EXISTS ranking_change_clock (
    scope_id VARCHAR(32) PRIMARY KEY, last_sequence BIGINT NOT NULL
) ENGINE=InnoDB;
INSERT IGNORE INTO ranking_change_clock VALUES ('kumoh', 0);
CREATE TABLE IF NOT EXISTS ranking_user_state (
    user_id BIGINT PRIMARY KEY, state_version BIGINT NOT NULL, eligible BOOLEAN NOT NULL,
    active_start DATETIME(6), nickname VARCHAR(255), picture TEXT, department VARCHAR(100)
) ENGINE=InnoDB;
CREATE TABLE IF NOT EXISTS ranking_day_total (
    rank_date DATE NOT NULL, user_id BIGINT NOT NULL, completed_millis BIGINT NOT NULL,
    PRIMARY KEY (rank_date, user_id)
) ENGINE=InnoDB;
CREATE TABLE IF NOT EXISTS ranking_outbox (
    change_sequence BIGINT PRIMARY KEY, user_id BIGINT NOT NULL, state_version BIGINT NOT NULL,
    payload JSON NOT NULL, recorded_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    KEY ranking_outbox_age (recorded_at)
) ENGINE=InnoDB;
CREATE TABLE IF NOT EXISTS ranking_consumer_checkpoint (
    rank_date DATE PRIMARY KEY, generation VARCHAR(36) NOT NULL, applied_sequence BIGINT NOT NULL
) ENGINE=InnoDB;
