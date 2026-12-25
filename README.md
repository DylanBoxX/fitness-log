# 健身记录

中文离线力量训练记录，使用 Kotlin、Jetpack Compose 和 Room。安装包支持 Android 7.0（API 24）及以上，包名为 `local.training.log`。训练数据保存在应用私有数据库，卸载应用会删除记录。

## 桌面测试空间与手机 PWA（v2026-12-21-action-name.1）

手机 PWA 仍使用原安装入口 `/preview/index.html`（`manifest.webmanifest` 的 `start_url` 未改）、原访问口令、原待同步队列和原反馈接口 `/api/feedback`。手机离线记录、待提交反馈和恢复补传保持原工作流。

电脑端默认进入**独立桌面测试空间**，用于以最新版 HTML 和最新真实数据快照做试练验收：试练记组、设置、删除、导入、图片、导出与测试反馈只写入测试空间，不会写入真实状态。当前构建标识：`pwa-2026-12-21-action-name.1`；Service Worker 缓存：`fitness-log-v21`。

### 入口

| 用途 | 入口 | 说明 |
| --- | --- | --- |
| 线上/私有桌面测试入口（稳定） | `/desktop`（例如 `http://127.0.0.1:8787/desktop` 或私有 HTTPS 主机的 `/desktop`） | 跳转到 `/preview/index.html?desktop=1`；页面顶部始终显示“桌面测试空间 · 不写真实记录”标识、代码来源（线上最新构建）和快照时间。 |
| 桌面旧书签 | 原 `/preview/index.html`、`/`、公开 GitHub Pages 预览或 Windows 本地 `index.html` 旧入口 | 桌面浏览器会自动进入桌面测试空间（私有服务跳到 `/desktop`，静态预览/本地文件加 `?desktop=1`）；手机 UA 或手机独立窗口仍留在原手机 PWA。移动设备如被误判，可用 `?mobile=1` 保持手机入口。 |
| 实际开发中的本地 HTML 代码入口 | `server\start-desktop.ps1`（可双击 `server\start-desktop.cmd`）默认打开 `http://127.0.0.1:8788/desktop` | 加载当前工作区未发布的 `preview/index.html`；横幅明确显示“本地 HTML 代码（未发布改动）”。默认只读读取 `.tools/private/sync-state.json` 作为快照来源，测试数据写入 `.tools/desktop-sandbox-dev`，不写生产数据目录。 |
| 直接打开本地 HTML 文件 | `file:///.../index.html` 或 `file:///.../preview/index.html` | 自动进入本机桌面测试空间（独立 `localStorage` 键，无服务器写入）。`file://` 无法直连私有快照服务；如需真实快照基线，请用上一行本地代码入口。 |

第一次连接桌面测试入口时输入现有访问口令：口令只用于向 `/api/desktop/pair` 换取**独立桌面测试令牌**，不会保存为手机同步口令，也不会被用于生产写入；之后浏览器只保存桌面测试令牌。页面上的“重新取最新真实快照”会主动读取只读快照；启动时若已有测试空间或未完成测试草稿，绝不会自动刷新覆盖。若当前有未完成测试草稿或测试内容与快照不同，会先询问“保留当前测试空间，仅更新快照记录”或“用最新快照重置测试空间”。

### 隔离与权限边界

- **真实数据只读边界**：生产状态文件 `.tools/private/sync-state.json` 仅被只读打开用于生成 `.tools/private/desktop-sandbox/real-snapshot.json`（权限 `0444` 只读）。真实快照接口只接受桌面测试令牌，响应 `Cache-Control: no-store`，不进入 Git、公开预览、日志或测试产物。
- **独立测试存储**：桌面测试状态、测试反馈和测试令牌分别存放在 `.tools/private/desktop-sandbox/`（目录 `0700`；`state.json`、`feedback.jsonl`、`desktop-token.json` 为 `0600`）与浏览器独立键 `training.desktopSandbox.v1.*`。测试反馈只进入沙箱反馈文件，不进入生产反馈、不触发真实 Webhook。
- **服务端强制隔离**：桌面测试模式只调用 `/api/desktop/snapshot`、`/api/desktop/snapshot/refresh`、`/api/desktop/state`、`/api/desktop/feedback`；生产接口 `/api/state`、`/api/feedback` 只接受原生产口令并拒绝桌面测试令牌，沙箱接口也拒绝生产口令。限制不依赖隐藏按钮或仅靠设备检测。
- **旧桌面数据不动**：旧桌面 `training.journal.v1`、`training.selfhost.key.v1`、`training.selfhost.meta.v1`、`training.feedback.queue.v1` 等键不被桌面测试模式读取、修改或上传；待提交旧反馈不会误发。
- **本地未发布改动 vs 线上最新构建**：`server/start-desktop.ps1` 与 `file://` 显示“本地未发布改动”；线上 `/desktop` 显示当前 `APP_BUILD`。两者使用同一份只读快照协议，可分别验证本地代码和线上构建。
- **手机 PWA 更新**：在线打开时检查并预缓存新版本（`fitness-log-v21` 不再自动 `skipWaiting`）；旧缓存保留到新版本完整安装后由页面安全切换。若手机正在训练或有未完成草稿，会保留新版本并提示“新版本已下载，不会打断当前训练”，结束或保存当前训练后再自动切换并保留记录；离线继续使用上次缓存。

### 动作名称与器材类型

内置动作名称不再拼接器材类型标签（如“插销高位下拉”“绳索坐姿划船”），开练、练中、选择动作、历史与分享统一复用动作名展示逻辑，仅在重名时由既有展示逻辑标注器械以区分。器材类型在动作设置中独立选择并保存，不随名称修改；旧预设中可明确识别的系统器材命名会在载入时清理，用户手动改名、自建动作、动作 ID、实际器材字段、历史归属以及插销档位与计重提示均保留。

### 桌面/手机隔离验收

以下脚本均使用临时目录与合成隔离数据，不读写真实生产状态、不包含真实口令或私有数据：

```powershell
node qa/desktop/run.mjs          # 服务端隔离 / 只读快照 / 独立反馈 / 手机最新记录进入桌面快照
node qa/desktop/browser.mjs      # 桌面旧书签、旧凭据与旧 pending 不误传、各类电脑操作与测试反馈隔离、启动不覆盖草稿、手机记组/反馈/断网补传
node qa/desktop/local-entry.mjs  # file:// 本地 HTML 与 start-desktop.ps1 本地代码入口、只读快照来源
node qa/desktop/sw-update.mjs    # 候选 Service Worker v17→v18 缓存切换、离线缓存保留、训练中不打断更新
node qa/desktop/action-name.mjs  # 360/390 开练列表动作名去器材标签、旧预设与自定义名称、设置切换、旧历史兼容
node qa/wake-lock/browser.mjs    # 手机 PWA 防息屏：申请/释放、前后台恢复、活动草稿、拒绝冷却、不支持降级、桌面测试空间排除
node qa/completed-set-visual/run.mjs # 360/390 底部已完成组/当前组/待做组勾选与无障碍状态、编辑撤销、休息计时与隔离存储
node qa/rest/run.mjs
node qa/between/run.mjs
node qa/between/browser.mjs
node qa/finish-all/run.mjs
node qa/finish-all/browser.mjs
node qa/candidate/between-wake-lock.mjs # 候选整合：动作间休息过渡保留亮屏并正确更新后续动作组状态
node qa/share/run.mjs
node qa/warmup/run.mjs
node qa/centered/run.mjs        # 练中居中：控件结构、自由/插销/挂片总重单侧、热身/正式组与休息入口
node qa/centered/browser.mjs    # 360×764、390×844、320×568、360×640 窄屏截图、安全区、键盘与滚动回归
node qa/undo/run.mjs            # 练中撤销/训练进度清空领域回归：普通/动作末组/整场末组、休息与结束提示回退、墓碑合并、在途竞态、离线重连与旧数据兼容
node qa/undo/browser.mjs        # 360×475、360×764、390×844 真实浏览器撤销与训练进度清空稳定性：真实按钮、返回、合并、在途同步与离线重连
node qa/delete-set/run.mjs      # 练中删组领域回归：待做/已完成/热身/目标下调、目标组数同步、手动加组、结束确认、墓碑合并、在途同步、离线重连与旧数据兼容
node qa/delete-set/browser.mjs  # 360×475、360×764、390×844 真实浏览器左滑删组稳定性：待做/已完成组、休息计时、手动加组、合并、在途同步、离线重连与刷新
node qa/ux-round1/run.mjs       # 全量逻辑修复领域回归：动作归档墓碑、不同 startedAt 草稿冲突、结束确认重置、休息减时、休息日、分享/趋势、跨动作休息、历史编辑撤销等
node qa/ux-round1/browser.mjs   # 360×475/360×764/390×844 交互与矮屏回归、360×300 数值弹层：几何不遮挡、结束确认、历史编辑撤销、冲突恢复与分享/趋势点击链路
node qa/ux-round2/run.mjs       # 第 2 轮审计逻辑回归：历史删除墓碑/撤销幂等、轮换撤销重做、冲突切换保留、历史编辑合并、替换计划映射、并发删组行不变量、热身提示/口径/恢复计划/弹窗守卫等
node qa/ux-round2/browser.mjs   # 360×475/360×764/390×844 与 360×300 真实浏览器回归 + 临时假后端同步：分享页照片操作与保存/分享不遮挡、真实同步删除/撤销、冲突 DA↔DB 多次同步、离线历史编辑合并、连点结束弹窗守卫与替换休息归属
node qa/ux-round3/run.mjs       # 第 3 轮复审逻辑回归：并发删组后保留行新记组不被旧墓碑误删、同步应用保留收尾/分享瞬态、覆盖导入空间重置语义、轮换快照恢复 pos/override
node qa/ux-round3/browser.mjs   # 360×475 真实浏览器 + 临时假后端：双端并发删组后记组跨 A/B/远端/刷新保留、收尾与分享卡片换照等同步不丢状态、覆盖导入同步清除旧数据/第二设备拉取、末位轮换移除撤销回休息日 04/04
node qa/ux-round4/run.mjs       # 第 4 轮收尾逻辑回归：照片操作写入单调 photoEditedAt/同步时间并纳入 sessionLatestTs、pickBetterSession 按 photoEditedAt 决定照片字段（显式空值胜出、仅旧数据兼容回填）
node qa/ux-round4/browser.mjs   # 360×475 真实浏览器 + 临时假后端：分享卡片选照→换照→还原默认视觉后等待同步、刷新与第二设备均保持无照默认图/远端 samplePhotoId 为空/按钮全 hit；收尾页照片选择器选照→还原默认视觉同步同样保持清空
```

### 练中删组不自动复活

练中从组列表左滑移除待做组/已完成组，或通过下调目标组数移除末尾待做组时，会同步减少当前草稿该动作的目标组数，并分别写入组行墓碑（以及已完成组的记录墓碑）。完成剩余最后一组会按剩余组数判断动作完成：有后续动作进入动作间休息，整场全部完成弹出结束确认。手动“加一组”同步增加当前草稿目标组数；仅本次训练删除不会改写常用计划模板。同步合并、在途上传返回后的补传、旧远端草稿合并、离线重连、刷新与旧数据载入均不会把已删组重新加回，同时保留跨端新增组。相关测试均为隔离合成数据，不读写生产状态。

### 全量逻辑与交互优化（2026-12-26）

- 草稿级动作墓碑 `removedSlots` / `archivedSlots` 管理清单移除与归档：已移除或已归档的动作不会被同步并集加回活动清单，归档动作只在“已归档记录”计入本次训练；重新从动作库加入同一动作使用新 slot id。双端不同 `startedAt` 的草稿冲突不再静默择一，另一草稿安全保留在冲突列表，可在首页/练中恢复或忽略。
- 休息与结束：完成新增最后正式组或从已完成改回未完成时重置结束确认触发；唯一正式组不可改为热身；`−15s` 跨零钳制到当前时刻且记录为手动减时，`endedAt/actualSeconds` 不倒挂；跨动作悬浮休息条展开不抢当前动作，并提供“回到原动作”；零秒/跳过休息不计入平均休息。
- 口径与记录：单侧挂片分享/历史/收尾统一按填入重量不翻倍并保留“单侧/总重”标签；纯自重分享改为“自重训练 / 完成组次”；趋势默认选择当前范围最近口径并在空范围列出可点历史口径与组数；历史单组支持编辑重量、次数、体感并重算 PR/统计，删除单组提供 7 秒内撤销；过去日期标为休息留在日历/历史且不影响今日轮换与文案。
- 交互与矮屏：360×475 练中组轨不被底部 CTA 遮挡且首屏无多余纵向滚动；收尾页主/次操作与分享页保存/分享固定吸底可达；360×300 数值弹层输入与取消/确认同屏且步进区内部滚动；首页草稿计数区分正式/热身，热身首屏提示正式组已沿用上次；练中临时加动作提示不影响常用计划并返回高亮清单；沿用上次临时删减动作清单时给出差异提示与一键恢复常用计划动作。

练中手机界面的窄屏截图（360×764、390×844、320×568、360×640，覆盖自由重量、插销、挂片单侧/总重、组间休息与输入键盘）保存在 `qa/centered/evidence/`。

### 第 2 轮审计修复（2026-12-26）

- 历史删除同步（N-P0-1）：历史单组/整场删除写入顶层 `deletedSessionIds` / `deletedSetKeys` 墓碑（带 `deletedAt`），合并时优先过滤旧远端副本；`undoHistorySetDelete` 幂等检查已有同 ID 组/场，避免重复插入；撤销恢复会写入较新 `editedAt` 清理本机墓碑并在合并中覆盖旧墓碑；同步应用远端状态时历史页保持已选过去日期。
- 草稿与历史合并（N-P1-2、N-P1-3、N-P1-5、N-P1-4）：恢复冲突草稿不再写永久 `dismissedDraftConflictIds`，仅“忽略”写入且当前草稿副本去重；历史编辑写入组/会话 `editedAt` 并纳入 `sessionLatestTs`，会话内按组 ID 和编辑时间字段级合并；双端删组墓碑合并后保证至少保留 1 个正式行并同步目标组数，`ensureSetRows`/`train()` 对空行组兜底，未绑定记录优先按 `rowId` 绑定；仅本次替换记录 `replacedFrom` 映射，后续“同步更新常用计划”替换原计划槽位而不追加第 5 项，找不到映射时不静默改计划。
- 轮换与计划恢复（N-P1-1、N-P2-5、N-P2-7）：轮换排序/移除/添加使用完整 `order` 快照撤销并可重做，弹层内“撤销排序/恢复排序”可用；重复添加已存在循环日被拦截并提示，仍在循环中的日期在添加区禁用显示“已含”；恢复常用计划动作同步保留动作的目标组次与次数（保住已记组进度），提示纳入目标组次与动作顺序差异。
- 交互与口径（N-P2-1、N-P2-2、N-P2-3、N-P2-4、N-P2-6）：360×475 分享页压缩预览高度，照片操作条与保存/分享互不遮挡且首屏可点（截图见 `qa/ux-round2/evidence/`）；热身预填提示只输出一次重量×次数；分享卡总训练量改用与历史一致的有效公斤口径，lb 混合训练不再舍入偏差；替换/移除正在休息的动作会结束其活动休息，悬空来源不再显示无效“回到原动作”；弹窗打开后 320ms 内及缺少遮罩按下起点的点击不误关确认弹窗。Service Worker 缓存保持 `fitness-log-v21`。
- 第 2 轮自动化回归：`qa/ux-round2/run.mjs` 12 项逻辑测试、`qa/ux-round2/browser.mjs` 覆盖 360×475/360×764/390×844 与 360×300 的真实浏览器断言，并启动本地临时假后端验证真实同步删除/撤销、冲突 DA↔DB 多次切换同步与离线历史编辑合并。

### 第 3 轮复审精准修复（2026-12-26）

- 并发删组保留行新记组（R3-NEW-P1-1）：草稿合并取消“旧行墓碑一律推导 entry 墓碑”；若某端仍有该行且其 `loggedSetId` 对应 entry 存活且未被显式 `removedEntryIds` 删除，旧行墓碑被撤销并保留该行/entry；零正式行 safeguard 复活候选行时同步清理该行及关联 entry 的墓碑，避免保留行变回 `done:false` 且 `entries:[]`。`qa/ux-round3/run.mjs` 与 `browser.mjs` 通过真实假后端双端链路验证 A 删组先同步→B 合并保留 f1 记组→A 旧草稿再同步后 A/B/远端/刷新均保留该组且 `removedEntryIds` 为空。
- 收尾/分享瞬态状态（R3-NEW-P1-2）：`applyRealSpaceSafely` 在同步应用前保存 `summaryInfo`/`shareState` 并在对应 session 仍存在时恢复（保留 origin/dataUrl/prev 比较信息，分享页按最新 session/照片重绘），仅目标 session 删除时清理并回退历史页；`backFromShare` 在 `origin==='summary'` 时可从 `shareState.date/sessionId` 重建收尾信息。浏览器验证 360×475 完成训练后等待同步仍停留收尾、分享页返回收尾页正确、连续更换照片等待同步后卡片/按钮/图片仍完整且可点。
- 覆盖导入同步重置（R3-NEW-P1-3）：顶层新增 `spaceResetAt` 世代时间戳；覆盖导入清空旧草稿/冲突/墓碑/今日临时计划并完整替换备份字段，写入晚于旧更新/同步时间的 `spaceResetAt`。`mergeRealSpaces` 在仅一端拥有晚于另一端全部更新/重置时间的重置世代时直接采用该端完整空间，不再并集复活旧日期/旧自定义动作；普通合并导入与日常增量合并保持无损。浏览器验证同步开启覆盖导入后本地、远端、刷新及第二设备均仅保留备份数据，同步关闭同样正常。
- 轮换位置快照（R3-NEW-P2-1）：轮换排序/移除/添加的撤销/重做快照保存完整 `{order:[...], pos, override}`，恢复时同时还原并按新长度安全 clamp `pos` 与 `override`；浏览器验证停留在休息日 04/04 时移除拉日后点“撤销排序”，退出计划页首页仍回到休息日 04/04。
- 第 3 轮自动化回归：`qa/ux-round3/run.mjs` 5/5，`qa/ux-round3/browser.mjs` 通过全部 4 项真实浏览器/假后端场景；证据截图保存在 `qa/ux-round3/evidence/`；Service Worker 缓存保持 `fitness-log-v21`。

### 第 4 轮收尾修复（R4-NEW-P1-1）

- 照片编辑时间戳：session 新增 `photoEditedAt`，分享卡片选照/换照/清空（`attachSamplePhoto`、`clearSharePhoto`）与收尾页照片选择器选照/还原默认视觉统一通过 `updateSessionPhoto` 写入 `photoEditedAt = Math.max(Date.now(), (session.photoEditedAt||0)+1)` 并推进 `editedAt`，`sessionLatestTs` 纳入 `photoEditedAt`。
- 照片字段合并：`pickBetterSession` 按双方 `photoEditedAt` 较新者决定 `samplePhotoId`（显式空字符串清空必须胜出，不再从 loser 回填）；仅在双方均无 `photoEditedAt` 的旧数据场景保留缺省 loser 照片兼容回填，并将照片编辑时间纳入合并后的 `editedAt`。
- 同步回归：`qa/ux-round4/run.mjs` 验证时间戳单调/同步时间/合并规则与旧数据兼容；`qa/ux-round4/browser.mjs` 在 360×475 开启同步与临时假后端下验证分享卡片「选照→同步→换照→同步→还原默认视觉→等待≥1.5s 同步」后本地、远端、刷新与第二设备均保持无照默认图/`samplePhotoId=''`/全部按钮命中，且收尾页照片选择器「选照→还原默认视觉→同步」同样保持清空；证据截图保存在 `qa/ux-round4/evidence/`；Service Worker 缓存保持 `fitness-log-v21`。

### 手机 PWA 开练防息屏（Screen Wake Lock）

手机真实记录 PWA 在有活动训练草稿且页面处于前台可见状态时，通过标准 `navigator.wakeLock.request('screen')` 申请屏幕唤醒锁，覆盖热身、正式组和组间休息；结束后在页面切换/锁屏隐藏、`pagehide`/`freeze`、结束训练、放弃空草稿、导入覆盖或同步移除草稿时释放，并在重新可见、`pageshow`/`resume` 或下一次用户手势时重新申请。浏览器拒绝或请求抛错时只记录状态并进入 30 秒冷却，冷却期内的渲染和生命周期事件不会重复申请；平台/系统收回 sentinel 时立即清空引用且不自动循环重申请，只在下一次重新可见、重进或用户手势时按需再申请一次。不支持 Wake Lock、非安全上下文或桌面测试空间均平稳降级为无锁，不提示错误、不修改训练草稿、休息计时、离线队列或待同步状态。桌面测试空间（`?desktop=1`、`/desktop`、`file://`）明确不持有该锁。

**安卓安装版适用条件**：本功能只作用于手机 PWA 入口 `/preview/index.html`（浏览器标签或添加到主屏幕的安装版 PWA）。安卓 Chrome/Edge 84+ 等 Chromium 浏览器在 HTTPS 安全上下文、页面前台可见时支持标准 Screen Wake Lock；安卓主屏幕安装版 PWA 复用同一浏览器引擎，不需要额外 Android 权限，但省电模式、低电量或浏览器/系统策略仍可能拒绝，此时按上述降级处理。原生 Android 安装包 `local.training.log` 是独立的 Kotlin/Compose 应用，不加载本 PWA，本次未修改也未验证该 APK 的防息屏行为。

**自动化与真机边界**：`qa/wake-lock/browser.mjs` 在临时目录、全新临时浏览器配置和移动 UA 的 headless Chromium 中，使用隔离的 Wake Lock 替身与可见性模拟验证申请/释放、前后台与 `pageshow` 恢复、事件去重、活动草稿重载、热身/正式组/休息计时保留、离线状态、结束/放弃释放、拒绝冷却与同步抛错、不支持 API 降级、以及桌面测试空间排除；它不能验证真实手机的物理息屏策略。**尚未进行真实 Android 真机测试**（当前环境无连接设备）：真机需用 HTTPS 打开并安装 PWA，将系统自动锁屏设为 15/30 秒，在热身、正式组和休息时分别超过该时间确认不息屏，再检查手动锁屏、切后台返回、结束/放弃后的释放；同一轮整合时按当时线上版本统一递增 Service Worker 缓存并重新验收发布入口。整合候选已统一将 Service Worker 缓存递增为 `fitness-log-v21` 并重新验收发布入口；当前仍无真实 Android 真机连接，真机物理息屏与升级路径待在真机补验。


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
