import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';

export function summarize(rows, planned) {
    const times = rows.filter(r => r.status === 200).map(r => r.ms).sort((a,b) => a-b);
    const errors = rows.length-times.length;
    const p95 = times[Math.ceil(times.length * .95)-1] ?? null;
    return { planned, sent:rows.length, errors, p95, pass: rows.length >= planned*.95 && errors < rows.length*.01 && p95 !== null && p95 <= 500 };
}

export function traffic(rate, sample) {
    const from = Date.now();
    const rows = [], pending = new Set();
    let slot = 0;
    const timer = setInterval(() => {
        const due = Math.floor((Date.now()-from)*rate/1000);
        if (due <= slot) return;
        // Skip overdue slots instead of replaying a burst after a stalled load generator.
        slot = due;
        const req = sample().then(row => rows.push(row));
        pending.add(req);
        req.finally(() => pending.delete(req));
    }, 2);
    return { from, rows, async stop() { clearInterval(timer); await Promise.all(pending); } };
}

export async function run(ctx) {
    const { root, project, incident, sql, until, request, urls, auth } = ctx;
    const output = path.join(root,'artifacts','rank-incident',project);
    await mkdir(output,{recursive:true});
    console.log('EVIDENCE',output);
    const save = (name,data) => writeFile(path.join(output,name+'.json'),JSON.stringify(data));
    assert.equal(await sql("SELECT COUNT(*) FROM user WHERE role='USER'"), '1');
    await sql("INSERT INTO user (name,nickname,role,department,created_at,updated_at) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<499) SELECT CONCAT('test',i),CONCAT('rank',i),'USER','SOFTWARE',NOW(),NOW() FROM n");
    assert.equal(await sql("SELECT COUNT(*) FROM user WHERE role='USER'"), '500');
    // SQL fixture seeding bypasses the application's outbox. Publish a fresh baseline before measuring.
    const day=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Seoul'}).format(Date.now());
    const published='rank:kumoh:daily:'+day+':published';
    const seedPrimary=await ctx.healthyTopology();
    await ctx.redis(seedPrimary,'DEL',published);
    async function sample() {
        const sent=Date.now(), begin=performance.now();
        try {
            const response=await request(urls.app+'/api/v1/rank/personal/daily',{headers:auth()});
            const {data,code}=JSON.parse(response.body);
            return {sent,ack:Date.now(),ms:Math.round((performance.now()-begin)*10)/10,status:response.status,
                code, score:data?.myRanking?.totalMillis, rank:data?.myRanking?.rank, top:data?.topRanks?.length};
        } catch (err) {
            return {sent,ack:Date.now(),ms:Math.round(performance.now()-begin),status:0,code:err.code ?? err.name};
        }
    }
    await until('500 users in published generation', async () => await ctx.redis(seedPrimary,'HGET',published,'count')==='500');
    const initial=await sample();
    console.log('SEEDED',JSON.stringify(initial));
    await until('authenticated top 100', async () => (await sample()).top === 100);
    if (incident !== 'calibrate') {
        const { scenario } = await import('./scenario.mjs');
        return scenario({...ctx,output,save,sample}, Number(process.argv.find(a=>a.startsWith('--rate='))?.slice(7)));
    }
    const results=[];
    for (const rate of [10,25,50,100]) {
        const load=traffic(rate,sample);
        await sleep(90000);
        await load.stop();
        const rows=load.rows.filter(r=>r.sent>=load.from+30000 && r.sent<load.from+90000);
        const stage={rate,...summarize(rows,rate*60)};
        results.push(stage);
        console.log('CALIBRATION',JSON.stringify(stage));
        await save('calibration',{project,results});
    }
}
