"""Run against a fresh, isolated emulator. Pass the adb executable, serial and test-driver APK."""
from pathlib import Path
import subprocess
import sys
import time
import hashlib

adb, serial, driver = sys.argv[1:]
root = Path(__file__).resolve().parents[1]
out = root / "delivery" / "verification"
out.mkdir(exist_ok=True)
log = (out / "device-test.txt").open("w", encoding="utf-8", buffering=1)

def command(*args, timeout=120):
    result = subprocess.run([adb, "-s", serial, *args], capture_output=True, timeout=timeout)
    output = (result.stdout + result.stderr).decode("utf-8", "replace").strip()
    print("$ adb", *args, "\n" + output, file=log)
    if result.returncode:
        raise RuntimeError(output)
    return output

for _ in range(80):
    if command("shell", "getprop", "sys.boot_completed") == "1":
        break
    time.sleep(5)
else:
    raise TimeoutError("Android did not finish booting")

for key in ("ro.product.model", "ro.build.version.release", "ro.build.version.sdk", "ro.product.cpu.abi"):
    command("shell", "getprop", key)
command("shell", "wm", "size", "480x1080")
command("shell", "wm", "density", "240")
command("shell", "wm", "size")
command("shell", "wm", "density")
for name in ("window_animation_scale", "transition_animation_scale", "animator_duration_scale"):
    command("shell", "settings", "put", "global", name, "0")
command("shell", "settings", "put", "system", "screen_off_timeout", "1800000")
command("shell", "settings", "put", "system", "accelerometer_rotation", "0")
command("shell", "settings", "put", "system", "user_rotation", "0")
command("shell", "input", "keyevent", "KEYCODE_WAKEUP")
command("shell", "wm", "dismiss-keyguard")
command("shell", "ip", "-4", "route")
command("shell", "am", "get-current-user")
apk = root / "delivery" / "fitness-log-1.0.apk"
try:
    command("install", "-r", str(apk))
except RuntimeError:
    # After a guest service restart, adb can lose the install acknowledgement.
    # Continue only if Package Manager points to the exact release bytes.
    path = command("shell", "pm", "path", "local.training.log").removeprefix("package:")
    expected = hashlib.sha256(apk.read_bytes()).hexdigest()
    if not path.startswith("/data/app/") or command("shell", "sha256sum", path).split()[0] != expected:
        raise
command("install", "-r", driver)
result = command("shell", "am", "instrument", "-w", "local.training.qa/.Flow", timeout=900)
if "PASS full scenario" not in result:
    raise AssertionError(result)
for name in ("01-corrected", "02-restored", "03-history", "04-last-reference", "05-bodyweight"):
    png = subprocess.check_output([adb, "-s", serial, "exec-out", "run-as", "local.training.qa", "cat", "files/" + name + ".png"])
    if not png.startswith(b"\x89PNG\r\n\x1a\n"):
        raise ValueError("Invalid screenshot " + name)
    (out / (name + ".png")).write_bytes(png)
