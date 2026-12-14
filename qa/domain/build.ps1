$ErrorActionPreference='Stop'
$root=(Resolve-Path "$PSScriptRoot/../..").Path
$work="$root/.tools/domainqa"
$env:JAVA_HOME="$root/.tools/jdk"
$env:PATH="$env:JAVA_HOME/bin;$env:PATH"
$bt="$root/.tools/sdk/build-tools/34.0.0"
$android="$root/.tools/sdk/platforms/android-35/android.jar"
$runtime=Get-ChildItem "$root/.tools/gradle/caches" -File -Recurse -Filter 'room-runtime-2.6.1-api.jar' |Select-Object -First 1
$kotlin=Get-ChildItem "$root/.tools/gradle/caches" -File -Recurse -Filter 'kotlin-stdlib-1.9.24.jar' |Select-Object -First 1
$cp=@($android,"$root/app/build/tmp/kotlin-classes/release",$runtime.FullName,$kotlin.FullName) -join ';'
New-Item -ItemType Directory -Force "$work/classes","$work/dex" |Out-Null
& javac -encoding UTF-8 -source 8 -target 8 -cp $cp -d "$work/classes" "$PSScriptRoot/DomainFlow.java" "$PSScriptRoot/TimerProbe.java"
if($LASTEXITCODE){throw 'javac failed'}
& jar cf "$work/classes.jar" -C "$work/classes" .
& "$bt/d8.bat" --lib $android --min-api 24 --output "$work/dex" "$work/classes.jar"
if($LASTEXITCODE){throw 'd8 failed'}
& "$bt/aapt.exe" package -f -M "$PSScriptRoot/AndroidManifest.xml" -I $android -F "$work/unsigned.apk"
Push-Location "$work/dex"
try { & "$bt/aapt.exe" add "$work/unsigned.apk" classes.dex } finally { Pop-Location }
& "$bt/apksigner.bat" sign --ks "$root/.tools/private/training.p12" --ks-pass "file:$root/.tools/private/sign.pass" --out "$work/test.apk" "$work/unsigned.apk"
if($LASTEXITCODE){throw 'signing failed'}
