"""Run against a fresh isolated API 28 emulator. Creates a synthetic v1.1 workout and performs an in-place upgrade."""
import pathlib
import subprocess
import sys
import time

adb, serial = sys.argv[1:3]
root = pathlib.Path(__file__).resolve().parents[2]
out = root / "delivery/v1.2/verification"
out.mkdir(parents=True, exist_ok=True)

def run(*args, timeout=240):
    proc = subprocess.run([adb, "-s", serial, *map(str,args)], stdout=subprocess.PIPE, stderr=subprocess.STDOUT,timeout=timeout)
    text = proc.stdout.decode("utf-8", errors="replace").strip()
    if proc.returncode:
        raise RuntimeError(text)
    return text

def stage(name):
    text=run("shell","am","instrument","-w","-e","stage",name,"local.training.catalogqa/.CatalogProbe",timeout=380)
    (out/(name+".txt")).write_text(text+"\n",encoding="utf8")
    if "result=PASS "+name not in text:
        raise RuntimeError(text)
    print(text,flush=True)

def package():
    props=run("shell","dumpsys","package","local.training.log")
    return "\n".join(line.strip() for line in props.splitlines() if "versionCode=" in line or "versionName=" in line)

def install(path):
    text=run("install","-r",path)
    if "Success" not in text:
        raise RuntimeError(text)
    return text

def launch():
    run("shell","am","start","-n","local.training.log/.MainActivity")

def upgrade():
    model=run("shell","getprop","ro.product.model")
    api=run("shell","getprop","ro.build.version.sdk")
    before=package()
    assert "versionName=1.1" in before
    stage("baseline")
    installation=install(root/"delivery/v1.2/fitness-log-1.2.apk")
    after=package()
    assert "versionName=1.2" in after
    (out/"upgrade.txt").write_text(f"{serial} {model} API {api}\n{before}\nadb install -r fitness-log-1.2.apk\n{installation}\n{after}\n",encoding="utf8")
    launch()
    stage("upgraded")
    run("shell","am","force-stop","local.training.log")
    launch()
    stage("restart")

if __name__=="__main__":
    if len(sys.argv)==3:
        install(root/"delivery/v1.1/fitness-log-1.1.apk")
        install(root/".tools/catalogqa/test.apk")
        launch()
        time.sleep(15)
        upgrade()
    elif sys.argv[3]=="upgrade":
        upgrade()
    else:
        stage(sys.argv[3])
    if len(sys.argv)==3:
        for name in ["ui","edit-ui","catalog-ui","history-ui"]:
            stage(name)
    if len(sys.argv)==3 or sys.argv[-1] in ("ui","catalog-ui","history-ui"):
        images = ["01-alias","02-per-side","03-plan"] if sys.argv[-1]=="ui" else ["filtered-"+str(i) for i in range(1,5)]
        if sys.argv[-1]=="history-ui" or len(sys.argv)==3:
            images = ([] if sys.argv[-1]=="history-ui" else images) + ["history-shoulder","history-v11"]
        for name in images:
            run("pull","/sdcard/Android/data/local.training.log/files/"+name+".png",out/(name+".png"))
