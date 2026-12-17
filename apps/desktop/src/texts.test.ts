import { describe, expect, it } from "vitest";
import { retryTimeText, text } from "./texts.js";

describe("retryTimeText", () => {
  const now = new Date(2026, 11, 4, 16, 30).getTime();

  it("进到下一分钟；今天只写几点，不是今天带上日期", () => {
    expect(retryTimeText(new Date(2026, 11, 4, 17, 6, 12).getTime(), "zh", now)).toBe("17:07");
    expect(retryTimeText(new Date(2026, 11, 4, 17, 6, 0).getTime(), "en", now)).toBe("5:06 PM");
    expect(retryTimeText(new Date(2026, 11, 5, 0, 20, 30).getTime(), "zh", now)).toBe(
      "12月5日 00:21",
    );
  });

  it("系统对话框里被限流的说明带上时间", () => {
    expect(text("zh", "updateRateLimitedDetail", { time: "17:07" })).toBe(
      "更新服务器暂时繁忙，17:07 以后再查，或者到下载页查看。",
    );
  });
});
