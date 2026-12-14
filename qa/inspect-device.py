"""Inspect/tap Android UI on the explicitly selected QA emulator."""
import os, pathlib, re, subprocess, sys, time, xml.etree.ElementTree as ET
adb=os.environ.get("QA_ADB","adb")
serial,action,*args=sys.argv[1:]
def run(*cmd):
    return subprocess.check_output([adb,"-s",serial,*cmd],timeout=80)
if action=="capture":
    data=run("exec-out","screencap","-p")
    assert data.startswith(b"\x89PNG")
    pathlib.Path(args[0]).write_bytes(data)
elif action=="tap":
    run("shell","input","tap",*args)
else:
    for attempt in range(3):
        response=run("shell","uiautomator","dump","/data/local/tmp/training-ui.xml")
        if b"dumped to" in response:
            root=ET.fromstring(run("exec-out","cat","/data/local/tmp/training-ui.xml"))
            break
        time.sleep(1)
    else:
        raise RuntimeError("Android did not return a current UI hierarchy")
    for n in root.iter("node"):
        labels=(n.get("text",""),n.get("content-desc",""),n.get("resource-id",""))
        if action=="list" and any(labels):
            print(" | ".join(filter(None,labels)),n.get("bounds"))
        elif action=="click" and args[0] in labels:
            x,y,r,b=map(int,re.findall(r"\d+",n.get("bounds")))
            run("shell","input","tap",str((x+r)//2),str((y+b)//2));break
    else:
        if action=="click": raise SystemExit("Target not found: "+args[0])
