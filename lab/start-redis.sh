#!/bin/sh
set -eu
umask 077
case "$1" in
  redis)
    conf=/data/redis.conf
    if [ ! -f "$conf" ]; then
      cat > "$conf" <<EOF
bind 0.0.0.0
port 6379
protected-mode yes
dir /data
appendonly yes
requirepass $LAB_PASS
masterauth $LAB_PASS
EOF
      if [ -n "${INITIAL_PRIMARY:-}" ]; then
        printf 'replicaof %s 6379\n' "$INITIAL_PRIMARY" >> "$conf"
      fi
    fi
    exec redis-server "$conf"
    ;;
  sentinel)
    conf=/data/sentinel.conf
    if [ ! -f "$conf" ]; then
      down_after=${RANK_LAB_DOWN_AFTER_MS:-3000}
      case "$down_after" in ''|*[!0-9]*) echo 'Invalid Sentinel down-after in milliseconds' >&2; exit 2;; esac
      [ "$down_after" -gt 0 ] || exit 2
      cat > "$conf" <<EOF
bind 0.0.0.0
port 26379
protected-mode yes
dir /data
requirepass $LAB_PASS
sentinel monitor ranking ${MONITOR_PRIMARY:-10.253.249.11} 6379 2
sentinel auth-pass ranking $LAB_PASS
sentinel down-after-milliseconds ranking $down_after
sentinel failover-timeout ranking 60000
sentinel parallel-syncs ranking 1
EOF
    fi
    exec redis-server "$conf" --sentinel
    ;;
  *) exit 2 ;;
esac
