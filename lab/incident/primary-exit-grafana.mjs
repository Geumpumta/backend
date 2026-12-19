// Render one measured run in its own local Grafana. Run after primary-exit-results.mjs.
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, writeFile, mkdtemp, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { analyzeTrial, loadTrial, seriesPoints } from './primary-exit-results.mjs';

const dir=path.resolve(process.argv[2]), index=Number(process.argv[3]);
const run=await loadTrial(dir,index), a=analyzeTrial(run);
const {project,urls,rate,sessions}=JSON.parse(await readFile(path.join(dir,'environment.json')));
assert.match(project,/^rank-verify-[0-9a-f]{10}$/);
const host=urls.grafana;
assert.equal(new URL(host).hostname,'127.0.0.1');
const kst=t=>t?new Date(t+9*3600000).toISOString().slice(11,23):'미관측';
const nodes=['redis-a','redis-b','redis-c'];
const colors=['#FF9830','#73BF69','#5794F2','#F2495C'];
const ds={type:'datasource',uid:'grafana'};
const from=run.from,to=run.end;
const tag='회차 '+index+' · '+sessions+'계정 · 초당 '+rate+'건 · 장애 판단 '+run.ms/1000+'초';
const primary=n=>n.slice(-1).toUpperCase();
const point=(name,labels={})=>seriesPoints(run,name,labels).flatMap((v,i,all)=>
    i && v[0]-all[i-1][0]>3200?[[all[i-1][0]+2000,null],v]:[v]);
const nodeLines=name=>nodes.map(n=>[primary(n),point(name,{node:n})]);

function post(endpoint,data) {
    // The disposable container already has its local admin password. Keep it inside the container.
    const command='exec curl -fsS -u "admin:$GF_SECURITY_ADMIN_PASSWORD" -H "Content-Type: application/json" --data-binary @- "http://127.0.0.1:3000$1"';
    const p=spawn('docker',['exec','-i',project+'-grafana-1','sh','-c',command,'payload',endpoint],{windowsHide:true});
    return new Promise((resolve,reject)=>{
        const chunks=[];p.stdout.on('data',c=>chunks.push(c));
        p.on('error',reject);p.on('close',code=>code===0?resolve(JSON.parse(Buffer.concat(chunks))):reject(Error('Grafana API '+endpoint+' '+code)));
        p.stdin.on('error',reject);p.stdin.end(JSON.stringify(data));
    });
}

function graph(title,unit,lines,step=false,overlap=false) {
    return {type:'timeseries',title,datasource:ds,
        fieldConfig:{defaults:{unit,min:0,custom:{drawStyle:'line',lineWidth:2,showPoints:'never',
            lineInterpolation:step?'stepAfter':'linear',spanNulls:false}},overrides:overlap?lines.map(([name],i)=>({
                matcher:{id:'byName',options:name},properties:[{id:'custom.lineWidth',value:[7,4,2][i]??2},
                    ...(i===2?[{id:'custom.lineStyle',value:{fill:'dash',dash:[8,5]}}]:[])]})):[]},
        options:{legend:{showLegend:true,displayMode:'list',placement:'bottom'},tooltip:{mode:'multi'}},
        targets:lines.map(([label,values],i)=>{
            const refId=String.fromCharCode(65+i);
            return {refId,datasource:ds,queryType:'snapshot',snapshot:[{schema:{refId,fields:[
                {name:'Time',type:'time',typeInfo:{frame:'time.Time'}},
                {name:label,type:'number',typeInfo:{frame:'float64'},config:{displayName:label,color:{mode:'fixed',fixedColor:colors[i]}}}
            ]},data:{values:[values.map(v=>v[0]),values.map(v=>v[1])]}}]};
        })};
}
const buckets=[];
for(let t=from;t+1000<=to;t+=1000) {
    const rows=run.samples.filter(r=>r.ack>=t && r.ack<t+1000);
    const ok=rows.filter(r=>r.status===200).map(r=>r.ms).sort((x,y)=>x-y);
    buckets.push({t:t+1000,redis:rows.filter(r=>r.status===200 && r.route==='redis').length,
        mysql:rows.filter(r=>r.status===200 && r.route==='mysql').length,errors:rows.filter(r=>r.status===503).length,
        p95:ok[Math.ceil(ok.length*.95)-1]??null});
}
function bucket(key,name) {return [name,buckets.map(b=>[b.t,b[key]])];}
const duration = (t) => t?((t-run.t0)/1000).toFixed(2)+'초':'미관측';
const byAlert=new Map();
for(const event of [...run.alerts].sort((x,y)=>x.received-y.received)) {
    const label=[event.labels.alertname,event.labels.node].filter(Boolean).join(' / ');
    const active=event.status==='firing'?1:0;
    if(!byAlert.has(label)) byAlert.set(label,[[from,1-active]]);
    const rows=byAlert.get(label);
    if(rows.at(-1)[1]!==active) rows.push([event.received,active]);
}
const alertLines=[...byAlert].map(([name,rows])=>[name,[...rows,[to,rows.at(-1)[1]]]]);
const boards=[
    ['detection','장애 감지와 승격','기존 '+primary(a.original)+' 종료 '+kst(a.t0)+'　｜　첫 경보 +'+duration(a.alarms[0]?.received)+'　｜　'+primary(a.leader)+' 승격 공지 +'+duration(a.switchAt),[
        graph('Redis 노드 응답 · 1 = 응답, 0 = 실패','short',nodeLines('redis_up'),true,true),
        graph('Sentinel이 안내한 Primary · A = 1, B = 2, C = 3','short',[['현재 Primary',point('rank_discovered_primary_index')]],true),
        graph('외부 수집기와 앱 네트워크에서 확인한 응답','short',[['수집기 ('+primary(a.original)+')',point('up',{job:'rank-redis',node:a.original})],['앱 경로 PING',point('rank_app_redis_ping_up')]],true,true)]],
    ['ranking','랭킹을 다시 받을 수 있었을까','새 Primary PING 관측 +'+duration(a.appPing)+'　｜　첫 Redis 랭킹 응답 +'+duration(a.firstHit)+'　｜　연속 30초 정상 기준 '+(a.stable?'+'+duration(a.stable):'미달'),[
        graph('일간 랭킹 · 응답 완료 시각 기준, 1초당 건수','reqps',[bucket('redis','Redis 200'),bucket('mysql','MySQL 200'),bucket('errors','HTTP 503')]),
        graph('일간 랭킹 · 성공 응답 왕복 시간, 1초 구간 p95','ms',[bucket('p95','HTTP 200 p95'),['기준 500ms',[[from,500],[to,500]]]]),
        graph('앱 요청 스레드 및 DB 연결 · 사용 중 / 대기','short',[['Tomcat 처리 중',point('tomcat_threads_busy_threads')],['DB 연결 사용 중',point('hikaricp_connections_active')],['DB 연결 대기',point('hikaricp_connections_pending')]],true)]],
    ['replication','기존 Primary의 복제본 재합류','기존 '+primary(a.original)+' 재시작 요청 '+kst(a.release)+'　｜　복제본 2대 확인 '+kst(a.joined)+'　｜　수신한 장애 경보 해제 '+(a.alarms.length && a.alarms.every(event=>event.resolved)?kst(Math.max(...a.alarms.map(event=>event.resolved))):'일부 또는 전체 미관측'),[
        graph('각 Redis에 연결된 복제본 수','short',nodeLines('redis_connected_slaves'),true,true),
        graph('복제본에서 본 상위 서버 연결 · 1 = 연결, 0 = 끊김','short',nodeLines('redis_master_link_up'),true,true),
        graph('로컬 알림 수신함 · firing 수신 = 1, resolved 수신 = 0','short',alertLines,true,true)]]
];
const links={};
for(const [name,title,details,graphs] of boards) {
    const uid='exit-'+index+'-'+name;
    const text={type:'text',id:1,title:tag+'　|　'+title,gridPos:{x:0,y:0,w:24,h:4},options:{
        mode:'markdown',content:'**'+details+'**\n\nKST '+kst(from).slice(0,8)+' – '+kst(to).slice(0,8)
            +'　｜　프로세스 종료 '+kst(a.t0)+'　승격 공지 '+kst(a.switchAt)+'　이전 노드 기동 '+kst(a.release)}};
    const board={uid,title:'Redis Primary 실험 · '+title+' · '+index,timezone:'Asia/Seoul',schemaVersion:41,refresh:'',
        time:{from:new Date(from).toISOString(),to:new Date(to).toISOString()},annotations:{list:[]},
        panels:[text,...graphs.map((g,i)=>({...g,id:i+2,gridPos:{x:0,y:4+i*6,w:24,h:6}}))]};
    const saved=await post('/api/dashboards/db',{dashboard:board,overwrite:true});
    const {key}=await post('/api/snapshots',{dashboard:{...board,id:saved.id,uid:saved.uid,version:saved.version},external:false});
    links[name]=host+'/dashboard/snapshot/'+key+'?from='+from+'&to='+to+'&kiosk';
    const profile=await mkdtemp(path.join(tmpdir(),'primary-chart-'));
    const png=path.join(dir,name+'.png');
    try { await promisify(execFile)(process.env.CHROME_PATH??'C:/Program Files/Google/Chrome/Application/chrome.exe',
        ['--headless=new','--disable-gpu','--hide-scrollbars','--no-first-run','--window-size=1340,930',
            '--virtual-time-budget=16000','--user-data-dir='+profile,'--screenshot='+png,links[name]],{windowsHide:true,timeout:60000});
        assert.ok((await stat(png)).size>20000,'Incomplete screenshot');
    } finally {
        assert.equal(path.dirname(path.resolve(profile)),path.resolve(tmpdir()));
        assert.ok(path.basename(profile).startsWith('primary-chart-'));
        await rm(profile,{recursive:true,force:true,maxRetries:3});
    }
    console.log(name,links[name]);
}
await writeFile(path.join(dir,'grafana-links.json'),JSON.stringify(links,null,2));
