import { summarize } from './run.mjs';

export function analyze(d) {
    const nodes=['redis-a','redis-b','redis-c'];
    const window=(start,end)=>d.samples.filter(r=>r.sent>=start && r.sent<end);
    const route=d.routes.find(r=>r.at>=d.t0 && r.path==='mysql');
    const events=d.topology[0].events.filter(e=>e.event==='switch-master');
    const gate=d.incident==='path'?d.release:Date.parse(events[0]?.utc);
    const restored=d.routes.find(r=>route && r.at>=gate && r.at>route.at && r.path==='redis');
    const affected=window(d.t0,d.restored);
    const finalOK=d.final.status===200 && d.final.top===100 && d.score>0 && d.final.score===d.score && d.final.rank===d.sourceRank;
    const afterStudy=d.samples.filter(r=>r.sent>=d.study.ack && r.status===200);
    const wrongScores=afterStudy.filter(r=>r.score!==d.score || r.rank!==d.sourceRank || r.top!==100).length;
    const firstCorrect=restored && d.samples.find(r=>r.ack>=restored.at && r.sent>=d.study.ack && r.score===d.score && r.rank===d.sourceRank);
    let stable=null;
    if(firstCorrect) for(let at=Math.max(restored.at,firstCorrect.ack);at+30000<=d.end;at+=1000) {
        const good=[0,10000,20000].every(offset=>summarize(window(at+offset,at+offset+10000),d.rate*10).pass);
        if(good) {stable=at+30000;break;}
    }
    const alarms=d.notifications.filter(n=>n.received>=d.t0);
    const diagnosis=d.incident==='node'?'RankingRedisNodeDown':'RankingAppPathUnavailable';
    const alertStatus=name=>Object.fromEntries(['firing','resolved'].map(s=>[s,alarms.find(n=>n.labels.alertname===name && n.status===s)?.received??null]));
    const states=Object.fromEntries([diagnosis,'RankingHttpErrors'].map(n=>[n,alertStatus(n)]));
    const first=alarms.find(n=>n.status==='firing');
    const sub=nodes.indexOf(d.leader)+11;
    const consensus=d.topology.every(t=>t.address.split(/\s+/)[0].endsWith('.'+sub) && t.quorum.startsWith('OK'));
    const checks={topology:consensus && d.roles.filter(r=>r.role==='master').length===1 &&
        (d.incident==='node'?d.leader!==d.original && d.topology.every(t=>t.events.some(e=>e.to===d.leader)):d.leader===d.original && d.topology.every(t=>!t.events.some(e=>e.event==='switch-master'))),
        notifications:Object.values(states).every(s=>s.firing && s.resolved)===true, firstAlertWithin10s:!!first && first.received-d.t0<=10000,
        mysqlFallback:!!route,limited:affected.some(r=>r.status===503 && r.code==='RK001'),study:d.study.ok,
        scoreAndRank:finalOK && afterStudy.length>0 && wrongScores===0,replication:d.sequences.mysql===d.sequences.redis && d.sequences.mysql===d.sequences.checkpoint,stable:!!stable};
    return {checks,states,checkedScores:afterStudy.length,wrongScores,firstNotification:first?.received,firstMysql:route?.at,switchAt:events[0]?.utc,
        firstRedis:restored?.at,firstCorrectAck:firstCorrect?.ack,stable,affected:summarize(affected,d.rate*(d.restored-d.t0)/1000),
        http:Object.fromEntries([...new Set(affected.map(s=>s.status))].map(s=>[s,affected.filter(r=>r.status===s).length]))};
}
