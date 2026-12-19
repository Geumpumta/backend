"""Read one or more archived runs. Four ABBA inputs also produce a comparison figure with --figure."""
import argparse
import gzip
import json
import math
from pathlib import Path


def percentile(values, fraction=.95):
    ordered = sorted(values)
    return round(ordered[math.ceil(len(ordered) * fraction) - 1], 2) if ordered else None


def window(run, start, end):
    http = [s for s in run["samples"] if start <= s["sent"] < end]
    success = [s for s in http if s["status"] == 200]
    traces = run["_traces"]
    matched = [traces[s["id"]] for s in success if s["id"] in traces]
    failed = [traces[s["id"]] for s in http if s["status"]==503 and s["id"] in traces]
    client = percentile(s["ms"] for s in success)
    tail = [traces[s["id"]] for s in success if s["ms"] >= client and s["id"] in traces]
    db = [s for s in run["db"] if start <= s["at"] < end]
    def peak(name):
        return max((float(value) for series in run["series"] if series["metric"]["__name__"] == name
                    for timestamp, value in series["values"] if start <= timestamp * 1000 < end), default=None)

    def duration(key, count, selected=matched):
        return percentile(t[key] / 1e6 for t in selected if t[count])

    def delta(key):
        return round(db[-1][key] - db[0][key], 2) if len(db) >= 2 else None

    updates = delta("updates")
    update_ms = delta("updateMs")
    return {"sent": len(http), "ok": len(success), "over500":sum(s["ms"]>500 for s in success),
            "unavailable": sum(s["status"] == 503 for s in http),
            "otherErrors": sum(s["status"] not in (200, 503) for s in http), "tracedOk": len(matched),
            "redisHits": sum(t["hits"] > 0 for t in matched),
            "http": client, "auth": duration("authNs", "authN"), "pool": duration("poolNs", "poolN"),
            "redis": duration("readNs", "hits"), "poolPeak": peak("hikaricp_connections_pending"),
            "activePeak": peak("hikaricp_connections_active"), "busyPeak": peak("tomcat_threads_busy_threads"),
            "unavailableWithRead":sum(t["readN"]>0 for t in failed),
            "unavailableWithoutRead":sum(t["readN"]==0 for t in failed),
            "failedReadMs":duration("readNs","readN",failed),
            "lockCount": delta("waits"), "lockMs": delta("waitMs"),
            "sessionWaiterSamples": sum(s["sessionWaiters"] > 0 for s in db),
            "sessionWaitersMax": max((s["sessionWaiters"] for s in db), default=None),
            "dbSamples": len(db), "dbCoverageSeconds": round((db[-1]["at"]-db[0]["at"])/1000,1) if db else 0,
            "updateCount": updates, "avgUpdateMs": round(update_ms/updates, 2) if updates else None,
            "slowN":len(tail), "slowAuthShare":percentile((100*t["authNs"]/t["totalNs"] for t in tail), .5)}


def analyze(run):
    traces = {t["id"]: t for t in run["traces"]}
    run["_traces"] = traces
    assert len(traces) == len(run["traces"])
    for sample in run["samples"]:
        trace = traces.get(sample["id"])
        if trace and sample["status"] > 0:
            assert sample["status"] == trace["status"]
            assert trace["authN"] == 1 and trace["poolN"] >= 1
            assert 0 <= trace["poolNs"] <= trace["authNs"] <= trace["totalNs"]
    switch = next(e for e in run["events"] if e["event"] == "switch-master")
    from datetime import datetime
    switched = datetime.fromisoformat(switch["utc"].replace("Z","+00:00")).timestamp()*1000
    first_redis = min((s["ack"] for s in run["samples"] if s["sent"] >= switched and s["status"]==200
                       and traces.get(s["id"],{}).get("hits",0)), default=None)
    first_cert = next((t for t in run["certificates"] if t >= run["t0"]), None)
    first_after_cert = min((s["ack"] for s in run["samples"] if first_cert is not None and s["sent"] >= first_cert
                            and s["status"] == 200 and traces.get(s["id"],{}).get("hits",0)), default=None)
    roles = [(series["metric"]["node"], series["metric"]["role"], at*1000) for series in run["series"]
             if series["metric"]["__name__"] == "redis_instance_info" for at,_ in series["values"]]
    old_master = max((at for n,role,at in roles if n==run["original"] and role=="master" and at>=run["restored"]), default=None)
    old_replica = min((at for n,role,at in roles if n==run["original"] and role=="slave" and at>=run["t0"]), default=None)
    recovery_good = None
    for start in range(run["restored"],run["end"]-30000+1,1000):
        groups = [[s for s in run["samples"] if start+step <= s["sent"] < start+step+10000] for step in (0,10000,20000)]
        if all(len(g)>=238 and sum(s["status"]!=200 for s in g)<len(g)*.01
               and percentile(s["ms"] for s in g if s["status"]==200)<=500 for g in groups):
            recovery_good=round((start+30000-run["restored"])/1000,1)
            break
    after_study = [s for s in run["samples"] if s["sent"] >= run["study"]["ack"] and s["status"] == 200]
    wrong = sum(s.get("score") != (run["score"] if s["actor"]==0 else 0)
                or s.get("rank") != (1 if s["actor"]==0 else 2) or s.get("top") != 100 for s in after_study)
    def seconds(at):
        return round((at-run["t0"])/1000,3) if at is not None else None
    return {"arm":run["arm"], "project":run["project"], "from":run["from"], "t0":run["t0"],
            "restored":run["restored"], "end":run["end"], "leader":run["leader"],
            "switchSec":seconds(switched),"certSec":seconds(first_cert),"redisSec":seconds(first_redis),
            "postCertSec":seconds(first_after_cert),"oldMasterSec":seconds(old_master),"oldReplicaSec":seconds(old_replica),
            "normalAfterRelease":recovery_good,
            "joined":len(traces),"total":len(run["samples"]),"dbErrors":len(run["dbErrors"]),
            "checkedAfterStudy":len(after_study),"wrongAfterStudy":wrong,
            "sequences":[run["dbSequence"],run["applied"],run["primarySequence"]],
            "baseline":window(run,run["from"],run["t0"]), "fault":window(run,run["t0"],run["restored"]),
            "after":window(run,run["restored"],run["end"]), "tail":window(run,run["restored"]+40000,run["end"])}


def figure(runs, output):
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    from matplotlib import font_manager
    if any(f.name == "Malgun Gothic" for f in font_manager.fontManager.ttflist):
        plt.rcParams["font.family"] = "Malgun Gothic"
    plt.rcParams["axes.unicode_minus"] = False
    fig, axes = plt.subplots(4, 2, figsize=(11, 10.5), sharex=True, sharey="row")
    colors = {1:"#a43d24",25:"#167285"}
    metrics = [("http","성공 HTTP 왕복"), ("auth","세션 검증 트랜잭션"), ("pool","인증 중 DB 연결 획득"), ("redis","성공한 Redis 랭킹 읽기")]
    maxima = [500,0,0,0]
    for column, pair in enumerate((runs[:2], runs[2:])):
        axes[0,column].set_title(("1차 비교　1 → 25세션","2차 비교　25 → 1세션")[column], loc="left", fontsize=13)
        for number, run in enumerate(pair, start=column*2+1):
            start=run["restored"]
            points=[window(run,start+i*5000,start+(i+1)*5000) for i in range(12)]
            for row,(metric,label) in enumerate(metrics):
                ax=axes[row,column]
                ax.plot(range(5,61,5), [p[metric] for p in points], linewidth=2, color=colors[run["arm"]],
                        label=f'{number}회 · {run["arm"]}세션')
                maxima[row] = max(maxima[row], max((p[metric] for p in points if p[metric] is not None), default=0))
                if not column: ax.set_ylabel(label+"\np95 (ms)")
                ax.grid(axis="y", alpha=.22)
                ax.spines[["right","top"]].set_visible(False)
        axes[0,column].legend(frameon=False,loc="upper right")
        axes[0,column].axhline(500,linewidth=1,linestyle="--",color="#666666")
        axes[-1,column].set_xticks(range(0,61,10))
        axes[-1,column].set_xlabel("기존 Primary 정지 해제 후 경과 시간 (초)")
    for ax, maximum in zip(axes[:,0], maxima):
        ax.set_ylim(0, max(.1, maximum*1.1))
    fig.suptitle("같은 25 RPS에서 로그인 세션 수에 따른 회복 지연", fontsize=18, x=.08, ha="left")
    fig.text(.08,.937,"각 점은 직전 5초에 보낸 요청의 p95. 첫 줄의 점선은 HTTP 500ms 기준. 각 행의 두 그래프는 같은 눈금을 쓴다.",fontsize=10)
    fig.subplots_adjust(top=.885,bottom=.07,left=.13,right=.97,wspace=.12,hspace=.38)
    fig.savefig(output,dpi=155,facecolor="white")
    plt.close(fig)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archives", nargs="+", type=Path)
    parser.add_argument("--figure", type=Path)
    args=parser.parse_args()
    runs = []
    for file in args.archives:
        with gzip.open(file, "rt", encoding="utf-8") as stream:
            runs.append(json.load(stream))
    print(json.dumps([analyze(r) for r in runs], ensure_ascii=True))
    if args.figure:
        assert [r["arm"] for r in runs] == [1,25,25,1]
        figure(runs,args.figure)
