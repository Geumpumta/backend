import assert from 'node:assert/strict';
import path from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { setTimeout as sleep } from 'node:timers/promises';
import { traffic, summarize } from './run.mjs';

const nodes = ['redis-a','redis-b','redis-c'];
const sentinels = ['sentinel-1','sentinel-2','sentinel-3'];
const lines = value => value.trim().split(/\r?\n/);
const fieldMap = value => Object.fromEntries(lines(value).flatMap((v,i,a)=>i%2?[]:[[v,a[i+1]]]));

export async function runMatrix(ctx) {
    const {project,output,save,sample,inbox,urls,compose,redis,primary,healthyTopology,exec,json,measurementSeries} = ctx;
    const {rate,accountRecovery} = ctx;
    const readyWindow = (rows,from,ms) => summarize(rows.filter(r=>r.sent>=from && r.sent<from+ms),rate*ms/1000);
    assert.match(project,/^rank-verify-[0-9a-f]{10}$/);
    const docker = async (...args) => (await exec('docker',args,{windowsHide:true,timeout:20000})).stdout.trim();
    const container = n => {
        assert.ok(nodes.includes(n));
        return project+'-'+n+'-1';
    };
    async function localPrimary() {
        const node = await healthyTopology();
        assert.equal(await docker('inspect','-f','{{index .Config.Labels "com.docker.compose.project"}}',container(node)),project);
        assert.equal(lines(await redis(node,'ROLE'))[0],'master');
        return node;
    }
    async function settings(ms) {
        return Promise.all(sentinels.map(async s=>{
            assert.equal(await redis(s,'-p','26379','SENTINEL','SET','ranking','down-after-milliseconds',String(ms)),'OK');
            const meta = fieldMap(await redis(s,'-p','26379','SENTINEL','MASTER','ranking'));
            assert.equal(Number(meta['down-after-milliseconds']),ms);
            assert.equal(meta.quorum,'2');
            return Number(meta['down-after-milliseconds']);
        }));
    }
    async function control(ms) {
        const node=await localPrimary(), from=Date.now();
        const load=traffic(rate,sample);
        let paused, released;
        try {
            await docker('pause',container(node));
            paused=Date.now();
            try { await sleep(1900); } finally { await docker('unpause',container(node)); released=Date.now(); }
            await sleep(8000);
        } finally { await load.stop(); }
        const events=await Promise.all(sentinels.map(s=>ctx.sentinelEvents(from,s)));
        const result={ms,node,from,paused,released,leader:await healthyTopology(),events};
        await save('control-'+ms,result);
        console.log('CONTROL',ms,released-paused,'ms, switches',events.flat().filter(e=>e.to).length);
    }
    async function trial(index,ms,applied) {
        const original=await localPrimary(), id=container(original);
        const inflight=new Set(), baselines=[];
        const load=traffic(rate,async()=>{
            const request={sent:Date.now()};
            inflight.add(request);
            try {return await sample();} finally {inflight.delete(request);}
        });
        async function finishWindow(boundary) {
            while([...inflight].some(r=>r.sent<boundary)) await sleep(30);
        }
        let from,t0,release,joined,end,leader,beforeRestart,reported,roleAt,stableObserved,stoppedState,finalTopology,thresholdMet=false;
        try {
            for (let attempt=0;attempt<5;attempt++) {
                from=Date.now();
                await sleep(61000);
                await finishWindow(from+60000);
                const b=readyWindow(load.rows,from,60000);
                baselines.push(b);
                console.log('BASELINE',index,ms,JSON.stringify(b));
                if (b.pass) break;
            }
            await save('baseline-'+index,baselines);
            assert.ok(baselines.at(-1).pass,'unhealthy baseline, no fault injected');
            const commanded=Date.now();
            await docker('kill','--signal=KILL',id);
            try {
                stoppedState=JSON.parse(await docker('inspect','--format','{{json .State}}',id));
                assert.equal(stoppedState.Running,false);
                t0=Date.parse(stoppedState.FinishedAt);
                assert.ok(t0>=commanded-2000 && t0<=Date.now()+2000,'engine exit outside host observation interval');
                leader=await ctx.until('replica promoted while original is stopped',async()=>{
                    const n=await primary();
                    return n!==original && lines(await redis(n,'ROLE'))[0]==='master' && n;
                },90);
                roleAt=Date.now();
                const firstWindow=roleAt;
                for(let slot=0;firstWindow+(slot+1)*10000+1000<=t0+120000;slot++) {
                    const boundary=firstWindow+(slot+1)*10000;
                    await sleep(Math.max(0,boundary+1000-Date.now()));
                    await finishWindow(boundary);
                    if(slot<2) continue;
                    const windowStart=boundary-30000;
                    if([0,1,2].every(i=>readyWindow(load.rows,windowStart+10000*i,10000).pass)) {
                        thresholdMet=true;stableObserved=boundary;break;
                    }
                }
                if (!thresholdMet) await sleep(Math.max(0,t0+120000-Date.now()));
                beforeRestart=await docker('inspect','--format','{{.State.Status}}',id);
                assert.equal(beforeRestart,'exited');
                reported=await Promise.all(sentinels.map(s=>redis(s,'-p','26379','SENTINEL','get-master-addr-by-name','ranking')));
                assert.equal(new Set(reported).size,1,'Sentinels disagree about the new primary');
            } finally { release=Date.now();await docker('start',id); }
            assert.equal(await healthyTopology(),leader);
            finalTopology=await Promise.all(nodes.map(async node=>{
                const info=await redis(node,'INFO','replication');
                return {node,role:/^role:(\w+)/m.exec(info)?.[1],link:/^master_link_status:(\w+)/m.exec(info)?.[1],
                    master:/^master_host:([^\s]+)/m.exec(info)?.[1],replicas:Number(/^connected_slaves:(\d+)/m.exec(info)?.[1])};
            }));
            joined=Date.now();
            await ctx.until('local webhook resolved original node',async()=>(await json(inbox+'/events')).some(e=>e.received>release && e.status==='resolved' && e.labels.node===original),90);
            await sleep(5000);
            end=Date.now();
        } finally { await load.stop(); }
        const samples=load.rows.filter(r=>r.sent>=from && r.sent<end).sort((a,b)=>a.id-b.id);
        const byId=new Map(samples.map(r=>[r.id,r]));
        // The fixture emits one row per real HTTP request, including the number of Redis read hits.
        const traces=lines(await compose('exec','-T','app','cat','/run/rank-test/times.csv'));
        for(const line of traces) {
            const c=line.split(','), r=byId.get(Number(c[0]));
            if(r && c.length===10 && Number(c[1])===r.status) r.route=Number(c[9])>0?'redis':r.status===200?'mysql':'none';
        }
        assert.ok(samples.filter(r=>r.route).length>=samples.filter(r=>r.status>0).length*.99);
        const events=await Promise.all(sentinels.map(async s=>{
            const log=await compose('logs','--no-color','--timestamps','--since',new Date(t0-1000).toISOString(),s);
            return lines(log).filter(l=>/ \+(?:sdown|odown) master| \+(?:elected-leader|selected-slave|promoted-slave|switch-master|slave-reconf-done) /.test(l)).map(l=>({
                at:Date.parse(l.match(/\d{4}-\d\d-\d\dT[\d:.]+Z/)[0]),event:l.match(/ \+([\w-]+) /)[1],sentinel:s,
                detail:l.slice(l.indexOf(' +')+2)}));
        }));
        assert.equal(events.filter(list=>list.some(e=>e.event==='switch-master')).length,3);
        const switchAt=Math.min(...events.flat().filter(e=>e.event==='switch-master').map(e=>e.at));
        const hit=samples.filter(r=>r.sent>=switchAt && r.ack<release && r.route==='redis' && r.status===200 && r.top===100).sort((a,b)=>a.ack-b.ack)[0];
        const due=Math.ceil((end-from)/1000)+3;
        const selector='{__name__=~"rank_app_redis_ping_up|rank_discovered_primary_index|rank_sentinel_last_ok_ping_ms|redis_master_link_up|ALERTS"}';
        const query=new URLSearchParams({time:String(end/1000),query:selector+'['+due+'s]'});
        const series=[...await measurementSeries(from,end),...(await json(urls.prom+'/api/v1/query?'+query)).data.result];
        const alerts=(await json(inbox+'/events')).filter(e=>e.received>=from && e.received<=end);
        const result={index,ms,rate,applied,from,t0,release,joined,end,original,leader,roleAt,beforeRestart,reported,finalTopology,
            stoppedState:{exit:stoppedState.ExitCode,oom:stoppedState.OOMKilled,finished:stoppedState.FinishedAt},baselines,thresholdMet,stableObserved,
            switchAt,firstHit:hit?.ack??null,events,alerts,series,samples};
        await writeFile(path.join(output,'trial-'+index+'.json.gz'),gzipSync(JSON.stringify(result)));
        assert.equal(new Set(samples.map(r=>r.account)).size,25);
        assert.ok(samples.filter(r=>r.status===200).every(r=>r.returnedUser===r.account && r.top===100), 'wrong account or incomplete ranking');
        console.log('TRIAL',index,ms,original,leader,'switch',switchAt-t0,'HTTP Redis',hit?hit.ack-t0:null,'stable',thresholdMet);
        return {index,ms,original,leader,switchMs:switchAt-t0,hitMs:hit?hit.ack-t0:null,stableMs:stableObserved?stableObserved-t0:null};
    }
    const controls=new Set(), summary=[];
    const thresholds=accountRecovery ? [3000,3000,3000] : [8000,5000,3000,5000,3000,8000,3000,8000,5000];
    for(const [i,ms] of thresholds.entries()) {
        const applied=await settings(ms);
        if(!accountRecovery && !controls.has(ms)) {await control(ms);controls.add(ms);}
        summary.push(await trial(i+1,ms,applied));
        await save('summary',summary);
    }
    const {loadTrial,analyzeTrial,compareThresholds}=await import('./primary-exit-results.mjs');
    const results=await Promise.all(summary.map(r=>loadTrial(output,r.index).then(analyzeTrial)));
    if(accountRecovery) {
        const representative=[...summary].sort((a,b)=>a.switchMs-b.switchMs)[1];
        await save('analysis',results);
        await save('decision',{ms:3000,index:representative.index,rate});
        return;
    }
    const pauses=await Promise.all([...controls].map(ms=>readFile(path.join(output,'control-'+ms+'.json'),'utf8').then(JSON.parse)));
    const {candidate,representative}=compareThresholds(results,pauses);
    const applied=await settings(candidate.ms);
    await save('decision',{ms:candidate.ms,index:representative.index,applied});
    console.log('Selected down-after (ms)',applied,'representative trial',representative.index);
}
