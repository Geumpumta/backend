import path from 'node:path';
import { mkdtemp, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';

const ds={type:'datasource',uid:'grafana'};
const colors=['#FFA568','#67D6A6','#86B7FF','#F2D66D'];
const kst=t=>new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Seoul',hour:'2-digit',minute:'2-digit',second:'2-digit',fractionalSecondDigits:3}).format(t);
export async function capture(ctx,d,result) {
    const {dashboard}=await ctx.json(ctx.urls.grafana+'/api/dashboards/uid/ranking-server-metrics');
    const panels=[{id:1,type:'text',title:'실험 구간 · 한국 시각',gridPos:{x:0,y:0,w:24,h:3},options:{mode:'markdown',
        content:'**'+(d.incident==='node'?'Primary 무응답':'앱 연결 경로 차단')+'　'+d.rate+' 요청/초　｜　'+kst(d.from)+' ~ '+kst(d.end)+'**　　주입 '+kst(d.t0)+'　해제 '+kst(d.release)+(result.firstNotification?'　첫 알림 '+kst(result.firstNotification):'　알림 미수신')}}];
    function graph(title,unit,lines,step=false) {
        const i=panels.length-1;
        panels.push({id:i+2,type:'timeseries',title,datasource:ds,gridPos:{x:(i%2)*12,y:3+6*Math.floor(i/2),w:12,h:6},
            fieldConfig:{defaults:{unit,min:0,custom:{drawStyle:'line',lineWidth:2,showPoints:'never',lineInterpolation:step?'stepAfter':'linear',spanNulls:false}},overrides:[]},
            targets:lines.map(([name,rows],j)=>{
                const refId=String.fromCharCode(65+j);
                return {refId,datasource:ds,queryType:'snapshot',snapshot:[{schema:{refId,fields:[
                    {name:'Time',type:'time',typeInfo:{frame:'time.Time'}},{name,type:'number',typeInfo:{frame:'float64'},config:{displayName:name,color:{mode:'fixed',fixedColor:colors[j]}}}]},
                    data:{values:[rows.map(r=>r[0]),rows.map(r=>r[1])]}}]};
            })});
    }
    const observed=row=>row.values.map(([s,v])=>[Math.round(s*1000),Number(v)]).filter(([t])=>t>=d.from&&t<=d.end);
    const gaps=rows=>rows.flatMap((r,i)=>i && r[0]-rows[i-1][0]>3000?[[rows[i-1][0]+2000,null],r]:[r]);
    const points=row=>gaps(observed(row));
    const metric=name=>d.series.filter(r=>r.metric.__name__===name);
    const one=(name,label)=>[label,points(metric(name)[0])];
    graph('Redis 노드 응답 · A/B/C', 'short',metric('redis_up').map(r=>[r.metric.node,points(r)]),true);
    panels.at(-1).fieldConfig.overrides=['redis-a','redis-b','redis-c'].map((name,i)=>({matcher:{id:'byName',options:name},properties:[
        {id:'custom.lineWidth',value:[8,4,2][i]},...(i===2?[{id:'custom.lineStyle',value:{fill:'dash',dash:[8,6]}}]:[])]}));
    const leader=n=>['redis-a','redis-b','redis-c'].indexOf(n)+1;
    graph('앱 경로와 Sentinel 지정 Primary', 'short',[one('rank_app_redis_ping_up','앱 PING (0/1)'),['Primary (A=1, B=2, C=3)',[
        [d.from,leader(d.original)],...d.topology[0].events.filter(e=>e.to).map(e=>[Date.parse(e.utc),leader(e.to)]),[d.end,leader(d.leader)]]]],true);
    const buckets=[];
    for(let t=d.from;t+1000<=d.end;t+=1000) buckets.push([t+1000,d.samples.filter(r=>r.ack>=t&&r.ack<t+1000)]);
    graph('일간 랭킹 응답 · 1초당 건수','reqps',[200,503,0].map(status=>[status?'HTTP '+status:'전송 오류',buckets.map(([t,rs])=>[t,rs.filter(r=>r.status===status).length])]));
    graph('일간 랭킹 왕복 시간 · 1초 구간 p95','ms',[200,503].map(status=>['HTTP '+status,buckets.map(([t,rs])=>{
        const v=rs.filter(r=>r.status===status).map(r=>r.ms).sort((a,b)=>a-b);return [t,v[Math.ceil(v.length*.95)-1]??null];})]));
    graph('앱 CPU · 프로세스 사용률','percentunit',[one('process_cpu_usage','앱 CPU')]);
    graph('Tomcat 및 DB · 동시 사용','short',[one('tomcat_threads_busy_threads','업무 스레드'),one('hikaricp_connections_active','앱 DB 연결'),one('hikaricp_connections_pending','연결 대기'),['MySQL 실행 스레드',d.host.map(h=>[h.at,h.mysqlThreads])]],true);
    const marks=[[d.from,0],[d.t0,1],[d.release,0],[d.end,0]];
    graph('주입 및 웹훅 수신 · 1 = 활성','short',[['장애 주입',marks],...Object.entries(result.states).map(([n,s])=>[n,[[d.from,0],...(s.firing?[[s.firing,1]]:[]),...(s.resolved?[[s.resolved,0]]:[]),[d.end,s.firing&&!s.resolved?1:0]]])],true);
    graph('컨테이너 CPU · Docker 기준','percent',['app','redis-a','redis-b','redis-c'].map(n=>[n,d.host.flatMap(h=>{
        const r=h.stats.find(s=>s.Name===d.project+'-'+n+'-1');return r?[[h.at,parseFloat(r.CPUPerc)]]:[];})]));
    const overview=panels.splice(1);
    const routes=['redis','mysql','none'].map(p=>[p,buckets.map(([t])=>[t,d.routes.filter(r=>r.path===p && r.at>=t-1000 && r.at<t).length])]);
    graph('앱 랭킹 조회 경로 · 1초당 건수','reqps',routes);
    graph('앱 경로 Redis 탐색 및 PING 소요 시간','s',[one('rank_app_redis_probe_seconds','탐색 + PING')]);
    function summed(name,label,scale) {
        const sums=new Map();
        for(const series of metric(name)) for(const [t,v] of observed(series)) sums.set(t,(sums.get(t)||0)+v*scale);
        return [label,gaps([...sums].sort((a,b)=>a[0]-b[0]))];
    }
    graph('JVM 힙 사용량','bytes',[summed('jvm_memory_used_bytes','사용 힙',1)]);
    graph('JVM GC 누적 정지 시간','ms',[summed('jvm_gc_pause_seconds_sum','누적 GC',1000)],true);
    graph('Redis · 연결된 Replica 수','short',metric('redis_connected_slaves').map(r=>[r.metric.node,points(r)]),true);
    graph('Redis · 거부된 연결 누적','short',metric('redis_rejected_connections_total').map(r=>[r.metric.node,points(r)]),true);
    const memory=['app','redis-a','redis-b','redis-c'].map(n=>[n,d.host.flatMap(h=>{
        const value=h.stats.find(s=>s.Name===d.project+'-'+n+'-1')?.MemUsage;
        const match=/^([\d.]+)([KMG]iB|B)/.exec(value??'');
        return match?[[h.at,Number(match[1])*({B:1,KiB:1024,MiB:1048576,GiB:1073741824}[match[2]])]]:[];
    })]);
    graph('컨테이너 메모리 · Docker 기준','bytes',memory);
    graph('노드별 수집 성공 · exporter up','short',metric('up').filter(r=>r.metric.job==='rank-redis')
        .filter((r,i,a)=>a.findIndex(s=>s.metric.node===r.metric.node)===i).map(r=>[r.metric.node,points(r)]),true);
    const resources=panels.splice(1);
    for(const [filename,body] of [['grafana',overview],['resources',resources]]) {
    const board={...dashboard,title:'일간 랭킹 고부하 장애 실측',timezone:'Asia/Seoul',refresh:'',time:{from:new Date(d.from).toISOString(),to:new Date(d.end).toISOString()},annotations:{list:[]},panels:[panels[0],...body]};
    const saved=await ctx.snapshot(board);
    const url=ctx.urls.grafana+'/dashboard/snapshot/'+saved.key+'?from='+d.from+'&to='+d.end+'&kiosk';
    const profile=await mkdtemp(path.join(tmpdir(),'ranking-incident-chrome-'));
    const png=path.join(ctx.output,filename+'.png');
    try {
        await ctx.exec(process.env.CHROME_PATH??'C:/Program Files/Google/Chrome/Application/chrome.exe',
            ['--headless=new','--disable-gpu','--no-first-run','--hide-scrollbars','--window-size=1580,1240','--virtual-time-budget=16000','--user-data-dir='+profile,'--screenshot='+png,url],{windowsHide:true,timeout:60000});
        if((await stat(png)).size<15000) throw Error('Grafana screenshot is incomplete');
    } finally {await rm(profile,{recursive:true,force:true,maxRetries:3});}
    }
}
