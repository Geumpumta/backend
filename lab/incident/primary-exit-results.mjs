import assert from 'node:assert/strict';
import path from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import { pathToFileURL } from 'node:url';
import { summarize } from './run.mjs';

export function seriesPoints(run,name,labels={}) {
    return run.series.filter(s=>s.metric.__name__===name && Object.entries(labels).every(([k,v])=>s.metric[k]===v))
        .flatMap(s=>s.values.map(([time,value])=>[Math.round(time*1000),Number(value)]))
        .filter(([t,v])=>t>=run.from && t<=run.end && Number.isFinite(v)).sort((a,b)=>a[0]-b[0]);
}

export function analyzeTrial(d) {
    const rate=d.rate ?? 25; // Earlier archived trials all used 25 requests/s.
    const metric=(name,labels)=>seriesPoints(d,name,labels);
    const events=d.events.flat().sort((a,b)=>a.at-b.at);
    const observe=e=>events.find(row=>row.event===e)?.at??null;
    const leaderIndex=['redis-a','redis-b','redis-c'].indexOf(d.leader)+1;
    const current=new Map(metric('rank_discovered_primary_index'));
    const appPing=metric('rank_app_redis_ping_up').find(([t,v])=>t>=d.switchAt && t<d.release && v===1 && current.get(t)===leaderIndex)?.[0]??null;
    const impacted=d.samples.filter(r=>r.sent>=d.t0 && r.sent<d.release);
    const counts=Object.fromEntries([...new Set(impacted.map(r=>r.status))].map(status=>[status,impacted.filter(r=>r.status===status).length]));
    const routes=Object.fromEntries(['redis','mysql','none'].map(route=>[route,impacted.filter(r=>r.route===route).length]));
    const firing=d.alerts.filter(a=>a.received>=d.t0 && a.status==='firing').sort((a,b)=>a.received-b.received);
    const resolved=d.alerts.filter(a=>a.received>=d.t0 && a.status==='resolved').sort((a,b)=>a.received-b.received);
    const alarms=firing.map(a=>({name:a.labels.alertname,received:a.received,
        firingSample:metric('ALERTS',{alertname:a.labels.alertname,alertstate:'firing'}).find(([t])=>t>=d.t0)?.[0]??null,
        resolved:resolved.find(e=>e.received>=a.received && e.startsAt===a.startsAt
            && e.labels.alertname===a.labels.alertname && e.labels.node===a.labels.node)?.received??null}));
    const windows=[];
    for(let t=d.roleAt;t+10000<=d.release;t+=10000) {
        windows.push({end:t+10000,...summarize(d.samples.filter(r=>r.sent>=t && r.sent<t+10000),10*rate)});
    }
    const stable=windows.find((r,i)=>i>=2 && windows.slice(i-2,i+1).every(w=>w.pass))?.end??null;
    const before=d.samples.filter(r=>r.sent>=d.from && r.sent<d.from+60000);
    let accounts;
    if(d.samples.some(row=>Object.hasOwn(row,'account'))) {
        const successes=d.samples.filter(row=>row.status===200);
        accounts={queried:new Set(d.samples.map(row=>row.account)).size,
            successful:new Set(successes.map(row=>row.account)).size,checked:successes.length,
            mismatched:successes.filter(row=>row.returnedUser!==row.account || row.top!==100).length};
    }
    const maxDuring=(name,labels)=>Math.max(...metric(name,labels).filter(([t])=>t>=d.t0 && t<d.release).map(([,v])=>v));
    const firstFallback=impacted.filter(r=>r.route==='mysql'&&r.status===200).sort((a,b)=>a.ack-b.ack)[0]?.ack??null;
    const lastOk=d.series.filter(s=>s.metric.__name__==='rank_sentinel_last_ok_ping_ms').flatMap(s=>s.values.filter(([t])=>t*1000>=d.from && t*1000<d.from+60000).map(([,v])=>Number(v)));
    assert.equal(new Set(d.reported).size,1);
    assert.ok(d.reported[0].split(/\r?\n/)[0].endsWith('.'+(10+leaderIndex)));
    for(const observer of d.events) {
        const switches=observer.filter(e=>e.event==='switch-master' && e.at>=d.t0 && e.at<d.release);
        assert.equal(switches.length,1);
        const parts=switches[0].detail.split(/\s+/);
        assert.ok(parts[2].endsWith('.'+(11+['redis-a','redis-b','redis-c'].indexOf(d.original))));
        assert.equal(parts[4],d.reported[0].split(/\r?\n/)[0]);
    }
    assert.ok(d.finalTopology.some(n=>n.node===d.leader && n.role==='master' && n.replicas===2));
    const primaryHost=d.reported[0].split(/\r?\n/)[0];
    assert.equal(d.finalTopology.filter(n=>n.node!==d.leader && n.link==='up' && n.role==='slave' && n.master===primaryHost).length,2);
    return {index:d.index,ms:d.ms,rate,accounts,applied:d.applied,original:d.original,leader:d.leader,from:d.from,t0:d.t0,end:d.end,
        sdown:observe('sdown'),odown:observe('odown'),elected:observe('elected-leader'),selected:observe('selected-slave'),
        promoted:observe('promoted-slave'),switchAt:d.switchAt,appPing,firstHit:d.firstHit,stable,release:d.release,joined:d.joined,
        closed:Math.max(d.joined,...alarms.map(a=>a.resolved??d.end)),alarms,counts,routes,firstFallback,
        maxBaselinePingAge:lastOk.length?Math.max(...lastOk):null,baseline:summarize(before,60*rate),windows,
        maxThreads:maxDuring('tomcat_threads_busy_threads'),maxDbWait:maxDuring('hikaricp_connections_pending'),
        maxCpu:maxDuring('process_cpu_usage'),maxDbActive:maxDuring('hikaricp_connections_active'),
        firstHitSample:d.samples.find(r=>r.ack===d.firstHit && r.sent>=d.switchAt && r.route==='redis'),
        finalTopology:d.finalTopology,stoppedState:d.stoppedState,oldWhenServing:d.beforeRestart,roleAt:d.roleAt,
        affectedRequestCount:impacted.length};
}

export async function loadTrial(dir,index) {
    return JSON.parse(gunzipSync(await readFile(path.join(dir,'trial-'+index+'.json.gz'))));
}

export function compareThresholds(stats,controls) {
    const median=values=>[...values].sort((a,b)=>a-b)[1];
    const sets=[8000,5000,3000].map(ms=>{
        const v=stats.filter(r=>r.ms===ms);
        assert.equal(v.length,3);
        const control=controls.find(c=>c.ms===ms);
        assert.ok(control,'missing transient pause control');
        return {ms,v,control,switchMs:median(v.map(r=>r.switchAt-r.t0)),
            hitMs:v.every(r=>r.firstHit)?median(v.map(r=>r.firstHit-r.t0)):null,
            ok:v.filter(r=>r.stable).length,falseSwitch:control.events.flat().some(e=>e.to),
            pingMax:v.every(r=>r.maxBaselinePingAge!==null)?Math.max(...v.map(r=>r.maxBaselinePingAge)):null};
    });
    const candidate=[...sets].reverse().find(s=>!s.falseSwitch && s.ok===3 && s.hitMs!==null
        && s.pingMax!==null && s.pingMax<s.ms && sets.filter(b=>b.ms>s.ms).every(b=>b.hitMs===null||s.hitMs<b.hitMs))??sets[0];
    const representative=candidate.v.find(r=>r.switchAt-r.t0===candidate.switchMs);
    return {sets,candidate,representative};
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
    const dir=path.resolve(process.argv[2]);
    const trialCount=Number(process.argv[3]??9);
    const runs=await Promise.all(Array.from({length:trialCount},(_,i)=>loadTrial(dir,i+1).then(analyzeTrial)));
    await writeFile(path.join(dir,'analysis.json'),JSON.stringify(runs,null,2));
    if(trialCount===9) {
        const controls=await Promise.all([8000,5000,3000].map(ms=>readFile(path.join(dir,'control-'+ms+'.json'),'utf8').then(JSON.parse)));
        const {candidate,representative}=compareThresholds(runs,controls);
        await writeFile(path.join(dir,'decision.json'),JSON.stringify({ms:candidate.ms,index:representative.index},null,2));
    }
    console.table(runs.map(r=>({index:r.index,ms:r.ms,from:r.original,to:r.leader,
        switch:(r.switchAt-r.t0)/1000,redis:r.firstHit?(r.firstHit-r.t0)/1000:null,stable:r.stable?(r.stable-r.t0)/1000:null,
        count:r.affectedRequestCount,errors:r.counts[503]??0,first:r.alarms[0]?.name})));
}
