import { useEffect, useState } from "react";
import { t } from "./i18n";
import { IconButton } from "./button";
import { Icon } from "./app-icons";
import { shortAlias, type Ra2aMeta } from "./ra2a-message";
import "./styles/ra2a.css";

/**
 * RA2A 调用详情时间线：6 步（sent 已发送 → accepted 已接收 202 → dispatched 已分发 →
 * processing 处理中 → result 结果 → delivered 已送达房间）。
 *
 * v1 数据直接来自消息的 ra2a 字段（message.ra2a 里有 peer/direction/alias/traceId/state/errorCode），
 * 所以没有逐步骤时间戳——到达的步骤亮起，没到的弱化显示「尚未」。等前端接上 connector 的
 * /peers/{id}/tasks 只读接口后，可把 per-step 时间戳与 msgId 短码传进来补上。
 */

export type Ra2aStepKey =
  | "sent"
  | "accepted"
  | "dispatched"
  | "processing"
  | "result"
  | "delivered";

/** state（message.ra2a.state）落在 6 步里的第几步（已到达的步数） */
export function ra2aStepsReached(state: Ra2aMeta["state"]): number {
  switch (state) {
    case "sent":
      return 1;
    case "accepted":
      return 2;
    case "dispatched":
      return 3;
    case "processing":
      return 4;
    // 结果消息已经在房间里，等价于「结果 + 已送达房间」两步都到达
    case "result":
      return 6;
    // 终态：没能送出手（sent 到不了对端），或已被取消
    case "failed":
      return 1;
    case "cancelled":
      return 0;
    // 对端接过任务但没给结果：停在第 4 步「处理中」
    case "timed_out":
      return 4;
    default:
      return 0;
  }
}

export function Ra2aTaskTimeline({
  ra2a,
  timestamps,
  msgId,
}: {
  ra2a: Ra2aMeta;
  /** 从 connector /peers/{id}/tasks 补来的逐步骤时间戳；v1 先不传，各步显示「尚未」 */
  timestamps?: Partial<Record<Ra2aStepKey, string>>;
  /** 结果消息的 msgId 短码；v1 的 message.ra2a 里没有，先不传 */
  msgId?: string;
}) {
  const [remote, setRemote] = useState<{
    timestamps: Partial<Record<Ra2aStepKey, string>>;
    msgId?: string;
    attempts?: number;
  } | null>(null);
  const alias = ra2a.alias;
  useEffect(() => {
    if (!alias) return;
    let cancelled = false;
    const run = async () => {
      try {
        const res = await fetch(
          `/ra2a-connector/peers/${encodeURIComponent(ra2a.peer)}/tasks?limit=50`,
        );
        if (!res.ok) return;
        const list = (await res.json()) as Array<{
          alias: string;
          msgId?: string | null;
          attempts?: number;
          sentAt?: string;
          acceptedAt?: string | null;
          dispatchedAt?: string | null;
          processingAt?: string | null;
          resultAt?: string | null;
        }>;
        const hit = list.find((item) => item.alias === alias);
        if (!hit || cancelled) return;
        const time = (value?: string | null) =>
          value ? new Date(value).toLocaleTimeString() : undefined;
        setRemote({
          timestamps: {
            sent: time(hit.sentAt),
            accepted: time(hit.acceptedAt),
            dispatched: time(hit.dispatchedAt),
            processing: time(hit.processingAt),
            result: time(hit.resultAt),
            delivered: time(hit.resultAt),
          },
          msgId: hit.msgId ? hit.msgId.slice(0, 8) : undefined,
          attempts: hit.attempts ?? 0,
        });
      } catch {
        /* 连接器未部署/读不到：保持「尚未」，不报错 */
      }
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, [alias, ra2a.peer]);
  const mergedTimestamps = { ...remote?.timestamps, ...timestamps };
  const mergedMsgId = msgId ?? remote?.msgId;
  const reached = ra2aStepsReached(ra2a.state);
  const steps: ReadonlyArray<{ key: Ra2aStepKey; label: string }> = [
    { key: "sent", label: t("已发送") },
    { key: "accepted", label: t("已接收 202") },
    { key: "dispatched", label: t("已分发") },
    { key: "processing", label: t("处理中") },
    { key: "result", label: t("结果") },
    { key: "delivered", label: t("已送达房间") },
  ];
  return (
    <section className="ra2a-timeline" aria-label={t("RA2A 任务时间线")}>
      <dl className="ra2a-timeline-meta">
        <div>
          <dt>{t("任务短码")}</dt>
          <dd>{ra2a.alias ? shortAlias(ra2a.alias) : "—"}</dd>
        </div>
        {mergedMsgId ? (
          <div>
            <dt>{t("消息短码")}</dt>
            <dd>{mergedMsgId}</dd>
          </div>
        ) : null}
        <div>
          <dt>{t("方向")}</dt>
          <dd>{ra2a.direction === "out" ? t("发往对端") : t("来自对端")}</dd>
        </div>
        <div>
          <dt>{t("对端")}</dt>
          <dd>{ra2a.peer}</dd>
        </div>
        {ra2a.traceId ? (
          <div>
            <dt>{t("追踪")}</dt>
            <dd className="ra2a-timeline-mono">{ra2a.traceId}</dd>
          </div>
        ) : null}
        {ra2a.errorCode ? (
          <div>
            <dt>{t("错误码")}</dt>
            <dd className="ra2a-timeline-mono">{ra2a.errorCode}</dd>
          </div>
        ) : null}
        {remote?.attempts ? (
          <div>
            <dt>{t("自动重试")}</dt>
            <dd>{t("{0} 次", { 0: remote.attempts })}</dd>
          </div>
        ) : null}
      </dl>
      <ol className="ra2a-timeline-steps">
        {steps.map((step, index) => {
          const done = index < reached;
          const timestamp = mergedTimestamps?.[step.key];
          return (
            <li
              key={step.key}
              className={done ? "ra2a-timeline-step is-done" : "ra2a-timeline-step"}
            >
              <span className="ra2a-timeline-dot" aria-hidden="true" />
              <span className="ra2a-timeline-label">{step.label}</span>
              <span className="ra2a-timeline-time">
                {timestamp ? timestamp : done ? "" : t("尚未")}
              </span>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

/** 失败卡片的「查看详情」弹层：只渲染时间线，不依赖 invocations。 */
export function Ra2aDetailsDialog({
  ra2a,
  onClose,
}: {
  ra2a: Ra2aMeta;
  onClose: () => void;
}) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div
      className="ra2a-details-overlay"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="ra2a-details-dialog" role="dialog" aria-modal="true">
        <header className="ra2a-details-head">
          <strong>{t("RA2A 任务详情")}</strong>
          <IconButton className="ra2a-details-close" label={t("关闭")} onClick={onClose}>
            <Icon name="close" size={18} />
          </IconButton>
        </header>
        <Ra2aTaskTimeline ra2a={ra2a} />
      </div>
    </div>
  );
}
