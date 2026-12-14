param(
    [string]$Sdk = $env:ANDROID_HOME,
    [string]$Jdk = $env:JAVA_HOME
)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$work = Join-Path $root '.tools/qa'
$buildTools = Join-Path $Sdk 'build-tools/34.0.0'
$platform = Join-Path $Sdk 'platforms/android-35/android.jar'
$env:JAVA_HOME = $Jdk
$env:PATH = "$Jdk/bin;$env:PATH"
function Run($program, [string[]]$arguments) {
    & $program @arguments
    if ($LASTEXITCODE) { throw "$program failed ($LASTEXITCODE)" }
}
New-Item -ItemType Directory -Force "$work/classes","$work/dex" | Out-Null
Run javac @('-encoding','UTF-8','-source','8','-target','8','-cp',$platform,'-d',"$work/classes","$PSScriptRoot/Flow.java")
Run jar @('cf',"$work/classes.jar",'-C',"$work/classes",'.')
Run "$buildTools/d8.bat" @('--lib',$platform,'--min-api','24','--output',"$work/dex","$work/classes.jar")
Run "$buildTools/aapt.exe" @('package','-f','-M',"$PSScriptRoot/AndroidManifest.xml",'-I',$platform,'-F',"$work/qa-unsigned.apk")
Push-Location "$work/dex"
try { Run "$buildTools/aapt.exe" @('add',"$work/qa-unsigned.apk",'classes.dex') } finally { Pop-Location }
# This key signs the separate test driver only.
if (!(Test-Path "$work/qa.p12")) {
    Run keytool @('-genkeypair','-alias','qa','-keyalg','RSA','-keysize','2048','-validity','3650','-dname','CN=Local QA','-keystore',"$work/qa.p12",'-storepass','android','-keypass','android')
}
Run "$buildTools/apksigner.bat" @('sign','--ks',"$work/qa.p12",'--ks-pass','pass:android','--v4-signing-enabled','false','--out',"$work/runner.apk","$work/qa-unsigned.apk")
