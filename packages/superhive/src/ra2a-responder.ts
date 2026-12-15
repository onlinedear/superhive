import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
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
} from "@ra2a/core";
import { DeliveryLoop } from "@ra2a/adapter-sdk";
import {
  AgentCancelledError,
  AgentExecutionUncertainError,
  type AgentReply,
  type AgentReplyInput,
  type AgentResponder,
} from "./responder.js";

/**
 * RA2A peer 配置：一个对端（如 chloe、odin）的连接参数。
 * url 必须 https:// 开头且以 /ra2a/v1 结尾（由 CLI 参数校验）。
 */
export type Ra2aPeerOptions = {
  /** 房间内显示名 */
  name: string;
  /** 对端 ingress 基址，如 https://steven.park.mcd.ai/ra2a/v1 */
  url: string;
  /** shared-token（Bearer 凭据），不落日志 */
  token: string;
  /** 单次任务等待上限（秒） */
  timeoutSec: number;
  /**
   * 本进程 ingress 监听端口（接收对端结果回写 + 入站消息）。
   * 0 = 随机端口（纯出站、不接收结果回写）；要收结果必须指定固定端口，且对端 config 里配这个 URL。
   */
  ingressPort?: number;
};

/** 从 Bridge 拼好的触发 prompt 里提取人 @ peer 的正文（去掉 @peer 与发送者前缀） */
function extractTriggerText(prompt: string): string {
  const block = prompt.match(/<trigger_message>\s*([\s\S]*?)\s*<\/trigger_message>/)?.[1];
  const triggers = [...(block ?? "").matchAll(/^#\d+ (?:id=\S+ )?\[[^\]]+\] (.*)$/gm)].map(
    (match) => match[1],
  );
  const text = triggers.join(" / ").trim();
  return text || prompt.trim();
}

function shortAlias(alias: string): string {
  return `ra-${alias.slice(0, 4)}`;
}

/**
 * RA2A 出站 responder：房间成员 @peer → engine.send → DeliveryLoop 发出 → 对端处理完
 * 把结果回写到本进程 ingress（POST /results/{alias}）→ resultArrivedCallback → 回 final。
 *
 * 关键：engine.send 只把消息入 outbox，真正发送靠 DeliveryLoop.outboundPass；
 * 结果写回靠对端 DeliveryLoop.resultPass POST 到本进程 ingress。所以这里必须起 ingress + DeliveryLoop。
 */
export class Ra2aResponder implements AgentResponder {
  private readonly engine: Engine;
  private readonly store: Store;
  private readonly httpServer: http.Server;
  private readonly loop: DeliveryLoop;
  private readonly pending = new Map<string, { resolve: (ok: boolean) => void; timer: NodeJS.Timeout }>();

  constructor(private readonly opts: Ra2aPeerOptions) {
    const port = opts.ingressPort ?? 0;
    const stateDir = mkdtempSync(path.join(tmpdir(), "ra2a-connector-"));
    const storePath = path.join(stateDir, "ra2a.sqlite");
    const cfg = normalizeConfig(
      {
        selfPeerId: `hive-${opts.name}`,
        peers: { [opts.name]: { url: opts.url, token: opts.token } },
        storePath,
        ingressUrl: `http://127.0.0.1:${port}/ra2a/v1`,
        ingressMode: "D",
      },
      stateDir,
    );
    const store = new Store(cfg.storePath, { dedupTtlSec: cfg.dedupTtlSec });
    this.store = store;
    const engine = createEngine({
      cfg,
      store,
      log: () => {
        /* 不落 token / 正文 */
      },
    });
    this.engine = engine;
    // 对端回写结果（POST /results/{alias}）→ 唤醒正在等的这一轮
    this.engine.setResultArrivedCallback((alias) => {
      const waiter = this.pending.get(alias);
      if (waiter) {
        this.pending.delete(alias);
        clearTimeout(waiter.timer);
        waiter.resolve(true);
      }
    });

    // 本地 ingress：只认对端 token，走 @ra2a/core 的协议分发（结果回写 + 入站消息）
    this.httpServer = http.createServer(async (req, res) => {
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
        const auth = authenticatePeer(req.headers, cfg.peers);
        if (!("peerId" in auth)) {
          respond(401, { code: "invalid_peer_token", message: "invalid or ambiguous peer token" });
          return;
        }
        const result = await handleOperation({
          engine: this.engine,
          method: req.method ?? "GET",
          peerId: auth.peerId,
          path: route,
          query: url.searchParams,
          body,
          log: () => {},
        });
        if (!result) {
          respond(404, { code: "not_found", message: `no ra2a operation for ${req.method} ${route}` });
          return;
        }
        respond(result.status, result.body);
      } catch (e) {
        respond(500, { code: "internal", message: e instanceof Error ? e.message : String(e) });
      }
    });
    this.httpServer.listen(port, "127.0.0.1");

    // 发送 outbox + 结果回写 + 入站 dispatch 的投递循环
    this.loop = new DeliveryLoop(
      this.engine,
      {
        id: `ra2a-${opts.name}`,
        capabilities: () => ({
          wakeSupport: "native",
          streaming: false,
          httpIngress: true,
          backgroundWorker: true,
          tools: false,
          runtime: "superhive-ra2a-1.0",
        }),
        async start() {
          /* ingress + DeliveryLoop 已在构造里启动 */
        },
        // 入站消息（对端主动发来）——v1 暂不回房间，回一个说明避免对端一直等
        async dispatch(msg, hooks) {
          hooks.onDispatched(msg.envelope.msgId, `inbound-${Date.now()}`);
          const alias = msg.envelope.replyTo;
          if (alias) {
            store.enqueueResult({
              alias,
              peerId: msg.peerId,
              msgId: msg.envelope.msgId,
              outcome: "success",
              body: "（v1 暂不支持对端主动发消息进房间，已收到但未入房）",
            });
          }
          return { started: true };
        },
        describeState(state) {
          return { wire: EXT_TO_WIRE[state] ?? "working", extension: state };
        },
        async stop() {
          /* DeliveryLoop 停掉即可；ingress 由 close() 关 */
        },
      },
      { log: () => {} },
    );
    this.loop.start();
  }

  async reply(input: AgentReplyInput): Promise<AgentReply> {
    const text = extractTriggerText(input.prompt);
    const contextId = input.threadId ?? `room-${randomUUID().slice(0, 8)}`;
    const timeoutMin = Math.max(1, Math.round(this.opts.timeoutSec / 60));

    const sent = this.engine.send({
      peerId: this.opts.name,
      method: "message/send",
      payload: { text },
      contextId,
    });
    const alias = sent.alias;

    // interim：转交确认（进度文案，前端按 ra2a interim 渲染）
    input.onProgress?.(`已转交给 ${this.opts.name}（任务 ${shortAlias(alias)}，最多等 ${timeoutMin} 分钟）`);

    const ok = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(alias);
        resolve(false);
      }, this.opts.timeoutSec * 1000);
      this.pending.set(alias, { resolve, timer });
    });

    if (input.signal?.aborted) throw new AgentCancelledError();
    if (!ok) {
      throw new AgentExecutionUncertainError(`${this.opts.name} 已经接过任务，但没有给出结果`);
    }

    const result = this.engine.getResult(alias);
    const body =
      typeof result?.body === "string"
        ? result.body
        : result?.body
          ? JSON.stringify(result.body)
          : "(无结果)";
    return { text: body };
  }

  async close(): Promise<void> {
    this.loop.stop();
    await new Promise<void>((resolve) => this.httpServer.close(() => resolve()));
  }
}
