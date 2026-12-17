# RA2A × SuperHive 集成 —— 代码改动清单（升级上游时按此重放）

> 目的：rooter.park.mcd.ai 这套 SuperHive 接入 RA2A peer（跨域任务投递）。
> 上游仓库：https://github.com/wangrongding/SuperHive（AGPL-3.0）。
> 这份清单精确列出我们对上游代码的所有改动，升级上游后按「修改文件」逐条重放，按「新建文件」复制即可。
> 生成日期：2026-12-16。基线：git HEAD（改动前）。

## 零、一句话总览

在 SuperHive 里加一个 `ra2a` 消息/成员/provider 字段贯穿全链路：protocol 定义 → server 落库透传 → superhive 包（provider 注册 + connector）→ web 渲染（interim/final/失败卡片 + 成员徽标）。依赖新增 `@ra2a/core` + `@ra2a/adapter-sdk`（来自公司内网 nexus registry）。

---

## 一、依赖改动

### 1. `.npmrc`（**新建**，仓库根目录）
```
@ra2a:registry=https://nexus.mcd.com.cn/repository/npm-a2a-group/
```
作用：`@ra2a/*` 走公司内网 registry（公网 npm 上没有）。

### 2. `packages/superhive/package.json`（**修改**）
- `dependencies` 新增两行：
  ```json
  "@ra2a/core": "0.1.0",
  "@ra2a/adapter-sdk": "0.1.0",
  ```
- `bin` 新增一行：
  ```json
  "hive-ra2a-connector": "dist/ra2a-connector.js",
  ```

### 3. `pnpm-lock.yaml`（**自动生成**）
`pnpm install` 产生的锁文件变化，随依赖自动更新，无需手改。

---

## 二、protocol 层（packages/protocol）

### 4. `packages/protocol/src/index.ts`（**修改**）
在 `chatMessageSchema` 附近新增三个 schema（RA2A 消息标记，strict 校验、未知键拒绝）：
```ts
export const ra2aDirectionSchema = z.enum(["in", "out"]);
export const ra2aStateSchema = z.enum([
  "sent", "accepted", "dispatched", "processing",
  "result", "failed", "cancelled", "timed_out",
]);
export const ra2aMessageMetaSchema = z.object({
  peer: z.string().trim().min(1).max(64),
  direction: ra2aDirectionSchema,
  alias: z.string().trim().min(1).max(64).optional(),
  traceId: z.string().trim().min(1).max(128).optional(),
  state: ra2aStateSchema.optional(),
  errorCode: z.string().trim().min(1).max(64).optional(),
}).strict();
```
然后：
- `chatMessageSchema` 加字段 `ra2a: ra2aMessageMetaSchema.optional()`；
- `messageSendEventSchema` 加字段 `ra2a: ra2aMessageMetaSchema.optional()`。

---

## 三、server 层（apps/server）

### 5. `apps/server/src/database.ts`（**修改**）
- 顶部 import 加 `ra2aMessageMetaSchema`；
- `CreateMessageInput` 加 `ra2a?: z.infer<typeof ra2aMessageMetaSchema>`；
- `createMessage` 的 meta 合并处加 `...(input.ra2a ? { ra2a: input.ra2a } : {})`；
- `parseMessageMeta` 的白名单加 `ra2a` 键，用 `ra2aMessageMetaSchema.safeParse(value.ra2a)` 校验后返回。

### 6. `apps/server/src/app.ts`（**修改**）
`message.send` 的写入路径（`createAndDispatchMessage` 附近）透传 `...(event.ra2a ? { ra2a: event.ra2a } : {})`。

---

## 四、superhive 包（packages/superhive）

### 7. `src/room-client.ts`（**修改**）
`sendMessage` 的 input 类型加 `ra2a?: ChatMessage["ra2a"]`（直接透传给 message.send 事件）。

### 8. `src/hive-protocol.ts`（**修改**）
`ChatMessage` 类型加可选字段 `ra2a?: { peer; direction; alias?; traceId?; state?; errorCode? }`（与 protocol 的 ra2aMessageMetaSchema 对齐）。

### 9. `src/responder.ts`（**修改**）
`AgentProvider` 联合类型加 `| "ra2a"`。

### 10. `src/run.ts`（**修改**）
- `commands` / `providerLabels` / `defaultPersonas` 加 `ra2a` 项；
- `buildProviderResponder` 的 switch 加 `case "ra2a"`（校验 `--url` + `--token-file`，读 token 文件，`new Ra2aResponder({ name: username!, url, token, timeoutSec: 600, ingressPort })`）；
- CLI 参数（parseArgs options）加 `--peer --url --token-file --ra2a-port`。

### 11. `src/agent-listen.ts`（**修改**）
`SUPPORTED_PROVIDERS` 加 `"ra2a"`。

### 12. `src/models-command.ts`（**修改**）
`ModelProvider` 类型 + `PROVIDERS` 数组各加 `"ra2a"`。

### 13. `src/ra2a-responder.ts`（**新建**）
`Ra2aResponder` 类：内置 provider 的「出站」实现。用 @ra2a/core 的 Engine + Store + DeliveryLoop + 本地 ingress（接收对端结果回写）。`reply()` = extractTriggerText → engine.send → onProgress(interim) → 等 resultArrivedCallback → 读结果回 final。关键：engine.send 只入 outbox，真正发送靠 DeliveryLoop.outboundPass。

### 14. `src/ra2a-connector.ts`（**新建**）
connector 独立进程（`hive-ra2a-connector` bin，对应 systemd ra2a-connector@.service 的 `--peer %i`）。RoomClient（加入房间 provider=ra2a）+ Engine + DeliveryLoop + ingress：
- 出站：onMention → engine.send → interim → final（ra2a meta）；
- 入站：adapter.dispatch → RoomClient.sendMessage（`[外部 peer]` 前缀 + `ra2a.direction=in`）；
- 只读 `/status` 端点（匿名 GET，返回 connector/peers/limits）。

---

## 五、web 层（apps/web）

### 15. `src/ra2a-message.tsx`（**新建**）
`shortAlias` / `ra2aFailureKind`（transient/uncertain/unsafe 三类分类）/ `ra2aFailureTitle` / `ra2aFailureCode` + 组件 `Ra2aFinalMeta`（结果底部 meta）、`Ra2aFailureCard`（失败卡片三类）。import `./styles/ra2a.css`。

### 16. `src/ra2a-message.test.ts`（**新建**）
单元测试（shortAlias / 失败分类 / 错误码 / 三类文案）。

### 17. `src/ra2a-member.tsx`（**新建**）
`Ra2aMemberBadge`：`participant.provider === "ra2a"` 时显示「RA2A」胶囊（复用 MemberBadge level=info）。

### 18. `src/styles/ra2a.css`（**新建**）
ra2a interim / final-meta / failure 三类卡片的样式。

### 19. `src/message-list.tsx`（**修改**）
- import `Ra2aFailureCard, Ra2aFinalMeta`；
- `notice` 分支加 ra2a interim（`message.ra2a` 时用 send 图标 + 任务短码）；
- `MessageItem` 正文：ra2a failed/timed_out → `<Ra2aFailureCard>`；ra2a state=result → 正文后加 `<Ra2aFinalMeta>`。

### 20. `src/side-panel.tsx`（**修改**）
import `Ra2aMemberBadge`，在 member-badges 容器里加 `<Ra2aMemberBadge participant={participant} />`。

### 21. `src/i18n/en.json`（**修改**）
新增 10 个 ra2a 英文 key（RA2A、三类失败标题、任务/来源 meta、追踪、重试/重新发起/检查设置、跨域说明等）。

---

## 六、已回退 / 无净改动的尝试（记录备忘，避免升级时困惑）

- `apps/web/package.json` 的 `xlsx`：为绕过 SheetJS CDN 跨境超时曾临时降级 `^0.18.5`，后已还原为 tarball URL `https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz`。**当前无净改动**（git 里不出现）。
- `apps/web/src/agent-name.ts` + `agent-setup.ts`：曾把 `"ra2a"` 加进 `SelectableAgentProvider` / `selectableAgentProviders` / label / description，因要连带改造 App.tsx 命令生成链路 + 分组 + 表单（接入对话框是完整工程），**已全部回退**。当前无净改动。「接入对话框（Ra2aPeerForm + 复制命令）」**后续已做完，见第八节**。

---

## 七、重放顺序（升级上游后）

1. 先合并 protocol（第 4 条）→ build protocol。
2. server（第 5、6 条）→ typecheck。
3. superhive 包（第 7-14 条，含两个新建文件）。
4. web（第 15-21 条，含四个新建文件）。
5. 依赖（第 1-3 条）+ `pnpm install`。
6. 全量 `pnpm typecheck` + `pnpm --filter superhive test` + `apps/web vitest`。

---

## 八、snapshot 之后的增量改动（`0d5c738d` → HEAD，升级重放时**上下两半都要重放**）

> 上面 1–21 条是「pre-upgrade snapshot」（`0d5c738d`）里的改动。之后我们又做了下面这些增量。升级上游后**两条清单一起重放**，别只重放上半部分。

### A. 新建文件（6 个，直接复制进仓库）

1. `apps/web/src/ra2a-peer-template.mjs` — 通用 custom-runtime peer ingress 模板（对端侧「一条命令自助接入」），vite `?raw` 内联进 `agent-setup.ts` 的 `ra2aPeerCommand`。
2. `apps/web/src/ra2a-timeline.tsx` — RA2A 调用详情六步时间线（sent→accepted→dispatched→processing→result→delivered）+ `Ra2aDetailsDialog` 弹层（关闭按钮用 IconButton，不是裸 button）。
3. `RA2A-DEPLOY-RUNBOOK.md` — 构建/部署/回滚 runbook（rsync 部署 + systemd 重启 + 验证）。
4. `RA2A-PEER-ONBOARDING.md` — 对端接入指南（供另一个系统/同事的 agent 接入）。
5. `RA2A-UI-SPEC.md` — RA2A 前端 UI 规格（状态机/字段/文案）。

### B. 修改文件（按 diff 重放）

**protocol / server：**
6. `packages/protocol/src/index.ts` — `invocationSchema` 加 `kind: z.literal("ra2a").optional()`。
7. `packages/superhive/src/hive-protocol.ts` — `Invocation` 类型加 `kind?`。
8. `apps/server/src/database.ts` — invocations 表加 `kind` 列（DDL + 迁移 + mapInvocation + createInvocation）。

**superhive 包：**
9. `packages/superhive/src/ra2a-connector.ts` — 大改（约 330 行增量）：真实心跳（30s 探 `/.well-known/ra2a` + `lastHeartbeatAt`/`heartbeatSupported` + online<45s / degraded<120s + 401 记异常）、`/cancel` 取消（`engine.cancelTask`）、traceId 自生成并写回 outbox envelope（`stampTrace` + `DatabaseSync`）、TaskTimelineEntry 加 `acceptedAt/dispatchedAt/processingAt/resultAt` + `attempts`、`/status` 加 `p95Ms/avgMs/samples` + `protoP95Ms/protoAvgMs`（30ms 轮询 outbox acked）+ state 判定 + `queue/drops` 从 `store.stats()` 读、`/peers/{id}/(enable|disable|reconnect)` 显式 404、立即 `outboundPass`、出站失败发「没有接住」消息、shutdown 清理。

**web 层：**
10. `apps/web/src/agent-setup.ts` — 加 `ra2aConnectorCommand` / `ra2aPeerCommand` / `connectorIngressUrl` / `peerIngressPort`（对端命令生成）。
11. `apps/web/src/agent-setup-dialog.tsx` — RA2A 分支：第 1 步分段切换（「住进来（用 SuperHive）/ 连进来（带你的 Agent）」）+ 表单（对端名/URL/共享令牌/ingress 端口）；第 3 步两段命令（「① 发给同事」+「② 你自己跑」）。提示文案通俗化。
12. `apps/web/src/agent-setup.test.ts` — `ra2aPeerCommand` 单测。
13. `apps/web/src/message-list.tsx` — ra2a interim / final / 失败卡片的渲染分支。
14. `apps/web/src/ra2a-message.tsx` — final meta 增强（elapsedMs / traceId）+ 失败三类。
15. `apps/web/src/invocation-details.tsx` — `kind === "ra2a"` 时替换 TraceStep 为 `Ra2aTaskTimeline`。
16. `apps/web/src/invocations.tsx` — kind 列展示。
17. `apps/web/src/ra2a-settings.tsx` + `remote-agent-settings-dialog.tsx` — RA2A 设置页 + 对端设置说明文案（「模型由对端管理」，不是旧版 Bridge）。
18. `apps/web/src/App.tsx` + `room-workspace.tsx` — 接入对话框入口接线。
19. `apps/web/src/side-panel.tsx` — 接入 Agent 悬停提示文案（「接入一个 Agent（本地或远程）」）。
20. `apps/web/src/styles/ra2a.css` + `styles/dialogs.css` — 时间线 + 对话框样式。
21. `apps/web/src/i18n/en.json` — RA2A key + 通俗化文案 + `{0} 次` 复数规则修复（`{0|time|times}`）。

### C. 重放顺序（增量部分，接在第七节之后）

1. protocol（第 6 条）→ build protocol。
2. server（第 8 条）。
3. superhive 包（第 9 条，ra2a-connector.ts）。
4. web（第 1、2、10–21 条）。
5. 文档（第 3–5 条，直接复制到仓库根）。
6. `pnpm typecheck` + `pnpm --filter superhive test` + `apps/web vitest`。

---

## 九、内网化与桌面端更新源改动（`83f18b3b` → `11954936`，升级重放时接在第八节之后）

> 前两部分（1–21 条与第八节）只记录到 `83f18b3b`。之后又有 5 个提交，本节补齐。更新于 2026-12-17。

### A. 仓库内改动（按 diff 重放）

1. `packages/superhive/src/ra2a-connector.ts`（`3b3a967f`、`4977856b`）：状态目录从 `/tmp` 迁到 `/var/lib/ra2a-connector/<peer>`；加入房间时带 persona（默认「RA2A 对端 · 跨域任务投递」）。
2. `RA2A-DEPLOY-RUNBOOK.md`（`7f925a52`）：补状态目录持久化说明（StateDirectory + `--state-dir`）。
3. `apps/web/src/room-sidebar.tsx` + `room-sidebar.test.tsx`（`cfdd17a2`）：`DESKTOP_DOWNLOAD_URL` 改为 `https://rooter.park.mcd.ai/download/`；「帮助与文档」`href` 写死为 `https://rooter.park.mcd.ai/docs`；删除 GitHub 菜单项（连带去掉 `docsHref`、`SUPERHIVE_REPOSITORY` 的 import）。
4. `apps/desktop/src/update-check.ts`（`11954936`，重写约 360 行）：检查更新改请求内网 `https://rooter.park.mcd.ai/api/latest`；常量 `UPDATE_ORIGIN`、`DOWNLOAD_PATH`、`LATEST_RELEASE_API`、`RELEASES_PAGE` 集中在文件顶部；`isAllowedReleaseUrl` 与 `DOWNLOAD_DIR` 只放行 `https://rooter.park.mcd.ai/download/`；删除 GitHub 限流回退（`fetchFromWebsite`、`parseAssetListing`）；`UPDATE_CACHE_VERSION` 升到 3；size<=0 或 sha256 不合法的包视为不存在。
5. `apps/desktop/src/main.ts`、`texts.ts`、`texts.test.ts`、`preload.ts`、`ipc-contract.ts`：`RELEASES_URL` 改 `RELEASES_PAGE`；文档菜单指向内网 `/docs/`（英文 `/docs/en/`）；**删除「反馈问题」菜单和 `ISSUES_URL`**；对话框文案由 GitHub 改为「更新服务器」，按钮改为「打开下载页」。
6. `apps/desktop/src/mac-update.ts`、`win-update.ts`、`update-download.ts` 及其测试（`update-check.test.ts`、`update-install.test.ts`、`update-network.test.ts`、`mac-update.test.ts`、`win-update.test.ts`）：只改了注释或测试里的 URL，并重写了 `update-check.test.ts`。
7. `packages/protocol/src/docs-links.ts`（+`docs-links.test.ts`）、`packages/superhive/src/docs-url.ts`、`apps/docs/scripts/docs-links.test.mjs`：`DOCS_BASE_URL` 从 `https://superhive.dev/` 改为 `https://rooter.park.mcd.ai/docs/`，英文路径为 `/docs/en/`。CLI 的 `docs-url.ts` 必须同步，测试会核对两边一致。
8. `apps/web/src/desktop-update.tsx`（注释）、`share-address.test.tsx`（测试 URL）。

### B. 不在 git 里的服务器改动（升级上游不会覆盖，但迁移服务器时要重做）

主机 `stevenlv-ubuntu-hltj`（内网 `10.126.29.120`），站点 `rooter.park.mcd.ai`。

1. `/etc/nginx/sites-enabled/rooter.park.mcd.ai.conf`：
   - `location = /download { return 301 /download/; }`
   - `location /download/ { alias /var/www/superhive-downloads/; index index.html; }`
   - `location = /api/latest { alias /var/www/superhive-downloads/latest.json; default_type application/json; }`
   - `location = /docs { return 301 /docs/; }`
   - `location /docs/ { alias /var/www/superhive-docs/; index index.html; error_page 404 /docs/404.html; }`
   - 备份：`/root/nginx-backups/rooter.park.mcd.ai.conf.bak.*`
2. `/var/www/superhive-downloads/`：`index.html`（下载落地页）、`latest.json`（版本接口，新格式含 `mac.zipUrl`、`win.releasesUrl`、`win.nupkgUrl`）。备份：`/root/latest.json.bak-*`、`/root/index.html.bak-*`。
3. `/var/www/superhive-docs/`：文档站构建产物。构建命令：`DOCS_SITE_URL=https://rooter.park.mcd.ai DOCS_BASE_PATH=/docs/ pnpm --filter @superhive/docs build:deploy`。`DOCS_BASE_PATH` 必须以 `/` 结尾。
4. 部署使用的源码目录：`/usr/lib/node_modules/superhive`（含多个 `dist.bak.*` 备份）。

### C. 升级上游时的冲突风险点

- `apps/desktop/src/update-check.ts` 重写幅度大，上游改这个文件时不要直接合并，按第 4 条重新套用。
- `docs-links.ts` 与 `docs-url.ts` 两处 URL 必须一起改。
- `room-sidebar.tsx` 的两个硬编码内网地址，上游改菜单结构时容易冲掉。

### D. 当前已知缺口

- dmg、exe、mac 更新 zip、`RELEASES`、nupkg 都还没构建，`latest.json` 的 size 和 sha256 是占位值。
- 遥测相关的 `superhive.dev`（`telemetry-core.ts`、`TELEMETRY_DOCS_URL`）没有改。
- `apps/desktop` 的 `mac-update.test.ts`「新版本挪不进去时把旧的挪回来」在 root 下会失败，与改动无关。

### E. 重放顺序（接在第八节之后）

1. protocol（第 7 条）→ build protocol。
2. superhive 包（第 1、7 条）。
3. desktop（第 4–6 条）。
4. web（第 3、8 条）。
5. `pnpm typecheck` + 各包 vitest。
6. 服务器侧配置按 B 节核对。

### F. 补充（合并上游 0.9.8 时发现）

- `apps/server/src/telemetry-core.ts:52` 与 `packages/superhive/src/telemetry-core.ts`（两份必须逐字节一致） `TELEMETRY_DOCS_URL` 改为 `https://rooter.park.mcd.ai/docs/reference/telemetry/`。`telemetry-core.test.ts` 要求它与 web 端 `DOCS_BASE_URL` 指向同一文档页，所以必须随第九节第 7 条一起改（此前第九节 D 说「没有改」，以此处为准）。`TELEMETRY_HOSTNAME`（上报域名 `superhive.dev`）不动。

### G. 去掉网页「反馈」入口（2026-12-17）

- `apps/web/src/App.tsx`：给 `RoomSidebar` 传参时去掉 `openFeedback`。侧栏按钮和用户菜单里的「反馈问题 / 建议功能」都以 `openFeedback` 是否存在决定渲染，所以不传就不显示。原因：反馈最终跳 `github.com/wangrongding/SuperHive/issues`，内网打不开，且所有成员都能看到。
- 没改的：`apps/web/src/feedback.ts` 里的 `SUPERHIVE_REPOSITORY`，以及 Agent 报告、故障上报等其他入口里的 `setFeedbackView`（这些是定向上报，不是通用入口）。
- 更新说明（`packages/superhive/src/web-update.ts:163` 的 `releaseUrl` 指向 GitHub）：只有房主令牌能触发更新检查，决定**不改**。
- 升级上游时：如果上游重构了 `RoomSidebar` 的 `openFeedback` 传参，要重新去掉。
- 部署方式：只替换了线上 `/usr/lib/node_modules/superhive/web/`，没有重启服务。改之前的 web 备份在 `/root/superhive-web-backup-*`。

### H. 当前线上状态汇总（2026-12-17）

- 线上版本 0.9.8，代码对应 `ra2a-integration` 分支（升级合并提交 `97438fbd` 及之后的反馈入口修改）。
- 升级前备份：`/root/superhive-0.9.7-backup-1797479536`（dist、web、skills、package.json、`hive.sqlite`、RA2A 数据库、systemd 配置）；切换脚本 `/root/switch-098.sh`，日志 `/root/switch-098.log`，/health 不对会自动回滚。
- 仍未做：安装包构建（dmg、mac zip、exe、`RELEASES`、nupkg），`latest.json` 版本仍为 0.9.7 且 size、sha256 为占位值；下载页按钮因此显示「即将提供」。

### I. Windows 安装包在 Linux 上交叉构建（2026-12-17）

- 代码：`apps/desktop/scripts/stage.mjs` 读 `SUPERHIVE_TARGET_PLATFORM` / `SUPERHIVE_TARGET_ARCH`，自带 Node 按目标平台下载；`scripts/node-runtime.mjs` 的 `defaultExtract` 在 Linux/非 macOS 上解 `.zip` 改用 `unzip`（GNU tar 解不了 zip）。升级上游时这两处要重新套用。
- 构建脚本（服务器 `/root/build-win.sh`，日志 `/root/build-win.log`）：
  1. `export npm_config_userconfig=/root/work/superhive/.npmrc`（否则 `@ra2a/adapter-sdk` 去公网 npm 报 404）
  2. `export NODE_OPTIONS=--dns-result-order=ipv4first`（服务器 IPv6 不通，下 Node 会超时）
  3. `export SUPERHIVE_TARGET_PLATFORM=win32 SUPERHIVE_TARGET_ARCH=x64`
  4. `node scripts/stage.mjs --rebuild` → `node scripts/forge.mjs make --platform=win32 --arch=x64`（不要用 `pnpm make -- --platform`，参数传不到）
- 系统依赖（服务器已装）：`wine64`、`wine32:i386`、`mono-complete`（Squirrel 打包要用），共约 1.6GB。
- 产物已上传 `/var/www/superhive-downloads/`：`SuperHive-0.9.8-win-x64-Setup.exe`、`SuperHive-0.9.8-full.nupkg`、`RELEASES`，`latest.json` 已写入版本 0.9.8 和 win 的 size/sha256（mac 仍是占位）。
- **未验证**：没有在真实 Windows 上安装、启动、检查更新过。
