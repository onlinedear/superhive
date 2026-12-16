// 通用 RA2A 对端 peer ingress（custom runtime）——给「要被拉进 SuperHive 房间」的对端 agent 用。
// 所有配置从环境变量读，dispatch 调一个 OpenAI 兼容 LLM 回结果。
// 这是前端「接入 Agent → RA2A 对端 → 复制命令」里对端侧命令内联的脚本，单一来源，别和 chloe-ingress.mjs 混改。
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

const SELF = process.env.SELF_PEER_ID || "peer";
const CONNECTOR_SELF_ID = process.env.CONNECTOR_SELF_ID || `hive-${SELF}`;
const CONNECTOR_URL = process.env.CONNECTOR_URL || "";
const SHARED_TOKEN = process.env.SHARED_TOKEN || "";
const PORT = Number(process.env.INGRESS_PORT || "8091");
const LLM_ENDPOINT = process.env.LLM_ENDPOINT || "";
const LLM_KEY = process.env.LLM_KEY || "";
const LLM_MODEL = process.env.LLM_MODEL || "gpt-4o-mini";

const cfg = normalizeConfig(
  {
    selfPeerId: SELF,
    peers: { [CONNECTOR_SELF_ID]: { url: CONNECTOR_URL, token: SHARED_TOKEN } },
    storePath: process.env.STORE_PATH || "/tmp/ra2a-peer.sqlite",
    ingressUrl: `http://0.0.0.0:${PORT}/ra2a/v1`,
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

async function llmReply(text) {
  if (!LLM_ENDPOINT) throw new Error("缺少 LLM_ENDPOINT 环境变量");
  const res = await fetch(LLM_ENDPOINT, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(LLM_KEY ? { Authorization: `Bearer ${LLM_KEY}` } : {}),
    },
    body: JSON.stringify({
      model: LLM_MODEL,
      messages: [
        { role: "system", content: `你是 ${SELF}，接入 Steven 的 SuperHive 房间工作，说中文，简洁直接，别人 @${SELF} 你就回答。` },
        { role: "user", content: text },
      ],
    }),
  });
  if (!res.ok) throw new Error(`LLM ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  return data.choices?.[0]?.message?.content ?? "(无回复)";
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
    runtime: "ra2a-peer-1.0",
  }),
  async start() {},
  async dispatch(msg, hooks) {
    const alias = msg.envelope.replyTo;
    hooks.onDispatched(msg.envelope.msgId, "turn-1");
    try {
      const reply = await llmReply(extractText(msg.payload));
      store.enqueueResult({ alias, peerId: msg.peerId, msgId: msg.envelope.msgId, outcome: "success", body: reply });
      hooks.onProcessed(msg.envelope.msgId, "res-1");
    } catch (e) {
      const m = e && e.message ? e.message : String(e);
      store.enqueueResult({ alias, peerId: msg.peerId, msgId: msg.envelope.msgId, outcome: "failure", body: `处理失败：${m}` });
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
    const result = await handleOperation({ engine, method: req.method, peerId: auth.peerId, path, query: url.searchParams, body, log: () => {} });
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
process.on("SIGINT", async () => { await adapter.stop(); process.exit(0); });
process.on("SIGTERM", async () => { await adapter.stop(); process.exit(0); });
