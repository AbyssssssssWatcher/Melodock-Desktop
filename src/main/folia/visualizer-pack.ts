/**
 * @file main/folia/visualizer-pack.ts
 * @description
 * F（Folia）歌词可视化的**构建包清单 + 应用 + 覆盖层**逻辑。
 *
 * ## 为什么是「整包覆盖」而不是「单装一个样式」
 *
 * F 的作者把可视化样式编进同一个 build（`assets/*.js` 里全是带哈希的 chunk），
 * 宿主没法只替换其中一个样式。所以「设置页一键更新」的语义只能是：
 *
 * 1. 读清单（远端 JSON）看有没有新版本；
 * 2. 用户同意后下载**完整构建包 zip**（约 30MB）；
 * 3. 解压到 `userData/folia-visualizer-pack/<version>/`；
 * 4. 静态服务优先从这层「覆盖层」读文件，读不到才回落 `res/folia`；
 * 5. 重启后生效（实际实现里缓存会立即刷新，用户刷新页面就能看到新界面）。
 *
 * 好处：不动安装目录（`res/folia` 是只读产物，覆盖安装会被冲掉）、不动 F 仓库、
 * 不需要把 30MB 打进安装包；卸载 / 删 `active.json` 就干净回滚到内置版本。
 *
 * ## 本模块的职责边界
 *
 * **不 import electron**：清单解析、URL / 版本号 / sha256 校验、下载、解压、
 * 覆盖层路径解析全是纯 Node 能力，`now-playing.ts` 只负责把 HTTP 请求接进来。
 * 这样这些逻辑可以用 tsx 单独跑端到端脚本验证，也便于将来做单测。
 *
 * 安全性（四道闸，缺一不可）：
 * - URL 白名单：默认只允许 `https:`，仅本地调试额外放行 `http://127.0.0.1` /
 *   `http://localhost` 与 `file:`（否则等于让页面指挥主进程下载任意内容）；
 * - sha256 必填且必须与落地字节一致（清单被劫持时能兜住）；
 * - zip slip 防护：解压的每一个 entry 路径都不得绝对、不得含 `..`；
 * - 版本号白名单 `^[0-9A-Za-z._-]+$`（且不允许 `.` / `..`），防止 `../` 写出包目录。
 */

import axios from "axios";
import unzipper from "unzipper";
import type { Entry } from "unzipper";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { mkdir, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { pipeline } from "node:stream/promises";

/** 覆盖层根目录名（`userData/folia-visualizer-pack`） */
export const VISUALIZER_PACK_DIR_NAME = "folia-visualizer-pack";

/** 记录「当前生效版本」的文件名（相对覆盖层根目录） */
export const VISUALIZER_ACTIVE_FILE_NAME = "active.json";

/** 清单地址的环境变量名（逗号分隔多源，按顺序尝试） */
export const VISUALIZER_MANIFEST_URL_ENV = "MELODOCK_VISUALIZER_MANIFEST_URL";

/** 构建包大小上限（200MB）：超过一律拒收，避免把磁盘写满 */
export const MAX_PACK_BYTES = 200 * 1024 * 1024;

/** 清单请求超时（5s）：设置页打开时不该等太久 */
export const MANIFEST_TIMEOUT_MS = 5000;

/** 构建包下载超时（5min）：30MB 在慢网下也够用 */
export const DOWNLOAD_TIMEOUT_MS = 5 * 60 * 1000;

/** 读不到内置 F 版本时的兜底值（不写死真实版本，避免误导「有新版本」） */
export const FALLBACK_FOLIA_VERSION = "0.0.0";

/** 版本号白名单：只允许版本号字符，杜绝 `../` 之类写穿包目录 */
const VERSION_PATTERN = /^[0-9A-Za-z._-]+$/;

/** sha256 必须是 64 位十六进制 */
const SHA256_PATTERN = /^[0-9a-f]{64}$/i;

/** 一个可安装的构建包描述（清单里的一项，也是 apply 的入参形状） */
export interface IFoliaVisualizerPackage {
    /** 版本号（同时作为覆盖层目录名） */
    version: string;
    /** 构建包 zip 的下载地址 */
    url: string;
    /** 构建包 zip 的 sha256（小写十六进制） */
    sha256: string;
    /** 构建包 zip 的字节数（可选；给了就严格校验） */
    size?: number;
    /**
     * 这个版本**新增**的歌词可视化样式名（可选，设置页的确认弹窗要显示
     * 「新增 N 个样式：…」）。
     *
     * 只做透传 + 清洗（trim / 去非字符串 / 去空串 / 去重），主进程不解释内容 ——
     * 样式名是 F 产物里的概念，宿主不该硬编码。空数组视为「没提供」，不写该字段。
     */
    newVisualizers?: string[];
    /** 更新说明（可选，展示用） */
    notes?: string;
    /** 发布时间（可选，ISO 字符串，展示用） */
    publishedAt?: string;
}

/** 清单响应体 */
export interface IFoliaVisualizerManifest {
    /** 最新版本号（未配置清单源时等于内置版本） */
    latest: string;
    /** 可用构建包列表（按清单顺序，已过滤非法项） */
    packages: IFoliaVisualizerPackage[];
}

/** 一次 apply 请求的入参（已校验） */
export interface IVisualizerApplyPayload {
    version: string;
    url: string;
    sha256: string;
    size?: number;
}

/** apply 请求的校验结果 */
export type VisualizerApplyValidation =
    | { ok: true; value: IVisualizerApplyPayload }
    | { ok: false; code: string };

/** 安装结果（失败只回短错误码，细节进日志） */
export type VisualizerInstallResult =
    | { ok: true; version: string }
    | { ok: false; code: string };

/** 清单读取结果 */
export type VisualizerManifestResult =
    | { ok: true; manifest: IFoliaVisualizerManifest; source: string | null }
    | { ok: false; code: string };

/** 静态文件解析结果 */
export interface IVisualizerStaticResolution {
    /** 最终要读的绝对路径 */
    filePath: string;
    /** 是否越界（true → 调用方回 403，与改动前一致） */
    forbidden: boolean;
}

/** 日志回调（本模块不依赖 logger，由调用方注入） */
export type VisualizerLog = (message: string, detail?: unknown) => void;

/** 缺省日志：什么都不做 */
const noopLog: VisualizerLog = () => {
    // 故意留空：本模块在无 logger 场景（脚本 / 单测）也必须能跑。
};

/**
 * 版本号是否合法（同时作为目录名使用）。
 *
 * @param version 版本号
 * @returns 合法返回 true
 */
export function isValidVersion(version: string): boolean {
    if (typeof version !== "string") {
        return false;
    }
    const trimmed = version.trim();
    if (trimmed.length === 0 || trimmed.length > 64) {
        return false;
    }
    if (!VERSION_PATTERN.test(trimmed)) {
        return false;
    }
    // `.` / `..` 也满足字符白名单，但作为目录名会跳出包目录，必须显式拒绝。
    return trimmed !== "." && trimmed !== ".." && !trimmed.includes("..");
}

/**
 * 构建包下载地址是否允许。
 *
 * 默认只允许 `https:`；`http://127.0.0.1` / `http://localhost` 与 `file:` 仅用于
 * 本地联调与离线包（例如自建静态目录测试），其他协议（`ftp:` / `javascript:` …）
 * 一律拒绝 —— 否则页面能指挥主进程去下载任意内容。
 *
 * @param raw 地址
 * @returns 允许返回 true
 */
export function isAllowedPackUrl(raw: string): boolean {
    if (typeof raw !== "string" || raw.length === 0 || raw.length > 2048) {
        return false;
    }
    let parsed: URL;
    try {
        parsed = new URL(raw);
    } catch {
        return false;
    }
    if (parsed.username || parsed.password) {
        // 带凭据的 URL 不接受：既会泄进日志，也不是清单该出现的东西。
        return false;
    }
    if (parsed.protocol === "https:") {
        return true;
    }
    if (parsed.protocol === "file:") {
        return true;
    }
    if (parsed.protocol === "http:") {
        const host = parsed.hostname.toLowerCase();
        return host === "127.0.0.1" || host === "localhost" || host === "[::1]";
    }
    return false;
}

/**
 * 清单地址是否允许。
 *
 * 与构建包同一套白名单（`file:` 不给清单用：清单是活的、要能远端更新）。
 *
 * @param raw 地址
 * @returns 允许返回 true
 */
export function isAllowedManifestUrl(raw: string): boolean {
    return isAllowedPackUrl(raw) && !raw.trim().toLowerCase().startsWith("file:");
}

/**
 * 解压 entry 路径是否安全（zip slip 防护）。
 *
 * 拒绝：空路径、绝对路径（`/x`、`C:\x`）、含 `..` 段、含 NUL。
 *
 * @param entryPath zip 内的原始路径
 * @returns 安全返回 true
 */
export function isSafeEntryPath(entryPath: string): boolean {
    if (typeof entryPath !== "string" || entryPath.length === 0) {
        return false;
    }
    const unified = entryPath.replace(/\\/g, "/");
    if (unified.includes("\0")) {
        return false;
    }
    if (unified.startsWith("/")) {
        return false;
    }
    if (/^[A-Za-z]:/.test(unified)) {
        return false;
    }
    const segments = unified.split("/").filter((segment) => segment.length > 0 && segment !== ".");
    if (segments.length === 0) {
        return false;
    }
    return segments.every((segment) => segment !== "..");
}

/**
 * 把 entry 路径拆成安全的分段（调用前必须先过 {@link isSafeEntryPath}）。
 *
 * @param entryPath zip 内的原始路径
 * @returns 分段数组
 */
function entrySegments(entryPath: string): string[] {
    return entryPath
        .replace(/\\/g, "/")
        .split("/")
        .filter((segment) => segment.length > 0 && segment !== ".");
}

/**
 * 解析后的路径是否仍在 `root` 内（与 `handleHttpRequest` 原来的目录穿越保护等价）。
 *
 * @param root 根目录
 * @param resolved 解析后的绝对路径
 * @returns 在内部返回 true
 */
export function isInsideRoot(root: string, resolved: string): boolean {
    if (resolved === root) {
        return true;
    }
    const prefix = root.endsWith(sep) ? root : root + sep;
    return resolved.startsWith(prefix);
}

/**
 * 拆分环境变量里的清单地址（逗号分隔，忽略空项与非法项）。
 *
 * @param raw 环境变量原值
 * @returns 地址列表（按配置顺序）
 */
export function parseManifestSourceList(raw: string | undefined | null): string[] {
    if (typeof raw !== "string" || raw.trim().length === 0) {
        return [];
    }
    const out: string[] = [];
    for (const item of raw.split(",")) {
        const url = item.trim();
        if (url.length === 0) {
            continue;
        }
        if (!isAllowedManifestUrl(url)) {
            continue;
        }
        out.push(url);
    }
    return out;
}

/**
 * 内置 F 构建的版本号。
 *
 * 编译期产物里没有权威的版本字段，只能从现有文件里找「版本线索」：
 * `runtime-config.js`（`window.__FOLIA_RUNTIME_CONFIG__ = { version: "x" }`）→
 * `index.html`（`<meta name="version" content="x">` / `window.__FOLIA_VERSION__ = "x"`）→
 * `manifest.webmanifest`（`"version": "x"`）。都找不到返回 {@link FALLBACK_FOLIA_VERSION}。
 *
 * @param root `res/folia` 绝对路径
 * @returns 版本号（一定非空）
 */
export function detectFoliaVersion(root: string): string {
    const candidates: Array<{ file: string; patterns: RegExp[] }> = [
        {
            file: join(root, "runtime-config.js"),
            patterns: [
                /version["']?\s*[:=]\s*["']([0-9A-Za-z._-]{1,64})["']/i,
            ],
        },
        {
            file: join(root, "index.html"),
            patterns: [
                /<meta[^>]+name=["'](?:app-)?version["'][^>]*content=["']([^"']{1,64})["']/i,
                /__FOLIA_VERSION__["']?\s*[:=]\s*["']([0-9A-Za-z._-]{1,64})["']/i,
                /version["']?\s*[:=]\s*["']([0-9A-Za-z._-]{1,64})["']/i,
            ],
        },
        {
            file: join(root, "manifest.webmanifest"),
            patterns: [
                /"version"\s*:\s*"([0-9A-Za-z._-]{1,64})"/i,
            ],
        },
    ];

    for (const candidate of candidates) {
        let text = "";
        try {
            text = readFileSync(candidate.file, "utf8");
        } catch {
            continue;
        }
        for (const pattern of candidate.patterns) {
            const match = pattern.exec(text);
            if (match && isValidVersion(match[1])) {
                return match[1].trim();
            }
        }
    }
    return FALLBACK_FOLIA_VERSION;
}

/**
 * 清洗清单里的「新样式名」列表。
 *
 * 远端 JSON 完全不可信：只留非空字符串、逐个 trim、按首次出现顺序去重。
 * 结果为空时返回 `null`（调用方据此**不写** `newVisualizers` 字段 —— 空数组对页面
 * 没有意义，还会让「有没有新增」的判断多一个分支）。
 *
 * @param raw 原始字段值
 * @returns 清洗后的名字数组；没有有效项返回 null
 */
export function normalizeVisualizerNames(raw: unknown): string[] | null {
    if (!Array.isArray(raw)) {
        return null;
    }
    const seen = new Set<string>();
    const names: string[] = [];
    for (const item of raw) {
        if (typeof item !== "string") {
            continue;
        }
        const name = item.trim();
        if (name.length === 0 || seen.has(name)) {
            continue;
        }
        seen.add(name);
        names.push(name);
    }
    return names.length > 0 ? names : null;
}

/**
 * 把清单里的单项规范化（非法项返回 null，由调用方丢弃）。
 *
 * @param raw 原始项
 * @returns 合法项或 null
 */
function normalizePackageItem(raw: unknown): IFoliaVisualizerPackage | null {
    if (!raw || typeof raw !== "object") {
        return null;
    }
    const record = raw as Record<string, unknown>;
    const version = typeof record.version === "string" ? record.version.trim() : "";
    const url = typeof record.url === "string" ? record.url.trim() : "";
    const sha256 = typeof record.sha256 === "string" ? record.sha256.trim().toLowerCase() : "";
    if (!isValidVersion(version) || !isAllowedPackUrl(url) || !SHA256_PATTERN.test(sha256)) {
        return null;
    }
    const item: IFoliaVisualizerPackage = { version, url, sha256 };
    const size = Number(record.size);
    if (Number.isFinite(size) && size > 0 && size <= MAX_PACK_BYTES) {
        item.size = Math.trunc(size);
    }
    const newVisualizers = normalizeVisualizerNames(record.newVisualizers);
    if (newVisualizers) {
        item.newVisualizers = newVisualizers;
    }
    if (typeof record.notes === "string" && record.notes.length > 0) {
        item.notes = record.notes.slice(0, 500);
    }
    if (typeof record.publishedAt === "string" && record.publishedAt.length > 0) {
        item.publishedAt = record.publishedAt.slice(0, 64);
    }
    return item;
}

/**
 * 规范化远端清单（远端数据完全不可信，只白名单取字段）。
 *
 * @param raw 远端 JSON
 * @param fallbackLatest 兜底的「最新版本」（内置 F 版本）
 * @returns 规范化后的清单
 */
export function normalizeManifest(raw: unknown, fallbackLatest: string): IFoliaVisualizerManifest {
    const latest = isValidVersion(fallbackLatest) ? fallbackLatest.trim() : FALLBACK_FOLIA_VERSION;
    if (!raw || typeof raw !== "object") {
        return { latest, packages: [] };
    }
    const record = raw as Record<string, unknown>;
    const packages: IFoliaVisualizerPackage[] = [];
    const list = Array.isArray(record.packages) ? record.packages : [];
    for (const item of list) {
        const normalized = normalizePackageItem(item);
        if (normalized) {
            packages.push(normalized);
        }
    }
    const remoteLatest = typeof record.latest === "string" ? record.latest.trim() : "";
    return {
        latest: isValidVersion(remoteLatest) ? remoteLatest : latest,
        packages,
    };
}

/**
 * 按顺序尝试多个清单源，返回第一个成功的结果。
 *
 * 未配置清单源（`sources` 为空）时**不是错误**：返回 `{ latest: 内置版本, packages: [] }`，
 * 设置页据此显示「已是最新」，不影响任何既有功能。
 *
 * @param options.sources 清单源列表（见 {@link parseManifestSourceList}）
 * @param options.currentVersion 内置 F 版本
 * @param options.timeout 单个源超时（毫秒）
 * @param options.log 日志
 * @returns 清单结果
 */
export async function fetchVisualizerManifest(options: {
    sources: string[];
    currentVersion: string;
    timeout?: number;
    log?: VisualizerLog;
}): Promise<VisualizerManifestResult> {
    const log = options.log ?? noopLog;
    const timeout = options.timeout ?? MANIFEST_TIMEOUT_MS;
    const currentVersion = isValidVersion(options.currentVersion)
        ? options.currentVersion.trim()
        : FALLBACK_FOLIA_VERSION;

    if (options.sources.length === 0) {
        return { ok: true, manifest: { latest: currentVersion, packages: [] }, source: null };
    }

    for (const source of options.sources) {
        try {
            const response = await axios.get(source, {
                timeout,
                responseType: "json",
                maxContentLength: 2 * 1024 * 1024,
                headers: { Accept: "application/json", "Cache-Control": "no-cache" },
                validateStatus: (status) => status >= 200 && status < 300,
            });
            return { ok: true, manifest: normalizeManifest(response.data, currentVersion), source };
        } catch (error) {
            // 多源容灾：单个源失败就试下一个，日志里只留主机名（不落完整 URL 的 query）。
            log("[folia][visualizer] 清单源不可用，尝试下一个", {
                source: safeHostOf(source),
                reason: error instanceof Error ? error.message : String(error),
            });
        }
    }

    return { ok: false, code: "manifest_unavailable" };
}

/**
 * 从 URL 里取主机名（日志用，避免把完整地址写进 main.log）。
 *
 * @param raw URL
 * @returns 主机名（解析失败回 `unknown`）
 */
function safeHostOf(raw: string): string {
    try {
        return new URL(raw).hostname;
    } catch {
        return "unknown";
    }
}

/**
 * 校验一次 apply 请求的入参。
 *
 * @param payload 请求体（不可信）
 * @returns 校验结果；失败只给短错误码
 */
export function parseApplyPayload(payload: unknown): VisualizerApplyValidation {
    if (!payload || typeof payload !== "object") {
        return { ok: false, code: "invalid_payload" };
    }
    const record = payload as Record<string, unknown>;
    const version = typeof record.version === "string" ? record.version.trim() : "";
    if (!isValidVersion(version)) {
        return { ok: false, code: "invalid_version" };
    }
    const url = typeof record.url === "string" ? record.url.trim() : "";
    if (!isAllowedPackUrl(url)) {
        return { ok: false, code: "invalid_url" };
    }
    const sha256 = typeof record.sha256 === "string" ? record.sha256.trim().toLowerCase() : "";
    if (!SHA256_PATTERN.test(sha256)) {
        return { ok: false, code: "invalid_sha256" };
    }
    const value: IVisualizerApplyPayload = { version, url, sha256 };
    if (record.size !== undefined && record.size !== null) {
        const size = Number(record.size);
        if (!Number.isFinite(size) || size <= 0 || size > MAX_PACK_BYTES) {
            return { ok: false, code: "invalid_size" };
        }
        value.size = Math.trunc(size);
    }
    return { ok: true, value };
}

/**
 * 读 `active.json` 里的生效版本。
 *
 * @param packRoot 覆盖层根目录
 * @returns 合法版本号；文件缺失 / 损坏 / 版本非法都返回 null
 */
export function readActiveVersion(packRoot: string): string | null {
    try {
        const parsed: unknown = JSON.parse(readFileSync(join(packRoot, VISUALIZER_ACTIVE_FILE_NAME), "utf8"));
        if (!parsed || typeof parsed !== "object") {
            return null;
        }
        const version = (parsed as Record<string, unknown>).version;
        return typeof version === "string" && isValidVersion(version.trim()) ? version.trim() : null;
    } catch {
        return null;
    }
}

/**
 * 解析当前生效的覆盖层根目录。
 *
 * 目录不存在、或缺 `index.html`，都视为「没有覆盖层」——此时静态服务的行为必须与
 * 没有这个功能时**完全一致**（回落 `res/folia`）。
 *
 * @param packRoot 覆盖层根目录（`userData/folia-visualizer-pack`）
 * @returns 覆盖层绝对路径；无效返回 null
 */
export function resolveOverlayRoot(packRoot: string): string | null {
    const version = readActiveVersion(packRoot);
    if (!version) {
        return null;
    }
    const root = normalize(join(packRoot, version));
    if (!isInsideRoot(normalize(packRoot), root)) {
        return null;
    }
    try {
        if (!statSync(join(root, "index.html")).isFile()) {
            return null;
        }
    } catch {
        return null;
    }
    return root;
}

/**
 * 写 `active.json`（先写临时文件再改名，避免断电留下半个 JSON）。
 *
 * @param packRoot 覆盖层根目录
 * @param version 版本号
 */
async function writeActiveVersion(packRoot: string, version: string): Promise<void> {
    const target = join(packRoot, VISUALIZER_ACTIVE_FILE_NAME);
    const temp = `${target}.tmp`;
    await writeFile(temp, `${JSON.stringify({ version }, null, 2)}\n`, "utf8");
    rmSync(target, { force: true });
    await rename(temp, target);
}

/**
 * 解析静态文件该读哪个路径：**覆盖层优先，读不到回落内置产物**。
 *
 * 覆盖层为 null 时，返回结果与改动前逐字节等价（同样的 `filePath` 与越界判定），
 * 保证「没装过可视化包」的用户行为零变化。
 *
 * @param overlayRoot 覆盖层根目录（可为 null）
 * @param root 内置产物根目录（`res/folia`）
 * @param relative 归一化后的相对路径（如 `index.html`、`assets/x.js`）
 * @returns 解析结果
 */
export function resolveStaticCandidate(
    overlayRoot: string | null,
    root: string,
    relative: string,
): IVisualizerStaticResolution {
    if (overlayRoot) {
        const candidate = normalize(join(overlayRoot, relative));
        // 覆盖层同样要防目录穿越：越界就当作「覆盖层里没有」，回落内置产物。
        if (isInsideRoot(overlayRoot, candidate)) {
            try {
                if (statSync(candidate).isFile()) {
                    return { filePath: candidate, forbidden: false };
                }
            } catch {
                // 覆盖层里没有这个文件：交给下面的内置产物逻辑
            }
        }
    }

    const filePath = normalize(join(root, relative));
    return { filePath, forbidden: !isInsideRoot(root, filePath) };
}

/**
 * 计算文件 sha256（流式，不把 30MB 读进内存）。
 *
 * @param filePath 文件路径
 * @returns 小写十六进制摘要
 */
async function sha256OfFile(filePath: string): Promise<string> {
    const hash = createHash("sha256");
    await new Promise<void>((resolve, reject) => {
        const stream = createReadStream(filePath);
        stream.on("data", (chunk) => hash.update(chunk as Buffer));
        stream.on("error", reject);
        stream.on("end", () => resolve());
    });
    return hash.digest("hex");
}

/**
 * 把构建包下载到本地文件。
 *
 * `file:` 走本地拷贝（axios 不支持 file 协议，离线安装要用），其余走 axios 流式下载。
 *
 * @param url 地址（已过白名单）
 * @param targetPath 落地路径
 * @param log 日志
 * @returns 落地字节数
 * @throws 超过 {@link MAX_PACK_BYTES} 或网络失败
 */
async function downloadPackFile(url: string, targetPath: string, log: VisualizerLog): Promise<number> {
    if (url.toLowerCase().startsWith("file:")) {
        const sourcePath = fileURLToPath(url);
        const sourceStat = await stat(sourcePath);
        if (!sourceStat.isFile()) {
            throw new Error("pack_source_missing");
        }
        if (sourceStat.size > MAX_PACK_BYTES) {
            throw new Error("pack_too_large");
        }
        await pipeline(createReadStream(sourcePath), createWriteStream(targetPath));
        return sourceStat.size;
    }

    const response = await axios.get(url, {
        responseType: "stream",
        timeout: DOWNLOAD_TIMEOUT_MS,
        maxRedirects: 5,
        // 只要 200：重定向由 axios 自己跟，其他状态码一律当失败（别把错误页存成 zip）。
        validateStatus: (status) => status === 200,
        headers: { Accept: "application/zip, application/octet-stream" },
    });

    const declared = Number(response.headers["content-length"] ?? 0);
    if (Number.isFinite(declared) && declared > MAX_PACK_BYTES) {
        // 提前止损：声明就超限，不必先落盘。
        response.data.destroy?.();
        throw new Error("pack_too_large");
    }

    await pipeline(response.data, createWriteStream(targetPath));

    const written = (await stat(targetPath)).size;
    if (written > MAX_PACK_BYTES) {
        throw new Error("pack_too_large");
    }
    log("[folia][visualizer] 构建包已下载", { bytes: written, host: safeHostOf(url) });
    return written;
}

/**
 * 安全解压：逐条校验 entry 路径（zip slip），并落到 `targetDir`。
 *
 * @param zipPath zip 路径
 * @param targetDir 目标目录（必须已存在）
 * @returns entry 数量
 * @throws 含不安全 entry / 解压失败
 */
async function extractZipSafely(zipPath: string, targetDir: string): Promise<number> {
    /**
     * 用默认的 `Parse()`（**不要** `forceStream`）：forceStream 模式下实测
     * 一个 entry 都读不出来（unzipper 0.11.6），默认模式按中央目录顺序流式给出 entry。
     */
    const parse = unzipper.Parse();
    const readStream = createReadStream(zipPath);
    const pending: Array<Promise<unknown>> = [];
    let entries = 0;

    await new Promise<void>((resolve, reject) => {
        let settled = false;
        const fail = (error: unknown): void => {
            if (settled) {
                return;
            }
            settled = true;
            readStream.destroy();
            parse.destroy();
            reject(error instanceof Error ? error : new Error("extract_failed"));
        };

        readStream.on("error", fail);
        parse.on("error", fail);
        parse.on("close", () => {
            void Promise.all(pending).then(() => {
                if (!settled) {
                    settled = true;
                    resolve();
                }
            }, fail);
        });

        parse.on("entry", (entry: Entry) => {
            if (settled) {
                entry.autodrain();
                return;
            }
            if (!isSafeEntryPath(entry.path)) {
                entry.autodrain();
                fail(new Error(`unsafe_entry:${entry.path.slice(0, 120)}`));
                return;
            }
            const segments = entrySegments(entry.path);
            const destination = normalize(join(targetDir, ...segments));
            if (!isInsideRoot(targetDir, destination)) {
                entry.autodrain();
                fail(new Error(`unsafe_entry:${entry.path.slice(0, 120)}`));
                return;
            }

            if (entry.type === "Directory" || entry.path.endsWith("/")) {
                entry.autodrain();
                pending.push(mkdir(destination, { recursive: true }));
                return;
            }

            entries += 1;
            pending.push(
                (async () => {
                    await mkdir(dirname(destination), { recursive: true });
                    await pipeline(entry, createWriteStream(destination));
                })(),
            );
        });

        readStream.pipe(parse);
    });

    return entries;
}

/**
 * 列出解压目录的顶层内容（日志诊断用，最多 12 项）。
 *
 * @param dir 目录
 * @returns 名称数组（`xxx/` 表示目录）；读不到返回空数组
 */
function describeTopLevel(dir: string): string[] {
    try {
        return readdirSync(dir, { withFileTypes: true })
            .slice(0, 12)
            .map((item) => (item.isDirectory() ? `${item.name}/` : item.name));
    } catch {
        return [];
    }
}

/**
 * 安装（应用）一个构建包：下载 → 校验 → 解压 → 校验结构 → 切换生效版本。
 *
 * 任何一步失败都会清掉 `.part` / `.tmp`，并**保留原有的 active 版本不变**
 * （用户点了更新但失败，界面不该变成空白）。
 *
 * @param options.packRoot 覆盖层根目录（`userData/folia-visualizer-pack`）
 * @param options.payload 已校验的入参
 * @param options.log 日志
 * @returns 安装结果
 */
export async function installVisualizerPack(options: {
    packRoot: string;
    payload: IVisualizerApplyPayload;
    log?: VisualizerLog;
}): Promise<VisualizerInstallResult> {
    const log = options.log ?? noopLog;
    const { packRoot, payload } = options;
    const { version } = payload;
    if (!isValidVersion(version) || !isAllowedPackUrl(payload.url) || !SHA256_PATTERN.test(payload.sha256)) {
        return { ok: false, code: "invalid_payload" };
    }

    const partPath = join(packRoot, `${version}.zip.part`);
    const tempDir = join(packRoot, `${version}.tmp`);
    const targetDir = normalize(join(packRoot, version));
    if (!isInsideRoot(normalize(packRoot), targetDir)) {
        return { ok: false, code: "invalid_version" };
    }

    try {
        await mkdir(packRoot, { recursive: true });
        rmSync(partPath, { force: true });
        rmSync(tempDir, { recursive: true, force: true });

        let written = 0;
        try {
            written = await downloadPackFile(payload.url, partPath, log);
        } catch (error) {
            log("[folia][visualizer] 构建包下载失败", {
                reason: error instanceof Error ? error.message : String(error),
            });
            return { ok: false, code: "download_failed" };
        }

        if (payload.size !== undefined && written !== payload.size) {
            log("[folia][visualizer] 构建包大小不符", { expected: payload.size, actual: written });
            return { ok: false, code: "size_mismatch" };
        }

        const digest = await sha256OfFile(partPath);
        if (digest.toLowerCase() !== payload.sha256) {
            log("[folia][visualizer] 构建包 sha256 不符", { expected: payload.sha256, actual: digest });
            return { ok: false, code: "sha256_mismatch" };
        }

        await mkdir(tempDir, { recursive: true });
        try {
            const count = await extractZipSafely(partPath, normalize(tempDir));
            log("[folia][visualizer] 构建包已解压", { entries: count });
        } catch (error) {
            log("[folia][visualizer] 构建包解压失败", {
                reason: error instanceof Error ? error.message.slice(0, 200) : String(error),
            });
            return { ok: false, code: "extract_failed" };
        }

        /**
         * 结构校验：覆盖层必须能独立渲染（`index.html` + `assets/`）。
         *
         * 失败时把「顶层实际有什么」写进日志 —— 最常见的错是打包时把 `res/folia`
         * **整个目录**压进去（变成 `<version>/index.html`），日志一眼能看出来。
         */
        const topLevel = describeTopLevel(tempDir);
        if (!existsSync(join(tempDir, "index.html"))) {
            log("[folia][visualizer] 构建包缺少 index.html（zip 应压 res/folia 的内容，而不是目录本身）", { topLevel });
            return { ok: false, code: "package_invalid" };
        }
        try {
            if (!statSync(join(tempDir, "assets")).isDirectory()) {
                log("[folia][visualizer] 构建包缺少 assets/ 目录", { topLevel });
                return { ok: false, code: "package_invalid" };
            }
        } catch {
            log("[folia][visualizer] 构建包缺少 assets/ 目录", { topLevel });
            return { ok: false, code: "package_invalid" };
        }

        // Windows 上 rename 到已存在的目录会失败，先删旧的同版本目录。
        rmSync(targetDir, { recursive: true, force: true });
        await rename(normalize(tempDir), targetDir);
        await writeActiveVersion(packRoot, version);
        log("[folia][visualizer] 覆盖层已生效（刷新 F 页面即可看到）", { version });
        return { ok: true, version };
    } catch (error) {
        log("[folia][visualizer] 安装构建包失败", {
            reason: error instanceof Error ? error.message : String(error),
        });
        return { ok: false, code: "install_failed" };
    } finally {
        // 无论成败，临时产物都不留在用户数据目录里。
        rmSync(partPath, { force: true });
        rmSync(tempDir, { recursive: true, force: true });
    }
}

