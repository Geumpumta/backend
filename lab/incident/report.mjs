import { readFile, copyFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { summarize } from './run.mjs';
import { analyze } from './analyze.mjs';

const [calibrationDir,...runs]=process.argv.slice(2);
if(!calibrationDir || runs.length!==2) throw Error('Usage: node lab/incident/report.mjs <calibration dir> <node dir> <path dir>');
const root=new URL('../../docs/ranking-redis-recovery/',import.meta.url);
const assets=new URL('assets/',root);
await mkdir(assets,{recursive:true});
const read=async (dir,name)=>JSON.parse(await readFile(path.join(dir,name+'.json'),'utf8'));
const calibration=await read(calibrationDir,'calibration');
const records=await Promise.all(runs.map(dir=>read(dir,'incident')));
const clock=t=>Number.isFinite(t)?new Date(t+9*3600000).toISOString().slice(11,23):'미관측';
const secs=(t,origin)=>Number.isFinite(t)?((t-origin)/1000).toFixed(3)+'초':'미관측';
const bounds=(d,t)=>t>=d.t0&&t<=d.restored;
const names={node:'Primary 무응답',path:'앱 경로 단절'};
const summary=[],sections=[], findings=[];
for(const [i,d] of records.entries()) {
    const a=analyze(d), dir=runs[i], kind=d.incident, label=names[kind], prefix='high-traffic-'+kind;
    for(const fig of ['grafana','resources']) await copyFile(path.join(dir,fig+'.png'),new URL(prefix+'-'+fig+'.png',assets));
    const baseline=await read(dir,'baseline');
    await writeFile(new URL(prefix+'.json.gz',assets),gzipSync(JSON.stringify({calibration,baseline,analysis:a,measurement:d})));
    const alarms=Object.entries(a.states).map(([n,s])=>n+' '+clock(s.firing)+' / '+clock(s.resolved)).join(' · ');
    const first=d.notifications.find(n=>n.status==='firing'&&n.received>=d.t0);
    findings.push(label+' 실험의 첫 경보는 '+(first?.labels.alertname??'미수신')+'였다. '+(d.original===d.leader?d.original+'가 Primary를 유지했다.':d.original+'에서 '+d.leader+'로 Primary가 바뀌었다.'));
    const counts=a.http;
    const metric=(name,filter=()=>true)=>d.series.filter(s=>s.metric.__name__===name&&filter(s.metric)).flatMap(s=>s.values.filter(([t])=>bounds(d,t*1000)).map(([,v])=>Number(v)));
    const max=vs=>vs.length?Math.max(...vs):null;
    const pct=vs=>vs.length?(Math.max(...vs)*100).toFixed(1)+'%':'미수집';
    const range=vs=>vs.length?Math.min(...vs)+'~'+Math.max(...vs):'미수집';
    const phase=d.samples.filter(s=>s.sent>=d.t0&&s.sent<d.restored);
    const latency=status=>{const v=phase.filter(s=>s.status===status).map(s=>s.ms).sort((a,b)=>a-b);return v[Math.ceil(.95*v.length)-1]??'—';};
    const transition=d.topology.flatMap(t=>t.events.map(e=>'| Sentinel '+t.sentinel+' | '+e.event+' | '+clock(Date.parse(e.utc))+' | '+(e.node??(e.from+' → '+e.to))+' |'));
    const switches=d.topology.filter(t=>t.events.some(e=>e.to)).length;
    const pre=d.samples.filter(s=>s.sent>=d.from&&s.sent<d.t0);
    const post=d.samples.filter(s=>s.sent>=d.restored&&s.sent<d.end);
    const recoveryWindows = [], recoveryStats = [];
    for (let start = d.restored; start + 10000 <= d.end; start += 10000) {
        const batch = post.filter(r => r.sent >= start && r.sent < start + 10000);
        const stats = summarize(batch, d.rate * 10);
        recoveryStats.push(stats);
        const offset = (start - d.restored) / 1000;
        recoveryWindows.push(`| ${offset}~${offset + 10}초 | ${stats.sent} / ${stats.planned} | ${stats.errors} | ${stats.p95 ?? '—'} | ${stats.pass ? '통과' : '미달'} |`);
    }
    const phaseRow=(title,rows)=>{const n=rows.filter(r=>r.status===200).length;return '| '+title+' | '+rows.length+' | '+n+' | '+rows.filter(r=>r.status===503).length+' | '+rows.filter(r=>r.status===0).length+' | '+rows.filter(r=>![0,200,503].includes(r.status)).length+' | '+(summarize(rows,rows.length).p95??'—')+' |';};
    const nodes=['redis-a','redis-b','redis-c'];
    const checks=Object.entries(a.checks).map(([k,v])=>k+'='+Boolean(v)).join(', ');
    const firstFailed=d.series.flatMap(s=>['redis_up','rank_app_redis_ping_up'].includes(s.metric.__name__)?s.values.filter(([t,v])=>bounds(d,t*1000)&&Number(v)===0).map(([t])=>[Math.round(t*1000),s.metric.node??'앱 경로']):[]).sort((x,y)=>x[0]-y[0])[0];
    const fires=d.series.filter(s=>s.metric.__name__==='ALERTS'&&s.metric.alertstate==='firing'&&s.metric.alertname===first?.labels.alertname).flatMap(s=>s.values.map(([t])=>Math.round(t*1000))).filter(t=>bounds(d,t));
    const hostFault=d.host.filter(h=>bounds(d,h.at));
    const stateRows=hostFault.flatMap(h=>h.state.split(/\r?\n/).map(line=>line.trim().split(/\s+/)));
    const paused=hostFault.filter(h=>h.state.includes(' true') && h.state.split(/\r?\n/).some(line=>line.endsWith('false true')));
    summary.push('| '+label+' | '+d.rate+' | '+secs(first?.received,d.t0)+' | '+(counts[503]??0)+' / '+phase.length+' | '+d.original+' → '+d.leader+' | '+secs(a.firstRedis,d.t0)+' | '+secs(a.stable,d.t0)+' |');
    sections.push('## '+(i+1)+'. '+label,'',
        kind === 'node'
            ? 'Redis A 컨테이너의 프로세스를 일시 정지했다. 연결이 끊어졌다는 신호 없이 Primary가 요청에 응답할 수 없는 상황이다. 외부에서 보낸 PING, 앱의 PING, Sentinel의 판단을 함께 관측했다.'
            : '앱의 네트워크에서 랭킹 Redis 3대의 데이터 포트로 나가는 패킷을 차단했다. Sentinel과 외부 수집기는 계속 Redis에 접근할 수 있다. 같은 랭킹 503 오류가 나더라도 어느 경로가 실패했는지 분리해서 볼 수 있다.','',
        '실행 '+d.project+' · '+new Date(d.from+9*3600000).toISOString().slice(0,10)+' '+clock(d.from)+'~'+clock(d.end)+' KST. 주입 명령 '+clock(d.t0)+', 적용 확인 '+clock(d.injected)+', 해제 명령 '+clock(d.release)+', 해제 확인 '+clock(d.restored)+'.','',
        '주입 직전 60초 검증은 **'+(baseline.pass?'통과':'미달')+'**했다. 예정 '+baseline.planned+'건 중 검사 시점에 '+baseline.sent+'건이 완료됐고 오류 '+baseline.errors+'건, 성공 p95 '+baseline.p95+'ms였다. '+(baseline.pass?'아래에서 같은 부하의 장애·회복 구간과 비교한다.':'정상 상태에서도 오류 또는 지연이 있어 주입 구간 전체의 오류를 장애 탓으로 돌릴 수 없다.'),'',
        '!['+label+' 장애·알림·랭킹 조회 추이](assets/'+prefix+'-grafana.png)','',
        '첫 그래프의 노드별 선은 같은 시각에 겹칠 수 있다. 1은 응답, 0은 실패, 빈 구간은 표본 누락이다. HTTP 그래프는 요청이 끝난 1초 구간에 집계하므로 장애 직전에 들어온 요청이 다음 구간에 표시될 수 있다.','',
        '| 진단 단계 | 실측 결과 |','|---|---|',
        '| 첫 증상과 알림 | 첫 실패 표본 '+(firstFailed?firstFailed[1]+' '+clock(firstFailed[0]):'미관측')+'. 첫 웹훅 '+(first?.labels.alertname??'미수신')+' '+clock(first?.received)+'. 같은 경보의 첫 firing 표본 '+clock(fires.length?Math.min(...fires):null)+'. |',
        '| 원인 위치 | 각 노드의 외부 응답(0 실패, 1 응답) '+nodes.map(n=>n+' '+range(metric('redis_up',m=>m.node===n))).join(', ')+'. 앱 경로 '+range(metric('rank_app_redis_ping_up'))+', Sentinel 주소 탐색 '+range(metric('rank_sentinel_discovery_up'))+'. |',
        '| Sentinel 대응 | 전환을 기록한 Sentinel '+switches+'/3대. 최종 Primary '+d.leader+', 노드 역할 '+d.roles.map(r=>r.node+'='+r.role).join(', ')+'. |',
        '| 조회 복귀 | 첫 MySQL 성공 '+clock(a.firstMysql)+', 뒤이은 첫 Redis 성공 로그 '+clock(a.firstRedis)+', 같은 점수·순위를 확인한 클라이언트 응답 '+clock(a.firstCorrectAck)+'. 30초 정상 구간 확인 '+clock(a.stable)+'. |',
        '| 공부 기록 | 종료 요청 '+(d.study.ok?'성공':'실패')+' ('+(d.study.ack-d.study.sent)+'ms). MySQL '+d.score+'ms / '+d.sourceRank+'위, 최종 API '+d.final.score+'ms / '+d.final.rank+'위. 변경 번호 MySQL·체크포인트·Redis '+[d.sequences.mysql,d.sequences.checkpoint,d.sequences.redis].join(' / ')+'. |',
        '| 알림 발동 / 해제 수신 | '+alarms+' |','',
        ...(kind==='node' && a.switchAt && a.firstRedis ? ['Sentinel 1이 승격을 기록한 뒤 실제 랭킹 조회가 Redis에서 처음 성공하기까지 '+secs(a.firstRedis,Date.parse(a.switchAt))+'가 더 걸렸다. 앱은 승인된 일간 랭킹을 읽을 수 있어야 Redis 경로로 성공을 기록한다. PING은 인증과 연결을 확인해도 랭킹 데이터의 조회 가능 여부까지 검사하지 않는다. 이 시간 차이의 세부 원인은 요청별 추적이 필요하다.',''] : []),
        '| 전송 시각 기준 | 전송 | 200 | 503 | 응답 없음 | 기타 상태 | 200 p95(ms) |','|---|---:|---:|---:|---:|---:|---:|',
        phaseRow('정상',pre),phaseRow('주입 명령~해제 확인',phase),phaseRow('해제 후',post),'',
        '주입 구간 503 왕복시간 p95는 '+latency(503)+'ms였다. 보호 한도를 넘긴 요청을 거절하는 경로와 대체 조회 시간 초과는 같은 RK001 코드를 쓴다.','',
        '| 해제 확인 후 경과 | 전송 / 예정 | 오류 | 성공 p95(ms) | 판정 |','|---|---:|---:|---:|---|',...recoveryWindows,'',
        a.stable
            ? '같은 부하에서 연속 30초 정상 기준을 충족했다. 위 표는 해제 확인 시각에 맞춰 나눈 구간이다. 자동 판정은 더 이른 복귀도 포착하기 위해 첫 정상 응답부터 1초씩 옮겨 검사한다.'
            : '관측 종료 시점까지 연속 30초 정상 기준을 충족한 구간은 없었다. '+(recoveryStats.length>=2 && recoveryStats.slice(-2).every(r=>r.errors===0 && r.p95>500)?'해제 후 마지막 두 구간에서는 오류가 0건이어도 성공 응답의 p95가 500ms를 넘었다.':''),'',
        '!['+label+' 서버 자원 및 사용자 요청 경로](assets/'+prefix+'-resources.png)','',
        '주입 구간에서 앱 CPU 최고 '+pct(metric('process_cpu_usage'))+', 업무 스레드 최고 '+max(metric('tomcat_threads_busy_threads'))+'개, DB 연결 사용 최고 '+max(metric('hikaricp_connections_active'))+'개, 연결 대기 최고 '+max(metric('hikaricp_connections_pending'))+'개였다. MySQL 실행 스레드는 '+range(d.host.filter(h=>bounds(d,h.at)).map(h=>h.mysqlThreads))+'개였다. DB 감시 쿼리 자체도 실행 스레드에 포함된다.','',
        '| 관측자 | 이벤트 | KST | 노드 |','|---|---|---|---|',...(transition.length?transition:['| Sentinel 1·2·3 | 전환 이벤트 0건 | — | '+d.leader+' 유지 |']),'',
        '컨테이너 외부에서 주입 구간을 '+hostFault.length+'회 조사했다. 앱·Redis의 OOM(메모리 부족 종료) 표본 '+stateRows.filter(r=>r[2]==='true').length+'건, 관측된 최대 누적 재시작 '+max(stateRows.map(r=>Number(r[1])))+'회, 프로세스 일시 정지 표본 '+paused.length+'회였다. 공부 종료 응답 뒤에 보낸 성공 조회 '+a.checkedScores+'건 중 점수·순위·목록 길이 불일치 '+a.wrongScores+'건이었다.','',
        '검증 기록 \u0060'+checks+'\u0060. Docker 외부 수집 오류 '+d.monitorErrors.length+'회. [원본 HTTP·Prometheus·Sentinel·웹훅·컨테이너 기록](assets/'+prefix+'.json.gz)','');
}
const report=['# 고부하 일간 랭킹에서 Redis 무응답 원인 구분하기','',
    findings.join(' ')+' 두 장애는 같은 랭킹 API에서 503을 일으켰다. 외부에서 각 Redis에 보낸 PING과 앱 네트워크에서 보낸 PING의 결과를 함께 보면 원인 범위를 좁힐 수 있다.','',
    '| 실험 | 목표 RPS | 첫 웹훅 도착 | 주입 구간 503 / 전체 | Primary | 첫 Redis 조회 복귀 | 30초 정상 확인 |','|---|---:|---:|---:|---|---:|---:|',...summary,'',
    '시간은 장애 주입 명령부터 계산한다. 웹훅 도착은 로컬 수신함의 시계, 승격 공지는 Sentinel 1 로그를 기준으로 삼았다. 조회 복귀는 노드 장애에서는 승격 공지 뒤, 앱 경로 장애에서는 경로 해제를 시작한 뒤의 첫 Redis 성공 로그다. 30초 정상 확인은 연속된 10초 구간 3개가 각각 처리량·오류율·지연 기준을 통과한 시각이다. 응답 데이터와 서버 로그는 시간 순으로 대조했다.','',
    '## 정상 부하를 어떻게 정했나','',
    '시험 계정 한 개가 500명의 랭킹에서 상위 100명과 자신의 순위를 조회했다. 499명의 배경 계정은 공부 시간이 0이다. 응답을 기다리지 않고 정해진 간격에 요청을 보냈다. 단계마다 30초 예열 후 60초 동안 측정했다. 예정 요청의 95% 이상 전송, 오류율 1% 미만, 성공 응답의 95번째 백분위 지연(p95) 500ms 이하를 모두 통과한 최고 단계를 골랐다.','',
    '| 목표 요청/초 | 실제 전송 / 예정 | 오류 | 성공 p95(ms) | 판정 |','|---:|---:|---:|---:|---|',
    ...calibration.results.map(r=>'| '+r.rate+' | '+r.sent+' / '+r.planned+' | '+r.errors+' | '+(r.p95??'—')+' | '+(r.pass?'통과':'미달')+' |'),'',
    '25 RPS는 이 로컬 환경에서 실험에 사용한 부하다. 10 RPS 구간과 일부 예열 후 검사가 기준에 미달했으므로 지속 가능한 운영 처리량은 이 측정만으로 판단하기 어렵다. 아래 두 실행에서는 각각 별도의 정상 60초를 확인한 뒤 장애를 주입했다. 주입 적용을 확인한 뒤 30초간 유지하고 해제 후 60초간 같은 부하를 보냈다.','',...sections,
    '## 알림을 받은 운영자의 대응','',
    '| 확인할 지표 | 이 지표로 답할 질문 |','|---|---|',
    '| HTTP 200·503·전송 오류, p95 | 순위 조회가 얼마나 실패하거나 느려졌는가? 요청 수와 오류 수를 같이 봐야 사용자 영향을 계산할 수 있다. |',
    '| 외부 노드별 PING, 수집기 up, 앱 경로 PING, Sentinel 탐색 | 노드가 응답하지 않는가, 앱에서만 도달할 수 없는가, 관측 자체가 끊겼는가? |',
    '| Sentinel 이벤트, 노드 역할, 연결된 Replica 수 | 승격에 합의했는가? 이전 Primary까지 새 Primary에 복제본으로 다시 연결됐는가? |',
    '| Redis·MySQL 조회 성공과 거절 건수, DB 풀 사용·대기, MySQL 실행 스레드 | MySQL이 대체 요청을 얼마나 받았는가? 랭킹 대체 한도는 앱 인스턴스별로 동작한다. 풀 사용량에는 공부 기록 등 다른 요청도 포함된다. |',
    '| 앱·컨테이너 CPU, Tomcat 사용 스레드, JVM 힙·GC, 메모리, OOM·재시작 | 응답 지연에 앱의 자원 경합이나 재시작이 겹쳤는가? GC 누적 시간은 구간 내 증가량을 본다. Docker CPU 100%는 논리 코어 한 개에 해당한다. |',
    '| 공부 종료 결과, MySQL·Redis 변경 번호, 실제 API 점수·순위 | 새 Primary에서 장애 중 저장한 쓰기까지 조회할 수 있는가? |','',
    '1. 웹훅에서 경보명과 노드를 확인하고 같은 시간의 랭킹 전송량·성공·503·타임아웃을 본다. Prometheus 수집·평가 주기는 2초, 노드 및 앱 경로 경보의 지속 조건은 4초다. Alertmanager는 최초 그룹 대기를 0초로 두고 발동과 해제를 로컬 수신함에 전달한다.',
    '   사용자 오류 경보는 최근 10초 동안 집계한 랭킹 요청이 20건 이상이고 5xx 비율이 5%를 넘으면 발동한다. 웹훅은 사용자의 증상과 원인 후보를 별도 경보로 전달한다.',
    '2. 노드 수집기 up이 1이고 redis_up만 0이면 해당 노드에서 PING 응답이 끊긴 것이다. 컨테이너 CPU·메모리·OOM·재시작과 Sentinel 정족수를 대조한다. 지표가 사라진 구간은 수집 실패로 취급한다. 노드 무응답 하나만으로 OOM이나 네트워크 고장을 특정할 수 없다.',
    '3. 외부 Redis가 모두 1인데 앱 경로 PING만 0이면 앱의 목적지 주소·네트워크 정책과 연결 시간 초과부터 확인한다. 이 실험 B에서는 앱의 네트워크에서 데이터 포트 차단을 해제했다. Sentinel 세 대가 같은 Primary를 보고한다면 수동 승격을 시도할 이유가 없다.',
    '4. 노드 장애에서는 sdown(개별 Sentinel이 무응답 판단), odown(설정한 수 이상의 Sentinel이 무응답에 동의), switch-master(새 Primary 공지) 순서를 로그에서 확인한다. 승격을 진행할 리더 선출에는 Sentinel 과반수의 표가 필요하다. 새 노드의 ROLE, 세 Sentinel의 주소와 CKQUORUM, 연결된 두 Replica를 확인한다. 앱이 Redis를 다시 읽을 때까지 MySQL 대체 조회의 초당 1회·동시 1건 한도를 유지하고, 공부 종료 성공과 DB 연결 대기를 관찰한다. [Redis Sentinel 동작 원리](https://redis.io/docs/latest/operate/oss_and_stack/management/sentinel/)',
    '5. 데이터 변경 번호·점수·순위의 일치, 같은 부하에서 30초 정상 구간, 경보 해제의 실제 도착까지 확인한다. 2초 표본에 잡히지 않는 짧은 스파이크는 남을 수 있다. CPU 상승의 세부 원인에는 별도 프로파일이 필요하다.','',
    '## 재현','',
    '빌드한 앱 JAR와 RankHaFixture 테스트 클래스가 있는 루트에서 아래 명령을 순서대로 실행한다. 두 장애는 별도 Docker 프로젝트에서 진행한다. 결과는 각 실행이 출력한 EVIDENCE 디렉터리에 저장된다. 그래프 캡처에는 Chrome을 사용한다.','',
    '~~~powershell','node lab/verify-failover.mjs --incident=calibrate','node lab/verify-failover.mjs --incident=node --wait-ready --rate='+records[0].rate,'node lab/verify-failover.mjs --incident=path --rate='+records[1].rate,'~~~','',
    '[실험 코드](../../lab/incident/scenario.mjs) · [경보 규칙](../../lab/incident/rules.yml) · [Redis Sentinel](https://redis.io/docs/latest/operate/oss_and_stack/management/sentinel/) · [Prometheus Alertmanager](https://prometheus.io/docs/alerting/latest/alertmanager/)',''];
await writeFile(new URL('10-high-traffic-incident-response.md',root),report.join('\n'));
