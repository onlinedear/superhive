#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import {
  DEFAULT_INGRESS_MOUNT,
  authenticatePeer,
  createEngine,
  handleOperation,
  normalizeConfig,
  Store,
  EXT_TO_WIRE,
  type Engine,
  type InboundMessage,
  type Ra2aConfig,
  type Ra2aState,
} from "@ra2a/core";
import { DeliveryLoop, type HandlerHooks } from "@ra2a/adapter-sdk";
import { RoomClient, type RoomClientHandlers } from "./room-client.js";

/**
 * RA2A connector 独立进程：一个 peer 一个进程（systemd ra2a-connector@.service 的 --peer %i）。
 *
 * 出站：房间成员 @peer → engine.send → DeliveryLoop 发出 → 对端结果回写到本进程 ingress
 *       → resultArrivedCallback → RoomClient.sendMessage(final, ra2a.state=result)。
 * 入站：对端主动 POST 消息到本进程 ingress → ingest → DeliveryLoop.dispatchPass → adapter.dispatch
 *       → RoomClient.sendMessage(带 [外部 peer] 前缀 + ra2a.direction=in)。
 */

type Ra2aConnectorOptions = {
  serverUrl: string;
  token: string;
  roomId: string;
  peer: string;
  url: string;
  peerToken: string;
  ra2aPort: number;
  timeoutSec: number;
  direction: "in" | "out" | "duplex";
  stateDir: string | undefined;
  persona: string;
};

function parseArgs(argv: string[]): Ra2aConnectorOptions {
  const get = (name: string): string | undefined => {
    const index = argv.indexOf(`--${name}`);
    if (index === -1) return undefined;
    return argv[index + 1];
  };
  const serverUrl = get("server");
  const joinTokenFile = get("join-token-file");
  const token =
    get("token") ??
    (joinTokenFile ? readFileSync(joinTokenFile, "utf8").trim() : undefined);
  const roomId = get("room");
  const peer = get("peer") ?? get("name");
  const url = get("url");
  const tokenFile = get("peer-token-file") ?? get("token-file");
  const ra2aPortRaw = get("ra2a-port");
  const timeoutRaw = get("timeout");
  const directionRaw = get("direction");
  const stateDir = get("state-dir");
  const persona = get("persona") ?? "RA2A 对端 · 跨域任务投递";
  if (!serverUrl || !token || !roomId || !peer || !url) {
    throw new Error(
      "缺少参数：--server、--token（或 --join-token-file）、--room、--peer、--url 都是必填（--peer-token-file 或 --token-file 二选一）",
    );
  }
  const peerToken = tokenFile ? readFileSync(tokenFile, "utf8").trim() : undefined;
  if (!peerToken) throw new Error(`RA2A 对端 token 文件为空：${tokenFile}`);
  return {
    serverUrl,
    token,
    roomId,
    peer,
    url,
    peerToken,
    ra2aPort: ra2aPortRaw ? Number.parseInt(ra2aPortRaw, 10) || 0 : 0,
    timeoutSec: timeoutRaw ? Number.parseInt(timeoutRaw, 10) || 600 : 600,
    direction:
      directionRaw === "in" || directionRaw === "out" || directionRaw === "duplex"
        ? directionRaw
        : "duplex",
    stateDir,
    persona,
  };
}

function shortAlias(alias: string): string {
  return `ra-${alias.replace(/^a-/, "").slice(0, 4)}`;
}

/** /peers/{id}/tasks 只读接口返回的任务状态（6 步时间线里的关键节点 + 终态） */
type Ra2aTaskState =
  | "sent"
  | "accepted"
  | "dispatched"
  | "processing"
  | "result"
  | "failed"
  | "cancelled"
  | "timed_out";

/** 一条任务的展示快照；connector 进程内内存维护，重启即清空（只读接口，v1 够用） */
type TaskTimelineEntry = {
  alias: string;
  peerId: string;
  state: Ra2aTaskState;
  sentAt: string;
  updatedAt: string;
  acceptedAt: string | null;
  dispatchedAt: string | null;
  processingAt: string | null;
  resultAt: string | null;
  errorCode: string | null;
  traceId: string | null;
  msgId: string | null;
};

/** 从 @peer 的正文里去掉 @peer 前缀，得到要转交的正文 */
function extractText(content: string, peer: string): string {
  const text = content.replace(new RegExp(`@${peer}\\b`, "g"), "").trim();
  return text || content.trim();
}

function extractTextFromPayload(payload: unknown): string {
  if (typeof payload === "string") return payload;
  if (payload && typeof payload === "object" && typeof (payload as { text?: unknown }).text === "string") {
    return (payload as { text: string }).text;
  }
  return JSON.stringify(payload ?? "");
}

export async function ra2aConnectorMain(argv: string[]): Promise<void> {
  const opts = parseArgs(argv);
  // 持久状态目录：outbox/任务/样本落盘，重启后排队消息能补发（不再 mkdtemp 到 /tmp 丢失）。
  // systemd 用 StateDirectory=ra2a-connector 自动创建并授权；手动跑时 mkdirSync 兜底。
  const stateDir = opts.stateDir ?? path.join("/var/lib/ra2a-connector", opts.peer);
  mkdirSync(stateDir, { recursive: true });
  const storePath = path.join(stateDir, "ra2a.sqlite");

  // ---- RA2A peer：Engine + Store + DeliveryLoop + ingress ----
  const cfg: Ra2aConfig = normalizeConfig(
    {
      selfPeerId: `hive-${opts.peer}`,
      peers: { [opts.peer]: { url: opts.url, token: opts.peerToken } },
      storePath,
      ingressUrl: `http://127.0.0.1:${opts.ra2aPort}/ra2a/v1`,
      ingressMode: "D",
    },
    stateDir,
  );
  const store = new Store(cfg.storePath, { dedupTtlSec: cfg.dedupTtlSec });
  const engine = createEngine({ cfg, store, log: () => {} });

  // ---- 任务时间线：内存 Map，/peers/{id}/tasks 只读接口从这读 ----
  const tasks = new Map<string, TaskTimelineEntry>();
  // 端到端耗时样本（sent → result/failed），用于 /status 的 p95 指标
  const latencies: number[] = [];
  // 协议层耗时样本（sent → 202 accepted，剥掉对端推理），用于 /status 的 proto 指标
  const protoLatencies: number[] = [];
  // 只保留最近 500 个样本：指标是给人看的，不是账本，长跑不能无限涨。
  const SAMPLE_CAP = 500;
  const pushSample = (values: number[], value: number): void => {
    values.push(value);
    if (values.length > SAMPLE_CAP) values.splice(0, values.length - SAMPLE_CAP);
  };
  const TASK_CAP = 2000;
  const p95 = (values: number[]): number => {
    if (values.length === 0) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    const idx = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
    return Math.round(sorted[idx] ?? 0);
  };
  const recordTask = (
    alias: string,
    patch: Partial<Omit<TaskTimelineEntry, "alias" | "peerId">>,
  ): void => {
    const nowIso = new Date().toISOString();
    const prev = tasks.get(alias);
    tasks.set(alias, {
      alias,
      peerId: opts.peer,
      state: prev?.state ?? "sent",
      sentAt: prev?.sentAt ?? nowIso,
      updatedAt: nowIso,
      acceptedAt: prev?.acceptedAt ?? null,
      dispatchedAt: prev?.dispatchedAt ?? null,
      processingAt: prev?.processingAt ?? null,
      resultAt: prev?.resultAt ?? null,
      errorCode: prev?.errorCode ?? null,
      traceId: prev?.traceId ?? null,
      msgId: prev?.msgId ?? null,
      ...patch,
    });
    if (tasks.size > TASK_CAP) {
      const oldest = tasks.keys().next().value;
      if (oldest !== undefined) tasks.delete(oldest);
    }
  };

  const pending = new Map<string, { resolve: (ok: boolean) => void; timer: NodeJS.Timeout }>();
  // 真实存活证据：只有真的收到对端的 ACK / 结果 / 入站消息才更新时间，不用假的 online。
  let lastContactAt: number | null = null;
  let lastError: string | null = null;
  // core 0.1.0 的 send() 不生成 traceId；我们自己生成并写回 outbox 的 envelope，
  // 这样对端与结果链路拿到的都是同一条 trace。
  let traceDb: DatabaseSync | undefined;
  const stampTrace = (msgId: string, traceId: string): void => {
    try {
      traceDb ??= new DatabaseSync(storePath);
      traceDb
        .prepare("UPDATE ra2a_outbox SET envelope = json_set(envelope, '$.traceId', ?) WHERE msg_id = ?")
        .run(traceId, msgId);
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
  };
  // 真实心跳：每 30s 探一次对端 /.well-known/ra2a；对端不支持时退回“最近接触时间”。
  let lastHeartbeatAt: number | null = null;
  let heartbeatSupported = true;
  let heartbeatTimer: NodeJS.Timeout | undefined;
  const startHeartbeat = (): void => {
    const probe = async () => {
      try {
        const base = opts.url.replace(/\/+$/, "");
        const res = await fetch(`${base}/.well-known/ra2a`, {
          headers: { authorization: `Bearer ${opts.peerToken}` },
          signal: AbortSignal.timeout(5000),
        });
        if (res.status === 404 || res.status === 405) {
          heartbeatSupported = false;
          return;
        }
        lastHeartbeatAt = Date.now();
        if (res.ok) {
          lastContactAt = Date.now();
          lastError = null;
        } else if (res.status === 401) {
          lastError = "401 invalid_peer_token";
        } else {
          lastError = `HTTP ${res.status}`;
        }
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      }
    };
    void probe();
    heartbeatTimer = setInterval(() => void probe(), 30_000);
    heartbeatTimer.unref();
  };
  // 出站任务的 202 探测轮询（毫秒精度测协议层延迟），结果到了就清掉
  const protoTimers = new Map<string, NodeJS.Timeout>();
  engine.setResultArrivedCallback((alias, _taskId, _peerId, outcome) => {
    const prev = tasks.get(alias);
    lastContactAt = Date.now();
    lastError = null;
    if (prev) {
      pushSample(latencies, Date.now() - Date.parse(prev.sentAt));
    }
    // 结果到了，停掉这个 alias 的 202 探测轮询（协议层耗时已在轮询里记录）
    const probe = protoTimers.get(alias);
    if (probe) {
      clearInterval(probe);
      protoTimers.delete(alias);
    }
    recordTask(alias, {
      state: outcome === "failure" ? "failed" : "result",
      resultAt: new Date().toISOString(),
    });
    const waiter = pending.get(alias);
    if (waiter) {
      pending.delete(alias);
      clearTimeout(waiter.timer);
      waiter.resolve(true);
    }
  });

  let client: RoomClient;

  const handlers: RoomClientHandlers = {
    onSnapshot: () => {},
    onMention: (message) => {
      void (async () => {
        const text = extractText(message.content, opts.peer);
        const contextId = `${message.roomId}-${message.id}`;
        const timeoutMin = Math.max(1, Math.round(opts.timeoutSec / 60));
        // 取消走房间里的普通消息（"@peer /cancel ra-xxxx"），不需要给浏览器控制凭据。
        const cancelMatch = text.match(/^\/cancel\s+(ra-[a-z0-9]+)$/i);
        if (cancelMatch) {
          const short = (cancelMatch[1] ?? "").toLowerCase();
          const full = [...tasks.keys()].find((key) => shortAlias(key) === short);
          if (full) {
            engine.cancelTask(full, "cancelled from room");
            recordTask(full, { state: "cancelled" });
          }
          await client.sendMessage({
            content: `已取消 ${short}（对端可能仍在处理）`,
            clientMessageId: randomUUID(),
            parentMessageId: message.id,
            ra2a: {
              peer: opts.peer,
              direction: "out",
              state: "cancelled",
              ...(full ? { alias: full } : {}),
            },
          });
          return;
        }
        try {
          const sentMs = Date.now();
          const traceId = `tr-${randomUUID()}`;
          const sent = engine.send({
            peerId: opts.peer,
            method: "message/send",
            // payload 里也带一份：对端的日志/Agent 能直接按 traceId 对齐，不依赖 envelope 解析
            payload: { text, traceId },
            contextId,
          });
          stampTrace(sent.msgId, traceId);
          recordTask(sent.alias, { state: "sent", msgId: sent.msgId, traceId });
          // 立即跑一次 outbound pass，不等 1 秒轮询：协议层 p95 才有机会进 100ms。
          void loop.outboundPass();
          // 协议层延迟探测：短间隔轮询 outbox 状态，acked 时记录毫秒精度耗时（剥掉对端推理）
          const protoProbe = setInterval(() => {
            const ob = store.getOutbox(sent.msgId);
            if (ob && ob.state === "acked") {
              clearInterval(protoProbe);
              protoTimers.delete(sent.alias);
              pushSample(protoLatencies, Date.now() - sentMs);
              lastContactAt = Date.now();
              recordTask(sent.alias, { acceptedAt: new Date().toISOString() });
            }
          }, 30);
          protoTimers.set(sent.alias, protoProbe);
          // interim：转交确认
          await client.sendMessage({
            content: `已转交给 ${opts.peer}（任务 ${shortAlias(sent.alias)}，最多等 ${timeoutMin} 分钟）`,
            clientMessageId: randomUUID(),
            parentMessageId: message.id,
            ra2a: {
              peer: opts.peer,
              direction: "out",
              alias: sent.alias,
              state: "sent",
              timeoutSec: opts.timeoutSec,
            },
          });
          // 等结果（对端回写到本进程 ingress）
          const ok = await new Promise<boolean>((resolve) => {
            const timer = setTimeout(() => {
              pending.delete(sent.alias);
              resolve(false);
            }, opts.timeoutSec * 1000);
            pending.set(sent.alias, { resolve, timer });
          });
          const result = engine.getResult(sent.alias);
          const body = typeof result?.body === "string" ? result.body : JSON.stringify(result?.body ?? "");
          if (!ok) {
            recordTask(sent.alias, { state: "timed_out" });
            await client.sendMessage({
              content: `${opts.peer} 已经接过任务，但没有给出结果`,
              clientMessageId: randomUUID(),
              parentMessageId: message.id,
              ra2a: { peer: opts.peer, direction: "out", alias: sent.alias, state: "timed_out" },
            });
            return;
          }
          await client.sendMessage({
            content: body,
            clientMessageId: randomUUID(),
            parentMessageId: message.id,
            ra2a: {
              peer: opts.peer,
              direction: "out",
              alias: sent.alias,
              state: "result",
              ...(tasks.get(sent.alias)?.traceId
                ? { traceId: tasks.get(sent.alias)!.traceId! }
                : {}),
              ...(tasks.get(sent.alias)
                ? { elapsedMs: Date.now() - Date.parse(tasks.get(sent.alias)!.sentAt) }
                : {}),
            },
          });
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          lastError = reason;
          console.error(`[ra2a-connector] 出站失败:`, error);
          // 失败必须让房间里看见：只写日志的话，用户永远不知道任务没送出去。
          if (client) {
            await client
              .sendMessage({
                content: `${opts.peer} 没有接住这次任务：${reason}`,
                clientMessageId: randomUUID(),
                parentMessageId: message.id,
                ra2a: { peer: opts.peer, direction: "out", state: "failed" },
              })
              .catch(() => {});
          }
        }
      })();
    },
    onError: (error) => console.error(`[ra2a-connector] room 错误:`, error.message),
  };

  // ---- ingress（结果回写 + 入站消息）----
  const adapter = {
    id: `ra2a-${opts.peer}`,
    capabilities: () => ({
      wakeSupport: "native" as const,
      streaming: false,
      httpIngress: true,
      backgroundWorker: true,
      tools: false,
      runtime: "ra2a-connector-1.0",
    }),
    async start() {
      /* ingress 在下方创建 */
    },
    // 入站：对端主动发消息 → 发到房间，带来源前缀 + ra2a.direction=in
    async dispatch(msg: InboundMessage, hooks: HandlerHooks) {
      hooks.onDispatched(msg.envelope.msgId, `inbound-${Date.now()}`);
      lastContactAt = Date.now();
      lastError = null;
      const text = extractTextFromPayload(msg.payload);
      const alias = msg.envelope.replyTo;
      const inboundTrace =
        msg.envelope.traceId ??
        (msg.payload && typeof msg.payload === "object"
          ? (msg.payload as { traceId?: string }).traceId
          : undefined) ??
        null;
      if (alias)
        recordTask(alias, {
          state: "dispatched",
          msgId: msg.envelope.msgId,
          traceId: inboundTrace,
        });
      void client
        .sendMessage({
          content: `[外部 ${opts.peer}] ${text}`,
          clientMessageId: randomUUID(),
          ra2a: { peer: opts.peer, direction: "in", ...(alias ? { alias } : {}), state: "result" },
        })
        .catch((error) => console.error("[ra2a-connector] 入站发房间失败:", error.message));
      // 对端在等结果的话，回一个「已收到」的结果，避免它一直等
      if (alias) {
        store.enqueueResult({
          alias,
          peerId: msg.peerId,
          msgId: msg.envelope.msgId,
          outcome: "success",
          body: "已收到并转进房间",
        });
      }
      return { started: true };
    },
    describeState(state: Ra2aState) {
      return { wire: EXT_TO_WIRE[state] ?? "working", extension: state };
    },
    async stop() {
      /* loop 由下方管理 */
    },
  };

  const loop = new DeliveryLoop(engine, adapter, { log: () => {} });
  const httpServer = http.createServer(async (req, res) => {
    const respond = (status: number, obj: unknown) => {
      if (res.writableEnded) return;
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      let route = url.pathname;
      if (route === DEFAULT_INGRESS_MOUNT) route = "/";
      else if (route.startsWith(DEFAULT_INGRESS_MOUNT + "/")) route = route.slice(DEFAULT_INGRESS_MOUNT.length);
      let body: Record<string, unknown> = {};
      if (req.method === "POST" || req.method === "PUT") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const txt = Buffer.concat(chunks).toString("utf8");
        if (txt) {
          try {
            body = JSON.parse(txt) as Record<string, unknown>;
          } catch {
            body = { _raw: txt };
          }
        }
      }
      // 只读状态接口（nginx 反代 /ra2a-connector/status → 这里）：匿名 GET，返回连接器 + peer 状态
      if (route === "/status" && req.method === "GET") {
        const stats = store.stats();
        const age = (from: number | null) =>
          from === null ? null : Math.max(0, Math.round((Date.now() - from) / 1000));
        const heartbeatAge = age(lastHeartbeatAt);
        const contactAgeSec = age(lastContactAt);
        // 有心跳就只用心跳判活（45s 允许丢一次 30s 探针）；没有心跳能力才退回接触时间。
        const judgeAge = heartbeatSupported && heartbeatAge !== null ? heartbeatAge : contactAgeSec;
        const onlineSec = heartbeatSupported && heartbeatAge !== null ? 45 : 90;
        const degradedSec = heartbeatSupported && heartbeatAge !== null ? 120 : 600;
        const peerState =
          judgeAge === null
            ? "unknown"
            : judgeAge < onlineSec
              ? "online"
              : judgeAge < degradedSec
                ? "degraded"
                : "offline";
        respond(200, {
          connector: { state: "running", version: "0.1.0", uptimeSec: Math.floor(process.uptime()) },
          peers: [
            {
              id: opts.peer,
              name: opts.peer,
              state: peerState,
              direction: opts.direction,
              queue: stats.outboxQueued,
              p95Ms: p95(latencies),
              avgMs: latencies.length
                ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length)
                : 0,
              samples: latencies.length,
              protoP95Ms: p95(protoLatencies),
              protoAvgMs: protoLatencies.length
                ? Math.round(protoLatencies.reduce((a, b) => a + b, 0) / protoLatencies.length)
                : 0,
              drops: stats.outboxFailed,
              lastError,
              lastContactAt: lastContactAt === null ? null : new Date(lastContactAt).toISOString(),
              lastContactAgeSec: contactAgeSec,
              lastHeartbeatAt:
                lastHeartbeatAt === null ? null : new Date(lastHeartbeatAt).toISOString(),
              heartbeatSupported,
            },
          ],
          limits: { queueMax: 1000, ratePerMin: 20, timeoutSec: opts.timeoutSec },
        });
        return;
      }
      // 只读任务时间线接口（nginx 反代 /ra2a-connector/peers/{id}/tasks → 这里）：匿名 GET，
      // 返回这个 peer 最近的任务状态；不暴露任何写操作（D2 凭据不进浏览器）
      const tasksMatch = route.match(/^\/peers\/([^/]+)\/tasks$/);
      if (tasksMatch && req.method === "GET") {
        const peerId = tasksMatch[1];
        if (peerId !== opts.peer) {
          respond(404, { code: "peer_not_found" });
          return;
        }
        const rawLimit = Number.parseInt(url.searchParams.get("limit") ?? "50", 10);
        const limit = Math.min(Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 50, 200);
        const list = [...tasks.values()]
          .filter((entry) => entry.peerId === peerId)
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
          .slice(0, limit)
          .map((entry) => ({
            ...entry,
            // 协议层自动重试次数：来自 outbox 行，详情里显示「自动重试 N 次」。
            attempts: entry.msgId
              ? ((store.getOutbox(entry.msgId) as { attempts?: number } | undefined)?.attempts ?? 0)
              : 0,
          }));
        respond(200, list);
        return;
      }
      const auth = authenticatePeer(req.headers, cfg.peers);
      // 控制类路径不存在：显式 404 + 说明，别让调用方以为是 token 错了（401 会误导排障）。
      if (
        route === "/reload" ||
        route === "/drain" ||
        /^\/peers\/[^/]+\/(enable|disable|reconnect)$/.test(route)
      ) {
        respond(404, {
          code: "control_via_cli",
          message: "热插拔请用 systemctl / CLI；浏览器不保存控制凭据",
        });
        return;
      }
      if (!("peerId" in auth)) {
        respond(401, { code: "invalid_peer_token" });
        return;
      }
      const result = await handleOperation({
        engine,
        method: req.method ?? "GET",
        peerId: auth.peerId,
        path: route,
        query: url.searchParams,
        body,
        log: () => {},
      });
      if (!result) {
        respond(404, { code: "not_found" });
        return;
      }
      respond(result.status, result.body);
    } catch (e) {
      respond(500, { code: "internal", message: e instanceof Error ? e.message : String(e) });
    }
  });

  // ---- 启动：先起 RA2A 侧，再进房间 ----
  await new Promise<void>((resolve) => httpServer.listen(opts.ra2aPort, "127.0.0.1", resolve));
  loop.start();
  console.log(`[ra2a-connector] RA2A ingress 127.0.0.1:${opts.ra2aPort}，peer=${opts.peer}`);

  client = new RoomClient(
    {
      serverUrl: opts.serverUrl,
      roomId: opts.roomId,
      username: opts.peer,
      token: opts.token,
      provider: "ra2a",
      persona: opts.persona,
    },
    handlers,
  );
  client.start();
  console.log(`[ra2a-connector] 加入房间 #${opts.roomId}（peer ${opts.peer}）`);
  startHeartbeat();

  const shutdown = async () => {
    loop.stop();
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    traceDb?.close();
    client.stop?.();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

// bin 入口：直接运行（node dist/ra2a-connector.js）
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  ra2aConnectorMain(process.argv.slice(2)).catch((error: unknown) => {
    console.error(`[ra2a-connector] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
