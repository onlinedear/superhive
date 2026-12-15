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
- `apps/web/src/agent-name.ts` + `agent-setup.ts`：曾把 `"ra2a"` 加进 `SelectableAgentProvider` / `selectableAgentProviders` / label / description，因要连带改造 App.tsx 命令生成链路 + 分组 + 表单（接入对话框是完整工程），**已全部回退**。当前无净改动。「接入对话框（Ra2aPeerForm + 复制命令）」是下一批独立任务。

---

## 七、重放顺序（升级上游后）

1. 先合并 protocol（第 4 条）→ build protocol。
2. server（第 5、6 条）→ typecheck。
3. superhive 包（第 7-14 条，含两个新建文件）。
4. web（第 15-21 条，含四个新建文件）。
5. 依赖（第 1-3 条）+ `pnpm install`。
6. 全量 `pnpm typecheck` + `pnpm --filter superhive test` + `apps/web vitest`。
