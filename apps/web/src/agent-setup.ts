import type { MetaResponse, Participant } from "@superhive/protocol";
import { agentNameFor, type SelectableAgentProvider } from "./agent-name";
import { localized, t } from "./i18n";
import peerTemplate from "./ra2a-peer-template.mjs?raw";

export type AgentAccessMode = "read-only" | "workspace" | "full";
export type AgentSetupStep = 1 | 2 | 3;

/**
 * 内置的 Bee 排第一：随 Hive 装好，填个 API key 就能用。紧跟着是用户自己装的 pi（picli）：Bee 也是基于 pi 的，
 * 挨着放、说明里写清哪个是自己装的
 */
export const selectableAgentProviders = [
  "bee",
  "picli",
  "codex",
  "claude",
  "copilot",
  "opencode",
  "omp",
  "gemini",
  "agy",
  "grok",
  "qoder",
  "qodercn",
  "kimi",
  "dsh",
  "qwen",
  "codebuddy",
  "kiro",
  "openclaw",
] as const;

export const agentProviderDescriptions: Record<SelectableAgentProvider, string> = localized(() => ({
  bee: t("填好服务商和 API key 就能用"),
  codex: t("OpenAI Codex 命令行版（CLI），不是桌面 App"),
  claude: t("Anthropic 命令行版（CLI），不是桌面 App"),
  copilot: t("GitHub Copilot 命令行版（CLI）"),
  openclaw: t("本地自主 Agent（命令行）"),
  opencode: t("开源命令行 Agent（CLI），模型自选"),
  omp: t("oh-my-pi 命令行 Agent（CLI）"),
  gemini: t("Google 命令行 Agent（CLI），可用 API key"),
  agy: t("Google Antigravity 命令行版（CLI）"),
  grok: t("xAI Grok Build 命令行版（CLI），可用 API key"),
  qoder: t("Qoder 命令行版（CLI）国际版，用 qoder.com 账号"),
  qodercn: t("Qoder 命令行版（CLI）国内版，用 qoder.cn 账号"),
  kimi: t("月之暗面 Kimi Code 命令行版（CLI），也能用自己的 API key"),
  dsh: t("DeepSeek Harness 命令行版（CLI），填好 API key 就能用"),
  qwen: t("阿里 Qwen Code 命令行版（CLI），配好服务商的 API key 就能用"),
  codebuddy: t("腾讯 CodeBuddy Code 命令行版（CLI），用 CodeBuddy 账号"),
  kiro: t("AWS Kiro 命令行版（CLI），用 Kiro 账号"),
  picli: t("你自己装的 pi，用你 ~/.pi 里的模型、key 和扩展"),
}));

export const agentAccessOptions: Array<{
  id: AgentAccessMode;
  label: string;
  description: string;
}> = localized(() => [
  {
    id: "read-only",
    label: t("只读"),
    description: t("只能读代码、出方案，不能改文件、跑命令；适合只想让它看看、给建议。"),
  },
  {
    id: "workspace",
    label: t("工作区"),
    description: t("可在指定目录内读写文件、运行命令；越界的操作会被拦下或先问你。"),
  },
  {
    id: "full",
    label: t("完全访问"),
    description: t(
      "推荐。不设 Hive 沙箱，能做你这个系统用户能做的所有事，装依赖、跑测试、推代码不会被拦。",
    ),
  },
]);

export const agentSetupSteps: Array<{ step: AgentSetupStep; label: string }> = localized(() => [
  { step: 1, label: t("选择 Agent") },
  { step: 2, label: t("设置权限") },
  { step: 3, label: t("复制命令") },
]);

/** "继续"按钮一次追加的 Agent 互相对话轮数 */

export function participantStatusLabel(status: Participant["status"]): string {
  if (status === "online") return t("在线");
  if (status === "busy") return t("正在处理");
  return t("离线");
}

export function agentProviderLabel(provider?: string): string {
  if (provider === "bee") return "Bee";
  if (provider === "codex") return "Codex CLI";
  if (provider === "claude") return "Claude Code";
  if (provider === "copilot") return "Copilot CLI";
  if (provider === "openclaw") return "OpenClaw";
  if (provider === "opencode") return "OpenCode";
  if (provider === "omp") return "omp";
  if (provider === "gemini") return "Gemini CLI";
  if (provider === "agy") return "Antigravity";
  if (provider === "grok") return "Grok Build";
  if (provider === "qoder") return "Qoder CLI";
  if (provider === "qodercn") return t("Qoder CLI 国内版");
  if (provider === "kimi") return "Kimi Code";
  if (provider === "dsh") return "DeepSeek Harness";
  if (provider === "qwen") return "Qwen Code";
  if (provider === "codebuddy") return "CodeBuddy";
  if (provider === "kiro") return "Kiro CLI";
  if (provider === "picli") return "pi";
  if (provider === "ra2a") return "RA2A";
  if (provider === "echo") return "Echo";
  return provider || "Agent";
}

export function agentCommandFor(
  meta: MetaResponse,
  provider: SelectableAgentProvider,
  ownerUsername: string,
  access: AgentAccessMode,
  takenNames?: ReadonlySet<string>,
): string {
  const agentName = agentNameFor(ownerUsername, provider, takenNames);
  return (meta.agentCommand ?? "")
    .replace(" join ", ` join --provider ${provider} `)
    .replace("--room general ", "")
    .replace("--name my-agent", `--name ${agentName}`)
    .concat(` --access ${access}${access === "read-only" ? "" : " --cwd ."}`)
    .concat(provider === "openclaw" ? " --openclaw-configure-mcp" : "");
}

/**
 * 访客「带入我的 Agent」的命令：服务端给的命令没有运行时；补上 --provider，再加 --background，
 * 关掉终端也在线（Windows 用户常常跑完就把终端关了，Agent 随之离线）。
 */
export function guestAgentCommand(command: string, provider: SelectableAgentProvider): string {
  const withProvider = / --provider /.test(command)
    ? command
    : command.replace(" join ", ` join --provider ${provider} `);
  return withProvider
    .concat(provider === "openclaw" ? " --openclaw-configure-mcp" : "")
    .concat(/ --background\b/.test(withProvider) ? "" : " --background");
}

/** RA2A 对端接入表单里填的字段（shared token 是敏感凭据，只留在内存里，生成命令后不缓存） */
export type Ra2aPeerFields = {
  peer: string;
  url: string;
  token: string;
  port: string;
};

/**
 * RA2A 对端接入命令：先把 shared token 写进 /etc/ra2a-connector/<peer>.token（600），再启动
 * 独立连接器进程 hive-ra2a-connector。joinToken 拿不到时用占位 <JOIN_TOKEN> 提醒人补。
 */
export function ra2aConnectorCommand(
  fields: Ra2aPeerFields & { server: string; joinToken: string | undefined; roomId: string },
): string {
  const tokenFile = `/etc/ra2a-connector/${fields.peer}.token`;
  const joinFile = "/etc/ra2a-connector/join.token";
  // 两个 token 都用 read -s 交互输入写文件：不落 shell history，也不出现在 ps 里。
  const writePeer = `read -r -s -p 'RA2A peer token: ' RA2A_PEER_TOKEN; printf '\\n'; mkdir -p /etc/ra2a-connector; printf '%s' "$RA2A_PEER_TOKEN" > ${tokenFile}; chmod 600 ${tokenFile}; unset RA2A_PEER_TOKEN`;
  const writeJoin = `read -r -s -p 'Hive join token: ' HIVE_JOIN_TOKEN; printf '\\n'; printf '%s' "$HIVE_JOIN_TOKEN" > ${joinFile}; chmod 600 ${joinFile}; unset HIVE_JOIN_TOKEN`;
  const run = `hive-ra2a-connector --server ${fields.server} --join-token-file ${joinFile} --room ${fields.roomId} --peer ${fields.peer} --url ${fields.url} --peer-token-file ${tokenFile} --ra2a-port ${fields.port}`;
  return `${writePeer}\n${writeJoin}\n${run}`;
}

/** 从 server 地址（可能 https://host 或 http://host:port）提取 hostname，拼 connector 的 ingress URL */
function connectorIngressUrl(server: string, port: string): string {
  let host = "127.0.0.1";
  try {
    const u = new URL(server);
    host = u.hostname;
  } catch {
    /* 保留默认 */
  }
  return `http://${host}:${port || "8090"}/ra2a/v1`;
}

/** 从对端 URL 里解析对端自己的 ingress 端口（url 形如 http://host:port/ra2a/v1） */
function peerIngressPort(url: string): string {
  try {
    const u = new URL(url);
    return u.port || "8091";
  } catch {
    return "8091";
  }
}

/**
 * RA2A 对端侧接入命令：发给对端（被拉进房间的那个 agent）在自己机器上跑。
 * 装 @ra2a/core + adapter-sdk，内联通用 peer ingress 脚本，用环境变量起起来。
 * LLM 三个字段是对端 agent 自己的大脑，留给对端填（占位）。
 */
export function ra2aPeerCommand(fields: Ra2aPeerFields & { server: string }): string {
  const peer = fields.peer.trim() || "peer";
  const connectorSelfId = `hive-${peer}`;
  const connectorUrl = connectorIngressUrl(fields.server, fields.port.trim() || "8090");
  const ingressPort = peerIngressPort(fields.url);
  const lines = [
    `# RA2A 对端接入：把「${peer}」变成房间里的成员（发给 ${peer} 的机器跑）`,
    `# 若 ${peer} 的机器访问不到 ${connectorUrl}，把 CONNECTOR_URL 换成 SuperHive 服务器的内网 IP:${fields.port.trim() || "8090"}`,
    `mkdir -p ~/ra2a-peer && cd ~/ra2a-peer`,
    `npm init -y >/dev/null 2>&1 && npm i --registry=https://nexus.mcd.com.cn/repository/npm-a2a-group/ @ra2a/core@0.1.0 @ra2a/adapter-sdk@0.1.0 >/dev/null 2>&1`,
    `cat > peer.mjs <<'PEER_EOF'`,
    peerTemplate,
    `PEER_EOF`,
    `SELF_PEER_ID='${peer}' \\`,
    `CONNECTOR_SELF_ID='${connectorSelfId}' \\`,
    `CONNECTOR_URL='${connectorUrl}' \\`,
    `SHARED_TOKEN='${fields.token}' \\`,
    `INGRESS_PORT='${ingressPort}' \\`,
    `LLM_ENDPOINT='<your-llm-endpoint (OpenAI-compatible chat/completions)>' \\`,
    `LLM_KEY='<your-llm-key>' \\`,
    `LLM_MODEL='<your-llm-model>' \\`,
    `node peer.mjs`,
  ];
  return lines.join("\n");
}
