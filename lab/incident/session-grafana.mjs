// Render archived trial timestamps in an isolated Grafana. No load or failover is repeated.
import { execFile } from 'node:child_process';
import http from 'node:http';
import { promisify } from 'node:util';
import { randomBytes } from 'node:crypto';
import { readFile, mkdtemp, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { gunzipSync } from 'node:zlib';
import { setTimeout as sleep } from 'node:timers/promises';

const exec = promisify(execFile);
const files = process.argv.slice(2);
if (!files.length) throw Error('Pass the raw .json.gz files from session-trial.mjs');
const runs = await Promise.all(files.map(async f => JSON.parse(gunzipSync(await readFile(f)))));
const name = 'rank-session-graphs-'+randomBytes(5).toString('hex');
const password = randomBytes(24).toString('hex');
const env = {...process.env, GF_SECURITY_ADMIN_PASSWORD:password};
const docker = (...args) => exec('docker',args,{windowsHide:true,env,timeout:90000});
const kst = t=>new Date(t+9*3600000).toISOString().slice(11,23);
const colors=['#75b7ff','#feb077','#87d5a0','#e296da'];
const datasource={type:'datasource',uid:'grafana'};

function grafanaRequest(url, options={}, body) {
    return new Promise((resolve,reject)=>{
        const req=http.request(url,{...options,signal:AbortSignal.timeout(8000)},res=>{
            const chunks=[];
            res.on('error',reject);
            res.on('data',chunk=>chunks.push(chunk));
            res.on('end',()=>resolve({status:res.statusCode,body:Buffer.concat(chunks).toString('utf8')}));
        });
        req.on('error',reject);
        req.end(body);
    });
}

function dashboard(run) {
    const traces=new Map(run.traces.map(t=>[t.id,t]));
    const slices=[];
    for(let start=run.from;start+2000<=run.end;start+=2000) {
        const rows=run.samples.filter(r=>r.sent>=start && r.sent<start+2000);
        const ok=rows.filter(r=>r.status===200);
        const ts=ok.map(r=>traces.get(r.id)).filter(Boolean);
        const p95=xs=>xs.sort((a,b)=>a-b)[Math.ceil(xs.length*.95)-1]??null;
        slices.push({at:start+2000, http:p95(ok.map(r=>r.ms)), auth:p95(ts.map(t=>t.authNs/1e6)),
            pool:p95(ts.map(t=>t.poolNs/1e6)),redis:p95(ts.filter(t=>t.hits).map(t=>t.readNs/1e6)),
            ok:ok.length/2, errors:rows.filter(r=>r.status===503).length/2});
    }
    const field=(key,label)=>[label,slices.map(s=>[s.at,s[key]])];
    const metric=(name,node)=>run.series.filter(s=>s.metric.__name__===name && (!node||s.metric.node===node))
        .flatMap(s=>s.values.map(([t,v])=>[Math.round(t*1000),Number(v)]))
        .filter(([t])=>t>=run.from&&t<run.end);
    const events=run.events.filter(e=>e.to);
    const panels=[{id:1,type:'text',title:'측정 기간 · 한국 시각',gridPos:{x:0,y:0,w:24,h:3},
        options:{mode:'markdown',content:'**'+run.arm+'세션 · 25 RPS　'+kst(run.from)+' ~ '+kst(run.end)+'**　｜　주입 '+kst(run.t0)+'　승격 '+kst(Date.parse(events[0].utc))+'　정지 해제 확인 '+kst(run.restored)}}];
    function panel(title,unit,lines,step=false) {
        const idx=panels.length-1;
        panels.push({id:idx+2,type:'timeseries',title,datasource,gridPos:{x:(idx%2)*12,y:3+7*Math.floor(idx/2),w:12,h:7},
            fieldConfig:{defaults:{unit,min:0,custom:{drawStyle:'line',lineWidth:2,showPoints:'never',lineInterpolation:step?'stepAfter':'linear',spanNulls:false}},overrides:[]},
            targets:lines.map(([label,values],i)=>{
                const refId=String.fromCharCode(65+i);
                return {refId,datasource,queryType:'snapshot',snapshot:[{schema:{refId,fields:[
                    {name:'Time',type:'time',typeInfo:{frame:'time.Time'}},{name:label,type:'number',typeInfo:{frame:'float64'},config:{displayName:label,color:{mode:'fixed',fixedColor:colors[i]}}}]},
                    data:{values:[values.map(v=>v[0]),values.map(v=>v[1])]}}]};
            })});
    }
    panel('Redis 노드 응답 · 1 성공, 0 실패','short',['redis-a','redis-b','redis-c'].map(n=>[n,metric('redis_up',n)]),true);
    panels.at(-1).fieldConfig.overrides=['redis-a','redis-b','redis-c'].map((n,i)=>({matcher:{id:'byName',options:n},properties:[{id:'custom.lineWidth',value:[8,5,2][i]}]}));
    panel('일간 랭킹 · 전송 시각 기준 2초 구간 요청/초','reqps',[field('ok','HTTP 200'),field('errors','HTTP 503')]);
    panel('성공 응답 · 2초 구간 p95','ms',[field('http','클라이언트 왕복'),field('auth','세션 검증')]);
    panel('요청 내부 · 2초 구간 p95','ms',[field('pool','인증 DB 연결 획득'),field('redis','성공한 Redis 읽기')]);
    panel('DB 풀 · 활성 연결 및 획득 대기','short',[['사용 중',metric('hikaricp_connections_active')],['대기',metric('hikaricp_connections_pending')]],true);
    panel('MySQL · 로그인 세션 행의 잠금 대기','short',[['관측된 대기 관계 수',run.db.map(s=>[s.at,s.sessionWaiters])]],true);
    return {title:'일간 랭킹 세션 비교 · '+run.project,timezone:'Asia/Seoul',schemaVersion:41,refresh:'',
        time:{from:new Date(run.from).toISOString(),to:new Date(run.end).toISOString()},annotations:{list:[]},panels};
}

let started=false;
try {
    await docker('run','-d','--rm','--name',name,'-p','127.0.0.1::3000','--tmpfs','/var/lib/grafana:uid=472,gid=472,mode=0750',
        '-e','GF_SECURITY_ADMIN_PASSWORD','-e','GF_PLUGINS_PREINSTALL_DISABLED=true','-e','GF_AUTH_ANONYMOUS_ENABLED=true','grafana/grafana:12.1.1');
    started=true;
    console.log('Rendering archived measurements in',name);
    const url='http://'+(await docker('port',name,'3000/tcp')).stdout.trim();
    const until=Date.now()+60000;
    while(!await grafanaRequest(url+'/api/health').then(r=>r.status===200).catch(()=>false)) {
        if(Date.now()>until) throw Error('Grafana startup timed out');
        await sleep(500);
    }
    for (const [i,run] of runs.entries()) {
        const board=dashboard(run);
        const headers={'Content-Type':'application/json',Authorization:'Basic '+Buffer.from('admin:'+password).toString('base64')};
        const saved=await grafanaRequest(url+'/api/dashboards/db',{method:'POST',headers},
            JSON.stringify({dashboard:{...board,uid:run.project},overwrite:false}));
        if(saved.status!==200) throw Error('Dashboard HTTP '+saved.status+' '+saved.body.slice(0,400));
        const {id,uid,version}=JSON.parse(saved.body);
        const payload=JSON.stringify({dashboard:{...board,id,uid,version},external:false});
        const result=await grafanaRequest(url+'/api/snapshots',{method:'POST',headers},payload);
        if(result.status!==200) throw Error('Snapshot HTTP '+result.status+' '+result.body.slice(0,400));
        const {key}=JSON.parse(result.body);
        const target=url+'/dashboard/snapshot/'+key+'?from='+run.from+'&to='+run.end+'&kiosk';
        const profile=await mkdtemp(path.join(tmpdir(),'rank-session-graphs-'));
        const png=path.resolve(files[i].replace(/\.json\.gz$/, '-grafana.png'));
        try {
            await exec(process.env.CHROME_PATH??'C:/Program Files/Google/Chrome/Application/chrome.exe',
                ['--headless=new','--disable-gpu','--hide-scrollbars','--no-first-run','--window-size=1560,1160',
                '--virtual-time-budget=14000','--user-data-dir='+profile,'--screenshot='+png,target],{windowsHide:true,timeout:60000});
            if((await stat(png)).size<20000) throw Error('Incomplete Grafana image');
            console.log('Captured',png);
        } finally {
            if(path.dirname(path.resolve(profile))!==path.resolve(tmpdir()) || !path.basename(profile).startsWith('rank-session-graphs-')) {
                throw Error('Unexpected temporary profile path');
            }
            await rm(profile,{recursive:true,force:true,maxRetries:4});
        }
    }
} finally {if(started) await docker('stop',name);}
