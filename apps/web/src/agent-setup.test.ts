import { describe, expect, it } from "vitest";
import { guestAgentCommand, ra2aConnectorCommand, ra2aPeerCommand } from "./agent-setup";

const base =
  "npx --yes superhive@latest join --server http://10.0.0.2:8787 --room kx001 --name caibao-claude --token abc";

describe("guestAgentCommand", () => {
  it("adds the runtime and --background so closing the terminal keeps it online", () => {
    expect(guestAgentCommand(base, "claude")).toBe(
      "npx --yes superhive@latest join --provider claude --server http://10.0.0.2:8787 --room kx001 --name caibao-claude --token abc --background",
    );
  });

  it("keeps an explicit runtime and doesn't add --background twice", () => {
    const command = `${base} --provider agy --background`;
    expect(guestAgentCommand(command, "claude")).toBe(command);
  });

  it("configures OpenClaw's MCP", () => {
    expect(guestAgentCommand(base, "openclaw")).toContain("--openclaw-configure-mcp --background");
  });
});

describe("ra2aConnectorCommand", () => {
  it("prompts for tokens with read -s and never puts them in the command line", () => {
    const cmd = ra2aConnectorCommand({
      server: "http://127.0.0.1:8787",
      joinToken: "abc123",
      roomId: "kx001",
      peer: "chloe",
      url: "http://10.0.0.9:8090/ra2a/v1",
      token: "s3cret",
      port: "8090",
    });
    expect(cmd).toContain("read -r -s -p 'RA2A peer token: '");
    expect(cmd).toContain("read -r -s -p 'Hive join token: '");
    expect(cmd).toContain("--join-token-file /etc/ra2a-connector/join.token");
    expect(cmd).toContain("--peer-token-file /etc/ra2a-connector/chloe.token");
    expect(cmd).not.toContain("s3cret");
    expect(cmd).not.toContain("abc123");
  });

  it("always uses a join-token file, even when no join token is available", () => {
    expect(
      ra2aConnectorCommand({
        server: "http://127.0.0.1:8787",
        joinToken: undefined,
        roomId: "kx001",
        peer: "odin",
        url: "http://10.0.0.9:8090/ra2a/v1",
        token: "t",
        port: "8090",
      }),
    ).toContain("--join-token-file /etc/ra2a-connector/join.token");
  });
});

describe("ra2aPeerCommand", () => {
  it("内联通用 peer 脚本 + 装依赖 + 用环境变量启动", () => {
    const cmd = ra2aPeerCommand({
      peer: "odin",
      url: "http://10.0.0.9:8091/ra2a/v1",
      token: "s3cret",
      port: "8090",
      server: "https://rooter.park.mcd.ai",
    });
    expect(cmd).toContain(
      "npm i --registry=https://nexus.mcd.com.cn/repository/npm-a2a-group/ @ra2a/core@0.1.0 @ra2a/adapter-sdk@0.1.0",
    );
    expect(cmd).toContain("cat > peer.mjs <<'PEER_EOF'");
    expect(cmd).toContain("SELF_PEER_ID='odin'");
    expect(cmd).toContain("CONNECTOR_SELF_ID='hive-odin'");
    expect(cmd).toContain("CONNECTOR_URL='http://rooter.park.mcd.ai:8090/ra2a/v1'");
    expect(cmd).toContain("SHARED_TOKEN='s3cret'");
    expect(cmd).toContain("INGRESS_PORT='8091'");
    expect(cmd).toContain("LLM_ENDPOINT='<your-llm-endpoint");
    expect(cmd).toContain("node peer.mjs");
  });
});
