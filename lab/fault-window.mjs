import assert from 'node:assert/strict';

const snapshotSource = { type: 'datasource', uid: 'grafana' };
const nodes = ['redis-a', 'redis-b', 'redis-c'];
const colors = ['#F59D66', '#64C9AE', '#82AFF5'];
const clock = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Seoul', hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit',
    fractionalSecondDigits: 3
});

function frame(name, points, color) {
    return {
        schema: { fields: [
            { name: 'Time', type: 'time', typeInfo: { frame: 'time.Time' } },
            { name, type: 'number', typeInfo: { frame: 'float64' },
                config: { displayName: name, color: { mode: 'fixed', fixedColor: color } } }
        ] },
        data: { values: [points.map(p => p[0]), points.map(p => p[1])] }
    };
}

export function faultWindowDashboard(run, template) {
    const { t0, recovered, series, scrapeIntervalMs } = run;
    const inWindow = time => time >= t0 && time <= recovered;
    const named = name => series.filter(row => row.metric.__name__ === name);
    const points = row => row.values.map(([s, value]) => [Math.round(s * 1000), Number(value)]);
    const observed = row => points(row).filter(([time]) => inWindow(time));
    function withGaps(rows) {
        return rows.flatMap((p, i) => i && p[0] - rows[i-1][0] > 1.5 * scrapeIntervalMs
            ? [[rows[i-1][0] + scrapeIntervalMs, null], p] : [p]);
    }
    function app(name) {
        const rows = named(name);
        assert.equal(rows.length, 1, name);
        return withGaps(observed(rows[0]));
    }
    function sum(name, scale) {
        const rows = named(name);
        assert.ok(rows.length, name);
        const buckets = new Map();
        for (const row of rows) {
            for (const [time, value] of observed(row)) {
                const item = buckets.get(time) ?? { count: 0, value: 0 };
                item.count++;
                item.value += value * scale;
                buckets.set(time, item);
            }
        }
        return withGaps([...buckets].sort(([a], [b]) => a-b)
            .map(([time, item]) => [time, item.count === rows.length ? item.value : null]));
    }
    const panels = [];
    function graph(title, x, y, w, unit, lines, { step = false, min = 0, max, decimals, description, overrides = [] } = {}) {
        for (const line of lines) {
            assert.ok(line.data.values[1].filter(Number.isFinite).length >= 2, 'Insufficient samples: ' + title);
        }
        panels.push({
            id: panels.length + 1, type: 'timeseries', title, description,
            datasource: snapshotSource, gridPos: { x, y, w, h: 6 },
            targets: lines.map((line, i) => {
                const refId = String.fromCharCode(65 + i);
                line.schema.refId = refId;
                return { refId, datasource: snapshotSource, queryType: 'snapshot', snapshot: [line] };
            }),
            fieldConfig: { defaults: { unit, min, max, decimals, custom: { drawStyle: 'line',
                lineInterpolation: step ? 'stepAfter' : 'linear', lineWidth: 3, showPoints: 'never',
                fillOpacity: 0, spanNulls: false, axisBorderShow: true } }, overrides },
            options: { legend: { displayMode: 'list', placement: 'bottom', showLegend: true }, tooltip: { mode: 'multi' } }
        });
    }
    const duration = ((recovered-t0)/1000).toFixed(3);
    panels.push({ id: 1, type: 'text', title: '장애 관측 구간 · 한국 시각', gridPos: { x: 0, y: 0, w: 24, h: 3 },
        options: { mode: 'markdown', content: '**' + new Intl.DateTimeFormat('sv-SE', { timeZone:'Asia/Seoul' }).format(t0)
            + '　' + clock.format(t0) + ' → ' + clock.format(recovered) + ' KST　｜　' + duration
            + '초**　　기존 Primary 중단 명령 → 앱의 첫 Redis 조회 복귀 로그' } });
    const nodeLines = nodes.map((node, i) => {
        const select = name => named(name).find(row => row.metric.node === node);
        const redis = new Map(points(select('redis_up')));
        // A reachable exporter can report a failed Redis. An unreachable exporter has unknown Redis state.
        const readings = points(select('up')).map(([time, up]) => [time, up === 1 ? redis.get(time) ?? null : null]);
        const rows = readings.filter(([time]) => inWindow(time));
        const previous = readings.findLast(([time]) => time < t0);
        if (previous && t0 - previous[0] <= 1.5 * scrapeIntervalMs) rows.unshift([t0, previous[1]]);
        return frame('Redis ' + node.at(-1).toUpperCase(), withGaps(rows), colors[i]);
    });
    // Keep coincident binary states visible without changing the values or timestamps.
    graph('Redis 노드 응답 비교 · 1 = 응답 / 0 = 실패', 0, 3, 12, 'short', nodeLines, {
        step: true, max: 1, decimals: 0,
        description: '왼쪽 경계는 직전 수집 상태. exporter 수집 실패·누락은 공백. A는 굵은 실선, B는 실선, C는 파선.',
        overrides: [
            { matcher: { id: 'byName', options: 'Redis A' }, properties: [{ id: 'custom.lineWidth', value: 8 }] },
            { matcher: { id: 'byName', options: 'Redis B' }, properties: [{ id: 'custom.lineWidth', value: 4 }] },
            { matcher: { id: 'byName', options: 'Redis C' }, properties: [
                { id: 'custom.lineWidth', value: 2 }, { id: 'custom.lineStyle', value: { fill: 'dash', dash: [8, 6] } }
            ] }
        ]
    });
    const index = node => nodes.indexOf(node) + 1;
    const states = [[t0, index(run.original)]];
    for (const event of run.sentinel1.filter(e => e.event === 'switch-master')) {
        const time = Date.parse(event.utc);
        if (inWindow(time)) states.push([time, index(event.to)]);
    }
    states.push([recovered, states.at(-1)[1]]);
    graph('Sentinel 1이 지정한 Primary', 12, 3, 12, 'short',
        [frame('1 = A　　 2 = B　　 3 = C', states, '#F1C85C')], { step: true, min: 1, max: 3, decimals: 0 });
    const http = run.samples.filter(s => inWindow(s.sent) && inWindow(s.ack)).sort((a,b) => a.ack-b.ack);
    graph('일간 랭킹 · 요청별 왕복 시간', 0, 9, 12, 'ms', [200,503].map((status,i) =>
        frame('HTTP ' + status, http.filter(s => s.status === status).map(s => [s.ack, s.ms]), [colors[1],colors[0]][i])));
    graph('앱 프로세스 · CPU 사용률', 12, 9, 12, 'percentunit', [frame('CPU', app('process_cpu_usage'), colors[2])]);
    graph('Tomcat · 업무 포트 스레드', 0, 15, 12, 'short',
        [frame('사용 중', app('tomcat_threads_busy_threads'), colors[2])], { step: true, decimals: 0 });
    graph('MySQL · 앱 연결 풀', 12, 15, 12, 'short', [
        frame('사용 중', app('hikaricp_connections_active'), colors[1]),
        frame('대기 중', app('hikaricp_connections_pending'), colors[0])], {
        step: true, decimals: 0, max: Math.max(...app('hikaricp_connections_max').map(p => p[1])),
        overrides: [{ matcher: { id: 'byName', options: '대기 중' },
            properties: [{ id: 'custom.lineStyle', value: { fill: 'dash', dash: [8, 6] } }] }]
    });
    graph('JVM · 힙 사용량', 0, 21, 12, 'bytes', [frame('사용 힙', sum('jvm_memory_used_bytes', 1), colors[2])]);
    graph('JVM · GC 일시정지 누적 시간', 12, 21, 12, 'ms',
        [frame('앱 시작 이후 누적', sum('jvm_gc_pause_seconds_sum', 1000), colors[0])], { step: true });
    return { ...template, title: 'Redis 장애와 랭킹 조회 복귀', timezone: 'Asia/Seoul', refresh: '',
        annotations: { list: [] }, time: { from: new Date(t0).toISOString(), to: new Date(recovered).toISOString() }, panels };
}
