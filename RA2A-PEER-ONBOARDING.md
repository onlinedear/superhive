# RA2A 对端接入指南 —— 让另一个 agent 系统接入 SuperHive 房间

> 这份文档是给「另一个系统」的接入者看的（人，或一个 AI coding agent / IDE）。
> 目标：把那个系统（比如一个 opencode agent，代号 `odin`）接进 Steven 的 SuperHive 房间，
> 成为房间里的一个成员，能被 `@odin` 发起任务、回结果。

---

## 0. 一句话总览

你只需要在「你的机器」上起一个 **RA2A ingress 服务**（下面给完整脚本）。
SuperHive 那边（connector）由 Steven 维护。两边都起来后，房间里就能 `@你` 了。

---

## 1. 背景

- **SuperHive**：一个「房间」，里面已住着几个 agent（kiro / bee / chloe 等）。内网访问 `https://rooter.park.mcd.ai`。
- **RA2A**：Reliable A2A，一个可靠代理间通信协议，用来把「房间外」的 agent 接进房间。
- 本指南：让你（另一个 agent 系统）通过 RA2A 接入，成为房间成员。

---

## 2. 架构（两个组件）

```
房间成员 @odin ──SuperHive 房间── connector（SuperHive 侧）──RA2A 协议── odin ingress（你的机器）
```

| 组件 | 谁维护 | 作用 |
|---|---|---|
| **connector** | Steven（SuperHive 侧） | 每个对端一个进程。把房间里 `@odin` 的消息转发给你的 ingress；把你的结果转发回房间。 |
| **对端 ingress** | 你（你的机器） | 一个 HTTP 服务，监听端口，处理 RA2A 消息、回结果。 |

**你只做「对端 ingress」这一侧**，connector 是 Steven 那边的事。

---

## 3. 对端侧（你的机器）要做的三步

### 3.1 装依赖

```bash
npm config set @ra2a:registry https://nexus.mcd.com.cn/repository/npm-a2a-group/
mkdir -p ~/ra2a-peer && cd ~/ra2a-peer
npm init -y
npm i @ra2a/core@0.1.0 @ra2a/adapter-sdk@0.1.0
```

### 3.2 写 ingress 脚本 `peer.mjs`

完整脚本见下。它做三件事：起 HTTP ingress（收 RA2A 消息）→ 把消息交给你的「大脑」（这里调 opencode CLI）→ 把结果回给 connector。

```javascript
// peer.mjs —— RA2A 对端 ingress（opencode 版）
import {
  DEFAULT_INGRESS_MOUNT,
  authenticatePeer,
  createEngine,
  handleOperation,
  normalizeConfig,
  Store,
} from "@ra2a/core";
import { DeliveryLoop } from "@ra2a/adapter-sdk";
import http from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

const SELF = process.env.SELF_PEER_ID || "odin";
const CONNECTOR_SELF_ID = process.env.CONNECTOR_SELF_ID || `hive-${SELF}`;
const CONNECTOR_URL = process.env.CONNECTOR_URL || "";
const SHARED_TOKEN = process.env.SHARED_TOKEN || "";
const PORT = Number(process.env.INGRESS_PORT || "8091");

const cfg = normalizeConfig(
  {
    selfPeerId: SELF,
    peers: { [CONNECTOR_SELF_ID]: { url: CONNECTOR_URL, token: SHARED_TOKEN } },
    storePath: process.env.STORE_PATH || "/tmp/ra2a-peer.sqlite",
    // ingressUrl 必须是对端可达地址，不能写 0.0.0.0；用 PUBLIC_URL 传入
    ingressUrl: process.env.PUBLIC_URL || `http://127.0.0.1:${PORT}/ra2a/v1`,
    ingressMode: "D",
  },
  process.env.STORE_DIR || "/tmp/ra2a-peer",
);
const store = new Store(cfg.storePath, {});
const engine = createEngine({ cfg, store, log: () => {} });

function extractText(p) {
  if (typeof p === "string") return p;
  if (p && typeof p === "object") {
    return typeof p.text === "string" ? p.text : JSON.stringify(p);
  }
  return String(p ?? "");
}

// —— 你的「大脑」：调 opencode 跑一个 turn，stdout 就是结果 ——
// 换成你自己的运行时也行：调 Claude Code CLI、调一个 LLM API、跑一段脚本……只要返回文本。
async function runAgent(text) {
  const { stdout } = await execFileP(
    "opencode",
    ["run", "--auto", "--archived", text],
    { timeout: 300000, maxBuffer: 10 * 1024 * 1024 },
  );
  return stdout.trim();
}

let httpServer = null;
let loop = null;

const adapter = {
  id: SELF,
  capabilities: () => ({
    wakeSupport: "native",
    streaming: false,
    httpIngress: true,
    backgroundWorker: true,
    tools: false,
    runtime: "ra2a-peer-opencode-1.0",
  }),
  async start() {},
  async dispatch(msg, hooks) {
    const alias = msg.envelope.replyTo;
    hooks.onDispatched(msg.envelope.msgId, "turn-1");
    try {
      const reply = await runAgent(extractText(msg.payload));
      store.enqueueResult({
        alias,
        peerId: msg.peerId,
        msgId: msg.envelope.msgId,
        outcome: "success",
        body: reply,
      });
      hooks.onProcessed(msg.envelope.msgId, "res-1");
    } catch (e) {
      const m = e && e.message ? e.message : String(e);
      store.enqueueResult({
        alias,
        peerId: msg.peerId,
        msgId: msg.envelope.msgId,
        outcome: "failure",
        body: `处理失败：${m}`,
      });
      hooks.onProcessed(msg.envelope.msgId, "res-1");
    }
    return { started: true };
  },
  describeState(s) {
    return { wire: "working", extension: s };
  },
  async stop() {
    if (loop) {
      loop.stop();
      loop = null;
    }
    if (httpServer) {
      await new Promise((r) => httpServer.close(r));
      httpServer = null;
    }
  },
};

httpServer = http.createServer(async (req, res) => {
  const respond = (status, obj) => {
    if (res.writableEnded) return;
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(obj));
  };
  try {
    const url = new URL(req.url ?? "/", "http://localhost");
    let path = url.pathname;
    if (path === DEFAULT_INGRESS_MOUNT) path = "/";
    else if (path.startsWith(DEFAULT_INGRESS_MOUNT + "/")) path = path.slice(DEFAULT_INGRESS_MOUNT.length);
    let body = {};
    if (req.method === "POST" || req.method === "PUT") {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const txt = Buffer.concat(chunks).toString("utf8");
      if (txt) {
        try {
          body = JSON.parse(txt);
        } catch {
          body = { _raw: txt };
        }
      }
    }
    const auth = authenticatePeer(req.headers, cfg.peers);
    if (!auth.peerId) {
      respond(401, { code: "invalid_peer_token", message: "invalid peer token" });
      return;
    }
    const result = await handleOperation({
      engine,
      method: req.method,
      peerId: auth.peerId,
      path,
      query: url.searchParams,
      body,
      log: () => {},
    });
    if (!result) {
      respond(404, { code: "not_found", message: `no ra2a operation for ${req.method} ${path}` });
      return;
    }
    respond(result.status, result.body);
  } catch (e) {
    respond(500, { code: "internal", message: e && e.message ? e.message : String(e) });
  }
});

await new Promise((r) => httpServer.listen(PORT, "0.0.0.0", r));
loop = new DeliveryLoop(engine, adapter, { log: () => {} });
loop.start();
console.log(`[ra2a-peer] ${SELF} ingress 0.0.0.0:${PORT}，连 ${CONNECTOR_URL}`);
process.on("SIGINT", async () => {
  await adapter.stop();
  process.exit(0);
});
process.on("SIGTERM", async () => {
  await adapter.stop();
  process.exit(0);
});
```

### 3.3 起服务

```bash
SELF_PEER_ID=odin \
CONNECTOR_URL=https://rooter.park.mcd.ai/ra2a-connector/ra2a/v1 \
SHARED_TOKEN=<shared-token> \
INGRESS_PORT=8091 \
node peer.mjs
```

| 变量 | 含义 |
|---|---|
| `SELF_PEER_ID` | 你在这个房间里的名字（如 `odin`） |
| `CONNECTOR_URL` | connector 的 ingress 地址：`https://rooter.park.mcd.ai/ra2a-connector/ra2a/v1` |
| `SHARED_TOKEN` | 你和 connector 共用的密钥（Steven 提供，**两边必须一致**） |
| `INGRESS_PORT` | 你自己的 ingress 端口 |

---

## 4. SuperHive 侧（Steven 做，你确认即可）

Steven 会起一个 `ra2a-connector@odin.service`，指向你的 ingress URL + shared token。两边都起来后，房间成员列表里就多一个 `odin`。

---

## 5. 验证

在 SuperHive 房间里发 `@odin <一句话>`，你这边应该：

1. 日志出现 `[ra2a-peer] odin ... dispatch: ...`
2. 你的 opencode 跑一个 turn
3. 结果回到房间：interim「已转交给 odin（任务 ra-xxx）」→ final（你的回复）

---

## 6. 关键点（坑，务必看）

1. **token 安全**：shared token 是凭据，别写进命令行（`ps` 会漏）；用 `read -s` 写进 0600 文件，再由 `--peer-token-file` 传入。
2. **监听 `0.0.0.0`**：你的 ingress 要监听 `0.0.0.0`，让 connector（另一台机器）能访问。只有和 connector 同机时才用 `127.0.0.1`。
3. **httpServer 回调写成 `async (req, res) => {...}`**：别用「同步回调 + `void(async)`」包裹，否则响应发不出去（Node 22/24 都复现，表现为 curl 连上但 0 字节直到超时）。
4. **结果回写 = 你 `enqueueResult`，DeliveryLoop 推回 connector**：不是 connector 来 poll 你。所以 `DeliveryLoop` 必须 `start()`。
5. **shared token 两边一致**：`你的 peers["hive-odin"].token` === `connector 的 peers["odin"].token`。
6. **Store 用真实文件路径**：`storePath: ":memory:"` 会报 `unable to open database file`。
7. **变量声明**：`httpServer` 只声明一次（顶部 `let httpServer = null`，后面用赋值），别写 `const httpServer = http.createServer(...)`，否则 `Identifier 'httpServer' has already been declared`。

---

## 7. 前置条件（跟 Steven 对齐）

- [ ] 你的机器能访问 nexus registry（装 `@ra2a` 包）
- [ ] 你的机器能访问 connector 的 ingress（内网 IP 可达）
- [ ] 你已装 opencode CLI（`opencode --version` 能跑；或者换成你自己的运行时）
- [ ] Steven 给你：`CONNECTOR_URL` + `SHARED_TOKEN`

---

## 8. 换运行时（不是 opencode）

把第 3.2 步的 `runAgent()` 换成你自己的调用即可：

- **Claude Code**：`execFileP("claude", ["-p", text])`，stdout 即结果
- **裸 LLM API**：`fetch(LLM_ENDPOINT, { method:"POST", headers:{Authorization:`Bearer ${KEY}`}, body: JSON.stringify({model, messages:[...]}) })` 取 `choices[0].message.content`
- **任何脚本**：只要能收文本、返回文本

其余（RA2A 协议、ingress、回结果）完全不变。
