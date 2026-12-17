/**
 * 桌面端检查新版：查内网更新源 `/api/latest`（就是 /var/www/superhive-downloads/latest.json），有比当前新、
 * 并且带本平台安装包的版本时，交给网页显示一个不打扰的「有新版本」入口。下载和安装在 update-install.ts
 * （Windows 用 Squirrel，Mac 自己下载 zip 替换 .app），这里只负责查、缓存和挑出要下载的包。
 *
 * latest.json 的格式（url 可以是 `/download/...` 相对路径，解析时补成 https://rooter.park.mcd.ai/...）：
 *   { version, publishedAt?, notes?: string[], pageUrl?,
 *     mac?: { url(dmg), size, sha256, zipUrl, zipSize, zipSha256 },
 *     win?: { url(Setup.exe), size, sha256, releasesUrl, nupkgUrl, nupkgSize, nupkgSha256? } }
 *
 * - 启动后查一次，之后每 6 小时一次；距上次查不到 6 小时就直接用缓存，不发请求。
 * - 断网、返回格式不对都安静跳过，照旧用上次缓存的结果。
 * - 安装包的 size 不大于 0、没有 sha256（占位的 latest.json、安装包还没构建）一律当作没有这个包：提示「暂无可用更新」，不报错。
 * - 只认 mac arm64 的 dmg 和 Windows x64 的 Setup.exe，别的平台不提示。
 * - 网页拿到的只有版本号、说明摘要和发布时间；打开链接时网页只说「下载」还是「看发布页」，
 *   地址由主进程自己从缓存里取，并且只放行内网下载站 /download/ 下的地址。
 */
import { readFileSync, writeFileSync } from "node:fs";
import {
  clipReleaseNote,
  MAX_RELEASE_NOTES,
  summarizeNotes,
} from "../../../packages/protocol/src/release-notes.js";

// 发布说明的解析和 Server（更新后的「已更新到 x」卡片、网页版更新弹窗）共用一份
export { summarizeNotes };

/** 内网更新源：换域名只改这里 */
export const UPDATE_ORIGIN = "https://rooter.park.mcd.ai";
/** 安装包和发布页都放在这个路径下，链接白名单只放行它 */
export const DOWNLOAD_PATH = "/download/";
export const LATEST_RELEASE_API = `${UPDATE_ORIGIN}/api/latest`;
/** 下载站首页：没有具体发布页时打开它 */
export const RELEASES_PAGE = `${UPDATE_ORIGIN}${DOWNLOAD_PATH}`;
export const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 10_000;

// ---------- 版本比较 ----------

type ParsedVersion = { core: number[]; pre: string[] };

function parseVersion(input: string): ParsedVersion | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(
    input.trim(),
  );
  if (!match) return undefined;
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    pre: match[4] ? match[4].split(".") : [],
  };
}

export function isValidVersion(input: unknown): input is string {
  return typeof input === "string" && parseVersion(input) !== undefined;
}

/** 按 semver 比较：a 比 b 新返回正数，旧返回负数，一样（或有一个不是版本号）返回 0 */
export function compareVersions(a: string, b: string): number {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) return 0;
  for (let i = 0; i < 3; i += 1) {
    const diff = left.core[i]! - right.core[i]!;
    if (diff !== 0) return Math.sign(diff);
  }
  // 1.0.0-beta < 1.0.0
  if (!left.pre.length && !right.pre.length) return 0;
  if (!left.pre.length) return 1;
  if (!right.pre.length) return -1;
  const length = Math.max(left.pre.length, right.pre.length);
  for (let i = 0; i < length; i += 1) {
    const x = left.pre[i];
    const y = right.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xNum = /^\d+$/.test(x);
    const yNum = /^\d+$/.test(y);
    if (xNum && yNum) {
      const diff = Number(x) - Number(y);
      if (diff !== 0) return Math.sign(diff);
    } else if (xNum !== yNum) {
      return xNum ? -1 : 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

// ---------- 链接白名单 ----------

/** 只放行 https://rooter.park.mcd.ai/download/ 下的地址（安装包和发布页都在这下面） */
export function isAllowedReleaseUrl(input: unknown): input is string {
  if (typeof input !== "string") return false;
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return false;
  }
  if (url.origin !== UPDATE_ORIGIN) return false;
  if (url.username || url.password || url.port) return false;
  // 不接受 ..、编码过的斜杠：URL 会把 .. 规范化掉，这里再拦一次编码形式
  if (/%2f|%5c/i.test(url.pathname)) return false;
  return url.pathname.startsWith(DOWNLOAD_PATH);
}

/** latest.json 里的地址：`/download/...` 相对路径补成绝对地址；是否放行由 isAllowedReleaseUrl 判断 */
function resolveUrl(input: unknown): string | undefined {
  if (typeof input !== "string" || !input) return undefined;
  if (input.startsWith("/") && !input.startsWith("//")) return `${UPDATE_ORIGIN}${input}`;
  return input;
}

// ---------- 选本平台安装包 ----------

export type ReleaseAsset = {
  name: string;
  url: string;
  size: number;
  /** latest.json 给的 sha256（小写十六进制） */
  sha256?: string;
};

function isSha256(input: unknown): input is string {
  return typeof input === "string" && /^[0-9a-f]{64}$/.test(input);
}

/** 本平台认的安装包文件名；没有对应安装包的平台（Intel Mac、Linux、Windows ARM）返回 undefined */
export function assetPattern(platform: string, arch: string): RegExp | undefined {
  if (platform === "darwin" && arch === "arm64") return /^SuperHive-[^/\\]+-arm64\.dmg$/i;
  if (platform === "win32" && arch === "x64") return /^SuperHive-[^/\\]+-win-x64-Setup\.exe$/i;
  return undefined;
}

export function pickAsset(
  assets: readonly ReleaseAsset[],
  platform: string,
  arch: string,
): ReleaseAsset | undefined {
  const pattern = assetPattern(platform, arch);
  if (!pattern) return undefined;
  return assets.find((asset) => pattern.test(asset.name) && isAllowedReleaseUrl(asset.url));
}

// ---------- 应用内更新用的包 ----------

/**
 * 应用内更新要下载的东西：
 * - Mac：更新源里的 `SuperHive-darwin-arm64-<版本>.zip`（Forge maker-zip 的产物），必须带 sha256；
 * - Windows：Squirrel 的 `RELEASES` 和 `SuperHive-<版本>-full.nupkg`（两个在同一个下载目录）。
 *   桌面端自己下载（按底栏代理、能取消、有进度），核对 RELEASES 里的 sha1 和 latest.json 的 sha256 后交给 Squirrel 装。
 */
export type InstallPackage =
  | { kind: "mac-zip"; version: string; url: string; size: number; sha256: string }
  | {
      kind: "squirrel";
      version: string;
      /** 两个文件所在的下载目录 */
      feedUrl: string;
      releasesUrl: string;
      nupkgUrl: string;
      nupkgName: string;
      size: number;
      /** latest.json 给的 nupkg 的 sha256；没有时只核对 RELEASES 里的 sha1 */
      sha256?: string;
    };

export const macZipName = (version: string) => `SuperHive-darwin-arm64-${version}.zip`;
export const nupkgName = (version: string) => `SuperHive-${version}-full.nupkg`;

/** Squirrel 的 feed 目录：/download/ 下的某个子目录 */
const DOWNLOAD_DIR = /^https:\/\/rooter\.park\.mcd\.ai\/download(?:\/[^/?#%]+)*$/;

/** 本平台能在应用里直接更新时返回要下载的包；更新源里缺文件、缺 sha256 时返回 undefined（退回打开下载页） */
export function pickInstallPackage(
  release: Pick<LatestRelease, "version" | "assets">,
  platform: string,
  arch: string,
): InstallPackage | undefined {
  const find = (name: string) =>
    release.assets.find((asset) => asset.name === name && isAllowedReleaseUrl(asset.url));
  if (platform === "darwin" && arch === "arm64") {
    const zip = find(macZipName(release.version));
    if (!zip?.sha256 || zip.size <= 0) return undefined;
    return {
      kind: "mac-zip",
      version: release.version,
      url: zip.url,
      size: zip.size,
      sha256: zip.sha256,
    };
  }
  if (platform === "win32" && arch === "x64") {
    const releases = find("RELEASES");
    const nupkg = find(nupkgName(release.version));
    if (!releases || !nupkg || !releases.url.endsWith("/RELEASES")) return undefined;
    const feedUrl = releases.url.slice(0, -"/RELEASES".length);
    // 两个文件必须在同一个下载目录下：Squirrel 按 feed 目录拼 nupkg 的地址
    if (!DOWNLOAD_DIR.test(feedUrl) || nupkg.url !== `${feedUrl}/${nupkg.name}`) return undefined;
    if (nupkg.size <= 0) return undefined;
    return {
      kind: "squirrel",
      version: release.version,
      feedUrl,
      releasesUrl: releases.url,
      nupkgUrl: nupkg.url,
      nupkgName: nupkg.name,
      size: nupkg.size,
      ...(nupkg.sha256 ? { sha256: nupkg.sha256 } : {}),
    };
  }
  return undefined;
}

// ---------- 解析 Release ----------

export type LatestRelease = {
  version: string;
  pageUrl: string;
  publishedAt?: string;
  notes: string[];
  assets: ReleaseAsset[];
};

/** 安装包文件名：只认这些字符 */
const ASSET_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function toAsset(
  url: unknown,
  size: unknown,
  sha256: unknown,
  forcedName?: string,
): ReleaseAsset | undefined {
  const resolved = resolveUrl(url);
  if (!isAllowedReleaseUrl(resolved)) return undefined;
  const name = forcedName ?? new URL(resolved).pathname.split("/").pop() ?? "";
  if (!ASSET_NAME.test(name)) return undefined;
  const digest = typeof sha256 === "string" ? sha256.trim().toLowerCase() : "";
  return {
    name,
    url: resolved,
    size: typeof size === "number" && Number.isFinite(size) && size > 0 ? size : 0,
    ...(isSha256(digest) ? { sha256: digest } : {}),
  };
}

/** 安装包要有大小和 sha256 才算「已发布」：占位的 latest.json（size 0、sha256 空）当作没有 */
function published(asset: ReleaseAsset | undefined): ReleaseAsset | undefined {
  return asset && asset.size > 0 && asset.sha256 ? asset : undefined;
}

function record(input: unknown): Record<string, unknown> | undefined {
  return input && typeof input === "object" && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : undefined;
}

/** 解析 /api/latest 的返回；版本号不对、是预发布版、发布页不在 /download/ 下的一律不要 */
export function parseRelease(input: unknown): LatestRelease | undefined {
  const value = record(input);
  if (!value) return undefined;
  const version = typeof value.version === "string" ? value.version.replace(/^v/, "") : "";
  if (!isValidVersion(version) || parseVersion(version)!.pre.length) return undefined;
  const pageUrl = value.pageUrl === undefined ? RELEASES_PAGE : resolveUrl(value.pageUrl);
  if (!isAllowedReleaseUrl(pageUrl)) return undefined;

  const assets: ReleaseAsset[] = [];
  const add = (asset: ReleaseAsset | undefined) => {
    if (asset) assets.push(asset);
  };
  const mac = record(value.mac);
  if (mac) {
    add(published(toAsset(mac.url, mac.size, mac.sha256)));
    add(published(toAsset(mac.zipUrl, mac.zipSize, mac.zipSha256, macZipName(version))));
  }
  const win = record(value.win);
  if (win) {
    add(published(toAsset(win.url, win.size, win.sha256)));
    add(toAsset(win.releasesUrl, 0, undefined, "RELEASES"));
    const nupkg = toAsset(win.nupkgUrl, win.nupkgSize, win.nupkgSha256, nupkgName(version));
    add(nupkg && nupkg.size > 0 ? nupkg : undefined);
  }
  const notes = Array.isArray(value.notes)
    ? value.notes
        .filter((note): note is string => typeof note === "string")
        .slice(0, MAX_RELEASE_NOTES)
        .map(clipReleaseNote)
    : summarizeNotes(value.notes);
  return {
    version,
    pageUrl,
    ...(typeof value.publishedAt === "string" ? { publishedAt: value.publishedAt } : {}),
    notes,
    assets,
  };
}

// ---------- 限流 ----------

/** 被更新服务器限流了；retryAt 是本机时间（毫秒）几点以后能再查，服务器没给就是 undefined */
export type RateLimit = { retryAt?: number };

type HeaderLookup = { get(name: string): string | null };

/** 限流后最多等多久还算可信；再长多半是头写错了，就不说几点 */
const MAX_RETRY_MS = 24 * 60 * 60 * 1000;

/**
 * 是不是被限流：429 一律算；403 只在 `x-ratelimit-remaining: 0`（匿名限额用完）或带 `retry-after`（短时间请求太多）时算，
 * 别的 403 是没权限之类，不算。几点能再查：`retry-after` 优先，其次限额用完时的 `x-ratelimit-reset`。
 * 服务器给的是它那边的时间，按响应的 `date` 换算成和本机的差，本机时间不准也不会说错。
 */
export function parseRateLimit(
  status: number,
  headers: HeaderLookup,
  now: number,
): RateLimit | undefined {
  if (status !== 403 && status !== 429) return undefined;
  const remaining = headers.get("x-ratelimit-remaining")?.trim();
  const retryAfter = headers.get("retry-after")?.trim();
  if (status === 403 && remaining !== "0" && !retryAfter) return undefined;
  const serverDate = Date.parse(headers.get("date") ?? "");
  const serverNow = Number.isFinite(serverDate) ? serverDate : now;
  let wait: number | undefined;
  if (retryAfter && /^\d+$/.test(retryAfter)) wait = Number(retryAfter) * 1000;
  else if (retryAfter && Number.isFinite(Date.parse(retryAfter)))
    wait = Date.parse(retryAfter) - serverNow;
  else if (remaining === "0") {
    const reset = headers.get("x-ratelimit-reset")?.trim();
    if (reset && /^\d+$/.test(reset)) wait = Number(reset) * 1000 - serverNow;
  }
  if (wait === undefined || !Number.isFinite(wait) || wait > MAX_RETRY_MS) return {};
  return { retryAt: now + Math.max(0, wait) };
}

/** 响应体没读就丢掉：不丢的话连接一直占着（update-network 也会一直当它还在下载） */
async function discard(response: { body?: ReadableStream<Uint8Array> | null }): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

// ---------- 缓存 ----------

/** 缓存格式版本：3 起更新源换成内网。老格式（含 GitHub 时代的缓存）的 release 和 ETag 丢掉重查，免得 304 一直沿用没有 sha256 的结果 */
export const UPDATE_CACHE_VERSION = 3;

export type UpdateCache = {
  version?: number;
  /** 上次成功查到的时间（毫秒）；查失败不改它 */
  checkedAt?: number;
  etag?: string;
  release?: LatestRelease;
  /** 用户点过「忽略这个版本」的版本号 */
  dismissed?: string[];
};

export function loadUpdateCache(file: string): UpdateCache {
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    const cache: UpdateCache = {};
    if (typeof value.checkedAt === "number" && Number.isFinite(value.checkedAt))
      cache.checkedAt = value.checkedAt;
    if (typeof value.etag === "string") cache.etag = value.etag;
    // 缓存里的 release 也按同样的规则再校验一遍，文件被改过也打不开别的地址
    const release = value.release as Partial<LatestRelease> | undefined;
    if (value.version !== UPDATE_CACHE_VERSION) {
      // 老格式：只留「忽略的版本」，其余丢掉，下次马上重查
      delete cache.etag;
      delete cache.checkedAt;
    }
    if (
      value.version === UPDATE_CACHE_VERSION &&
      release &&
      isValidVersion(release.version) &&
      isAllowedReleaseUrl(release.pageUrl) &&
      Array.isArray(release.assets) &&
      Array.isArray(release.notes)
    ) {
      cache.release = {
        version: release.version,
        pageUrl: release.pageUrl,
        ...(typeof release.publishedAt === "string" ? { publishedAt: release.publishedAt } : {}),
        notes: release.notes
          .filter((note): note is string => typeof note === "string")
          .slice(0, MAX_RELEASE_NOTES)
          .map(clipReleaseNote),
        assets: release.assets
          .filter(
            (asset): asset is ReleaseAsset =>
              Boolean(asset) &&
              typeof asset.name === "string" &&
              typeof asset.size === "number" &&
              isAllowedReleaseUrl(asset.url),
          )
          .map((asset) => ({
            name: asset.name,
            url: asset.url,
            size: asset.size,
            ...(isSha256(asset.sha256) ? { sha256: asset.sha256 } : {}),
          })),
      };
    }
    if (Array.isArray(value.dismissed))
      cache.dismissed = value.dismissed.filter(isValidVersion).slice(-20);
    return cache;
  } catch {
    return {};
  }
}

export function saveUpdateCache(file: string, cache: UpdateCache): void {
  try {
    writeFileSync(file, `${JSON.stringify({ ...cache, version: UPDATE_CACHE_VERSION })}\n`);
  } catch {
    /* 存不下来只是下次多查一次 */
  }
}

// ---------- 检查器 ----------

function withoutRelease(cache: UpdateCache): UpdateCache {
  const next = { ...cache };
  delete next.release;
  delete next.etag;
  return next;
}

/** 交给网页的内容：没有链接，只有展示用的信息 */
export type UpdateInfo = {
  version: string;
  currentVersion: string;
  publishedAt?: string;
  notes: string[];
  /** 安装包文件名和大小，按钮旁边显示 */
  assetName: string;
  assetSize: number;
};

export type UpdateFetch = (
  url: string,
  init: { headers: Record<string, string>; signal: AbortSignal },
) => Promise<{
  status: number;
  ok: boolean;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>;
  /** 读网页、丢掉没用的响应体时用；update-network 的 fetch 都有 */
  body?: ReadableStream<Uint8Array> | null;
}>;

/** 最近一次没查成的原因：rate-limited=被更新服务器限流；error=断网、超时、服务出错、返回不对 */
export type CheckFailure = ({ reason: "rate-limited" } & RateLimit) | { reason: "error" };

export type UpdateCheckerOptions = {
  currentVersion: string;
  platform: string;
  arch: string;
  fetch: UpdateFetch;
  load: () => UpdateCache;
  save: (cache: UpdateCache) => void;
  now?: () => number;
  intervalMs?: number;
  timeoutMs?: number;
  userAgent?: string;
  /** 被限流时记一行（写进 updates/install.log） */
  log?: (line: string) => void;
};

export class UpdateChecker {
  private cache: UpdateCache;
  private inflight: Promise<UpdateInfo | null> | undefined;
  /** 最近一次真的发了请求时没查成的原因；查成了是 undefined（手动检查时用来区分「已是最新」和「没查到」） */
  lastFailure: CheckFailure | undefined;
  private readonly now: () => number;
  private readonly intervalMs: number;

  constructor(private readonly options: UpdateCheckerOptions) {
    this.cache = options.load();
    this.now = options.now ?? Date.now;
    this.intervalMs = options.intervalMs ?? CHECK_INTERVAL_MS;
  }

  /** 当前要提示的新版；没有、已忽略、本平台没有安装包时是 null */
  current(): UpdateInfo | null {
    const release = this.cache.release;
    if (!release) return null;
    if (compareVersions(release.version, this.options.currentVersion) <= 0) return null;
    if (this.cache.dismissed?.includes(release.version)) return null;
    const asset = pickAsset(release.assets, this.options.platform, this.options.arch);
    if (!asset) return null;
    return {
      version: release.version,
      currentVersion: this.options.currentVersion,
      ...(release.publishedAt ? { publishedAt: release.publishedAt } : {}),
      notes: release.notes,
      assetName: asset.name,
      assetSize: asset.size,
    };
  }

  /** 距上次查到还不到间隔时直接用缓存；force 时不管间隔（菜单里手动检查） */
  async check(force = false): Promise<UpdateInfo | null> {
    if (!force && !this.isStale()) return this.current();
    this.inflight ??= this.fetchLatest().finally(() => {
      this.inflight = undefined;
    });
    return this.inflight;
  }

  /**
   * 人主动点「检查更新」：不管间隔马上查；查到的新版之前被「忽略这个版本」过也重新提示——
   * 人特意来查，就不能回一句「已是最新」
   */
  async checkNow(): Promise<UpdateInfo | null> {
    await this.check(true);
    const version = this.cache.release?.version;
    if (version && this.cache.dismissed?.includes(version)) {
      const dismissed = this.cache.dismissed.filter((item) => item !== version);
      this.cache = { ...this.cache, dismissed };
      this.options.save(this.cache);
    }
    return this.current();
  }

  get lastCheckFailed(): boolean {
    return this.lastFailure !== undefined;
  }

  isStale(): boolean {
    const checkedAt = this.cache.checkedAt;
    if (checkedAt === undefined) return true;
    const age = this.now() - checkedAt;
    // 系统时间往回拨了也当作过期
    return age < 0 || age >= this.intervalMs;
  }

  /** 下次该查的时间距现在多久（毫秒），给定时器用 */
  msUntilNextCheck(): number {
    if (this.isStale()) return 0;
    return this.intervalMs - (this.now() - this.cache.checkedAt!);
  }

  /** 「忽略这个版本」：只认当前正在提示的版本 */
  dismiss(version: unknown): boolean {
    const info = this.current();
    if (!info || version !== info.version) return false;
    const dismissed = [...(this.cache.dismissed ?? []), info.version].slice(-20);
    this.cache = { ...this.cache, dismissed };
    this.options.save(this.cache);
    return true;
  }

  /** 当前提示的新版能不能在应用里直接更新：能就返回要下载的包 */
  installPackage(): InstallPackage | undefined {
    const release = this.cache.release;
    if (!release || !this.current()) return undefined;
    return pickInstallPackage(release, this.options.platform, this.options.arch);
  }

  /** 网页点「下载」/「发布说明」时要打开的地址；只从缓存里取，并再过一遍白名单 */
  urlFor(target: unknown): string | undefined {
    const release = this.cache.release;
    if (!release || !this.current()) return undefined;
    let url: string | undefined;
    if (target === "download")
      url = pickAsset(release.assets, this.options.platform, this.options.arch)?.url;
    else if (target === "release") url = release.pageUrl;
    return isAllowedReleaseUrl(url) ? url : undefined;
  }

  private userAgent(): string {
    return this.options.userAgent ?? `SuperHive-Desktop/${this.options.currentVersion}`;
  }

  private timeout(): AbortSignal {
    return AbortSignal.timeout(this.options.timeoutMs ?? REQUEST_TIMEOUT_MS);
  }

  private async fetchLatest(): Promise<UpdateInfo | null> {
    const headers: Record<string, string> = {
      Accept: "application/json",
      "User-Agent": this.userAgent(),
    };
    // 有上次的 ETag 时带上：没变化返回 304，不用再传一遍
    if (this.cache.etag && this.cache.release) headers["If-None-Match"] = this.cache.etag;
    try {
      const response = await this.options.fetch(LATEST_RELEASE_API, {
        headers,
        signal: this.timeout(),
      });
      if (response.status === 304) {
        this.cache = { ...this.cache, checkedAt: this.now() };
      } else if (response.status === 404) {
        // 还没发布过
        await discard(response);
        this.cache = { ...withoutRelease(this.cache), checkedAt: this.now() };
      } else if (response.ok) {
        const release = parseRelease(await response.json());
        const etag = response.headers.get("etag") ?? undefined;
        this.cache = {
          ...withoutRelease(this.cache),
          checkedAt: this.now(),
          ...(release ? { release } : {}),
          ...(release && etag ? { etag } : {}),
        };
      } else {
        await discard(response);
        const limit = parseRateLimit(response.status, response.headers, this.now());
        this.lastFailure = limit ? { reason: "rate-limited", ...limit } : { reason: "error" };
        if (limit) {
          this.log(
            `update server rate limited (HTTP ${response.status}, retry after ${
              limit.retryAt ? new Date(limit.retryAt).toISOString() : "unknown"
            })`,
          );
        }
        // 服务出错、被限流：安静跳过，下次再查
        return this.current();
      }
      this.lastFailure = undefined;
      this.options.save(this.cache);
    } catch {
      // 断网、超时、返回的不是 JSON：安静跳过
      this.lastFailure = { reason: "error" };
    }
    return this.current();
  }

  private log(line: string): void {
    this.options.log?.(`update check: ${line}`);
  }
}
