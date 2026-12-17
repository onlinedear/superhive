import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CHECK_INTERVAL_MS,
  LATEST_RELEASE_API,
  RELEASES_PAGE,
  UPDATE_ORIGIN,
  compareVersions,
  isAllowedReleaseUrl,
  loadUpdateCache,
  parseRateLimit,
  parseRelease,
  pickInstallPackage,
  pickAsset,
  saveUpdateCache,
  summarizeNotes,
  UPDATE_CACHE_VERSION,
  UpdateChecker,
  type UpdateCache,
  type UpdateFetch,
} from "./update-check.js";

const BASE = "https://rooter.park.mcd.ai/download";
const SHA = "a".repeat(64);
const SHA_B = "b".repeat(64);

/** /api/latest 的返回（latest.json）；url 用相对路径，和线上一样 */
function release(version: string, extra: Record<string, unknown> = {}) {
  return {
    version,
    publishedAt: "2026-11-30T12:00:00Z",
    notes: ["新功能 A / Feature A", "修复 B / Fix B"],
    pageUrl: "/download/",
    mac: {
      url: `/download/SuperHive-${version}-arm64.dmg`,
      size: 100,
      sha256: SHA,
    },
    win: {
      url: `/download/SuperHive-${version}-win-x64-Setup.exe`,
      size: 200,
      sha256: SHA_B,
    },
    ...extra,
  };
}

function response(status: number, body?: unknown, etag?: string) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (name: string) => (name.toLowerCase() === "etag" ? (etag ?? null) : null) },
    json: async () => body,
  };
}

function setup(options: {
  current?: string;
  platform?: string;
  arch?: string;
  cache?: UpdateCache;
  replies?: Array<ReturnType<typeof response> | Error>;
}) {
  let now = 1_000_000;
  let cache: UpdateCache = options.cache ?? {};
  const saves: UpdateCache[] = [];
  const replies = [...(options.replies ?? [])];
  const fetch = vi.fn<UpdateFetch>(async () => {
    const next = replies.shift();
    if (!next) throw new Error("no reply");
    if (next instanceof Error) throw next;
    return next;
  });
  const checker = new UpdateChecker({
    currentVersion: options.current ?? "0.4.7",
    platform: options.platform ?? "darwin",
    arch: options.arch ?? "arm64",
    fetch,
    load: () => cache,
    save: (next) => {
      cache = next;
      saves.push(next);
    },
    now: () => now,
  });
  return {
    checker,
    fetch,
    saves,
    advance: (ms: number) => {
      now += ms;
    },
    cache: () => cache,
  };
}

describe("更新源地址", () => {
  it("集中在 update-check.ts 顶部，指向内网 /api/latest 和 /download/", () => {
    expect(UPDATE_ORIGIN).toBe("https://rooter.park.mcd.ai");
    expect(LATEST_RELEASE_API).toBe("https://rooter.park.mcd.ai/api/latest");
    expect(RELEASES_PAGE).toBe("https://rooter.park.mcd.ai/download/");
  });
});

describe("compareVersions", () => {
  it("按数字逐段比较，前缀 v 不影响", () => {
    expect(compareVersions("0.4.8", "0.4.7")).toBe(1);
    expect(compareVersions("v0.4.10", "0.4.9")).toBe(1);
    expect(compareVersions("0.10.0", "0.9.9")).toBe(1);
    expect(compareVersions("1.0.0", "v1.0.0")).toBe(0);
    expect(compareVersions("0.4.7", "0.5.0")).toBe(-1);
  });

  it("预发布版比正式版旧，预发布标识按 semver 比", () => {
    expect(compareVersions("1.0.0-beta", "1.0.0")).toBe(-1);
    expect(compareVersions("1.0.0", "1.0.0-rc.1")).toBe(1);
    expect(compareVersions("1.0.0-beta.2", "1.0.0-beta.10")).toBe(-1);
    expect(compareVersions("1.0.0-alpha", "1.0.0-alpha.1")).toBe(-1);
    expect(compareVersions("1.0.0-1", "1.0.0-alpha")).toBe(-1);
  });

  it("不是版本号时当作一样（不提示）", () => {
    expect(compareVersions("latest", "0.4.7")).toBe(0);
    expect(compareVersions("0.4", "0.4.7")).toBe(0);
  });
});

describe("isAllowedReleaseUrl", () => {
  it("只放行 https://rooter.park.mcd.ai/download/ 下的地址", () => {
    expect(isAllowedReleaseUrl(`${BASE}/`)).toBe(true);
    expect(isAllowedReleaseUrl(`${BASE}/SuperHive-0.4.8-arm64.dmg`)).toBe(true);
    expect(isAllowedReleaseUrl(`${BASE}/v0.4.8/RELEASES`)).toBe(true);
  });

  it.each([
    "http://rooter.park.mcd.ai/download/SuperHive-1.0.0-arm64.dmg",
    "https://rooter.park.mcd.ai.evil.com/download/x.dmg",
    "https://evil.com/download/x.dmg",
    "https://rooter.park.mcd.ai/docs/",
    "https://rooter.park.mcd.ai/download",
    "https://rooter.park.mcd.ai/api/latest",
    "https://rooter.park.mcd.ai/download/../etc/passwd",
    "https://rooter.park.mcd.ai/download%2F..%2Fapi",
    "https://rooter.park.mcd.ai/download/a%2F..%2Fb",
    "https://rooter.park.mcd.ai/download/a%5c..%5cb",
    "https://user:pass@rooter.park.mcd.ai/download/x.dmg",
    "https://rooter.park.mcd.ai:8443/download/x.dmg",
    "https://github.com/wangrongding/SuperHive/releases/tag/v1.0.0",
    "/download/x.dmg",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "",
    42,
    undefined,
  ])("拒绝 %s", (url) => {
    expect(isAllowedReleaseUrl(url)).toBe(false);
  });
});

describe("pickAsset", () => {
  const assets = parseRelease(release("0.4.8"))!.assets;

  it("mac arm64 选 dmg，Windows x64 选 Setup.exe", () => {
    expect(pickAsset(assets, "darwin", "arm64")?.name).toBe("SuperHive-0.4.8-arm64.dmg");
    expect(pickAsset(assets, "win32", "x64")?.name).toBe("SuperHive-0.4.8-win-x64-Setup.exe");
  });

  it("没有对应安装包的平台不选", () => {
    expect(pickAsset(assets, "darwin", "x64")).toBeUndefined();
    expect(pickAsset(assets, "win32", "arm64")).toBeUndefined();
    expect(pickAsset(assets, "linux", "x64")).toBeUndefined();
  });

  it("缺本平台的包时不选", () => {
    const onlyMac = assets.filter((asset) => asset.name.endsWith(".dmg"));
    expect(pickAsset(onlyMac, "win32", "x64")).toBeUndefined();
  });

  it("地址不在下载站的包不选", () => {
    expect(
      pickAsset(
        [{ name: "SuperHive-0.4.8-arm64.dmg", url: "https://evil.com/x.dmg", size: 1 }],
        "darwin",
        "arm64",
      ),
    ).toBeUndefined();
  });
});

describe("parseRelease", () => {
  it("取版本号、发布页、说明和安装包；相对地址补成内网绝对地址", () => {
    const parsed = parseRelease(release("0.4.8"))!;
    expect(parsed.version).toBe("0.4.8");
    expect(parsed.pageUrl).toBe(`${BASE}/`);
    expect(parsed.publishedAt).toBe("2026-11-30T12:00:00Z");
    expect(parsed.notes).toEqual(["新功能 A / Feature A", "修复 B / Fix B"]);
    expect(parsed.assets).toEqual([
      {
        name: "SuperHive-0.4.8-arm64.dmg",
        url: `${BASE}/SuperHive-0.4.8-arm64.dmg`,
        size: 100,
        sha256: SHA,
      },
      {
        name: "SuperHive-0.4.8-win-x64-Setup.exe",
        url: `${BASE}/SuperHive-0.4.8-win-x64-Setup.exe`,
        size: 200,
        sha256: SHA_B,
      },
    ]);
  });

  it("没写 pageUrl 时发布页是下载站首页；notes 是 Markdown 字符串时取列表项", () => {
    const parsed = parseRelease({
      ...release("0.4.8"),
      pageUrl: undefined,
      notes: "## 本版改动\n\n- 一 / One\n- 二 / Two",
    })!;
    expect(parsed.pageUrl).toBe(RELEASES_PAGE);
    expect(parsed.notes).toEqual(["一 / One", "二 / Two"]);
  });

  it("带预发布标识、版本号不对、发布页不在下载站的不要", () => {
    expect(parseRelease(release("0.4.8-beta.1"))).toBeUndefined();
    expect(parseRelease(release("nightly"))).toBeUndefined();
    expect(parseRelease(release("0.4.8", { pageUrl: "https://evil.com/x" }))).toBeUndefined();
    expect(parseRelease(release("0.4.8", { pageUrl: "/docs/" }))).toBeUndefined();
    expect(parseRelease(null)).toBeUndefined();
    expect(parseRelease([])).toBeUndefined();
    expect(parseRelease("<html>")).toBeUndefined();
  });

  it("丢掉地址不在下载站、协议相对、文件名带奇怪字符的安装包", () => {
    const parsed = parseRelease(
      release("0.4.8", {
        mac: { url: "https://evil.com/download/SuperHive-0.4.8-arm64.dmg", size: 1, sha256: SHA },
        win: { url: "//evil.com/download/SuperHive-0.4.8-win-x64-Setup.exe", size: 1, sha256: SHA },
      }),
    )!;
    expect(parsed.assets).toEqual([]);
  });

  it("占位的 latest.json（size 0、sha256 空）：解析成功但没有安装包，不抛错", () => {
    const placeholder = {
      version: "0.9.7",
      publishedAt: null,
      notes: [],
      pageUrl: "/download/",
      mac: {
        url: "/download/SuperHive-0.9.7-arm64.dmg",
        size: 0,
        sha256: "",
        zipUrl: "/download/SuperHive-darwin-arm64-0.9.7.zip",
        zipSize: 0,
        zipSha256: "",
      },
      win: {
        url: "/download/SuperHive-0.9.7-win-x64-Setup.exe",
        size: 0,
        sha256: "",
        releasesUrl: "/download/RELEASES",
        nupkgUrl: "/download/SuperHive-0.9.7-full.nupkg",
        nupkgSize: 0,
        nupkgSha256: "",
      },
    };
    const parsed = parseRelease(placeholder)!;
    expect(parsed.version).toBe("0.9.7");
    expect(pickAsset(parsed.assets, "darwin", "arm64")).toBeUndefined();
    expect(pickAsset(parsed.assets, "win32", "x64")).toBeUndefined();
    expect(pickInstallPackage(parsed, "darwin", "arm64")).toBeUndefined();
    expect(pickInstallPackage(parsed, "win32", "x64")).toBeUndefined();
    // 只缺 sha256 或只缺大小也一样
    expect(
      parseRelease(
        release("0.4.8", { mac: { url: "/download/SuperHive-0.4.8-arm64.dmg", size: 100 } }),
      )!.assets,
    ).toHaveLength(1);
    expect(
      parseRelease(
        release("0.4.8", {
          mac: { url: "/download/SuperHive-0.4.8-arm64.dmg", size: 0, sha256: SHA },
          win: { url: "/download/SuperHive-0.4.8-win-x64-Setup.exe", size: 1, sha256: "zz" },
        }),
      )!.assets,
    ).toEqual([]);
  });

  it("老的 GitHub API 格式不认", () => {
    expect(
      parseRelease({
        tag_name: "v0.4.8",
        html_url: "https://github.com/wangrongding/SuperHive/releases/tag/v0.4.8",
        assets: [],
      }),
    ).toBeUndefined();
  });
});

describe("summarizeNotes", () => {
  it("没有「本版改动」一节时取正文里的列表项，去掉链接和 HTML，最多 8 条", () => {
    const body = Array.from({ length: 12 }, (_, i) => `* [第 ${i} 条](https://x) <b>粗</b>`).join(
      "\n",
    );
    const notes = summarizeNotes(body);
    expect(notes).toHaveLength(8);
    expect(notes[0]).toBe("第 0 条 粗");
  });

  it("太长的一条截断", () => {
    const [note] = summarizeNotes(`- ${"长".repeat(500)}`);
    expect(Array.from(note!).length).toBe(160);
    expect(note!.endsWith("…")).toBe(true);
  });

  it("不是字符串时为空", () => {
    expect(summarizeNotes(undefined)).toEqual([]);
  });
});

describe("UpdateChecker", () => {
  it("查到更新的正式版并且有本平台安装包时提示，不给网页任何链接", async () => {
    const { checker, fetch } = setup({ replies: [response(200, release("0.4.8"), '"e1"')] });
    const info = await checker.check();
    expect(fetch).toHaveBeenCalledWith(
      "https://rooter.park.mcd.ai/api/latest",
      expect.objectContaining({
        headers: expect.objectContaining({ Accept: "application/json" }),
      }),
    );
    expect(info).toEqual({
      version: "0.4.8",
      currentVersion: "0.4.7",
      publishedAt: "2026-11-30T12:00:00Z",
      notes: ["新功能 A / Feature A", "修复 B / Fix B"],
      assetName: "SuperHive-0.4.8-arm64.dmg",
      assetSize: 100,
    });
    expect(JSON.stringify(info)).not.toContain("https://");
  });

  it("和当前一样或更旧的版本不提示", async () => {
    const same = setup({ replies: [response(200, release("0.4.7"))] });
    expect(await same.checker.check()).toBeNull();
    const older = setup({ current: "0.5.0", replies: [response(200, release("0.4.8"))] });
    expect(await older.checker.check()).toBeNull();
  });

  it("本平台没有安装包时不提示", async () => {
    const { checker } = setup({
      platform: "linux",
      arch: "x64",
      replies: [response(200, release("0.4.8"))],
    });
    expect(await checker.check()).toBeNull();
  });

  it("占位 latest.json（安装包还没构建）：暂无可用更新，查成功、不报错", async () => {
    for (const platform of [
      ["darwin", "arm64"],
      ["win32", "x64"],
    ] as const) {
      const placeholder = release("9.9.9", {
        mac: { url: "/download/SuperHive-9.9.9-arm64.dmg", size: 0, sha256: "" },
        win: { url: "/download/SuperHive-9.9.9-win-x64-Setup.exe", size: 0, sha256: "" },
      });
      const env = setup({
        platform: platform[0],
        arch: platform[1],
        replies: [response(200, placeholder)],
      });
      expect(await env.checker.checkNow()).toBeNull();
      expect(env.checker.lastCheckFailed).toBe(false);
      expect(env.checker.installPackage()).toBeUndefined();
      expect(env.checker.urlFor("download")).toBeUndefined();
    }
  });

  it("6 小时内再查直接用缓存，不发请求；过了 6 小时带 ETag 再查，304 时沿用缓存", async () => {
    const env = setup({ replies: [response(200, release("0.4.8"), '"e1"'), response(304)] });
    await env.checker.check();
    env.advance(CHECK_INTERVAL_MS - 1);
    expect((await env.checker.check())?.version).toBe("0.4.8");
    expect(env.fetch).toHaveBeenCalledTimes(1);
    expect(env.checker.msUntilNextCheck()).toBe(1);

    env.advance(1);
    expect((await env.checker.check())?.version).toBe("0.4.8");
    expect(env.fetch).toHaveBeenCalledTimes(2);
    expect(env.fetch.mock.calls[1]![1].headers["If-None-Match"]).toBe('"e1"');
    expect(env.cache().checkedAt).toBe(1_000_000 + CHECK_INTERVAL_MS);
  });

  it("启动时读到新鲜的缓存就不请求", async () => {
    const cache: UpdateCache = {
      checkedAt: 1_000_000 - 1000,
      release: parseRelease(release("0.4.9"))!,
    };
    const { checker, fetch } = setup({ cache });
    expect((await checker.check())?.version).toBe("0.4.9");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("系统时间往回拨时当作过期", async () => {
    const { checker } = setup({ cache: { checkedAt: 2_000_000 } });
    expect(checker.isStale()).toBe(true);
  });

  it("断网、服务出错、返回不对都安静跳过，保留上次的结果，不更新检查时间", async () => {
    const cache: UpdateCache = {
      checkedAt: 1_000_000 - CHECK_INTERVAL_MS,
      release: parseRelease(release("0.4.8"))!,
    };
    const env = setup({
      cache,
      replies: [new Error("offline"), response(502, "bad gateway"), response(200, "<html>")],
    });
    expect((await env.checker.check())?.version).toBe("0.4.8");
    expect(env.checker.lastCheckFailed).toBe(true);
    expect((await env.checker.check())?.version).toBe("0.4.8");
    expect(env.checker.lastFailure).toEqual({ reason: "error" });
    expect(env.saves).toHaveLength(0);
    // 200 但内容不对：查成功了，只是没有可提示的版本
    expect(await env.checker.check()).toBeNull();
    expect(env.checker.lastCheckFailed).toBe(false);
  });

  it("同时多次检查只发一个请求", async () => {
    const { checker, fetch } = setup({ replies: [response(200, release("0.4.8"))] });
    const [a, b] = await Promise.all([checker.check(), checker.check(true)]);
    expect(a?.version).toBe("0.4.8");
    expect(b?.version).toBe("0.4.8");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("忽略这个版本后不再提示，出了更新的版本照常提示", async () => {
    const env = setup({
      replies: [response(200, release("0.4.8")), response(200, release("0.4.9"))],
    });
    await env.checker.check();
    expect(env.checker.dismiss("0.4.9")).toBe(false);
    expect(env.checker.dismiss("0.4.8")).toBe(true);
    expect(env.checker.current()).toBeNull();
    expect(env.cache().dismissed).toEqual(["0.4.8"]);
    expect(await env.checker.check(true)).toMatchObject({ version: "0.4.9" });
  });

  it("手动检查马上联网，之前忽略过的版本重新提示；查不到时 lastCheckFailed", async () => {
    const env = setup({
      replies: [response(200, release("0.4.8")), response(304, {}), new Error("offline")],
    });
    await env.checker.check();
    env.checker.dismiss("0.4.8");
    expect(env.checker.current()).toBeNull();
    expect(await env.checker.checkNow()).toMatchObject({ version: "0.4.8" });
    expect(env.fetch).toHaveBeenCalledTimes(2);
    expect(env.cache().dismissed).toEqual([]);
    expect(env.checker.lastCheckFailed).toBe(false);
    expect(await env.checker.checkNow()).toMatchObject({ version: "0.4.8" });
    expect(env.checker.lastCheckFailed).toBe(true);
  });

  it("要打开的地址只从检查结果里取：下载给本平台安装包，发布页给下载站；别的一律不给", async () => {
    const env = setup({
      platform: "win32",
      arch: "x64",
      replies: [response(200, release("0.4.8"))],
    });
    expect(env.checker.urlFor("download")).toBeUndefined();
    await env.checker.check();
    expect(env.checker.urlFor("download")).toBe(`${BASE}/SuperHive-0.4.8-win-x64-Setup.exe`);
    expect(env.checker.urlFor("release")).toBe(`${BASE}/`);
    expect(env.checker.urlFor("https://evil.com")).toBeUndefined();
    expect(env.checker.urlFor(undefined)).toBeUndefined();
    env.checker.dismiss("0.4.8");
    expect(env.checker.urlFor("download")).toBeUndefined();
  });
});

describe("loadUpdateCache / saveUpdateCache", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("存了能读回来", () => {
    dir = mkdtempSync(path.join(tmpdir(), "update-cache-"));
    const file = path.join(dir, "update-check.json");
    const cache: UpdateCache = {
      checkedAt: 123,
      etag: '"e"',
      release: parseRelease(release("0.4.8"))!,
      dismissed: ["0.4.6"],
    };
    saveUpdateCache(file, cache);
    expect(loadUpdateCache(file)).toEqual(cache);
  });

  it("文件被改过：不在下载站的地址、不是版本号的条目都丢掉", () => {
    dir = mkdtempSync(path.join(tmpdir(), "update-cache-"));
    const file = path.join(dir, "update-check.json");
    const parsed = parseRelease(release("0.4.8"))!;
    writeFileSync(
      file,
      JSON.stringify({
        version: UPDATE_CACHE_VERSION,
        checkedAt: "soon",
        release: {
          ...parsed,
          assets: [
            ...parsed.assets,
            { name: "SuperHive-9-arm64.dmg", url: "https://evil.com/x", size: 1 },
          ],
        },
        dismissed: ["0.4.6", "bad", 3],
      }),
    );
    const cache = loadUpdateCache(file);
    expect(cache.checkedAt).toBeUndefined();
    expect(cache.release?.assets).toHaveLength(2);
    expect(cache.dismissed).toEqual(["0.4.6"]);

    writeFileSync(
      file,
      JSON.stringify({
        version: UPDATE_CACHE_VERSION,
        release: { ...parsed, pageUrl: "https://evil.com" },
      }),
    );
    expect(loadUpdateCache(file).release).toBeUndefined();
  });

  it("文件不存在或坏了时是空缓存", () => {
    dir = mkdtempSync(path.join(tmpdir(), "update-cache-"));
    const file = path.join(dir, "update-check.json");
    expect(loadUpdateCache(file)).toEqual({});
    writeFileSync(file, "{oops");
    expect(loadUpdateCache(file)).toEqual({});
    expect(readFileSync(file, "utf8")).toBe("{oops");
  });
});

describe("应用内更新包", () => {
  const zip = (version = "0.4.8", extra: Record<string, unknown> = {}) => ({
    url: `/download/SuperHive-${version}-arm64.dmg`,
    size: 100,
    sha256: SHA,
    zipUrl: `/download/SuperHive-darwin-arm64-${version}.zip`,
    zipSize: 300,
    zipSha256: SHA,
    ...extra,
  });
  const squirrel = (extra: Record<string, unknown> = {}) => ({
    url: "/download/SuperHive-0.4.8-win-x64-Setup.exe",
    size: 200,
    sha256: SHA_B,
    releasesUrl: "/download/win/RELEASES",
    nupkgUrl: "/download/win/SuperHive-0.4.8-full.nupkg",
    nupkgSize: 300,
    ...extra,
  });

  it("Mac 要 zipUrl 指向的 darwin-arm64 zip，并且必须带 sha256 和大小", () => {
    const parsed = parseRelease(release("0.4.8", { mac: zip() }))!;
    expect(pickInstallPackage(parsed, "darwin", "arm64")).toEqual({
      kind: "mac-zip",
      version: "0.4.8",
      url: `${BASE}/SuperHive-darwin-arm64-0.4.8.zip`,
      size: 300,
      sha256: SHA,
    });
    for (const extra of [{ zipSha256: "" }, { zipSize: 0 }, { zipUrl: "https://evil.com/x.zip" }])
      expect(
        pickInstallPackage(
          parseRelease(release("0.4.8", { mac: zip("0.4.8", extra) }))!,
          "darwin",
          "arm64",
        ),
      ).toBeUndefined();
    expect(pickInstallPackage(parsed, "darwin", "x64")).toBeUndefined();
    expect(pickInstallPackage(parsed, "linux", "x64")).toBeUndefined();
  });

  it("Windows 要同一个下载目录下的 RELEASES 和 full.nupkg，feed 是那个目录", () => {
    const parsed = parseRelease(release("0.4.8", { win: squirrel() }))!;
    expect(pickInstallPackage(parsed, "win32", "x64")).toEqual({
      kind: "squirrel",
      version: "0.4.8",
      feedUrl: `${BASE}/win`,
      releasesUrl: `${BASE}/win/RELEASES`,
      nupkgUrl: `${BASE}/win/SuperHive-0.4.8-full.nupkg`,
      nupkgName: "SuperHive-0.4.8-full.nupkg",
      size: 300,
    });
    // RELEASES 直接放在 /download/ 下也行
    expect(
      pickInstallPackage(
        parseRelease(
          release("0.4.8", {
            win: squirrel({
              releasesUrl: "/download/RELEASES",
              nupkgUrl: "/download/SuperHive-0.4.8-full.nupkg",
            }),
          }),
        )!,
        "win32",
        "x64",
      ),
    ).toMatchObject({ feedUrl: BASE });
    // 给了 nupkg 的 sha256 时一起带上
    expect(
      pickInstallPackage(
        parseRelease(release("0.4.8", { win: squirrel({ nupkgSha256: SHA }) }))!,
        "win32",
        "x64",
      ),
    ).toMatchObject({ kind: "squirrel", sha256: SHA });
    for (const extra of [
      { nupkgUrl: undefined },
      { releasesUrl: undefined },
      { nupkgSize: 0 },
      { nupkgUrl: "/download/other/SuperHive-0.4.8-full.nupkg" },
      { releasesUrl: "https://evil.com/download/win/RELEASES" },
    ])
      expect(
        pickInstallPackage(
          parseRelease(release("0.4.8", { win: squirrel(extra) }))!,
          "win32",
          "x64",
        ),
      ).toBeUndefined();
    expect(pickInstallPackage(parsed, "win32", "arm64")).toBeUndefined();
  });

  it("检查器只在有要提示的新版时给更新包", async () => {
    const body = release("0.4.8", { mac: zip() });
    const make = (current: string) =>
      new UpdateChecker({
        currentVersion: current,
        platform: "darwin",
        arch: "arm64",
        fetch: async () => response(200, body),
        load: () => ({}),
        save: () => undefined,
      });
    const newer = make("0.4.7");
    await newer.check();
    expect(newer.installPackage()).toMatchObject({ kind: "mac-zip", sha256: SHA });
    const same = make("0.4.8");
    await same.check();
    expect(same.installPackage()).toBeUndefined();
  });

  it("老格式的缓存（GitHub 时代）丢掉 release 和 ETag，重新查", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "update-cache-"));
    try {
      const file = path.join(dir, "update-check.json");
      const parsed = parseRelease(release("0.4.8"))!;
      writeFileSync(
        file,
        JSON.stringify({
          version: 2,
          checkedAt: 5,
          etag: '"e"',
          release: parsed,
          dismissed: ["0.4.6"],
        }),
      );
      expect(loadUpdateCache(file)).toEqual({ dismissed: ["0.4.6"] });
      saveUpdateCache(file, { checkedAt: 5, release: parsed });
      expect(JSON.parse(readFileSync(file, "utf8")).version).toBe(UPDATE_CACHE_VERSION);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("被更新服务器限流", () => {
  const NOW = Date.parse("2026-12-04T09:00:00Z");
  const headers = (values: Record<string, string>) => ({
    get: (name: string) => values[name.toLowerCase()] ?? null,
  });

  it("parseRateLimit：403 只在限额用完或带 retry-after 时算限流，429 一律算", () => {
    // 匿名限额用完：按服务器的 date 换算，本机时间快了 5 分钟也说得对（还要 6 分钟）
    expect(
      parseRateLimit(
        403,
        headers({
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(Date.parse("2026-12-04T09:01:00Z") / 1000),
          date: "Fri, 04 Dec 2026 08:55:00 GMT",
        }),
        NOW,
      ),
    ).toEqual({ retryAt: NOW + 6 * 60_000 });
    // 没有 date 时直接用 reset
    expect(
      parseRateLimit(
        403,
        headers({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(NOW / 1000 + 90) }),
        NOW,
      ),
    ).toEqual({ retryAt: NOW + 90_000 });
    // 短时间请求太多：retry-after 秒数优先
    expect(
      parseRateLimit(
        403,
        headers({ "retry-after": "60", "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1" }),
        NOW,
      ),
    ).toEqual({ retryAt: NOW + 60_000 });
    expect(parseRateLimit(429, headers({ "retry-after": "30" }), NOW)).toEqual({
      retryAt: NOW + 30_000,
    });
    expect(
      parseRateLimit(
        429,
        headers({
          "retry-after": "Fri, 04 Dec 2026 09:10:00 GMT",
          date: "Fri, 04 Dec 2026 09:00:00 GMT",
        }),
        NOW,
      ),
    ).toEqual({ retryAt: NOW + 10 * 60_000 });
    // 是限流但不知道几点；reset 已经过了就是现在
    expect(parseRateLimit(429, headers({}), NOW)).toEqual({});
    expect(parseRateLimit(403, headers({ "x-ratelimit-remaining": "0" }), NOW)).toEqual({});
    expect(parseRateLimit(429, headers({ "retry-after": String(3 * 24 * 3600) }), NOW)).toEqual({});
    expect(
      parseRateLimit(
        403,
        headers({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(NOW / 1000 - 5) }),
        NOW,
      ),
    ).toEqual({ retryAt: NOW });
    // 别的 403（没权限）、别的状态码不算
    expect(parseRateLimit(403, headers({ "x-ratelimit-remaining": "41" }), NOW)).toBeUndefined();
    expect(parseRateLimit(403, headers({}), NOW)).toBeUndefined();
    expect(parseRateLimit(500, headers({ "retry-after": "5" }), NOW)).toBeUndefined();
  });

  it("被限流时只报限流和几点能再查，不再去别的站点查，丢掉没读的响应体", async () => {
    let cancelled = 0;
    const urls: string[] = [];
    const logs: string[] = [];
    const checker = new UpdateChecker({
      currentVersion: "0.4.7",
      platform: "darwin",
      arch: "arm64",
      fetch: async (url) => {
        urls.push(url);
        return {
          status: 429,
          ok: false,
          headers: headers({ "retry-after": "60" }),
          json: async () => ({}),
          body: new ReadableStream<Uint8Array>({
            cancel() {
              cancelled += 1;
            },
          }),
        };
      },
      load: () => ({}),
      save: () => undefined,
      now: () => NOW,
      log: (line) => logs.push(line),
    });
    expect(await checker.checkNow()).toBeNull();
    expect(checker.lastFailure).toEqual({ reason: "rate-limited", retryAt: NOW + 60_000 });
    expect(urls).toEqual([LATEST_RELEASE_API]);
    expect(cancelled).toBe(1);
    expect(logs.join("\n")).toMatch(/rate limited/);
    expect(logs.join("\n")).not.toMatch(/github/i);
  });
});
