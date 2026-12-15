import { describe, expect, it } from "vitest";
import {
  ra2aFailureCode,
  ra2aFailureKind,
  ra2aFailureTitle,
  shortAlias,
  type Ra2aMeta,
} from "./ra2a-message";

const ra2a = (overrides: Partial<Ra2aMeta> = {}): Ra2aMeta => ({
  peer: "chloe",
  direction: "out",
  ...overrides,
});

describe("ra2a 消息渲染逻辑", () => {
  it("shortAlias 取去掉 a- 前缀后的前 4 位", () => {
    expect(shortAlias("a-7e244b28a5a5")).toBe("ra-7e24");
  });

  it("ra2aFailureKind：401/404 → unsafe，410/超时 → uncertain，409/网络 → transient", () => {
    expect(ra2aFailureKind(ra2a({ errorCode: "401" }))).toBe("unsafe");
    expect(ra2aFailureKind(ra2a({ errorCode: "404" }))).toBe("unsafe");
    expect(ra2aFailureKind(ra2a({ errorCode: "410" }))).toBe("uncertain");
    expect(ra2aFailureKind(ra2a({ state: "timed_out" }))).toBe("uncertain");
    expect(ra2aFailureKind(ra2a({ errorCode: "409" }))).toBe("transient");
    expect(ra2aFailureKind(ra2a({ state: "failed" }))).toBe("transient");
  });

  it("ra2aFailureCode：超时用 410，网络超时用 timeout，鉴权用 401", () => {
    expect(ra2aFailureCode(ra2a({ state: "timed_out" }))).toBe("410");
    expect(ra2aFailureCode(ra2a({ state: "failed" }))).toBe("timeout");
    expect(ra2aFailureCode(ra2a({ errorCode: "401" }))).toBe("401");
  });

  it("ra2aFailureTitle：三类文案与 ui-spec 第 6 节一致", () => {
    expect(ra2aFailureTitle(ra2a({ errorCode: "401" }))).toBe("chloe 拒绝了连接（鉴权失败）");
    expect(ra2aFailureTitle(ra2a({ errorCode: "410" }))).toBe("chloe 已经接过任务，但没有给出结果");
    expect(ra2aFailureTitle(ra2a({ state: "failed" }))).toBe("没能把任务交给 chloe（网络中断）");
  });
});
