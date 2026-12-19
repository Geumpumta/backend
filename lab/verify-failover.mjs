// Run after bootJar and testClasses. Requires Node 20+ and Docker Compose.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import http from 'node:http';
import { randomBytes, randomInt } from 'node:crypto';
import { access, copyFile, cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { faultWindowDashboard } from './fault-window.mjs';

const exec = promisify(execFile);
const watch = process.argv.includes('--watch');
const measure = process.argv.includes('--measure');
const incident = process.argv.find(arg => arg.startsWith('--incident='))?.split('=')[1];
const arm = process.argv.find(arg => arg.startsWith('--session-arm='))?.split('=')[1];
if (arm && (!['1','25'].includes(arm) || incident || watch || measure)) throw Error('Use --session-arm=1 or --session-arm=25 alone');
const root = fileURLToPath(new URL('../', import.meta.url));
const tmp = await mkdtemp(path.join(tmpdir(), 'rank-ha-'));
const project = 'rank-verify-' + randomBytes(5).toString('hex');
const prefix = '10.247.' + randomInt(1, 255);
const password = randomBytes(24).toString('hex');
const env = { ...process.env, RANK_LAB_PASSWORD: password, RANK_LAB_NET_PREFIX: prefix,
    RANK_LAB_API_PORT: '0', RANK_LAB_PROM_PORT: '0', RANK_LAB_GRAFANA_PORT: '0' };
const primaryExit = incident === 'primary-exit';
const fixtureName = arm || primaryExit ? 'lab.rank.SessionTimingFixture' : 'com.gpt.geumpumtabackend.integration.rank.RankHaFixture';
const fixtureClass = fixtureName.replaceAll('.', '/') + '.class';
const nodes = ['redis-a', 'redis-b', 'redis-c'];
const dayInSeoul = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Seoul' }).format(Date.now());
let urls, token, date, key;
let created = false;

async function compose(...args) {
    const options = ['--env-file', path.join(tmp, 'empty.vars'), '-p', project,
        '-f', path.join(root, 'compose.rank-ha.yml'), '-f', path.join(tmp, 'test.json')];
    const { stdout } = await exec('docker', ['compose', ...options, ...args],
        { cwd: root, env, windowsHide: true, timeout: 180000, maxBuffer: 8 * 1024 * 1024 });
    return stdout.trim();
}
const redis = (node, ...args) => compose('exec', '-T', node, 'redis-cli', '-e', '--raw', ...args);
const sql = query => compose('exec', '-T', 'db', 'sh', '-c',
    'MYSQL_PWD="$MYSQL_PASSWORD" exec mysql -N -B -u ranklab ranklab -e "$1"', 'sql', query);
const field = (node, name) => redis(node, 'HGET', key, name);
async function integer(promise) {
    const value = await promise;
    assert.match(value, /^\d+$/);
    return Number(value);
}
const cursor = node => integer(field(node, 'seq'));
const clock = () => integer(sql("SELECT last_sequence FROM ranking_change_clock WHERE scope_id='kumoh'"));
const checkpoint = () => integer(sql("SELECT applied_sequence FROM ranking_consumer_checkpoint WHERE rank_date='" + date + "'"));
const completed = id => integer(sql("SELECT completed_millis FROM ranking_day_total WHERE user_id=" + id + " AND rank_date='" + date + "'"));

async function until(label, fn, seconds = 60) {
    const end = Date.now() + seconds * 1000;
    let lastError;
    do {
        try { const result = await fn(); if (result) return result; }
        catch (err) { lastError = err; }
        await sleep(300);
    } while (Date.now() < end);
    throw new Error('Timed out: ' + label, { cause: lastError });
}
async function primary() {
    const [ip, port] = (await redis('sentinel-1', '-p', '26379', 'SENTINEL', 'get-master-addr-by-name', 'ranking')).split(/\r?\n/);
    const node = nodes.find((_, i) => ip === prefix + '.' + (11 + i));
    assert.ok(node && port === '6379', 'Sentinel returned an unexpected endpoint');
    return node;
}
async function healthyTopology() {
    return until('two online replicas and Sentinel quorum', async () => {
        const leader = await primary();
        const info = await redis(leader, 'INFO', 'replication');
        if (!/^role:master\s*$/m.test(info) || !/^connected_slaves:2\s*$/m.test(info)) return false;
        for (const replica of nodes.filter(n => n !== leader)) {
            if (!/^master_link_status:up\s*$/m.test(await redis(replica, 'INFO', 'replication'))) return false;
        }
        const quorum = await redis('sentinel-1', '-p', '26379', 'SENTINEL', 'ckquorum', 'ranking');
        return quorum.startsWith('OK') && leader;
    });
}
async function endpoint(service, port) {
    return 'http://' + (await compose('port', service, String(port)));
}
// Use the loopback endpoints published by this disposable project.
function request(url, options = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request(url, { method: options.method, headers: options.headers, signal: AbortSignal.timeout(7000) }, res => {
            const parts = [];
            res.on('data', chunk => parts.push(chunk));
            res.on('error', reject);
            res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(parts).toString('utf8') }));
        });
        req.on('error', reject);
        req.end(options.body);
    });
}
async function json(url, opts = {}) {
    const r = await request(url, opts);
    if (r.status < 200 || r.status >= 300) throw new Error(new URL(url).pathname + ' HTTP ' + r.status);
    return JSON.parse(r.body);
}
const auth = () => ({ Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' });
const post = (route, body) => json(urls.app + '/api/v1/study/' + route,
    { method: 'POST', headers: auth(), body: JSON.stringify(body) });
async function start() {
    const r = await post('start', { gatewayIp: '172.30.64.1', clientIp: '172.30.64.100' });
    assert.ok(Number.isSafeInteger(r.data.studySessionId) && r.data.studySessionId > 0);
    return r.data.studySessionId;
}
async function counts() {
    const r = await request(urls.manage + '/actuator/prometheus');
    assert.equal(r.status, 200);
    const result = { redis: 0, mysql: 0, none: 0 };
    for (const line of r.body.split('\n')) {
        const m = /^ranking_read_total\{([^}]+)\}\s+(\S+)/.exec(line);
        if (m && m[1].includes('period="daily"')) result[/path="([^"]+)"/.exec(m[1])[1]] = Number(m[2]);
    }
    return result;
}
// The test account is the only ranking reader in the isolated project.
async function read() {
    const before = await counts();
    const t = new Date().toISOString();
    const r = await request(urls.app + '/api/v1/rank/personal/daily', { headers: auth() });
    const body = JSON.parse(r.body);
    const ack = new Date().toISOString();
    const after = await counts();
    const changed = Object.keys(after).filter(k => after[k] === before[k] + 1);
    assert.equal(changed.length, 1, 'each HTTP request increments exactly one read counter');
    if (r.status === 503) { assert.equal(changed[0], 'none'); assert.equal(body.code, 'RK001'); }
    else { assert.equal(r.status, 200); assert.ok(['mysql','redis'].includes(changed[0])); }
    return { sent: t, ack, path: changed[0], status: r.status, millis: body.data?.myRanking?.totalMillis };
}
async function prom(query) {
    const r = await json(urls.prom + '/api/v1/query?query=' + encodeURIComponent(query));
    assert.equal(r.status, 'success');
    return r.data.result;
}
async function alertFiring(node) {
    const { data } = await json(urls.prom + '/api/v1/alerts');
    return data.alerts.some(a => a.labels.alertname === 'RankingRedisNodeDown' && a.labels.node === node && a.state === 'firing');
}

async function measurementSeries(from, end) {
    // A range vector keeps the original scrape timestamps, including each exporter's own phase.
    const seconds = Math.ceil((end - from) / 1000) + 2;
    const selectors = [
        '{job="rank-redis",__name__=~"redis_up|up|redis_instance_info|redis_connected_slaves"}',
        '{job="rank-app",__name__=~"process_cpu_usage|hikaricp_connections_(active|pending|max|timeout_total)|jvm_gc_pause_seconds_(sum|count)"}',
        '{job="rank-app",name=~".*8080.*",__name__=~"tomcat_threads_(busy|config_max)_threads"}',
        'jvm_memory_used_bytes{job="rank-app",area="heap"}'
    ];
    const matrices = await Promise.all(selectors.map(async selector => {
        const params = new URLSearchParams({ time: String(end / 1000), query: selector + '[' + seconds + 's]' });
        const response = await json(urls.prom + '/api/v1/query?' + params);
        assert.equal(response.data.resultType, 'matrix');
        return response.data.result;
    }));
    return matrices.flat();
}

async function sentinelEvents(t0, sentinel = 'sentinel-1') {
    const log = await compose('logs','--no-color','--timestamps','--since',new Date(t0).toISOString(),sentinel);
    const events = [];
    const nodeAt = ip => nodes.find((_, i) => ip === prefix + '.' + (11 + i));
    for (const line of log.split('\n')) {
        const match = /\+(sdown|odown) master ranking\s+(\S+)|\+switch-master ranking\s+(\S+) 6379 (\S+) 6379/.exec(line);
        if (!match) continue;
        const utc = line.match(/\d{4}-\d\d-\d\dT[\d:.]+Z/)[0];
        events.push(match[1] ? { utc, event: match[1], node: nodeAt(match[2]) }
            : { utc, event: 'switch-master', from: nodeAt(match[3]), to: nodeAt(match[4]) });
    }
    return events;
}
async function dashboard() {
    const hdr = { Authorization: 'Basic ' + Buffer.from('admin:' + password).toString('base64') };
    const d = await json(urls.grafana + '/api/dashboards/uid/ranking-failover', { headers: hdr });
    assert.ok(d.dashboard.panels.some(panel => panel.title === '현재 Primary (1 = Primary)'));
    const r = await json(urls.grafana + '/api/datasources/proxy/uid/rank-prom/api/v1/query?query=redis_up', { headers: hdr });
    assert.equal(r.data.result.filter(v => v.metric.job === 'rank-redis' && v.value[1] === '1').length, 3);
    return d.dashboard.uid;
}
async function setup() {
    const mount = (source, target) => ({ type: 'bind', source, target, read_only: true });
    const cls = path.join(tmp, 'classes', fixtureClass);
    await mkdir(path.dirname(cls), { recursive: true });
    await access(path.join(root, 'build/libs/Geumpumta-Backend-0.0.1-SNAPSHOT.jar'));
    if (arm || primaryExit) await cp(path.join(root, 'build/classes/java/test/lab/rank'), path.dirname(cls), {recursive:true});
    else await copyFile(path.join(root, 'build/classes/java/test', fixtureClass), cls);
    await writeFile(path.join(tmp, 'empty.vars'), '');
    const override = { services: { app: {
        command: ['java', '-Dloader.path=/fixture/', '-Dloader.main=' + fixtureName, '-cp', '/app/backend.jar',
            'org.springframework.boot.loader.launch.PropertiesLauncher'],
        tmpfs: ['/run/rank-test:mode=0700'],
        volumes: [mount(path.join(tmp,'classes'), '/fixture'),
            mount(path.join(root,'src/test/resources/application-test.yml'), '/rank-test-config/application-test.yml')],
        ports: ['127.0.0.1::9091'],
        environment: { SPRING_PROFILES_ACTIVE: 'test,rank-ha', SPRING_CONFIG_ADDITIONAL_LOCATION: 'file:/rank-test-config/',
            SPRING_JPA_HIBERNATE_DDL_AUTO: 'update', SPRING_JPA_SHOW_SQL: 'false',
            JAVA_TOOL_OPTIONS: '-XX:ActiveProcessorCount=2 -Xmx512m' }
    } } };
    if (primaryExit) {
        // Spring checks the Lua resource's modification time on reads. Use the packaged
        // bytecode and resources on the Linux filesystem for both the app and the fixture.
        override.services.app.command=['sh','-ec',
            'java -Djarmode=tools -jar /app/backend.jar extract --launcher --destination /tmp/rank-deploy && cp -R /fixture /tmp/rank-fixture && exec java -cp "/tmp/rank-fixture:/tmp/rank-deploy/BOOT-INF/classes:/tmp/rank-deploy/BOOT-INF/lib/*" lab.rank.SessionTimingFixture'];
        override.services.app.environment.LOGGING_LEVEL_ORG_HIBERNATE_SQL='WARN';
    }
    if (incident) {
        const { configure } = await import('./incident/configure.mjs');
        await configure({ override, root, tmp, mount, prefix });
    }
    if (arm) {
        // The sampler runs on the disposable DB's local socket. Keep its password inside the container.
        override.services.db = {environment:{MYSQL_RANDOM_ROOT_PASSWORD:'', MYSQL_ROOT_PASSWORD:'${RANK_LAB_PASSWORD}'}};
    }
    if (measure || incident || arm) {
        override.services.app.environment.SERVER_TOMCAT_MBEANREGISTRY_ENABLED = 'true';
    }
    if (watch || measure || incident) {
        // Only this disposable project's loopback dashboard allows read-only viewing.
        override.services.grafana = { environment: {
            GF_AUTH_ANONYMOUS_ENABLED: 'true', GF_AUTH_ANONYMOUS_ORG_ROLE: 'Viewer'
        } };
    }
    await writeFile(path.join(tmp, 'test.json'), JSON.stringify(override));
    created = true;
    console.log('Starting disposable project', project);
    await compose('up', '-d');
    urls = { app: await endpoint('app',8080), manage: await endpoint('app',9091),
        prom: await endpoint('prometheus',9090), grafana: await endpoint('grafana',3000) };
    console.log('Waiting for Spring Boot in the isolated network');
    await until('Spring management HTTP listener', async () => {
        const r = await request(urls.manage + '/actuator/prometheus');
        return r.status === 200;
    }, 300);
    token = await until('authenticated test account', () => compose('exec','-T','app','cat','/run/rank-test/access'), 120);
    await healthyTopology();
    await until('Grafana dashboard and three Redis targets', dashboard);
    console.log('Authenticated app, Sentinel quorum, replicas and Grafana ready');
    date = dayInSeoul();
    key = 'rank:kumoh:daily:' + date + ':published';
}

async function continuity() {
    const original = await healthyTopology();
    const session = await start();
    await until('initial Redis read', async () => (await read()).path === 'redis');
    if (watch) {
        console.log('정상 조회를 20초간 표시합니다. 중단할 현재 Primary:', original);
        await sampleTraffic(20);
    }
    const user = await integer(sql('SELECT user_id FROM study_session WHERE id=' + session));
    const t0 = new Date().toISOString();
    if (watch) console.log(t0, original, '중단');
    await compose('stop', '-t', '0', original);
    try {
        await post('end', { studySessionId: session });
        const endAck = new Date().toISOString();
        const score = await completed(user);
        assert.ok(score > 0);
        const samples = [];
        let fired = false;
        let alertObservedAt;
        const end = Date.now() + 90000;
        do {
            const sample = await read();
            if (sample.status === 200) assert.equal(sample.millis, score, 'a completed score must stay fixed');
            samples.push(sample);
            if (!fired && await alertFiring(original)) {
                fired = true;
                alertObservedAt = new Date().toISOString();
                if (watch) console.log(alertObservedAt, original, 'Prometheus 경보 발생');
            }
            if (fired && samples.some(s => s.path === 'mysql') && samples.some(s => s.path === 'none')
                    && sample.path === 'redis') break;
            await sleep(240);
        } while (Date.now() < end);
        const promoted = await primary();
        assert.notEqual(promoted, original);
        assert.equal((await redis(promoted, 'ROLE')).split(/\r?\n/)[0], 'master');
        if (!fired) {
            const down = await prom('redis_up{job="rank-redis"}');
            const up = await prom('up{job="rank-redis"}');
            const labels = rows => rows.map(v => [v.metric.node, v.value[1]]);
            throw new Error('Missing node-down alert for ' + original + ': redis_up=' + JSON.stringify(labels(down)) + ' up=' + JSON.stringify(labels(up)));
        }
        const paths = Object.fromEntries(['mysql','none','redis'].map(p => [p, samples.filter(s => s.path === p).length]));
        assert.ok(paths.mysql > 0 && paths.none > 0 && paths.redis > 0, JSON.stringify(paths));
        const firstFallback = samples.findIndex(s => s.path === 'mysql');
        const recovered = samples.slice(firstFallback + 1).find(s => s.path === 'redis');
        assert.ok(recovered, 'confirmed Redis response after MySQL fallback');
        const logs = await compose('logs','--no-color','--timestamps','--since',t0,'sentinel-1','sentinel-2','sentinel-3');
        const events = {};
        for (const event of ['+sdown','+odown','+switch-master']) {
            const lines = logs.split('\n').filter(l => l.includes(event + ' master ranking') || l.includes(event + ' ranking'));
            const times = lines.map(l => l.match(/\d{4}-\d\d-\d\dT[\d:.]+Z/)?.[0]).filter(Boolean).sort();
            assert.ok(times.length, event);
            events[event] = times[0];
        }
        return { original, promoted, t0, endAck, events, firstRedisAck: recovered.ack, score, paths, alertObservedAt, firstMysqlAck: samples[firstFallback].ack,
            switchMs: Date.parse(events['+switch-master']) - Date.parse(t0),
            observedRecoveryMs: Date.parse(recovered.ack) - Date.parse(t0), alertFired: fired };
    } finally {
        await compose('start', original);
    }
}
async function missedWrite(previouslyStopped) {
    const original = await healthyTopology();
    await until('node alert resolved', async () => !(await alertFiring(previouslyStopped)) && await dashboard());
    const followers = nodes.filter(n => n !== original);
    const session = await start();
    const user = await integer(sql('SELECT user_id FROM study_session WHERE id=' + session));
    const r = await clock();
    await until('replicas at R', async () => (await Promise.all(nodes.map(cursor))).every(s => s === r));
    const generation = await field(original,'generation');
    assert.ok(generation);
    // Stop the replication readers before closing their sockets so W cannot be buffered for delivery.
    await compose('pause', ...followers);
    try {
        await redis(original,'CLIENT','KILL','TYPE','replica');
        assert.match(await redis(original,'INFO','replication'), /^connected_slaves:0\s*$/m);
        await post('end', { studySessionId: session });
        const w = await clock();
        assert.equal(w, r + 1);
        assert.equal(await integer(sql('SELECT user_id FROM ranking_outbox WHERE change_sequence=' + w)), user);
        await until('original primary applied W', async () => await cursor(original) === w, 10);
        // Freeze the in-process worker to observe the elected replica before it catches up.
        await compose('pause','app');
        await compose('stop','-t','0',original);
        await compose('unpause', ...followers);
        const promoted = await until('new primary elected', async () => {
            const next = await primary();
            return next !== original && (await redis(next,'ROLE')).split(/\r?\n/)[0] === 'master' && next;
        }, 90);
        const before = await cursor(promoted);
        assert.equal(before, r, 'new primary is missing the acknowledged Redis write');
        await compose('unpause','app');
        await until('checkpoint and promoted Redis at W', async () => await cursor(promoted) === w && await checkpoint() === w);
        const score = await completed(user);
        const first = await until('approved Redis read', async () => {
            const result = await read();
            return result.path === 'redis' && result;
        });
        assert.equal(first.millis, score);
        await sleep(1500);
        const second = await read();
        assert.equal(second.path, 'redis');
        assert.equal(second.millis, score);
        const finalGen = await field(promoted,'generation');
        assert.equal(finalGen, generation, 'the existing generation was repaired by replay');
        const member = String(user).padStart(19, '0');
        const prefix = key + ':' + finalGen;
        assert.equal(await redis(promoted,'ZSCORE',prefix + ':active',member), '');
        assert.equal(await integer(redis(promoted,'ZSCORE',prefix + ':idle',member)), score);
        assert.equal(dayInSeoul(), date, 'rerun outside the midnight transition');
        return { original, promoted, r, w, before, after: await cursor(promoted), checkpoint: await checkpoint(),
            generation, finalGen, mysqlMillis: score, firstRedisMillis: first.millis, secondRedisMillis: second.millis };
    } finally {
        // Run every recovery step even if an earlier one fails; the enclosing finally also removes this project.
        await Promise.allSettled([compose('unpause','app'), ...followers.map(n => compose('unpause',n))]);
        await compose('start', original);
    }
}
async function sampleTraffic(seconds) {
    const end = Date.now() + seconds * 1000;
    while (Date.now() < end) {
        await read();
        await sleep(450);
    }
}

async function watchFailover() {
    const board = urls.grafana + '/d/ranking-failover/ranking';
    await json(urls.grafana + '/api/dashboards/uid/ranking-failover');
    console.log('Grafana:', board + '?from=now-2m&to=now&refresh=5s');
    console.log('Prometheus:', urls.prom + '/alerts');
    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    try {
        do {
            date = dayInSeoul();
            key = 'rank:kumoh:daily:' + date + ':published';
            const a = await continuity();
            console.log(a.firstRedisAck, a.original, '→', a.promoted, '승격. Redis 조회 복귀', a.observedRecoveryMs, 'ms');
            await healthyTopology();
            await until('cleared node alert', async () => !(await alertFiring(a.original)) && await dashboard());
            await sampleTraffic(10);
            const from = Date.parse(a.t0) - 22000;
            console.log('이번 장애 구간 다시 보기:', board + '?from=' + from + '&to=' + Date.now());
            console.log('조회 건수:', a.paths, '/ 종료 점수:', a.score, 'ms');
        } while ((await terminal.question('Enter = 다시 실험, q + Enter = 종료 및 정리 > ')).trim().toLowerCase() !== 'q');
    } finally {
        terminal.close();
    }
}

// One independent client clock schedules ranking requests across all three phases.
async function measureServer() {
    await until('Tomcat application connector metrics', async () =>
        (await prom('tomcat_threads_config_max_threads{job="rank-app",name=~".*8080.*"}')).length === 1);
    await until('server dashboard', () => json(urls.grafana + '/api/dashboards/uid/ranking-server-metrics'));
    const original = await healthyTopology();
    let session = await start();
    await until('initial Redis read', async () => (await read()).path === 'redis');
    const user = await integer(sql('SELECT user_id FROM study_session WHERE id=' + session));
    const samples = [];
    const endings = [];
    const pending = new Set();
    const rankUrl = urls.app + '/api/v1/rank/personal/daily';
    async function sample() {
        const sent = Date.now();
        const begin = performance.now();
        try {
            const r = await request(rankUrl, { headers: auth() });
            const body = JSON.parse(r.body);
            samples.push({ sent, ack: Date.now(), ms: +(performance.now() - begin).toFixed(2),
                status: r.status, score: body.data?.myRanking?.totalMillis, code: body.code });
        } catch {
            samples.push({ sent, ack: Date.now(), ms: +(performance.now() - begin).toFixed(2), status: 0 });
        }
    }
    async function endStudy(phase) {
        const sent = Date.now();
        await post('end', { studySessionId: session });
        endings.push({ phase, sent, ack: Date.now() });
    }
    const timer = setInterval(() => {
        const work = sample();
        pending.add(work);
        work.finally(() => pending.delete(work));
    }, 250);
    let from, t0, promoted, alertAt, end, score;
    try {
        // Allow process startup and first-use instrumentation to settle.
        await sleep(15000);
        from = Date.now();
        await sleep(12000);
        await endStudy('before');
        session = await start();
        await sleep(12000);
        t0 = Date.now();
        try {
            await compose('stop','-t','0',original);
            await endStudy('during');
            score = await completed(user);
            alertAt = await until('Prometheus node alert', async () => await alertFiring(original) && Date.now());
            promoted = await until('new primary', async () => {
                const node = await primary();
                return node !== original && (await redis(node,'ROLE')).startsWith('master') && node;
            });
            const redisCount = (await counts()).redis;
            await until('Redis reads on the promoted server', async () => (await counts()).redis > redisCount);
        } finally {
            await compose('start', original);
        }
        assert.equal(await healthyTopology(), promoted);
        await until('node rejoined and alert cleared', async () => !(await alertFiring(original)) && await dashboard());
        session = await start();
        await sleep(10000);
        await endStudy('after');
        await sleep(14000);
        end = Date.now();
    } finally {
        clearInterval(timer);
        await Promise.all(pending);
    }
    const routes = await compose('logs','--no-color','--timestamps','--since',new Date(from).toISOString(),'app');
    const observations = routes.split('\n').flatMap(line => {
        const time = line.match(/\d{4}-\d\d-\d\dT[\d:.]+Z/);
        const route = line.match(/daily-rank path=(mysql|none|redis) result=/);
        return time && route ? [{ at: Date.parse(time[0]), path: route[1] }] : [];
    });
    const fallback = observations.find(row => row.at >= t0 && row.path === 'mysql');
    const recovered = observations.find(row => row.at > fallback?.at && row.path === 'redis');
    assert.ok(fallback && recovered && endings.length === 3);
    const faultSamples = samples.filter(row => row.sent >= endings[1].ack && row.sent < recovered.at && row.status === 200);
    assert.ok(faultSamples.length > 0 && faultSamples.every(row => row.score === score), 'fallback score matches MySQL');
    assert.ok(samples.some(row => row.status === 503 && row.code === 'RK001'));
    const finalScore = await completed(user);
    const stable = samples.filter(row => row.sent > endings[2].ack + 1000 && row.sent <= end);
    assert.ok(stable.length && stable.every(row => row.status === 200 && row.score === finalScore));
    const [events, series] = await Promise.all([sentinelEvents(t0), measurementSeries(from, end)]);
    const change = events.find(e => e.event === 'switch-master');
    assert.ok(change && change.from === original && change.to === promoted);
    assert.ok(events.some(e => e.event === 'sdown') && events.some(e => e.event === 'odown'));
    assert.ok(samples.some(row => row.sent >= recovered.at && row.sent < endings[2].sent && row.score === score));
    const output = path.join(tmp, 'measurement.json');
    const result = { project, original, promoted, from, t0, targetIntervalMs: 250, scrapeIntervalMs: 2000,
        fallback: fallback.at, recovered: recovered.at, alertAt, end, score, finalScore, endings,
        sentinel1: events, series, finalReplicaCount: 2,
        samples: samples.filter(row => row.sent >= from && row.sent <= end).sort((a,b) => a.sent-b.sent), observations };
    await writeFile(output, JSON.stringify(result));
    const { dashboard: template } = await json(urls.grafana + '/api/dashboards/uid/ranking-server-metrics');
    const snapshot = { dashboard: faultWindowDashboard(result, template), external: false };
    const payload = path.join(tmp, 'snapshot.json');
    await writeFile(payload, JSON.stringify(snapshot));
    const adminHeaders = { 'Content-Type': 'application/json', Authorization: 'Basic ' + Buffer.from('admin:' + password).toString('base64') };
    const saved = await json(urls.grafana + '/api/snapshots', {
        method: 'POST', headers: adminHeaders, body: JSON.stringify(snapshot)
    });
    await json(urls.grafana + '/api/annotations', {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ dashboardUID: 'ranking-server-metrics', time: t0, timeEnd: recovered.at,
            text: 'Primary stop to first restored Redis read', tags: ['failover'] })
    });
    const snapshotUrl = urls.grafana + '/dashboard/snapshot/' + saved.key + '?from=' + t0 + '&to=' + recovered.at;
    console.log('MEASURE', JSON.stringify({ output, payload, snapshotUrl, grafana: urls.grafana, prometheus: urls.prom, from, t0, recovered: recovered.at, end, original, promoted }));
    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    try { await terminal.question('Capture Grafana and measurement.json, then press Enter to remove this test project.\n'); }
    finally { terminal.close(); }
}

async function verifyBoth() {
    const a = await continuity();
    console.log('HTTP_FAILOVER', JSON.stringify(a));
    const b = await missedWrite(a.original);
    console.log('OUTBOX_REPLAY', JSON.stringify(b));
    await healthyTopology();
    await until('three observed Redis nodes and cleared node alert', async () => !(await alertFiring(b.original)) && await dashboard());
    console.log('GRAFANA_OK ranking-failover; replicas rejoined');
}
try {
    await setup();
    if (arm) {
        const { sessionTrial } = await import('./incident/session-trial.mjs');
        await sessionTrial({arm:Number(arm),project,root,request,urls,compose,sql,redis,until,healthyTopology,primary,
            start,post,clock,checkpoint,cursor,completed,sentinelEvents,measurementSeries});
    } else if (primaryExit) {
        const { runPrimaryExit } = await import('./incident/primary-exit.mjs');
        await runPrimaryExit({project,root,prefix,urls,sql,redis,request,json,compose,until,healthyTopology,primary,
            counts,exec,sentinelEvents,measurementSeries});
    } else if (incident) {
        const { run } = await import('./incident/run.mjs');
        await run({ incident, project, root, prefix, urls, sql, redis, request, json, auth, compose, until, healthyTopology,
            start, post, cursor, clock, checkpoint, completed, sentinelEvents, measurementSeries, exec,
            snapshot: data => json(urls.grafana + '/api/snapshots', {method: 'POST', headers: {
                'Content-Type':'application/json', Authorization:'Basic '+Buffer.from('admin:'+password).toString('base64')
            }, body:JSON.stringify({dashboard:data,external:false})}) });
    } else if (measure) await measureServer();
    else if (watch) await watchFailover();
    else await verifyBoth();
} catch (err) {
    // Only report diagnostic categories. Container environment and bearer tokens stay private.
    if (created) {
        const state = await compose('ps','-a','--format','{{.Service}} {{.Status}}').catch(() => '');
        console.error(state);
        const appLog = await compose('logs','--tail','180','app').catch(() => '');
        console.error(appLog.split('\n').filter(l => /Caused by:|APPLICATION FAILED|Could not find|Exception in thread/.test(l))
            .map(l => l.replaceAll(password,'[redacted]').replace(/eyJ[\w.-]+/g,'[redacted]')).slice(-8).join('\n'));
    }
    console.error(String(err.message).replaceAll(password,'[redacted]'));
    process.exitCode = 1;
} finally {
    if (primaryExit && process.argv.includes('--keep-lab') && created && urls) {
        console.log('Retained local lab', project, urls.grafana, 'configuration:', tmp);
    } else {
        if (created) await compose('down','--volumes','--remove-orphans');
        await rm(tmp, { recursive: true, force: true });
    }
}
