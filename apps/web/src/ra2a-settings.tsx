import { useEffect, useRef, useState } from "react";
import { t } from "./i18n";
import "./styles/ra2a-settings.css";

/**
 * 设置 → 连接器 → RA2A：只读状态面板。
 * 数据来自连接器独立进程的 GET /ra2a-connector/status（nginx 反代到 127.0.0.1:8090/status）。
 * AC13：连接器未部署（404）显示「连接器未部署」而不是报错。
 * AC14：本页没有任何写操作按钮；热插拔只走 CLI / systemctl。
 */

type Ra2aPeerStatus = {
  id: string;
  name: string;
  state: "online" | "degraded" | "offline" | "disabled" | "error" | "unknown";
  direction: "duplex" | "in" | "out";
  queue: number;
  p95Ms: number;
  drops: number;
  lastError: string | null;
  /** 最近一次真实接触（ACK/结果/入站）的时间；null = 从未接触过 */
  lastContactAt?: string | null;
  lastContactAgeSec?: number | null;
};

type Ra2aStatusResponse = {
  connector: { state: "running" | "stopped" | "degraded"; version: string; uptimeSec: number };
  peers: Ra2aPeerStatus[];
  limits: { queueMax: number; ratePerMin: number; timeoutSec: number };
};

type PanelState = "loading" | "loaded" | "not-deployed" | "error";

const STATUS_PATH = "/ra2a-connector/status";

function peerStateLabel(state: Ra2aPeerStatus["state"]): string {
  switch (state) {
    case "online":
      return t("在线");
    case "degraded":
      return t("降级");
    case "offline":
      return t("离线");
    case "disabled":
      return t("已禁用");
    case "error":
      return t("异常");
    case "unknown":
      return t("未知");
  }
}

function connectorStateLabel(state: Ra2aStatusResponse["connector"]["state"]): string {
  if (state === "running") return t("运行中");
  if (state === "degraded") return t("降级");
  return t("已停止");
}

export function Ra2aSettingsPanel() {
  const [status, setStatus] = useState<Ra2aStatusResponse | null>(null);
  const [panelState, setPanelState] = useState<PanelState>("loading");
  const failCount = useRef(0);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setInterval> | undefined;

    const fetchStatus = async () => {
      try {
        const res = await fetch(STATUS_PATH);
        if (res.status === 404) {
          // 连接器未部署：显示提示，停止轮询（AC13 / 第 9 节「连接器停止时零额外请求」）
          if (!cancelled) {
            setStatus(null);
            setPanelState("not-deployed");
          }
          if (timer) clearInterval(timer);
          return;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as Ra2aStatusResponse;
        if (!cancelled) {
          setStatus(data);
          setPanelState("loaded");
          failCount.current = 0;
        }
      } catch {
        failCount.current += 1;
        if (!cancelled && failCount.current >= 3) setPanelState("error");
      }
    };

    void fetchStatus();
    timer = setInterval(() => void fetchStatus(), 5000);
    return () => {
      cancelled = true;
      if (timer) clearInterval(timer);
    };
  }, []);

  return (
    <section id="settings-panel-connector" role="tabpanel" aria-label={t("连接器")}>
      <div className="settings-panel-heading">
        <h3>{t("连接器")}</h3>
        <p>{t("跨域任务投递（RA2A）对端的运行状态，只读；启用与禁用请用命令或 systemctl。")}</p>
      </div>

      {panelState === "loading" && <p className="ra2a-settings-note">{t("正在检查连接器状态…")}</p>}

      {panelState === "not-deployed" && (
        <div className="ra2a-settings-empty" role="status">
          <p>{t("连接器未部署")}</p>
          <p className="ra2a-settings-empty-hint">
            {t("在 Server 所在电脑上启动 RA2A 连接器后，这里会显示各对端的运行状态。")}
          </p>
        </div>
      )}

      {panelState === "error" && (
        <div className="ra2a-settings-empty" role="alert">
          <p>{t("连接器无响应")}</p>
        </div>
      )}

      {panelState === "loaded" && status && (
        <>
          <div className="ra2a-connector-bar">
            <span className={`ra2a-connector-state ra2a-state-${status.connector.state}`}>
              {connectorStateLabel(status.connector.state)}
            </span>
            <span className="ra2a-connector-version">{t("版本 {0}", { 0: status.connector.version })}</span>
          </div>

          {status.peers.length === 0 ? (
            <p className="ra2a-settings-note">{t("还没有配置任何 RA2A 对端。")}</p>
          ) : (
            <table className="ra2a-peers-table">
              <thead>
                <tr>
                  <th>{t("对端")}</th>
                  <th>{t("状态")}</th>
                  <th>{t("方向")}</th>
                  <th>{t("队列")}</th>
                  <th>{t("p95")}</th>
                  <th>{t("丢弃")}</th>
                  <th>{t("最近错误")}</th>
                </tr>
              </thead>
              <tbody>
                {status.peers.map((peer) => (
                  <tr key={peer.id}>
                    <td>{peer.name}</td>
                    <td>
                      <span className={`ra2a-peer-state ra2a-state-${peer.state}`}>
                        {peerStateLabel(peer.state)}
                      </span>
                    </td>
                    <td>{peer.direction === "duplex" ? t("双向") : peer.direction === "in" ? t("仅收") : t("仅发")}</td>
                    <td>{peer.queue}</td>
                    <td>{peer.p95Ms}ms</td>
                    <td>{peer.drops}</td>
                    <td>{peer.lastError ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}
    </section>
  );
}
