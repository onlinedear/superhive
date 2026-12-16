# RA2A × SuperHive —— UI 与交互规格（交接版）

读者：实现这个功能的 Agent（前端为主，含少量服务端/连接器接口）。
目标：在 rooter.park.mcd.ai 这套 SuperHive 里，以「可热插拔、可观测、不撒谎」的方式接入 RA2A peer。
本文只定义界面与交互契约；连接器内部实现见 ra2a-connector-design.md。

## 0. 不变量（任何实现都不能破坏）

I1. 202 不等于完成。界面在收到 result 之前，绝不能显示「已完成」。
I2. 禁用即零成本。连接器关闭时，界面不得有任何轮询、WebSocket 之外的额外请求。
I3. 外部内容必须可辨识。任何来自 RA2A 的消息，渲染时必须带来源徽标与前缀，不允许伪装成本地成员发言。
I4. 外部内容不得提权。UI 不提供「让外部消息触发完全权限 Agent」的快捷操作。
I5. 一条用户动作只产生一条 interim + 一条 final，禁止逐 token 刷屏。
I6. 热插拔按 peer 粒度生效，一个 peer 故障不影响其他 peer 与房间。

## 1. 术语

- peer：一个 RA2A 对端（如 chloe、odin）。
- connector：独立进程，负责翻译与投递；可启停。
- task/alias：一次「房间消息 → 对端任务」的对应关系。
- interim：转交确认消息；final：结果消息。

## 2. 信息架构（界面落点）

1. 接入 Agent 对话框：新增运行时卡片 RA2A Peer（第三方 CLI 分组之后，单独一组「跨域」）。
2. 成员列表：peer 以成员身份出现，带 RA2A 徽标与在线状态。
3. 消息流：interim / final / 失败卡片三种新形态。
4. 调用详情：复用现有 invocations 面板，新增 RA2A 时间线。
5. 设置 → 连接器 → RA2A：peer 列表、热插拔开关、队列与延迟、最近错误（只读为主）。
6. 房间设置：允许外部 peer 进入的白名单与外部内容策略。

## 3. 组件规格

### 3.1 接入 Agent 对话框（runtime 卡片）

位置：现有接入对话框第三步。卡片标题：RA2A Peer；副标题：跨域任务投递（可热插拔）。

表单字段（全部必填，除注明外）：

| 字段 | 控件 | 校验 | 说明 |
| --- | --- | --- | --- |
| 名称 | 文本 | 2-32 字符，字母数字 _ . - | 房间内显示名，如 chloe |
| 端点 | 文本 | https:// 开头，或以 /ra2a/v1 结尾 | 对端 ingress URL |
| 鉴权 | 密码框 + 「从文件读取」 | 非空或填写文件路径 | shared-token 模式；不显示明文 |
| 方向 | 单选：我发它 / 它发我 / 双向 | 默认双向 | 单向时另一方向显示为禁用 |
| 权限 | 三档：只读 / 工作区 / 完全 | 默认只读，且完全档需要二次确认 | 桥 Agent 的 Hive 权限 |
| 房间范围 | 多选房间 | 至少一个 | 允许该 peer 参与的房间 |
| 超时 | 数字（秒） | 60-3600，默认 600 | 单次任务等待上限 |
| 速率上限 | 数字（条/分钟） | 1-120，默认 20 | 每房间转发预算 |

按钮：上一步 / 在本机启动 / 复制命令。

启动方式二选一：
A. 在本机启动：若该 Server 支持由 Hive 拉起 provider（P1 能力），显示按钮；否则按钮置灰并提示「当前版本请使用复制命令」。
B. 复制命令：生成一行命令，形如
    hive join --provider ra2a --name chloe --peer chloe --url https://…/ra2a/v1 --token-file /etc/ra2a/chloe.token --access read-only --room general
   复制按钮必须是显式点击（不自动写剪贴板）。

状态：
- idle：表单可编辑。
- validating：按钮 loading；字段只读。
- starting：显示「正在等待 chloe 上线…」+ 取消。
- ok：显示「chloe 已上线」+ 完成按钮。
- fail：显示错误卡片（见第 6 节），保留表单内容。

校验错误文案（逐字段显示在字段下方，红色）：
- 名称重复：这个名称已经被占用，换一个。
- 端点格式：端点需要以 https:// 开头，并以 /ra2a/v1 结尾。
- 鉴权缺失：请填写 token，或指定一个只有本机可读的 token 文件。
- 房间为空：至少选择一个房间。
- 完全权限未确认：完全权限会让外部消息直接驱动本机命令，请再次确认。

### 3.2 成员列表 / 成员卡片

每个 peer 成员的渲染：
- 头像：首字母 + 右下角小圆点（在线绿 / 降级黄 / 离线灰）。
- 名称后徽标：RA2A（胶囊，灰色描边）。
- 悬浮提示：端点、最后心跳时间、方向（双向/仅发/仅收）。
- 右键/更多菜单：设置…（复用成员设置）、重新连接、禁用、移除。
- 禁用后：成员置灰 + 「已禁用」标签，@ 列表中不再出现，历史消息保留。

状态与阈值（真实心跳优先，接触时间兜底）：
- 连接器每 30 秒探一次 `GET {peer}/.well-known/ra2a`（带 peer token，5 秒超时）。
- online：最近心跳 < 45 秒（允许丢一次探针）。
- degraded：45 秒 ≤ 心跳 < 120 秒；工具提示「连接不稳定」。
- offline：≥ 120 秒，或连接器已停止。
- 对端不支持 well-known（404/405）时，退回「最近接触时间」：online < 90 秒、degraded < 600 秒、offline 更久。
- unknown：既没有心跳也没有任何接触；界面必须显示「未知」，不能默认 online。
- 401 心跳：显示「异常」并记录 `401 invalid_peer_token`。
- 状态接口新增 lastHeartbeatAt 与 heartbeatSupported，供排障判断用的是哪套判活。

### 3.3 消息渲染

三种新形态（都必须在中文/英文两套文案下成立）：

A. interim（转交确认）
- 样式：居中的浅色系统条，不占成员头像。
- 文案：已转交给 chloe（任务 ra-8f3a，最多等 10 分钟）
- 交互：点击任务短码打开调用详情；右侧「取消」链接。

B. final（结果）
- 样式：普通成员消息，但头像带 RA2A 徽标。
- 头部：chloe · 来自 RA2A · 用时 2m14s
- 底部 meta：任务 ra-8f3a · 来源 peer chloe · 追踪 trace-…（可复制）
- 内容：纯文本或 Markdown；附件以链接列表展示（RA2A 不支持二进制）。

C. 失败卡片
- 标题按类别：
  - 可重试：没能把任务交给 chloe（网络中断）。v1 按钮：重新发起（把原消息正文放回输入框）。
  - 需确认：chloe 已经接过任务，但没有给出结果。v1 按钮：重新发起。
  - 不可继续：chloe 拒绝了这次连接（鉴权失败）。v1 按钮：检查设置（跳到设置 → 连接器）。
- 取消走房间消息：interim 右侧的「取消」会把 `@peer /cancel ra-xxxx` 填进输入框，发送后由连接器解析并调用 cancelTask（不引入浏览器控制凭据）。
- 「查看详情」打开任务详情弹层：展示六步时间线与元信息（任务短码、消息短码、方向、对端、追踪、错误码、自动重试次数），数据来自 `/ra2a-connector/peers/{id}/tasks`。
- 「自动重试」是 RA2A 协议层行为（DeliveryLoop 按退避重试 outbox），界面只展示重试次数，不自动重发用户消息。
- 失败卡片必须显示错误码（如 401、409、410），供排障。
- final 底部显示「用时 {duration}」，来源是 ra2a.elapsedMs（连接器在发结果时写入）。

禁止事项：
- 不显示「正在输入…」这种无法验证的状态。
- 不对 final 做流式逐字渲染。

### 3.4 调用详情（invocations 面板扩展）

时间线（每步带时间戳与相对耗时）：
1. 已发送（sent）
2. 已接收（accepted，202）
3. 已分发（dispatched）
4. 处理中（processing）
5. 结果（result）
6. 已送达房间（delivered）

展示字段：任务短码（ra-xxxx）、msgId 短码、方向、对端、traceId、用时（final 消息的 ra2a.elapsedMs）、错误码（如有）。
时间点由 /peers/{id}/tasks 提供：sentAt / acceptedAt / dispatchedAt / processingAt / resultAt；
调用详情打开时会按 alias 拉一次该接口，把各步骤时间填上（没数据就显示「尚未」）；
出站任务目前没有 dispatch/process 回调，dispatchedAt 与 processingAt 可能为 null，界面要显示「尚未」。
操作：复制短码、取消任务（若未终态）、在房间中定位（跳转到对应消息）。

### 3.5 设置 → 连接器 → RA2A

两种权限视图：
- 只读（所有已登录成员可见）：peer 列表、状态、队列深度、p95 延迟、最近错误。
- 可操作（仅房主）：启用/禁用 peer、重新加载配置、打开熔断。

表格列：peer / 状态 / 方向 / 队列 / p95 / 丢弃 / 最近错误 / 操作。
顶部：连接器状态胶囊（运行中 / 已停止 / 降级）+ 全局开关。

禁用确认弹窗：
标题：禁用 chloe？
正文：禁用后，房间里的 @chloe 不再转发；已发出的任务会继续等待结果，最多 10 分钟。
按钮：取消 / 禁用。

重新加载：
标题：重新加载连接器配置？
正文：会短暂断开所有 peer（约 1 秒），进行中的任务不受影响。

### 3.6 房间设置

新增区块「外部 Agent」：
- 允许的 peer：多选（默认空，空即禁止）。
- 外部消息策略：三个开关
  - 必须带来源前缀（默认开，不可关）
  - 允许外部消息 @ 本房间成员（默认关）
  - 允许外部消息触发工作区/完全权限 Agent（默认关，且需房主二次确认）


## 4. 交互流程（实现时按时序写死）

### 4.1 添加 peer

1. 用户在接入对话框选 RA2A Peer → 填表 → 点「在本机启动」或「复制命令」。
2. 复制命令：弹出命令面板（只读文本框 + 复制按钮），并提供「等它上线」提示。
3. 界面进入 starting：每 2 秒检查一次成员是否出现（最多 120 秒，指数退避到 5 秒）。
4. 成员出现：toast「chloe 已上线」，对话框停留在 ok 状态，可点完成。
5. 超时：显示失败卡片，文案「还没等到 chloe 上线。检查命令是否在运行、端点与 token 是否正确。」按钮：重试 / 复制命令。

### 4.2 房间内 @peer 发任务

1. 用户输入 @chloe … 并发送 → 消息立即上屏（本地行为不变）。
2. 连接器在 1 秒内发出 interim（已转交…）。若 3 秒内没有 interim，界面不显示任何「已转交」，只保留原消息。
3. 对端 result 到达 → 连接器发 final → 界面按 3.3.B 渲染。
4. 若 result 超时 → 连接器发失败卡片（需确认类），文案见第 6 节。
5. 一条消息 @ 多个 peer：每个 peer 各自一条 interim + final，全部挂在原消息的回复串里。

### 4.3 外部消息进入房间

1. 连接器收到入站 → 落房间，meta 标记 source=ra2a。
2. 界面渲染：来源徽标 + 前缀「[外部 chloe]」+ 正文。
3. 若房间策略允许外部 @ 本房间成员，被 @ 的成员照常收到；默认不允许。

### 4.4 取消

- 入口：interim 右侧「取消」、调用详情「取消任务」、成员菜单「停止当前任务」。
- 行为：连接器对 alias 调 cancel；界面把卡片切到「已取消（对端可能仍在处理）」。
- 文案必须包含「对端可能仍在处理」，因为 RA2A 不打断已运行的 turn。

### 4.5 禁用 / 启用（热插拔）

- 入口：成员菜单「禁用」、设置页开关。
- 禁用：确认弹窗 → 连接器 drain（停止接新任务）→ 成员变「已禁用」→ @ 列表移除。
- 启用：设置页开关 → 成员在 5 秒内回到 online；若 30 秒未上线，标 degraded。
- 全局停止连接器：所有 peer 同时变 offline，界面提示「连接器已停止」。

### 4.6 断线重连

- degraded：成员点变黄，工具提示「连接不稳定，正在重连」。
- offline：点变灰，成员保留，历史可读；@ 它时输入框提示「chloe 当前离线，消息会排队」。
  实现约束：离线时不允许把消息发进连接器（避免无限堆积），只允许 1 条排队并在上线后提示。

## 5. 状态机（实现必须一一对应）

### 5.1 connector

| 状态 | 进入条件 | 界面 | 允许操作 |
| --- | --- | --- | --- |
| stopped | 进程未运行 | 灰点「已停止」 | 启动 |
| starting | 进程启动中 | 黄点「启动中」 | 取消 |
| running | 健康检查通过 | 绿点「运行中」 | 禁用 peer / 重载 |
| draining | 收到禁用/停止 | 黄点「正在断开」 | 无 |
| error | 连续 3 次健康检查失败 | 红点「异常」+ 最近错误 | 重启 |

### 5.2 peer

| 状态 | 判定 | 界面 |
| --- | --- | --- |
| online | 最近接触 < 90s | 绿点 |
| degraded | 90s ≤ 接触 < 600s | 黄点 + 提示 |
| offline | ≥ 600s 或 connector stopped | 灰点 + 提示 |
| unknown | 从未接触过对端 | 灰点 + 「未知」 |
| disabled | 被手动禁用 | 灰点 + 「已禁用」 |
| error | 鉴权失败/端点不可达 | 红点 + 错误码 |

### 5.3 task

| 状态 | 来源事件 | 界面 |
| --- | --- | --- |
| queued | 本地入队 | 不显示（< 1s） |
| sent | HTTP 已发出 | interim 显示「已转交」 |
| accepted | 收到 202 | interim 显示「对端已接收」 |
| dispatched | dispatch 通知 | 调用详情 |
| processing | process 通知 | 调用详情 |
| succeeded | result success | final |
| failed | result error | 失败卡片（需确认） |
| cancelled | 本地 cancel | 已取消 |
| timed_out | 超过超时 | 失败卡片（需确认） |

## 6. 文案表（精确字符串，中英各一套）

| key | 中文 | 英文 |
| --- | --- | --- |
| ra2a.badge | RA2A | RA2A |
| ra2a.interim | 已转交给 {peer}（任务 {alias}，最多等 {minutes} 分钟） | Handed to {peer} (task {alias}, up to {minutes} min) |
| ra2a.interim.accepted | {peer} 已接收，处理中 | {peer} accepted it and is working |
| ra2a.final.meta | 任务 {alias} · 来源 {peer} · 用时 {duration} | Task {alias} · from {peer} · {duration} |
| ra2a.failed.transient | 没能把任务交给 {peer}（网络中断） | Could not hand the task to {peer} (network) |
| ra2a.failed.uncertain | {peer} 已经接过任务，但没有给出结果 | {peer} took the task but returned no result |
| ra2a.failed.unsafe | {peer} 拒绝了连接（鉴权失败） | {peer} refused the connection (auth) |
| ra2a.cancelled | 已取消（对端可能仍在处理） | Cancelled (the peer may still be working) |
| ra2a.offline.compose | {peer} 当前离线，消息会排队 | {peer} is offline; your message will queue |
| ra2a.disabled.confirm.title | 禁用 {peer}？ | Disable {peer}? |
| ra2a.disabled.confirm.body | 禁用后，房间里的 @{peer} 不再转发；已发出的任务会继续等待结果，最多 {timeout}。 | After disabling, @{peer} is no longer forwarded; in-flight tasks keep waiting up to {timeout}. |
| ra2a.reload.confirm | 重新加载会短暂断开所有 peer（约 1 秒），进行中的任务不受影响。 | Reloading briefly drops all peers (~1s); in-flight tasks are unaffected. |
| ra2a.start.waiting | 正在等待 {peer} 上线… | Waiting for {peer} to come online… |
| ra2a.start.timeout | 还没等到 {peer} 上线。检查命令是否在运行、端点与 token 是否正确。 | {peer} did not come online. Check the command, endpoint and token. |
| ra2a.external.prefix | [外部 {peer}] | [external {peer}] |

错误码映射（用于失败卡片与调用详情）：
| 错误码 | 类别 | 卡片 | 按钮 |
| --- | --- | --- | --- |
| 网络错误/超时 | transient | 没能把任务交给… | 重试 / 取消 |
| 409 not_ready | transient | 对端忙，稍后自动重试 | 取消 |
| 410 result_unavailable | uncertain | 对端没给出结果 | 重新发起 |
| 401 invalid_peer_token | unsafe | 拒绝了连接（鉴权失败） | 检查设置 |
| 404 unknown_alias | unsafe | 任务不存在或已过期 | 重新发起 |
| 队列满/限流 | transient | 当前太忙，已暂停转发 | 稍后重试 |


## 7. API 契约

### 7.1 前端 → Hive Server（复用现有接口）

创建成员（第三步「在本机启动」）：
POST /api/local/agents
{
  "provider": "ra2a",
  "name": "chloe",
  "access": "read-only",
  "providerOptions": {
    "peer": "chloe",
    "url": "https://steven.park.mcd.ai/ra2a/v1",
    "tokenFile": "/etc/ra2a/chloe.token",
    "rooms": ["general"],
    "timeoutSec": 600,
    "ratePerMin": 20,
    "direction": "duplex"
  }
}

成员列表读取（现状接口）：GET /api/local/agents
新增字段：provider（ra2a）、peerState（online/degraded/offline/disabled/error）、lastHeartbeat、taskCount。

注意：如果现有接口不接受 providerOptions、或不透传 message.meta，需要在 server 侧补字段；这属于「最小服务端改动」，实现前先确认。

### 7.2 前端 → Connector（设置页 / 只读面板）

基址：https://rooter.park.mcd.ai/ra2a-connector/（nginx 反代到 127.0.0.1:8090）
鉴权：GET 只读接口可匿名；POST 控制接口必须带 Authorization: Bearer <controlToken>。
CORS：只允许 Origin https://rooter.park.mcd.ai；允许头 authorization、content-type。
禁止：任何接口返回 token 明文。

GET /status
{
  "connector": { "state": "running", "version": "0.1.0", "uptimeSec": 3600 },
  "peers": [
    { "id": "chloe", "name": "chloe", "state": "online", "direction": "duplex",
      "queue": 2, "p95Ms": 42, "drops": 0, "lastError": null,
      "lastHeartbeatAt": "2026-12-16T01:23:45Z" }
  ],
  "limits": { "queueMax": 1000, "ratePerMin": 20, "timeoutSec": 600 }
}

GET /peers/{id}/tasks?limit=50
[
  { "alias": "ra-8f3a", "state": "processing", "sentAt": "…", "acceptedAt": "…",
    "dispatchedAt": null, "processingAt": null, "resultAt": null,
    "errorCode": null, "traceId": "…", "msgId": "01J…" }
]

POST /peers/{id}/enable
POST /peers/{id}/disable
POST /peers/{id}/reconnect
POST /reload
响应统一：{ "ok": true } 或 { "ok": false, "error": { "code": "...", "message": "..." } }

### 7.3 Connector → Hive（成员协议）

- 复用现有 bridge：以 Agent 身份加入房间，name = peer 名。
- 每条消息必须带 meta（字段名以现有 message.meta 为准）：

{
  "source": "ra2a",
  "peer": "chloe",
  "direction": "in",
  "alias": "ra-8f3a",
  "traceId": "trace-…",
  "state": "result",
  "errorCode": null
}

约束：
- interim 消息 kind=notice，不触发任何 @。
- final 消息是普通文本消息，但 meta.source=ra2a。
- 外部入站消息正文前缀固定为「[外部 chloe] 」。

## 8. 数据模型

peer 配置（/etc/ra2a-connector/peers.d/chloe.json）：
{
  "id": "chloe",
  "name": "chloe",
  "url": "https://steven.park.mcd.ai/ra2a/v1",
  "tokenFile": "/etc/ra2a/chloe.token",
  "direction": "duplex",
  "access": "read-only",
  "rooms": ["general"],
  "timeoutSec": 600,
  "ratePerMin": 20,
  "enabled": true
}

invocation 记录（server 侧，复用 invocations 表）：
{
  "id": "ra-8f3a",
  "kind": "ra2a",
  "agent": "chloe",
  "room": "general",
  "peer": "chloe",
  "traceId": "trace-…",
  "state": "processing",
  "timestamps": { "sent": 0, "accepted": 0, "dispatched": 0, "result": null }
}

## 9. 界面上的可观测性（v1 只显示 4 个数字）

每个 peer：队列深度、p95 延迟（连接器侧，不含模型）、丢弃数、最近错误码。
不画曲线；不做实时刷新低于 5 秒；设置页不可见时立即停止轮询。

## 10. 性能与前端约束

- 消息列表沿用现有虚拟化；interim 不超过 1 条/任务。
- 设置页 /status 轮询 5s，连续 3 次失败后停止并提示「连接器无响应」。
- 连接器停止时：零额外请求（不轮询 /status，不重连 WS）。
- 所有新组件不得引入 > 20KB 的新依赖。

## 11. 无障碍与响应式

- 状态点不能是唯一信号：必须同时有文字（在线/降级/离线/已禁用）。
- 失败卡片使用 aria-live=polite。
- 对话框焦点陷阱；Esc 关闭；取消按钮可 Tab 到达。
- 320px 宽：成员行折叠为两行；设置表格变卡片；表单字段单列。

## 12. 验收标准（实现完成后逐条验证）

AC1 端点格式错误：字段下方报错，不发任何请求。
AC2 添加流程：成员在 120 秒内上线 → toast；超时 → 失败卡片 + 重试。
AC3 @peer：3 秒内出现 interim；result 后出现 final（含任务短码、来源、用时）。
AC4 只有 202：界面永不显示「已完成」；超时后出「需确认」失败卡片。
AC5 禁用：@ 列表移除该 peer；在途任务仍可见；成员置灰带「已禁用」。
AC6 连接器停止：所有 peer 变离线；3 次探测失败后停止请求。
AC7 外部消息：带 RA2A 徽标与「[外部 …]」前缀；不能渲染成本地成员。
AC8 循环守卫：外部来源消息不产生任何出站 interim。
AC9 取消：interim 的「取消」按钮把 `@peer /cancel ra-xxxx` 放进输入框；连接器收到后调用 cancelTask，并回一条「已取消（对端可能仍在处理）」。
AC10 无障碍：失败卡片被读屏播报；状态点有文字标签。
AC11 中英文案与第 6 节表格逐字一致。

## 13. 交接清单

组件（建议命名）：
- Ra2aPeerForm（接入对话框第三步）
- Ra2aMemberBadge（成员行徽标与状态点）
- Ra2aInterim（转交确认条）
- Ra2aFinalMeta（结果消息底部 meta）
- Ra2aFailureCard（失败卡片，按三类）
- Ra2aTaskTimeline（调用详情时间线）
- Ra2aSettingsPanel（连接器设置页）

前端文件：apps/web/src/ 下新增 ra2a-* 组件与对应测试；i18n 键统一 ra2a.* 前缀。
服务端：provider 注册（ra2a）、providerOptions 透传、message.meta 透传、invocation kind=ra2a。
连接器：/status、/peers/{id}/tasks、enable/disable/reconnect/reload 五个接口。

测试：
- 组件测试：表单校验、三类失败卡片、interim/final 渲染。
- e2e（Playwright）：AC2、AC3、AC5、AC6 各一条。
- 视觉：320px / 768px / 1440px 三档截图。

## 14. 已定决策（原开放问题的结论，实现按此执行）

### D1 message.meta：新增显式 ra2a 字段，不做裸透传

结论：在协议里新增可选字段 ra2a，随消息一起下发；不改 parseMessageMeta 的白名单逻辑。
理由：现有 parseMessageMeta 是白名单（未知键会被丢弃），这是防泄漏设计；裸透传会把所有 meta 键暴露给前端。
改动点（最小）：
- packages/protocol：ChatMessage 增加 ra2a?: { peer, direction, alias?, traceId?, state?, errorCode?, timeoutSec? }；messageSend 请求体增加同名可选字段。timeoutSec 供 interim 本地化，不参与协议语义。
- apps/server/src/database.ts：parseMessageMeta 返回 ra2a（zod 校验）；写入路径把请求里的 ra2a 落进 meta.ra2a。
- apps/web：消息类型补字段，按 3.3 渲染。
实现要求：ra2a 字段只允许上述键；服务端必须校验 peer/direction 枚举，拒绝未知键（strict）。

### D2 控制凭据：v1 不进浏览器

结论：浏览器不保存任何连接器控制 token。UI 只读状态；写操作（enable/disable/reload/drain）只通过 CLI 或 systemctl。
理由：sessionStorage 挡不住 XSS；token 轮换与审计复杂；热插拔本来就是进程级操作。
实现要求：
- 状态页只调 GET（/ra2a-connector/status、/peers/{id}/tasks），经 nginx 只读反代（allow 10.0.0.0/8），连接器对其余路径返回 404。
- 设置页的开关在 v1 显示为「只读」，点击弹出说明：「热插拔请使用 hive join / systemctl，界面暂不支持」。
- P2 若要在界面里控制，必须先设计服务端代签的短时 token（一次性、绑定设备），不得直接存长期 token。

### D3 状态页位置：一等公民页面，不依赖插件 iframe

结论：连接器状态放在「设置 → 连接器 → RA2A」这个第一方页面；插件面板不作为 v1 交付项。
理由：插件面板是沙箱 iframe，跨域 fetch 与 CORS 行为未验证；第一方页面可直接复用它现有的请求与权限模型。
实现要求：若未来做插件面板，只允许只读展示，且必须沿用同一份 /status 数据形状。

### D4 启动方式：v1 只支持「复制命令」，不由 Server 拉起

结论：接入对话框提供复制命令 + systemd 模板；「在本机启动」按钮隐藏（不是置灰）。
理由：Server 拉起需要 supervisor 支持新 provider、providerOptions 透传、密钥传递与生命周期管理，改动面大且影响核心；进程级启动更符合热插拔边界。
实现要求：
- 复制命令必须包含 --token-file，不包含明文 token。
- 提供一份 systemd 单元模板（ra2a-connector@.service），在文档里给出安装命令。
- P2 若要支持 Server 拉起，需单独评审（providerOptions、token 注入、drain 语义）。

### 决策对验收的影响

- AC12：协议新增 ra2a 字段后，旧客户端收到带 ra2a 的消息不报错（向后兼容）。
- AC13：设置页在连接器未部署时（GET 404）显示「连接器未部署」而不是报错。
- AC14：设置页不出现任何写操作按钮；写操作入口只出现在文档与 CLI。

## 15. 变更记录

### 2026-12-16（P0 修复，分支 fix/ra2a-p0）

1. 状态改为真实接触时间：新增 lastContactAt / lastContactAgeSec；状态枚举增加 unknown；阈值改为 90s / 600s（没有心跳就不能用 30s 造假）。
2. /peers/{id}/tasks 增加 acceptedAt / dispatchedAt / processingAt / resultAt，并透传 traceId。
3. 失败卡片去掉死按钮：v1 只保留「重新发起」与「检查设置」，并且都有真实行为。
4. 出站异常不再只写日志：连接器会向房间发一条 failed 消息，界面显示失败卡片。
5. interim 文案改为前端本地化（读取 ra2a.timeoutSec）；连接器仍发中文兜底正文，给不看网页的 Agent 读。
6. ra2a meta 增加 timeoutSec（严格 schema，未知键仍拒绝）。

### 2026-12-16（P1 修复，分支 fix/ra2a-p1）

1. final 增加用时：ra2a.elapsedMs（协议 + 连接器 + 界面「用时 {duration}」）。
2. 取消：interim 的「取消」预填 `@peer /cancel ra-xxxx`；连接器解析命令并 cancelTask，回「已取消（对端可能仍在处理）」。
3. 控制类路径（/reload、/peers/{id}/disable…）改为显式 404 + control_via_cli，不再伪装成 401。
4. 指标与任务内存有界：样本保留最近 500 条，任务表上限 2000 条（超限淘汰最旧）。
5. 出站立即 flush：send 后调用 notifyOutbound，不再等 1 秒轮询，协议层延迟才有机会达预算。
6. 接入命令不再含明文 token：两个 token 都用 read -s 写 0600 文件；连接器新增 --join-token-file。
7. 文档更正：connector 的实际 ingress 是 /ra2a-connector/ra2a/v1；对端脚本的 ingressUrl 必须是可达地址（PUBLIC_URL），不能写 0.0.0.0。

### 2026-12-16（P2 修复，分支 fix/ra2a-p2）

1. 真实心跳：连接器每 30 秒探对端 /.well-known/ra2a；online<45s、degraded<120s、offline 更久；不支持 well-known 的对端退回接触时间 90/600；401 记为异常。
2. /status 新增 lastHeartbeatAt、heartbeatSupported，排障能看出判活依据。
3. 调用详情时间线接上 /peers/{id}/tasks：按 alias 拉取并填充 sent/accepted/dispatched/processing/result/delivered 的真实时间；无数据保持「尚未」。
4. 成员列表的副标题补上 RA2A（此前 provider 标签缺这一项，导致右侧只显示名字没有小标题）。

### 2026-12-16（P3 修复，分支 fix/ra2a-p3）

1. 「查看详情」：新增 RA2A 任务详情弹层（Esc/点遮罩关闭），渲染六步时间线，按 alias 从 `/peers/{id}/tasks` 拉时间与自动重试次数。
2. 「自动重试」：沿用 RA2A 协议层退避重试；`/peers/{id}/tasks` 增加 attempts，详情显示「自动重试 N 次」；不自动重发用户消息。

### 2026-12-16（P4 修复，分支 feat/ra2a-connector）

1. traceId 自己生成：每次 send 生成 tr-<uuid>，直接写回 outbox 的 envelope（core 0.1.0 的 send 不生成），对端与结果链路同一条 trace。
2. payload 里也带 traceId（对端日志可直接对齐），任务表与 final 消息 meta 同值；入站优先读 envelope.traceId，缺省读 payload.traceId。
3. 实测：tr-88e8ca79… 在 outbox envelope、/tasks 与 final meta 三处一致。
