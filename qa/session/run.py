"""Verify a fresh, explicitly selected offline emulator, preserving the installed app across upgrade."""
from pathlib import Path
import subprocess
import os
import sys
import time

adb, serial = sys.argv[1:3]
root=Path(__file__).resolve().parents[2]
release=os.environ.get("QA_RELEASE","1.3")
out=root/f"delivery/v{release}/verification"
out.mkdir(exist_ok=True,parents=True)

def command(*args,timeout=240):
    p=subprocess.run([adb,"-s",serial,*map(str,args)],stdout=subprocess.PIPE,stderr=subprocess.STDOUT,timeout=timeout)
    data=p.stdout.decode("utf8",errors="replace").replace("\r","").strip()
    if p.returncode: raise RuntimeError(data)
    return data

def save(name,data):
    (out/name).write_text(data+"\n",encoding="utf8")
    print(name,data[-220:],flush=True)

def stage(name):
    data=command("shell","am","instrument","-w","-e","stage",name,"local.training.sessionqa/.SessionProbe",timeout=420)
    save(name+".txt",data)
    if "result=PASS "+name not in data: raise RuntimeError(data)

def install(path):
    result=command("install","-r",path)
    if "Success" not in result:raise RuntimeError(result)
    return result

def launch():
    return command("shell","am","start","-W","-n","local.training.log/.MainActivity")

def shot(name):
    data=subprocess.check_output([adb,"-s",serial,"exec-out","screencap","-p"],timeout=60)
    assert data.startswith(b"\x89PNG")
    (out/name).write_bytes(data)

if __name__=="__main__":
    mode=sys.argv[3] if len(sys.argv)>3 else "all"
    if mode in ("all","baseline"):
        for attempt in range(90):
            try:
                if command("shell","am","get-started-user-state","0",timeout=15)=="RUNNING_UNLOCKED": break
            except (RuntimeError,subprocess.TimeoutExpired):pass
            time.sleep(2)
        if mode=="all": install(root/"delivery/v1.2/fitness-log-1.2.apk")
        save("before.txt",command("shell","dumpsys package local.training.log | grep -E 'versionCode=|versionName='; getprop ro.product.model; getprop ro.build.version.sdk"))
        assert "versionName=1.2" in (out/"before.txt").read_text(encoding="utf8")
        install(root/".tools/sessionqa/test.apk")
        launch()
        time.sleep(6)
        stage("baseline")
    if mode in ("all","upgrade"):
        save("install.txt",install(root/f"delivery/v{release}/fitness-log-{release}.apk"))
        path=command("shell","pm","path","local.training.log").split("package:")[1]
        save("after.txt",command("shell","dumpsys package local.training.log | grep -E 'versionCode=|versionName='")+"\n"+command("shell","sha256sum",path))
        stage("timeline")
        command("shell","am","force-stop","local.training.log")
        stage("restart")
        launch()
        time.sleep(5)
        shot("active.png")
    if mode=="all" or mode not in ("baseline","upgrade"):
        stages=["summary","invalid","home","controls","history"] if mode=="all" else [mode]
        if mode=="all" and release=="1.4":
            stages=["keyboard","summary","invalid","touch","accessibility","visuals","names","restore","layout","controls","history","pages","home","stationary","largeReach","renamedCurve"]
        for name in stages:
            if name=="restore":command("shell","am","force-stop","local.training.log")
            if name=="summary":
                command("shell","wm","size","360x800")
                command("shell","wm","density","160")
            stage(name)
            files={"summary":["01-normal-rest","02-shoulder-bench-rest","03-pin-kg","04-pin-lb"],
                   "invalid":["05-invalid"],"home":["06-home"],"controls":[],"history":["07-history"]}
            if name=="pages":files[name]=[f"{page}-{width}" for width in (360,390) for page in ("home","rotation","library","history","body","photos","trends","report")]
            if name=="visuals":files[name]=[f"{page}-{mode}" for mode in ("light-360","dark-390","large-360") for page in ("home","training","menu")]
            if name=="accessibility":files[name]=["touch-sheet-final"]
            if name=="touch":files[name]=["touch-drag","touch-sheet"]
            if name=="renamedCurve":files[name]=["rename-search-original","rename-curve"]
            if name=="largeReach":files[name]=["large-home-targets","large-save-sheet","large-training-targets","large-training-updated"]
            if name=="layout":files[name]=["modules-360"]
            if name=="names":files[name]=["rename-session"]
            for file in files.get(name,[]):
                command("pull","/sdcard/Android/data/local.training.log/files/"+file+".png",out/(file+".png"))
