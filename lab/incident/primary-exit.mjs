import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { traffic } from './run.mjs';

export async function runPrimaryExit(ctx) {
    const {root, project, compose, sql, healthyTopology, redis, until, urls, request} = ctx;
    const output = path.join(root, 'artifacts', 'rank-incident', project);
    await mkdir(output, {recursive:true});
    const save = (name, data) => writeFile(path.join(output, name+'.json'), JSON.stringify(data));
    const tokens = (await compose('exec','-T','app','cat','/run/rank-test/arms')).split(/\r?\n/);
    assert.equal(new Set(tokens).size,25);
    const accountRecovery = process.argv.includes('--account-recovery');
    const rate = accountRecovery ? 10 : 25;
    // The fixture issues one token per numbered trial user in this same order.
    const accounts = (await sql("SELECT id FROM user WHERE provider_id REGEXP '^trial-[0-9]+$' ORDER BY CAST(SUBSTRING(provider_id,7) AS UNSIGNED)")).split(/\r?\n/).map(Number);
    assert.equal(accounts.length, tokens.length);
    assert.equal(new Set(accounts).size, 25);
    assert.equal(await sql("SELECT COUNT(*) FROM user WHERE role='USER'"),'25');
    await sql("INSERT INTO user (name,nickname,role,department,created_at,updated_at) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<475) SELECT CONCAT('bg',i),CONCAT('bg',i),'USER','SOFTWARE',NOW(),NOW() FROM n");
    const original = await healthyTopology();
    const day = new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Seoul'}).format(Date.now());
    const published = 'rank:kumoh:daily:'+day+':published';
    await redis(original,'DEL',published);
    await until('500 ranked users', async()=>await redis(original,'HGET',published,'count')==='500');
    let sequence = 0;
    async function sample() {
        const id = ++sequence, sent = Date.now(), start = performance.now();
        const slot = (id-1)%tokens.length, account = accounts[slot];
        try {
            const r = await request(urls.app+'/api/v1/rank/personal/daily',{headers:{
                Authorization:'Bearer '+tokens[slot],'X-Lab-Request':String(id)}});
            const body = JSON.parse(r.body);
            return {id,account,returnedUser:body.data?.myRanking?.userId,sent,ack:Date.now(),ms:performance.now()-start,status:r.status,code:body.code,
                top:body.data?.topRanks?.length, rank:body.data?.myRanking?.rank};
        } catch { return {id,account,sent,ack:Date.now(),ms:performance.now()-start,status:0}; }
    }
    const inbox = 'http://'+await compose('port','app','9125');
    await until('top 100 from actual API', async()=>(await sample()).top===100);
    await save('environment',{project,urls,inbox,day,rate,users:500,sessions:tokens.length,accountRecovery});
    console.log('Live dashboard',urls.grafana+'/d/ranking-server-metrics', 'warming up');
    const warm = traffic(rate,sample);
    try { await sleep(90000); } finally { await warm.stop(); }
    const { runMatrix } = await import('./primary-exit-matrix.mjs');
    await runMatrix({...ctx,output,save,sample,inbox,rate,accountRecovery});
}
