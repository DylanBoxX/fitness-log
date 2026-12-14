# 健身记录

中文离线力量训练记录，使用 Kotlin、Jetpack Compose 和 Room。安装包支持 Android 7.0（API 24）及以上，包名为 `local.training.log`。训练数据保存在应用私有数据库，卸载应用会删除记录。

## 1.4 版

轻点动作即可进入训练。长按后拖动可排序，长按松手可替换、改名、调整目标和移除。今日与训练清单可以直接创建自定义动作，同名动作分别保存。改名沿用原动作的训练记录、曲线、插销和休息设置。休息时可在页底核对重量和次数并直接记组。

[1.4 安装包](delivery/v1.4/fitness-log-1.4.apk) · [安装、验签与设备验收](delivery/v1.4/验收记录.md)

## 1.3 版

首页动作名可直接开始对应动作。训练中展开同一份清单即可切换，公斤和次数草稿按动作保留。固定记组键显示当前动作和即将写入的重量、单位、次数。插销模式提供机身标牌的 19 档公斤和磅数，可按动作启用、直选档位并切换主单位。

每组独立保存休息计时。跳过、加 15 秒、提前记组和结束训练都会保留实际休息结果；历史另列两次记组间隔。动作的默认休息可手动调整。编辑首页或训练清单默认只影响当天，点“保存到常用计划”并选择目标才会更新常用计划。

[1.3 安装包](delivery/v1.3/fitness-log-1.3.apk) · [验收记录](delivery/v1.3/验收记录.md)

## 1.2 版

动作库收录 49 个内置动作，可以按肌群、器械、名称或别名筛选。模板与本次安排均可多选添加、替换、移除、调整顺序和设置目标。训练中的改动随本次训练保存，需要复用时点“保存本次为模板”选择目标模板。独立挂片坐姿推肩填每侧挂片公斤，对称完成记一组。所有记录按输入重量计算。

[1.2 安装包](delivery/v1.2/fitness-log-1.2.apk) · [正式动作清单](app/src/main/assets/strength_catalog.tsv) · [升级验收](delivery/v1.2/验收记录.md)

## 1.1 版

首页可设置推、拉、腿、休的轮换和单日安排，维护三套模板。每次训练可调整当次的动作清单。结束训练后，日报和周报按训练开始日期汇总时长、组数、次数、训练量和肌群组数。训练曲线可查看同一动作各日的最高重量、组数、次数和逐组明细。身体数据可按日录入体重、自定义围度并修改历史值。

照片页支持选择专用目录，新增照片后点“刷新照片”。也可用系统选择器补选若干张照片。只读取已授权的内容，按拍摄日分组，缺少拍摄日时回退到修改日。可在“管理授权”中逐项解除。训练数据与照片授权均保存在设备上。

本版安装、验证记录和设备限制见 [1.1 验收记录](delivery/v1.1/验收记录.md)。初版归档保存在 delivery 目录。

## 安装

1. 将 `delivery/v1.3/fitness-log-1.3.apk` 复制到手机，在文件管理器中打开。
2. 如系统提示，允许该文件管理器安装未知来源应用，然后点“安装”。
3. 打开“健身记录”，点“开始训练”并选择动作。点重量或次数可直接输入数值，左右按钮可单手调节，底部“记一组”会保存并开始 90 秒休息。

已启用 USB 调试的测试机也可从项目根目录安装。

```powershell
adb install -r delivery/v1.3/fitness-log-1.3.apk
adb shell am start -n local.training.log/.MainActivity
```

## 核对签名及文件

这是使用项目专用 3072 位 RSA 自签名证书签署的 release APK。v2、v3 签名验证通过。签名验证原始输出见 `delivery/v1.3/verification/sign-1.3.txt`，APK SHA-256 见 `delivery/v1.3/SHA256.txt`。后续覆盖升级须使用同一签名密钥。

```powershell
Get-FileHash delivery/v1.3/fitness-log-1.3.apk -Algorithm SHA256
apksigner verify --verbose --print-certs delivery/v1.3/fitness-log-1.3.apk
```

## 构建与复验

项目使用 Gradle 8.11.1、Android Gradle Plugin 8.7.3、Android SDK Platform 35 和 Build Tools 34.0.0。安装 JDK 17 或 21，设置 `JAVA_HOME` 和 `ANDROID_HOME` 后运行 `.\gradlew.bat :app:assembleDebug`。首次构建需要下载依赖。调试包输出在 `app/build/outputs/apk/debug/`。本机项目工具和发布签名材料放在忽略目录 `.tools/` 中。

要沿用本机签名制作升级包，先提高 `app/build.gradle.kts` 中的版本号，然后执行下列命令。请保管好 `.tools/private/` 中的密钥与口令文件。

```powershell
.\gradlew.bat :app:assembleRelease
$bt = Join-Path $env:ANDROID_HOME 'build-tools/34.0.0'
& "$bt/zipalign.exe" -f -p 4 app/build/outputs/apk/release/app-release-unsigned.apk .tools/fitness-aligned.apk
& "$bt/apksigner.bat" sign --ks .tools/private/training.p12 --ks-pass file:.tools/private/sign.pass --out delivery/fitness-update.apk .tools/fitness-aligned.apk
```

验收驱动对独立安装的正式 APK 操作 UI，包含强停和重开。使用全新测试模拟器，在项目根目录运行下列命令，将 `SERIAL` 替换为 `adb devices` 返回的设备序列号。驱动会创建示例训练，并把测试显示区设为 320 dp 宽。

```powershell
.\qa\build-runner.ps1
py -3 -X utf8 qa/run.py adb SERIAL .tools/qa/runner.apk
```

运行记录及截图保存在 `delivery/verification/`。
