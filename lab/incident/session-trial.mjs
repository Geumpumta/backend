import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { setTimeout as sleep } from 'node:timers/promises';
import { traffic, summarize } from './run.mjs';

const lockQuery = `
SELECT UNIX_TIMESTAMP(NOW(3))*1000,
 (SELECT VARIABLE_VALUE FROM performance_schema.global_status WHERE VARIABLE_NAME='Innodb_row_lock_waits'),
 (SELECT VARIABLE_VALUE FROM performance_schema.global_status WHERE VARIABLE_NAME='Innodb_row_lock_time'),
 (SELECT COUNT(*) FROM performance_schema.data_lock_waits w JOIN performance_schema.data_locks l
  ON l.ENGINE=w.ENGINE AND l.ENGINE_LOCK_ID=w.REQUESTING_ENGINE_LOCK_ID
  WHERE l.OBJECT_SCHEMA='ranklab' AND l.OBJECT_NAME='user_session'),
 (SELECT COALESCE(SUM(COUNT_STAR),0) FROM performance_schema.events_statements_summary_by_digest
  WHERE SCHEMA_NAME='ranklab' AND LOWER(DIGEST_TEXT) REGEXP '^update .*user_session'),
 (SELECT COALESCE(SUM(SUM_TIMER_WAIT),0)/1000000000 FROM performance_schema.events_statements_summary_by_digest
  WHERE SCHEMA_NAME='ranklab' AND LOWER(DIGEST_TEXT) REGEXP '^update .*user_session')`;

export async function sessionTrial(ctx) {
    const {arm, project, root, compose, request, urls, sql, redis, until, healthyTopology} = ctx;
    const output = path.join(root, 'artifacts', 'rank-session', project);
    await mkdir(output,{recursive:true});
    const tokens = (await compose('exec','-T','app','cat','/run/rank-test/arms')).split(/\r?\n/);
    assert.equal(new Set(tokens).size,25);
    assert.equal(await sql("SELECT COUNT(*) FROM user WHERE role='USER'"),'25');
    await sql("INSERT INTO user (name,nickname,role,department,created_at,updated_at) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<475) SELECT CONCAT('bg',i),CONCAT('bg',i),'USER','SOFTWARE',NOW(),NOW() FROM n");
    const original = await healthyTopology();
    const day = new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Seoul'}).format(Date.now());
    const published = 'rank:kumoh:daily:'+day+':published';
    await redis(original,'DEL',published);
    await until('published 500 users',async()=>await redis(original,'HGET',published,'count')==='500');
    const studyId = await ctx.start();
    const learner = Number(await sql('SELECT user_id FROM study_session WHERE id='+studyId));
    let seq=0;
    async function sample(forcedActor) {
        const id=++seq, actor=forcedActor??((id-1)%arm);
        const sent=Date.now(), begin=performance.now();
        try {
            const r=await request(urls.app+'/api/v1/rank/personal/daily',{
                headers:{Authorization:'Bearer '+tokens[actor],'X-Lab-Request':String(id)}});
            const body=JSON.parse(r.body);
            return {id,actor,sent,ack:Date.now(),ms:performance.now()-begin,status:r.status,
                score:body.data?.myRanking?.totalMillis,rank:body.data?.myRanking?.rank,top:body.data?.topRanks?.length};
        } catch { return {id,actor,sent,ack:Date.now(),ms:performance.now()-begin,status:0}; }
    }
    const timingFile=()=>compose('exec','-T','app','cat','/run/rank-test/times.csv');
    for(let i=0;i<25;i++) await until('authenticated fixture '+i,async()=>(await sample(i)).status===200);
    await until('request-level probes for authentication, pool and Redis',async()=>{
        await sample(0);
        return (await timingFile()).split(/\r?\n/).some(line=>{
            const v=line.split(',').map(Number);
            return v[1]===200 && v[3]===1 && v[5]>=1 && v[7]===1 && v[9]===1;
        });
    });
    const locks=async()=>{
        const value=await compose('exec','-T','db','sh','-c','MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql -N -B -u root ranklab -e "$1"','sql',lockQuery);
        const [at,waits,waitMs,sessionWaiters,updates,updateMs]=value.split(/\s+/).map(Number);
        assert.ok([at,waits,waitMs,sessionWaiters,updates,updateMs].every(Number.isFinite),'lock counters unavailable');
        return {at,waits,waitMs,sessionWaiters,updates,updateMs};
    };
    await locks();
    console.log('Probes ready, warming for 90 s:',project,'sessions',arm);
    const warm=traffic(25,sample);
    try { await sleep(90000); } finally { await warm.stop(); }
    const db=[],dbErrors=[];
    let monitoring=true;
    async function monitor(){
        while(monitoring) {
            try {db.push(await locks());} catch {dbErrors.push(Date.now());}
            if(monitoring) await sleep(700);
        }
    }
    const watcher=monitor();
    const load=traffic(25,sample);
    let t0,paused,release,restored,end,study;
    try {
        await sleep(60000);
        console.log('Baseline',project,JSON.stringify(summarize(load.rows,1500)));
        t0=Date.now();
        try {
            await compose('pause',original);
            paused=Date.now();
            await sleep(2000);
            const sent=Date.now();
            try { await ctx.post('end',{studySessionId:studyId}); study={sent,ack:Date.now(),ok:true}; }
            catch { study={sent,ack:Date.now(),ok:false}; }
            await sleep(Math.max(0,paused+30000-Date.now()));
        } finally {
            release=Date.now();
            await compose('unpause',original);
            restored=Date.now();
        }
        await sleep(60000);
        end=Date.now();
    } finally { monitoring=false; await Promise.all([load.stop(),watcher]); }
    const leader=await healthyTopology();
    const [events,series,raw,score,primarySequence,dbSequence,applied]=await Promise.all([
        ctx.sentinelEvents(t0),ctx.measurementSeries(load.from,end),timingFile(),ctx.completed(learner),
        ctx.cursor(leader),ctx.clock(),ctx.checkpoint()]);
    const samples=load.rows.filter(r=>r.sent<end).sort((a,b)=>a.id-b.id);
    const ids=new Set(samples.map(r=>r.id));
    const traces=[],certificates=[];
    for(const line of raw.split(/\r?\n/)) {
        if(line.startsWith('certified,')) {certificates.push(Number(line.split(',')[1]));continue;}
        const [id,status,totalNs,authN,authNs,poolN,poolNs,readN,readNs,hits]=line.split(',').map(Number);
        if(ids.has(id)) traces.push({id,status,totalNs,authN,authNs,poolN,poolNs,readN,readNs,hits});
    }
    const final=await sample(0);
    const result={arm,project,rate:25,from:load.from,t0,paused,release,restored,end,original,leader,events,
        study,score,final,primarySequence,dbSequence,applied,db,dbErrors,series,samples,traces,certificates};
    const file=path.join(output,'session-trial.json.gz');
    await writeFile(file,gzipSync(JSON.stringify(result)));
    console.log('SESSION_TRIAL',file,JSON.stringify({arm,requests:samples.length,traces:traces.length,original,leader,score,final:final.score}));
    assert.ok(events.some(e=>e.to===leader) && leader!==original && study.ok && score>0 && final.score===score && final.rank===1);
    assert.ok(primarySequence===dbSequence && dbSequence===applied);
    assert.ok(db.length>5 && traces.length>=samples.filter(s=>s.status>0).length*.99);
}
