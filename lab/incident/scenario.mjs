import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { traffic, summarize } from './run.mjs';

async function routeLogs(container, from, end) {
    const child = spawn('docker',['logs','--timestamps','--since',new Date(from).toISOString(),
        '--until',new Date(end).toISOString(),container],{windowsHide:true,stdio:['ignore','pipe','pipe']});
    const rows=[];
    const status = new Promise((resolve,reject) => {
        child.on('error',reject);
        child.on('close',code => code === 0 ? resolve() : reject(Error('docker logs exit '+code)));
    });
    async function consume(stream) {
        for await (const line of createInterface({input:stream})) {
            const match=/^(\S+) .*daily-rank path=(redis|mysql|none) result=/.exec(line);
            if(match) rows.push({at:Date.parse(match[1]),path:match[2]});
        }
    }
    await Promise.all([status,consume(child.stdout),consume(child.stderr)]);
    return rows.sort((a,b)=>a.at-b.at);
}

export async function scenario(ctx,rate) {
    const {incident,project,prefix,urls,compose,exec,json,request,sql,redis,until,healthyTopology,
        start,post,clock,cursor,checkpoint,completed,sentinelEvents,measurementSeries,sample,save}=ctx;
    assert.ok(['node','path'].includes(incident) && [10,25,50,100].includes(rate));
    const nodes=['redis-a','redis-b','redis-c'];
    const inbox='http://'+await compose('port','app','9125');
    const original=await healthyTopology();
    const app=await compose('ps','-q','app');
    const containerIds=await Promise.all(['app',...nodes].map(n=>compose('ps','-q',n)));
    await until('application network probe and Alertmanager', async()=>{
        const targets=await json(urls.prom+'/api/v1/alertmanagers');
        return targets.data.activeAlertmanagers.length && (await request(inbox+'/metrics')).body.includes('rank_app_redis_ping_up 1');
    });
    const session=await start();
    const user=Number(await sql('SELECT user_id FROM study_session WHERE id='+session));
    // Keep cold Spring/JIT and the first 500-member audit outside the baseline.
    const warm=traffic(rate,sample);
    try {
        await sleep(90000);
        if (process.argv.includes('--wait-ready')) {
            const stages=[];
            for(let attempt=0;attempt<5;attempt++) {
                const end=Date.now();
                const stage=summarize(warm.rows.filter(r=>r.sent>=end-30000 && r.sent<end),rate*30);
                stages.push(stage);
                if(stage.pass || attempt===4) break;
                await sleep(30000);
            }
            await save('readiness',stages);
        }
    } finally { await warm.stop(); }
    const changes=[];
    async function applyFault() {
        if(incident==='node') return compose('pause',original);
        for(const suffix of [11,12,13]) {
            const address=prefix+'.'+suffix;
            await compose('exec','-T','netctl','iptables','-I','OUTPUT','1','-p','tcp','-d',address,'--dport','6379','-j','DROP');
            changes.push(address);
        }
    }
    async function restore() {
        if(incident==='node') return compose('unpause',original);
        for(const address of changes) await compose('exec','-T','netctl','iptables','-D','OUTPUT','-p','tcp','-d',address,'--dport','6379','-j','DROP');
    }
    const host=[], monitorErrors=[];
    let observing=true;
    async function observe() {
        while(observing) {
            try {
                const [stats,state,db]=await Promise.all([
                    exec('docker',['stats','--no-stream','--format','{{json .}}',...containerIds],{windowsHide:true,timeout:10000}),
                    exec('docker',['inspect','--format','{{.Name}} {{.RestartCount}} {{.State.OOMKilled}} {{.State.Paused}}',...containerIds],{windowsHide:true,timeout:8000}),
                    sql("SHOW GLOBAL STATUS LIKE 'Threads_running'")]);
                host.push({at:Date.now(),stats:stats.stdout.trim().split(/\r?\n/).map(s=>JSON.parse(s)),state:state.stdout.trim(),mysqlThreads:Number(db.split(/\s+/)[1])});
            } catch { monitorErrors.push(Date.now()); }
            await sleep(3000);
        }
    }
    const watcher=observe();
    const load=traffic(rate,sample);
    let t0, injected, release, restored, end, study, score;
    try {
        await sleep(60000);
        const baseline=summarize(load.rows.filter(r=>r.sent>=load.from && r.ack<=load.from+60000),rate*60);
        console.log('BASELINE',JSON.stringify(baseline));
        await save('baseline',baseline);
        await save('baseline-status',Object.fromEntries([...new Set(load.rows.map(r=>String(r.status)+'/'+(r.code??'')))].map(key=>[key,load.rows.filter(r=>String(r.status)+'/'+(r.code??'')===key).length])));
        if (!baseline.pass) await save('baseline-diagnostics',{host,from:load.from,samples:load.rows,
            series:await measurementSeries(load.from, Date.now())});
        if (!baseline.pass && !process.argv.includes('--compare-baseline')) throw Error('baseline failed before injection');
        t0=Date.now();
        try {
            await applyFault();
            injected=Date.now();
            await sleep(2000);
            const sent=Date.now();
            try { await post('end',{studySessionId:session}); study={sent,ack:Date.now(),ok:true}; }
            catch { study={sent,ack:Date.now(),ok:false}; }
            score=await completed(user).catch(()=>null);
            await sleep(Math.max(0,injected+30000-Date.now()));
        } finally { release=Date.now(); await restore(); restored=Date.now(); }
        await sleep(60000);
        end=Date.now();
    } finally {
        observing=false;
        await Promise.all([watcher,load.stop()]);
    }
    const leader=await healthyTopology();
    const topology=await Promise.all([1,2,3].map(async i=>({sentinel:i,
        address:await redis('sentinel-'+i,'-p','26379','SENTINEL','get-master-addr-by-name','ranking'),
        quorum:await redis('sentinel-'+i,'-p','26379','SENTINEL','ckquorum','ranking'),
        events:await sentinelEvents(t0,'sentinel-'+i)})));
    const final=await sample();
    const roles=await Promise.all(nodes.map(async node=>({node,role:(await redis(node,'ROLE')).split(/\r?\n/)[0]})));
    const sequences={mysql:await clock(),checkpoint:await checkpoint(),redis:await cursor(leader)};
    const sourceRank=Number(await sql('SELECT 1+COUNT(*) FROM ranking_day_total WHERE rank_date=CURRENT_DATE() AND completed_millis>'+Number(score)));
    const routes=await routeLogs(app,load.from,end);
    const selector='{__name__=~"ALERTS|up|rank_app_redis_ping_up|rank_sentinel_discovery_up|rank_app_redis_probe_seconds|redis_rejected_connections_total|redis_master_link_up|redis_master_repl_offset|redis_slave_repl_offset|ranking_redis_errors_total"}';
    const seconds=Math.ceil((end-load.from)/1000)+2;
    const params=new URLSearchParams({time:String(end/1000),query:selector+'['+seconds+'s]'});
    const extra=await json(urls.prom+'/api/v1/query?'+params);
    const data={project,incident,rate,from:load.from,t0,injected,release,restored,end,original,leader,roles,
        baseline:summarize(load.rows.filter(r=>r.sent>=load.from && r.sent<load.from+60000),rate*60),
        topology,sequences,sourceRank,study,score,final,samples:load.rows.sort((a,b)=>a.sent-b.sent),routes,
        notifications:await json(inbox+'/events'),host,monitorErrors,series:[...await measurementSeries(load.from,end),...extra.data.result]};
    await save('incident',data);
    const { analyze }=await import('./analyze.mjs');
    const result=analyze(data);
    await save('result',result);
    console.log('RESULT',JSON.stringify(result));
    const { capture }=await import('./capture.mjs');
    await capture(ctx,data,result);
}
