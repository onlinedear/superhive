import type { ChatMessage } from "@superhive/protocol";
import { Icon } from "./app-icons";
import { Button } from "./button";
import { t } from "./i18n";
import "./styles/ra2a.css";

/**
 * RA2A 消息的三种渲染形态（ui-spec 第 3.3 节）：
 * - interim：转交确认条（居中系统条，kind=notice）
 * - final：结果消息底部 meta（任务短码 · 来源 peer · 追踪 traceId）
 * - 失败卡片：按 errorCode 分三类（transient / uncertain / unsafe）
 *
 * 所有来自/发往 RA2A 的消息都带 message.ra2a 字段（protocol 里 strict 校验过），
 * 前端只认这个字段；没有 ra2a 字段的消息绝不按 RA2A 渲染，避免把本地消息误判成外部内容。
 */

export type Ra2aMeta = NonNullable<ChatMessage["ra2a"]>;

/** 任务短码：alias 是 RA2A 的句柄（如 a-7e244b28a5a5），展示用 ra-xxxx（取去掉 a- 前缀后的前 4 位） */
export function shortAlias(alias: string): string {
  return `ra-${alias.replace(/^a-/, "").slice(0, 4)}`;
}

/** 失败类别：errorCode 决定三类卡片（ui-spec 第 6 节错误码映射） */
export type Ra2aFailureKind = "transient" | "uncertain" | "unsafe";

export function ra2aFailureKind(ra2a: Ra2aMeta): Ra2aFailureKind {
  const code = ra2a.errorCode;
  if (code === "401" || code === "404") return "unsafe";
  if (code === "410" || ra2a.state === "timed_out") return "uncertain";
  if (code === "409") return "transient";
  // 无错误码的 failed：网络中断 / 超时，按可重试处理
  return "transient";
}

export function ra2aFailureTitle(ra2a: Ra2aMeta): string {
  const peer = ra2a.peer;
  switch (ra2aFailureKind(ra2a)) {
    case "transient":
      return t("没能把任务交给 {peer}（网络中断）", { peer });
    case "uncertain":
      return t("{peer} 已经接过任务，但没有给出结果", { peer });
    case "unsafe":
      return t("{peer} 拒绝了连接（鉴权失败）", { peer });
  }
}

export function ra2aFailureCode(ra2a: Ra2aMeta): string {
  return ra2a.errorCode ?? (ra2a.state === "timed_out" ? "410" : "timeout");
}

/** final 消息底部的 meta 行（任务短码 · 来源 peer · 追踪 traceId） */
function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return `${minutes}m${seconds}s`;
}

export function Ra2aFinalMeta({ ra2a }: { ra2a: Ra2aMeta }) {
  return (
    <div className="ra2a-final-meta" role="note">
      <span className="ra2a-final-meta-badge">{t("RA2A")}</span>
      <span>
        {t("任务 {alias} · 来源 {peer}", { alias: shortAlias(ra2a.alias ?? ""), peer: ra2a.peer })}
      </span>
      {ra2a.traceId ? (
        <span className="ra2a-final-meta-trace">
          {t("追踪 {traceId}", { traceId: ra2a.traceId })}
        </span>
      ) : null}
      {typeof ra2a.elapsedMs === "number" ? (
        <span className="ra2a-final-meta-duration">
          {t("用时 {duration}", { duration: formatDuration(ra2a.elapsedMs) })}
        </span>
      ) : null}
    </div>
  );
}

/** 失败卡片：三类标题 + 错误码 + 对应按钮（ui-spec 第 3.3.C / 第 6 节） */
export function Ra2aFailureCard({
  ra2a,
  onRestart,
  onSettings,
  onDetails,
}: {
  ra2a: Ra2aMeta;
  /** 用原消息重新发起一次任务（把 @peer 的正文放回输入框） */
  onRestart?: () => void;
  /** 打开「设置 → 连接器」检查凭据与状态 */
  onSettings?: () => void;
  /** 打开任务时间线详情 */
  onDetails?: () => void;
}) {
  const kind = ra2aFailureKind(ra2a);
  const action = kind === "unsafe" ? onSettings : onRestart;
  return (
    <div className={`ra2a-failure ra2a-failure-${kind}`} role="alert" aria-live="polite">
      <div className="ra2a-failure-head">
        <Icon name="alert" size={15} />
        <span className="ra2a-failure-title">{ra2aFailureTitle(ra2a)}</span>
        <span className="ra2a-failure-code">{ra2aFailureCode(ra2a)}</span>
      </div>
      {action || onDetails ? (
        <div className="ra2a-failure-actions">
          {onDetails ? (
            <Button size="sm" variant="ghost" onClick={onDetails}>
              {t("查看详情")}
            </Button>
          ) : null}
          {action ? (
            <Button size="sm" onClick={action}>
              {kind === "unsafe" ? t("检查设置") : t("重新发起")}
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
