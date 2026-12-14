"""Audit the installed release timer on a fresh Android 13 test device.

Install the signed release plus qa/domain/build.ps1's test.apk, then run:
  python qa/timer_retest.py <adb> <serial> <new-output-directory>
Read the four PNG labels in order as HH:MM:SS/rest-seconds, then score with:
  python qa/timer_retest.py score <output-directory> <before1> <before2> <after1> <after2>
"""
import base64
import hashlib
import json
import math
from pathlib import Path
import subprocess
import sys

RELEASE_SHA256 = "d5a0b915437a5a17ffc94913c2a783994a023f446b5e44eb9963c778a4a41987"
RUNNER = "local.training.domainqa/.TimerProbe"

def score(out, readings):
    events = [json.loads(line) for line in (out / "events.jsonl").read_text(encoding="utf-8").splitlines()]
    samples = [e for e in events if e["kind"] == "frame"]
    assert [s["name"] for s in samples] == ["before-1", "before-2", "after-1", "after-2"]
    assert len(readings) == len(samples)
    results = []
    trained = []
    rests = []
    for sample, pair in zip(samples, readings):
        duration, seconds = pair.split("/")
        h, m, s = map(int, duration.split(":"))
        observed = int(seconds)
        active = h * 3600 + m * 60 + s
        trained.append(active)
        rests.append(observed)
        start = sample["db"]["started_ms"]
        train_lo = (sample["copy_start_ms"] - start) // 1000
        train_hi = (sample["copy_end_ms"] - start) // 1000
        deadline = sample["db"]["deadline_ms"]
        lo = max(0, math.ceil((deadline - sample["copy_end_ms"]) / 1000))
        hi = max(0, math.ceil((deadline - sample["copy_start_ms"]) / 1000))
        # Rounded integral seconds and a previously drawn frame can differ by one tick.
        error = max(lo - observed, observed - hi, 0)
        results.append(dict(frame=sample["name"], displayed_s=observed, expected_range_s=[lo, hi],
                            distance_from_range_s=error, displayed_trained_s=active, expected_trained_range_s=[train_lo, train_hi],
                            training_distance_s=max(train_lo-active, active-train_hi, 0), copy_window_ms=sample["copy_end_ms"]-sample["copy_start_ms"]))
    passed = all(max(r["distance_from_range_s"], r["training_distance_s"]) <= 1 and 0 <= r["copy_window_ms"] <= 1000 for r in results)
    passed = passed and all(x > y > 0 for x, y in zip(rests, rests[1:]))
    passed = passed and all(x < y for x, y in zip(trained, trained[1:]))
    pre, post = samples[1], samples[2]
    pair = {
        "from": pre["name"], "to": post["name"],
        "display_drop_s": rests[1] - rests[2], "display_training_increase_s": trained[2] - trained[1],
        "wall_delta_bounds_ms": [post["copy_start_ms"] - pre["copy_end_ms"],
                                 post["copy_end_ms"] - pre["copy_start_ms"]],
        "monotonic_delta_bounds_ms": [post["elapsed_start_ms"] - pre["elapsed_end_ms"],
                                      post["elapsed_end_ms"] - pre["elapsed_start_ms"]]
    }
    report = {"pass": passed, "samples":results, "across_stop":pair}
    (out / "frame-check.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(json.dumps(report, indent=2))
    return 0 if passed else 1

def run(adb, serial, out):
    out.mkdir(parents=True, exist_ok=False)
    conn = [adb, "-s", serial]
    log = (out / "instrumentation.txt").open("w", encoding="utf-8", buffering=1)
    data = (out / "events.jsonl").open("w", encoding="utf-8", buffering=1)
    def shell(command):
        return subprocess.check_output(conn + ["shell", command], timeout=120).decode("utf-8",errors="replace").strip()
    metadata = shell("getprop ro.product.model; getprop ro.build.version.sdk; getprop ro.build.fingerprint; "
                "dumpsys package local.training.log | grep versionName; "
                "sha256sum \"$(pm path local.training.log | cut -c9-)\"")
    print(metadata,file=log)
    assert RELEASE_SHA256 in metadata,"Installed release hash differs"
    entries = []
    for phase in ["setup", "before", "after"]:
        cmd = conn + ["shell","am","instrument","-r","-w","-e","phase",phase,RUNNER]
        print(" ".join(cmd),file=log)
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                text=True, encoding="utf-8", errors="replace", bufsize=1)
        complete = False
        for line in proc.stdout:
            marker = "INSTRUMENTATION_STATUS: timer="
            if not line.startswith(marker):
                print(line.rstrip(),file=log)
                continue
            e = json.loads(line[len(marker):])
            if "png" in e:
                png = base64.b64decode(e.pop("png"),validate=True)
                assert png.startswith(b"\x89PNG\r\n\x1a\n")
                (out / (e["name"] + ".png")).write_bytes(png)
                e["png_sha256"] = hashlib.sha256(png).hexdigest()
            entries.append(e)
            print(json.dumps(e,ensure_ascii=False),file=data)
            print(e["kind"],phase,e.get("name",""),flush=True)
            if e["kind"] == "await_force_stop":
                # The instrumented release is still running until this explicit external command.
                stop = shell("echo pre_wall_ms=$(date +%s%3N) pre_pid=$(pidof local.training.log); "
                             "am force-stop --user 0 local.training.log; "
                             "echo post_wall_ms=$(date +%s%3N) post_pid=$(pidof local.training.log)")
                (out / "force-stop.txt").write_text(stop+"\n",encoding="utf-8")
                assert f'pre_pid={e["pid"]}' in stop and stop.endswith("post_pid="),stop
                complete = True
            if e["kind"] == "complete":
                complete = True
        proc.wait(timeout=120)
        if not complete:
            raise RuntimeError("Phase failed: "+phase+" (see instrumentation.txt)")
    frames = [e for e in entries if e["kind"]=="frame"]
    assert len(frames)==4
    assert all(e["db"]==frames[0]["db"] for e in frames)
    assert frames[0]["db"]["sets"]==[["卧推",1,"40",8],["卧推",2,"42.5",6]]
    assert frames[0]["pid"] != frames[-1]["pid"]
    print("PASS same workout, entries and deadline across explicit force-stop and new PID",file=log)
    return 0

if __name__ == "__main__":
    if sys.argv[1]=="score":
        sys.exit(score(Path(sys.argv[2]),sys.argv[3:]))
    sys.exit(run(sys.argv[1],sys.argv[2],Path(sys.argv[3])))
