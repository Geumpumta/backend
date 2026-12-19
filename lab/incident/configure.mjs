import path from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';

export async function configure({ override, root, tmp, mount }) {
    if (process.argv.includes('--incident=calibrate')) return;
    const file = name => path.join(root, 'lab/incident', name);
    const config = await readFile(path.join(root, 'lab/prometheus.yml'), 'utf8');
    const probes = '\n  - job_name: rank-path\n    scrape_timeout: 1500ms\n    static_configs:\n      - targets: ["app:9125"]\n';
    const rules = config.replace("'/etc/prometheus/rank-alerts.yml'", "'/etc/prometheus/rank-alerts.yml', '/etc/prometheus/incident.yml'");
    const routing = '\nalerting:\n  alertmanagers:\n    - static_configs:\n        - targets: ["alertmanager:9093"]\n';
    const promFile = path.join(tmp, 'incident-prom.yml');
    await writeFile(promFile, rules + probes + routing);
    override.services.prometheus = { volumes: [mount(promFile, '/etc/prometheus/prometheus.yml'), mount(file('rules.yml'), '/etc/prometheus/incident.yml')] };
    override.services.alertmanager = { image: 'prom/alertmanager:v0.28.1',
        command: ['--config.file=/etc/alertmanager/incident.yml','--cluster.listen-address='],
        volumes: [mount(file('alertmanager.yml'), '/etc/alertmanager/incident.yml')] };
    override.services.observer = { image: 'python:3.12-alpine', network_mode: 'service:app',
        environment: { LAB_PASS: '${RANK_LAB_PASSWORD}' }, volumes: [mount(file('observer.py'), '/observer.py')],
        command: ['python','/observer.py'] };
    if (process.argv.includes('--incident=primary-exit')) override.services.observer.environment.SAMPLE_SENTINELS='1';
    if (process.argv.includes('--incident=path')) override.services.netctl = {
        image: 'nicolaka/netshoot:v0.13', network_mode: 'service:app', cap_add: ['NET_ADMIN'], command: ['sleep','infinity'] };
    override.services.app.ports.push('127.0.0.1::9125');
}
