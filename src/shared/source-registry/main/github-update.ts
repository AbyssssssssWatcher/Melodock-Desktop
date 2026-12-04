/**
 * @file source-registry/main/github-update.ts
 * @description
 * 音源脚本「一键更新（GitHub）」的核心逻辑（P7）。
 *
 * 设计目标：
 * 1. **纯逻辑、可单测**：不 import electron / node 内置模块，网络与「写盘 + 注册」
 *    全部通过依赖注入，因此可以在 Node 里用假 fetch 直接跑单测；
 * 2. **只处理标准 GitHub 仓库**：`https://github.com/<owner>/<repo>`（可带 `.git`
 *    或尾部斜杠）走自动更新，其它任何链接（含 GitHub 的 releases / blob 页、gist、
 *    网盘、.js 直链等）一律返回 fallback，交给调用方打开浏览器；
 * 3. **失败绝不破坏原脚本**：只有「Release 里恰好能确定一个 .js asset + 下载成功 +
 *    内容非空 + 可解析」全部满足时才返回可写盘的 `code`；任何一步失败都返回 fallback，
 *    调用方不会执行覆盖。
 *
 * 本模块只做「拿到可信的新源码」，真正的「覆盖脚本 + 保留元信息」在
 * `installer.updateFromCode()`（写盘用临时文件 + rename，原子替换）里完成。
 */

/** 注入的最小 HTTP 响应（`Response` 结构兼容，便于单测用假对象） */
export interface IGitHubFetchResponse {
    ok: boolean;
    status: number;
    /** `Headers.get` 或普通字典均可（只读取限流头） */
    headers?:
        | { get(name: string): string | null }
        | Record<string, string | undefined>
        | null;
    text(): Promise<string>;
}

/** 注入的 fetch 形态（传参保持最小化） */
export type GitHubFetchLike = (
    url: string,
    init?: { headers?: Record<string, string>; signal?: AbortSignal },
) => Promise<IGitHubFetchResponse>;

/** GitHub 接口返回的 release asset（只用到的字段） */
export interface IGitHubReleaseAsset {
    name?: string;
    browser_download_url?: string;
}

/** 回退打开浏览器的原因 */
export type IGitHubFallbackReason =
    | "not-github"
    | "no-update-url"
    | "no-release"
    | "no-asset"
    | "ambiguous-asset"
    | "rate-limited"
    | "unauthorized"
    | "forbidden"
    | "http-error"
    | "network"
    | "empty-download"
    | "invalid-script";

/** 覆盖脚本的极简结果视图（与 `IInstallResult` 结构兼容，避免循环依赖） */
export interface IGitHubApplyResultView {
    state: "ok" | "error" | "disabled";
    errorMessage?: string;
}

/** 成功拿到可写盘的新源码 */
export interface IGitHubUpdateResolved {
    status: "resolved";
    /** 下载并通过校验的脚本源码 */
    code: string;
    /** 选中的 asset 文件名 */
    assetName: string;
    /** Release 的 tag_name（用于展示 / 版本比较） */
    version?: string;
    /** 是否比当前版本新（false = 已经是最新；仍然完成了下载与校验） */
    updateAvailable: boolean;
    /** 由注册表填充：覆盖脚本后的状态（未执行覆盖时为 undefined） */
    applyResult?: IGitHubApplyResultView;
}

/** 需要回退到浏览器 / 手动处理 */
export interface IGitHubUpdateFallback {
    status: "fallback";
    reason: IGitHubFallbackReason;
    /** 面向用户的中文原因 */
    message: string;
}

/** 已确认可更新但落盘/注册阶段失败（不再打开浏览器） */
export interface IGitHubUpdateError {
    status: "error";
    message: string;
}

/** 更新判定结果 */
export type IGitHubUpdateOutcome =
    | IGitHubUpdateResolved
    | IGitHubUpdateFallback
    | IGitHubUpdateError;

/** 解析 GitHub 仓库地址的结果 */
export interface IGitHubRepoRef {
    owner: string;
    repo: string;
}

/** owner 规则：GitHub 用户名（字母数字 + 连字符，1~39 位，不以连字符开头/结尾） */
const OWNER_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
/** repo 规则：字母数字 + `.` `_` `-`，不含路径分隔符 */
const REPO_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;

/**
 * 识别「标准 GitHub 仓库」更新地址。
 *
 * 只接受 `<host>/<owner>/<repo>` 恰好两段路径的形态：
 * - `https://github.com/owner/repo`
 * - `https://github.com/owner/repo.git`
 * - `https://github.com/owner/repo/`（尾部斜杠 / 空白）
 * - 可忽略 `?query` / `#hash`
 *
 * 深路径（`/releases`、`/blob/...`、`/tree/...`）、gist、其它域名一律返回 null，
 * 由调用方按「非常规链接 → 打开浏览器」处理。
 *
 * @param url 更新地址
 * @returns 解析出的仓库；不是标准仓库地址时返回 null
 */
export function parseGitHubRepoUrl(url: string): IGitHubRepoRef | null {
    const raw = String(url ?? "").trim();
    if (!raw) {
        return null;
    }
    // 去掉 query / hash 后再按「恰好两段路径」严格匹配，杜绝 releases / blob 等深路径
    const cleaned = raw.split("#")[0].split("?")[0].replace(/\/+$/, "");
    const match = cleaned.match(/^https?:\/\/(?:www\.)?github\.com\/([^/]+)\/([^/]+)$/i);
    if (!match) {
        return null;
    }
    let owner = match[1].trim();
    let repo = match[2].trim();
    if (repo.toLowerCase().endsWith(".git")) {
        repo = repo.slice(0, -4);
    }
    if (!OWNER_PATTERN.test(owner) || !REPO_PATTERN.test(repo)) {
        return null;
    }
    if (repo === "." || repo === "..") {
        return null;
    }
    return { owner, repo };
}

/** 归一化版本号（去掉前缀 `v`、首尾空白），用于「是否已是最新」比较 */
export function normalizeVersion(version: string | undefined | null): string {
    return String(version ?? "").trim().replace(/^v/i, "").trim();
}

/**
 * 从 release 的 assets 里挑出可用的 `.js` 脚本。
 *
 * 规则（与需求一致）：
 * - 优先 `.user.js`；
 * - 只有一个候选 → 用它；
 * - 没有 `.js` → `no-asset`；
 * - 多个候选且无法确定 → `ambiguous-asset`（调用方回退浏览器，绝不瞎猜）。
 *
 * @param assets release.assets
 */
export function selectReleaseJsAsset(
    assets: IGitHubReleaseAsset[],
): { ok: true; asset: { name: string; url: string } } | { ok: false; reason: "no-asset" | "ambiguous-asset" } {
    const jsAssets = (Array.isArray(assets) ? assets : []).filter(
        (asset): asset is { name: string; browser_download_url: string } =>
            typeof asset?.name === "string" &&
            /\.js$/i.test(asset.name.trim()) &&
            typeof asset?.browser_download_url === "string" &&
            asset.browser_download_url.trim().length > 0,
    );
    if (jsAssets.length === 0) {
        return { ok: false, reason: "no-asset" };
    }
    const userJs = jsAssets.filter((asset) => /\.user\.js$/i.test(asset.name.trim()));
    const candidates = userJs.length > 0 ? userJs : jsAssets;
    if (candidates.length > 1) {
        // 多个 `.user.js` 或多个普通 `.js` 都视为无法确定
        return { ok: false, reason: "ambiguous-asset" };
    }
    const picked = candidates[0];
    return {
        ok: true,
        asset: { name: picked.name.trim(), url: picked.browser_download_url.trim() },
    };
}

/**
 * 校验「下载到的内容是能解析的 JS 脚本」。
 *
 * 只做**语法编译**（`new Function` 只编译不执行），不运行任何脚本逻辑：
 * - 空内容 / 纯空白 → false；
 * - HTML 错误页 → false；
 * - 语法错误 → false。
 *
 * 落雪的脚本是 CommonJS 形态（`module.exports = {...}`），用函数体包装编译即可；
 * 不采用 `vm.Script` 是因为后者会拒绝函数体里合法的顶层 `return`。
 *
 * @param code 下载到的脚本内容
 */
export function isParsableScript(code: string): boolean {
    const text = String(code ?? "");
    if (!text.trim()) {
        return false;
    }
    // 明显是 HTML 错误页（GitHub 偶发返回 200 + 登录页），直接判非法
    if (/^\s*<(!doctype|html|head|body)/i.test(text)) {
        return false;
    }
    try {
        // eslint-disable-next-line no-new-func
        new Function(text);
        return true;
    } catch {
        return false;
    }
}

/** 安全地构造超时 signal（老 Node / 单测环境降级为 undefined） */
function makeTimeoutSignal(timeoutMs: number): AbortSignal | undefined {
    try {
        const maybe = AbortSignal as unknown as { timeout?: (ms: number) => AbortSignal };
        if (typeof maybe?.timeout === "function") {
            return maybe.timeout(timeoutMs);
        }
    } catch {
        // ignore
    }
    return undefined;
}

/** 读取响应头（兼容 `Headers` 与普通对象） */
function readHeader(response: IGitHubFetchResponse, name: string): string | null {
    const headers = response.headers;
    if (!headers) {
        return null;
    }
    const getter = (headers as { get?: (key: string) => string | null }).get;
    if (typeof getter === "function") {
        return getter.call(headers, name);
    }
    const dict = headers as Record<string, string | undefined>;
    return dict[name.toLowerCase()] ?? dict[name] ?? null;
}

/** 默认 fetch（生产用全局 fetch，跟随 Electron 的代理设置） */
export const defaultGitHubFetch: GitHubFetchLike = (url, init) => {
    return fetch(url, init as RequestInit) as unknown as Promise<IGitHubFetchResponse>;
};

/** resolveGitHubUpdate 入参 */
export interface IResolveGitHubUpdateParams {
    /** 脚本声明的更新地址 */
    updateUrl: string;
    /** 当前版本（用于判断是否已是最新；不传则视为有新版本） */
    currentVersion?: string;
    /** fetch 实现（默认全局 fetch；单测注入假实现） */
    fetch: GitHubFetchLike;
    /** User-Agent（GitHub API 强制要求） */
    userAgent?: string;
    /** 单次请求超时（毫秒） */
    timeoutMs?: number;
    /** API 基址（默认官方；单测可指向本地） */
    apiBase?: string;
}

/**
 * 判定一个更新地址能否自动更新，并在能更新时返回可信的新源码。
 *
 * 全流程（任何一步失败都只返回 fallback，绝不影响本地已有脚本）：
 * 1. 解析仓库地址（非标准仓库 → `not-github`）；
 * 2. `GET {apiBase}/repos/{owner}/{repo}/releases/latest`（带 UA + 超时）；
 *    401/403/404/429/其它非 2xx → 对应 reason；
 * 3. 从 `assets` 里挑唯一的 `.js`（`.user.js` 优先，多候选 → `ambiguous-asset`）；
 * 4. 下载 asset 内容 → 非空 + 可解析校验；
 * 5. 与 `currentVersion` 比较，给出 `updateAvailable`。
 *
 * @param params 参数
 */
export async function resolveGitHubUpdate(
    params: IResolveGitHubUpdateParams,
): Promise<IGitHubUpdateOutcome> {
    const repo = parseGitHubRepoUrl(params.updateUrl);
    if (!repo) {
        return {
            status: "fallback",
            reason: "not-github",
            message: "不是标准的 GitHub 仓库地址",
        };
    }

    const userAgent = (params.userAgent ?? "MeloDock-SourceUpdater/1.0").trim();
    const timeoutMs =
        typeof params.timeoutMs === "number" && params.timeoutMs > 0 ? params.timeoutMs : 15000;
    const apiBase = (params.apiBase ?? "https://api.github.com").replace(/\/+$/, "");
    const apiUrl = `${apiBase}/repos/${repo.owner}/${repo.repo}/releases/latest`;

    let releaseResponse: IGitHubFetchResponse;
    try {
        releaseResponse = await params.fetch(apiUrl, {
            headers: {
                "User-Agent": userAgent,
                Accept: "application/vnd.github+json",
            },
            signal: makeTimeoutSignal(timeoutMs),
        });
    } catch (error) {
        return {
            status: "fallback",
            reason: "network",
            message: `访问 GitHub 失败：${errorMessage(error)}`,
        };
    }

    const status = releaseResponse.status;
    if (status === 401) {
        return { status: "fallback", reason: "unauthorized", message: "GitHub 拒绝了请求（401）" };
    }
    if (status === 404) {
        return {
            status: "fallback",
            reason: "no-release",
            message: "没有找到该仓库的 Release（404）",
        };
    }
    if (status === 403 || status === 429) {
        const remaining = readHeader(releaseResponse, "x-ratelimit-remaining");
        if (status === 429 || remaining === "0") {
            return {
                status: "fallback",
                reason: "rate-limited",
                message: "GitHub 接口触发限流（429/403），请稍后再试",
            };
        }
        return { status: "fallback", reason: "forbidden", message: "GitHub 拒绝访问（403）" };
    }
    if (!releaseResponse.ok) {
        return {
            status: "fallback",
            reason: "http-error",
            message: `GitHub 返回 HTTP ${status}`,
        };
    }

    let releaseBody = "";
    try {
        releaseBody = await releaseResponse.text();
    } catch (error) {
        return {
            status: "fallback",
            reason: "network",
            message: `读取 Release 信息失败：${errorMessage(error)}`,
        };
    }

    let releaseJson: { tag_name?: unknown; assets?: IGitHubReleaseAsset[] };
    try {
        releaseJson = JSON.parse(releaseBody);
    } catch {
        return {
            status: "fallback",
            reason: "no-release",
            message: "Release 信息不是合法的 JSON",
        };
    }

    const picked = selectReleaseJsAsset(releaseJson?.assets ?? []);
    if (picked.ok === false) {
        if (picked.reason === "no-asset") {
            return {
                status: "fallback",
                reason: "no-asset",
                message: "该 Release 里没有 .js 脚本",
            };
        }
        return {
            status: "fallback",
            reason: "ambiguous-asset",
            message: "该 Release 里有多个 .js 文件，无法确定该用哪个",
        };
    }

    let assetResponse: IGitHubFetchResponse;
    try {
        assetResponse = await params.fetch(picked.asset.url, {
            headers: { "User-Agent": userAgent, Accept: "*/*" },
            signal: makeTimeoutSignal(timeoutMs),
        });
    } catch (error) {
        return {
            status: "fallback",
            reason: "network",
            message: `下载脚本失败：${errorMessage(error)}`,
        };
    }
    if (!assetResponse.ok) {
        return {
            status: "fallback",
            reason: "http-error",
            message: `下载脚本失败：HTTP ${assetResponse.status}`,
        };
    }

    let code = "";
    try {
        code = await assetResponse.text();
    } catch (error) {
        return {
            status: "fallback",
            reason: "network",
            message: `读取脚本内容失败：${errorMessage(error)}`,
        };
    }
    if (!code || !code.trim()) {
        return {
            status: "fallback",
            reason: "empty-download",
            message: "下载到的脚本内容为空",
        };
    }
    if (!isParsableScript(code)) {
        return {
            status: "fallback",
            reason: "invalid-script",
            message: "下载到的内容不是可解析的音源脚本",
        };
    }

    const version = typeof releaseJson?.tag_name === "string" ? releaseJson.tag_name : undefined;
    const current = normalizeVersion(params.currentVersion);
    const remote = normalizeVersion(version);
    // 无法拿到任何一方版本时，保守地认为「有新版本」（宁可让用户覆盖一次）
    const updateAvailable = !current || !remote || current !== remote;

    return {
        status: "resolved",
        code,
        assetName: picked.asset.name,
        version,
        updateAvailable,
    };
}

/** 把未知异常转成可读文案 */
export function errorMessage(error: unknown): string {
    if (error instanceof Error) {
        return error.message;
    }
    return String(error);
}

/**
 * 串行执行一批任务（批量检查更新用）。
 *
 * - **严格串行**：上一个 `handler` resolve 后才开始下一个，避免并发打爆 GitHub 限流；
 * - 可在任务间加固定延迟（对 GitHub 二级限流更友好，单测传 0 即可）；
 * - `sleep` 可注入，避免单测真的等待。
 *
 * @param items 任务项
 * @param handler 逐项处理（可 await）
 * @param options 延迟与 sleep 注入
 */
export async function runSerialUpdates<T>(
    items: T[],
    handler: (item: T, index: number) => Promise<void>,
    options?: { delayMs?: number; sleep?: (ms: number) => Promise<void> },
): Promise<void> {
    const list = Array.isArray(items) ? items : [];
    const delayMs = typeof options?.delayMs === "number" && options.delayMs > 0 ? options.delayMs : 0;
    const sleep =
        options?.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

    for (let index = 0; index < list.length; index++) {
        // eslint-disable-next-line no-await-in-loop
        await handler(list[index], index);
        if (delayMs > 0 && index < list.length - 1) {
            // eslint-disable-next-line no-await-in-loop
            await sleep(delayMs);
        }
    }
}
