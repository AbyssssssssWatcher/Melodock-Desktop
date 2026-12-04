/**
 * @file source-registry/main/index.ts
 * @description
 * 音源注册表（T06）：**音源信息的唯一真源**。
 *
 * 职责：
 * 1. `setup()`：扫 `userData/wujie-sources/` → 逐个注册进 `LxRuntime` → 回放用户偏好（启用/排序）；
 * 2. 查询：`getAllScripts()` / `getAllSources()` / `resolveByPlatform()`；
 * 3. 变更：三个导入入口、卸载、启停、排序 —— 全部**立即生效且持久化**。
 *
 * 分层与可测性：
 * - 本文件**不 import electron / Dexie**，依赖全部通过 `createSourceRegistry()` 注入，
 *   因此可以在 Node 里直接跑单测（`npx tsx --test`）；
 * - electron 相关（`app.getPath` / `ipcMain` / `AppConfig`）在 `./ipc.ts`，与 T07 的
 *   `lx-runtime/main/ipc.ts` 保持同一套做法。
 *
 * 与 `LxRuntime` 的关系：**本模块是上层**。运行时只管「脚本能不能跑、源有哪些」，
 * 注册表管「用户导入了什么、源怎么排序、保存在哪」。注册表不改运行时的内部状态，
 * 只调用它的公开方法（`registerScript` / `removeScript` / `enableSource` / `setSourceOrder`）。
 */

import { ScriptInstaller, type IInstallResult, type IRegistryMetaStore, type IScriptRuntimeLike } from "./installer";
import { SourceStorage } from "./storage";
import { parseScriptMeta } from "./parse-script-meta";
import type { IBatchImportSummary } from "./batch-import";
import {
    defaultGitHubFetch,
    resolveGitHubUpdate,
    type GitHubFetchLike,
    type IGitHubUpdateOutcome,
} from "./github-update";

/**
 * MF 插件源的固定排序基数（**运行期常量**，不是类型）。
 *
 * lx 源的 `order` 从 0 开始，MF 源从这个基数往后排 —— 两类源永不混排（D-28）。
 */
export const MF_SOURCE_ORDER = 9999;

/**
 * P3：平台基线的默认顺序（与 `lx-runtime/main/platform-priority.ts` 的 `UNIVERSAL_POOL` 一致）。
 *
 * 这里单独定义是为了让 source-registry 不依赖 lx-runtime 的实现模块（保持纯逻辑可测）。
 * 若将来基线顺序调整，两处需同步（已有单测锁定两处一致）。
 *
 * T5a：末尾追加 `mg`（咪咕）。它只作自身平台 / 兜底候选（无搜索适配器，不进
 * `CROSS_MATCH_TARGETS`），但必须出现在平台路由的基线里，否则咪咕的歌连自身平台都排不进来。
 */
export const DEFAULT_PLATFORM_ROUTE_ORDER: readonly string[] = [
    "wy",
    "tx",
    "kg",
    "kw",
    "qishui",
    "bodian",
    "mg",
];

/** 注册表依赖（生产在 `./ipc.ts` 里组装，单测直接注入内存实现） */
export interface ISourceRegistryDeps {
    storage: SourceStorage;
    runtime: IScriptRuntimeLike;
    meta: IRegistryMetaStore;
    /** 网络抓取（URL 导入；不传则用 curl-等价的 fetch 实现） */
    fetchText?: (url: string) => Promise<string>;
    /** 时间戳注入（测试用） */
    now?: () => number;
    /** GitHub 更新请求实现（P7；不传则用全局 fetch，测试注入假实现） */
    githubFetch?: GitHubFetchLike;
    /** GitHub API 基址（默认官方；测试可指向本地） */
    githubApiBase?: string;
    /** GitHub 请求 User-Agent（默认 MeloDock-SourceUpdater/1.0） */
    githubUserAgent?: string;
    /** GitHub 请求超时（毫秒，默认 15000） */
    githubTimeoutMs?: number;
    /** 日志 */
    logger?: {
        info(message: string, extra?: unknown): void;
        warn(message: string, extra?: unknown): void;
        error(message: string, extra?: unknown): void;
    };
    /**
     * P3：读取平台/平台内源路由（生产 = `AppConfig.getConfig("private.sourceRouting")`）。
     * 不传 = 视为未配置（归一化为默认值，运行时按历史顺序）。
     */
    getRouting?: () => ISource.ISourceRoutingConfig | null | undefined;
    /** P3：写入路由（生产 = `AppConfig.setConfig`） */
    setRouting?: (routing: ISource.ISourceRoutingConfig) => void;
}

/** `setup()` 的结果（供报告与启动日志） */
export interface ISetupResult {
    /** 扫描到的脚本文件数 */
    scanned: number;
    /** 本次新注册的数量（幂等：第二次调用为 0） */
    registered: number;
    /** 因为已在运行时里而跳过的数量 */
    skipped: number;
    /** 失败脚本数（`state="error"`，不影响其它脚本） */
    failed: number;
    /** 耗时（毫秒） */
    elapsedMs: number;
}

/** 视图组装结果（lx 源在前、MF 插件源固定置底） */
export interface ISourceView {
    scripts: ISource.IScript[];
    sources: ISource.IScriptSource[];
}

/**
 * 把 lx 源与 MF 插件源合并成一份 UI 视图。
 *
 * **为什么 MF 源必须置底、而不是与 lx 源同 `order` 混排**（D-28 / 验收 8）：
 * MF 插件跑在渲染进程，参与不了主进程的 host 串行锁与流探测链路；
 * 一旦它插到 lx 序列中间，「同 host 串行」的前提就不成立了。
 *
 * @param lxSources 主进程注册表返回的 lx 源
 * @param mfSources 渲染进程收集到的 MF 插件源
 */
export function mergeSourceView(
    lxSources: ISource.IScriptSource[],
    mfSources: ISource.IScriptSource[] = [],
): ISource.IScriptSource[] {
    const lx = [...lxSources].sort((left, right) => left.order - right.order);
    const mf = mfSources.map((source, index) => ({
        ...source,
        kind: "mf" as const,
        order: MF_SOURCE_ORDER + index,
    }));
    return [...lx, ...mf];
}

/** 注册表 */
export class SourceRegistry {
    private readonly deps: ISourceRegistryDeps;
    private readonly installer: ScriptInstaller;
    private setupPromise: Promise<ISetupResult> | null = null;
    private lastSetupResult: ISetupResult | null = null;

    constructor(deps: ISourceRegistryDeps) {
        this.deps = deps;
        this.installer = new ScriptInstaller({
            storage: deps.storage,
            runtime: deps.runtime,
            meta: deps.meta,
            now: deps.now,
            fetchText: deps.fetchText,
            // W6：同名替换删除旧版必须走 uninstallScript，才能连带清理 sourceMeta
            removeScript: (scriptId) => this.uninstallScript(scriptId),
            logger: deps.logger,
        });
    }

    /** 当前时间 */
    private get now(): number {
        return (this.deps.now ?? Date.now)();
    }

    /**
     * 启动时调用：扫描目录 → 加载全部脚本 → 回放用户偏好。
     *
     * **幂等**：重复调用复用第一次的 Promise（并发调用安全），已注册的脚本不会重复注册。
     *
     * @returns 首次调用的扫描结果
     */
    public setup(): Promise<ISetupResult> {
        if (!this.setupPromise) {
            this.setupPromise = this.runSetup().catch((error) => {
                // 失败不缓存，允许下次重试
                this.setupPromise = null;
                throw error;
            });
        }
        return this.setupPromise;
    }

    private async runSetup(): Promise<ISetupResult> {
        const startedAt = this.now;
        await this.deps.storage.ensureDir();
        const files = await this.deps.storage.listScriptFiles();
        const existing = new Set(this.deps.runtime.getScriptList().map((item) => item.scriptId));
        const scriptMeta = { ...this.deps.meta.getScriptMeta() };

        let registered = 0;
        let skipped = 0;
        let failed = 0;
        /** 元信息（介绍/更新地址/hash）有变化，结束时要落盘 */
        let metaDirty = false;

        for (const file of files) {
            if (existing.has(file.scriptId)) {
                // 幂等：第二次 setup 或热重载走了同一路径
                skipped++;
                continue;
            }
            const code = await this.deps.storage.readScript(file.scriptId);
            if (code === null) {
                skipped++;
                continue;
            }
            let info;
            try {
                // 从脚本头部 JSDoc 取名字/作者/版本。
                // inited 事件里没有这些字段，不解析的话 UI 上只能显示内部 id。
                const meta = parseScriptMeta(code);
                info = await this.deps.runtime.registerScript({
                    scriptId: file.scriptId,
                    // 拿到就用自己的名字，拿不到才退回 id
                    name: meta.name ?? file.scriptId,
                    author: meta.author,
                    version: meta.version,
                    code,
                    path: file.filePath,
                });

                // 把名字/作者/版本/介绍/更新地址一起落库，UI 和更新检查都要用。
                //
                // 关键：这里**不能**判断「条目已存在才更新」。
                // 首次导入时 scriptMeta 里还没有这条记录，旧写法会把
                // @description / @updateUrl 全部丢掉 —— 表现就是卡片上没有作者介绍、
                // 点「检查更新」提示「这个脚本没声明更新地址」。
                const previous: Partial<ISource.IScriptMetaEntry> =
                    scriptMeta[file.scriptId] ?? {};
                scriptMeta[file.scriptId] = {
                    ...previous,
                    author: meta.author ?? previous.author,
                    version: meta.version ?? previous.version,
                    description: meta.description ?? previous.description,
                    updateUrl: meta.updateUrl ?? previous.updateUrl,
                    hash: previous.hash ?? SourceStorage.computeHash(code),
                    order: previous.order ?? Object.keys(scriptMeta).length,
                    installedAt: previous.installedAt ?? this.now,
                };
                metaDirty = true;
            } catch (error) {
                // 单个脚本失败绝不影响其它脚本（验收 5）
                failed++;
                this.deps.logger?.warn("脚本加载失败（已跳过）", {
                    scriptId: file.scriptId,
                    message: error instanceof Error ? error.message : String(error),
                });
                continue;
            }
            registered++;
            if (info.state === "error") {
                failed++;
            }
        }

        if (metaDirty || Object.keys(scriptMeta).length) {
            this.deps.meta.setScriptMeta(scriptMeta);
        }
        // 回放用户偏好（启用 + 排序）
        this.applyPreferencesToRuntime();

        const result: ISetupResult = {
            scanned: files.length,
            registered,
            skipped,
            failed,
            elapsedMs: this.now - startedAt,
        };
        this.lastSetupResult = result;
        this.deps.logger?.info("音源注册表初始化完成", result);
        return result;
    }

    /**
     * 把持久化的偏好推给运行时。
     *
     * 顺序：源级 `order` 按升序生成 `orderedSourceIds`；`enabled=false` 的源逐个关掉。
     * **必须在 `setup()` 之后调用**，否则运行时还不知道这些源。
     */
    private applyPreferencesToRuntime(): void {
        const sourceMeta = this.deps.meta.getSourceMeta();
        const sources = this.deps.runtime.getScriptList().flatMap((script) => script.sources);

        for (const source of sources) {
            const pref = sourceMeta[source.sourceId];
            if (pref?.enabled !== undefined && this.deps.runtime.enableSource) {
                this.deps.runtime.enableSource(source.sourceId, pref.enabled);
            }
        }

        const ordered = sources
            .map((source) => ({
                sourceId: source.sourceId,
                order: sourceMeta[source.sourceId]?.order,
            }))
            .filter((item): item is { sourceId: string; order: number } => typeof item.order === "number")
            .sort((left, right) => left.order - right.order)
            .map((item) => item.sourceId);
        if (ordered.length && this.deps.runtime.setSourceOrder) {
            this.deps.runtime.setSourceOrder(ordered);
        }

        // P3+P4：把路由配置（平台顺序 / 平台内源顺序）同步推给运行时（即时生效）
        this.applyRoutingToRuntime();
    }

    /**
     * 归一化排序模式（UI V2：只剩一种自动 + 手动）。
     *
     * **历史 `auto_latency` 一次性迁移为 `auto_success`**：界面上已不存在
     * 「按平均延迟」选项，若继续把它原样写进引擎，用户看到的「自动模式」
     * 与实际取址口径（延迟优先）就会不一致。`rank.ts` 仍保留该类型只是
     * 为了避免无谓地改动引擎与历史测试；持久层不再产生它。
     *
     * 脏值 / 未知值一律回落到 `auto_success`。
     *
     * @param mode 输入
     * @returns `"manual"` 或 `"auto_success"`
     */
    private normalizeRoutingMode(mode: unknown): ISource.SourceRoutingMode {
        return mode === "manual" ? "manual" : "auto_success";
    }

    /**
     * 归一化字符串数组（去空、去重、保留顺序）。
     *
     * @param value 输入
     * @returns 干净数组
     */
    private normalizeStringArray(value: unknown): string[] {
        if (!Array.isArray(value)) {
            return [];
        }
        const out: string[] = [];
        const seen = new Set<string>();
        for (const item of value) {
            if (typeof item !== "string") {
                continue;
            }
            const trimmed = item.trim();
            if (!trimmed || seen.has(trimmed)) {
                continue;
            }
            seen.add(trimmed);
            out.push(trimmed);
        }
        return out;
    }

    /**
     * 归一化路由配置（P3+P4）。
     *
     * - `platformRoute`：模式归一（`manual` 保留，其余含历史 `auto_latency` 一律
     *   `auto_success`）、manualOrder 缺省 = 基线七平台（含 mg）、enabled 只保留布尔值；
     * - `platformSource`：每个平台同样只允许 `manual` / `auto_success`
     *   （历史 `auto_latency` 一次性迁移）；缺省平台补
     *   `{ mode: "auto_success", manualOrder: <该平台现有源基线 order> }`；
     *   已有平台但 `manualOrder` 为空时同样补基线。
     *
     * **只读归一化，不写盘**；`setRouting` 才会持久化。
     *
     * @param raw 原始配置（可能为空 / 脏）
     * @returns 归一化配置
     */
    private normalizeRouting(
        raw: ISource.ISourceRoutingConfig | null | undefined,
    ): ISource.ISourceRoutingConfig {
        // 当前各平台的源（按旧 order 升序 = 基线顺序）
        const baselineByPlatform = new Map<string, Array<{ sourceId: string; order: number }>>();
        for (const script of this.deps.runtime.getScriptList()) {
            for (const source of script.sources) {
                const platform = String(source.sourceKey ?? "").trim();
                if (!platform) {
                    continue;
                }
                const list = baselineByPlatform.get(platform) ?? [];
                list.push({ sourceId: source.sourceId, order: Number(source.order ?? 0) });
                baselineByPlatform.set(platform, list);
            }
        }
        const baselineOrderOf = (platform: string): string[] =>
            (baselineByPlatform.get(platform) ?? [])
                .slice()
                .sort((left, right) => left.order - right.order)
                .map((item) => item.sourceId);

        const rawRoute = raw?.platformRoute;
        const routeManualOrder = this.normalizeStringArray(rawRoute?.manualOrder);
        const enabled: Record<string, boolean> = {};
        if (rawRoute?.enabled && typeof rawRoute.enabled === "object") {
            for (const [platform, value] of Object.entries(rawRoute.enabled)) {
                if (typeof value === "boolean") {
                    enabled[platform] = value;
                }
            }
        }

        const platformSource: Record<string, ISource.IPlatformSourceSetting> = {};
        if (raw?.platformSource && typeof raw.platformSource === "object") {
            for (const [platform, setting] of Object.entries(raw.platformSource)) {
                const key = String(platform ?? "").trim();
                if (!key) {
                    continue;
                }
                platformSource[key] = {
                    mode: this.normalizeRoutingMode(setting?.mode),
                    manualOrder: this.normalizeStringArray(setting?.manualOrder),
                };
            }
        }
        // 每个「当前存在源」的平台补齐基线 manualOrder（缺项由 rankSources 追加末尾）
        for (const platform of baselineByPlatform.keys()) {
            const existing = platformSource[platform];
            if (!existing) {
                platformSource[platform] = {
                    mode: "auto_success",
                    manualOrder: baselineOrderOf(platform),
                };
            } else if (existing.manualOrder.length === 0) {
                existing.manualOrder = baselineOrderOf(platform);
            }
        }

        return {
            version: 1,
            platformRoute: {
                mode: this.normalizeRoutingMode(rawRoute?.mode),
                manualOrder:
                    routeManualOrder.length > 0
                        ? routeManualOrder
                        : [...DEFAULT_PLATFORM_ROUTE_ORDER],
                enabled,
            },
            platformSource,
        };
    }

    /**
     * 读取路由配置（归一化后；不写盘）。
     *
     * @returns 路由配置
     */
    public getRouting(): ISource.ISourceRoutingConfig {
        return this.normalizeRouting(this.deps.getRouting?.() ?? null);
    }

    /**
     * 写入路由配置并**立即**推给 `LxRuntime`（不需要重启）。
     *
     * @param routing 新配置
     * @returns 归一化后实际生效的配置
     */
    public setRouting(routing: ISource.ISourceRoutingConfig): ISource.ISourceRoutingConfig {
        const normalized = this.normalizeRouting(routing);
        this.deps.setRouting?.(normalized);
        this.applyRoutingToRuntime(normalized);
        return normalized;
    }

    /**
     * 把路由配置推给运行时（即时生效）。
     *
     * @param routing 归一化配置；不传则重新读取
     */
    private applyRoutingToRuntime(routing?: ISource.ISourceRoutingConfig): void {
        const effective = routing ?? this.getRouting();
        this.deps.runtime.setSourceRouting?.(effective);
    }

    /** 上一次 `setup()` 的结果（未调用过为 null） */
    public getSetupResult(): ISetupResult | null {
        return this.lastSetupResult;
    }

    /**
     * 取全部脚本（含 `state="error"` 的；按脚本级 `order` 再按名字排序）。
     *
     * @returns 脚本列表（可直接过 IPC）
     */
    public getAllScripts(): ISource.IScript[] {
        const scriptMeta = this.deps.meta.getScriptMeta();
        const sourceMeta = this.deps.meta.getSourceMeta();
        return this.deps.runtime
            .getScriptList()
            .map((info) => this.toScript(info, scriptMeta, sourceMeta))
            .sort((left, right) => {
                const leftOrder = scriptMeta[left.scriptId]?.order ?? Number.MAX_SAFE_INTEGER;
                const rightOrder = scriptMeta[right.scriptId]?.order ?? Number.MAX_SAFE_INTEGER;
                return leftOrder - rightOrder || left.name.localeCompare(right.name);
            });
    }

    /**
     * 取全部源（跨脚本拍平，`kind` 全为 `"lx"`）。
     *
     * MF 插件源**不在这里**：它们只存在于渲染进程，由 `mergeSourceView()` 在视图层合并（D-28）。
     *
     * @returns 源列表（按 `order` 升序）
     */
    public getAllSources(): ISource.IScriptSource[] {
        const scripts = this.getAllScripts();
        return scripts
            .flatMap((script) => script.sources)
            .sort((left, right) => left.order - right.order);
    }

    /**
     * 组装 UI 视图：lx 源在前、MF 插件源固定置底（D-28）。
     *
     * @param mfSources 渲染进程收集到的 MF 插件源（主进程看不到它们）
     */
    public getSourceView(mfSources: ISource.IScriptSource[] = []): ISource.IScriptSource[] {
        return mergeSourceView(this.getAllSources(), mfSources);
    }

    /**
     * 取某平台可用的源（换源顺序 = `order` 升序）。
     *
     * @param platform 平台 key
     * @param action 需要的 action（默认 `musicUrl`）
     */
    public resolveByPlatform(platform: PlatformKey, action = "musicUrl"): ISource.IScriptSource[] {
        return this.getAllSources()
            .filter(
                (source) =>
                    source.sourceKey === platform &&
                    source.enabled &&
                    source.actions.includes(action),
            )
            .sort((left, right) => left.order - right.order);
    }

    /**
     * 从本地文件导入。
     *
     * @param filePath 脚本文件路径
     */
    public async installFromLocalFile(filePath: string): Promise<IInstallResult> {
        const result = await this.installer.installFromLocalFile(filePath);
        this.afterInstall(result);
        return result;
    }

    /**
     * 从本地**多个文件**批量导入（多选）。
     *
     * @param filePaths 脚本文件路径列表
     */
    public async installFromLocalFiles(filePaths: string[]): Promise<IBatchImportSummary> {
        const summary = await this.installer.installFromLocalFiles(filePaths);
        // 批量导入后统一回放偏好（新增的源需要在运行时里有位置）
        this.applyPreferencesToRuntime();
        return summary;
    }

    /**
     * 从 zip 压缩包导入（只解 `.js` / `.json`、防 zip slip）。
     *
     * @param zipPath zip 文件绝对路径
     */
    public async installFromZipFile(zipPath: string): Promise<IBatchImportSummary> {
        const summary = await this.installer.installFromZipFile(zipPath);
        this.applyPreferencesToRuntime();
        return summary;
    }

    /**
     * 从本地**文件夹**导入（递归找 `.js` / `.json`，逐个入库、单个失败不中断）。
     *
     * @param folderPath 文件夹绝对路径
     */
    public async installFromFolder(folderPath: string): Promise<IBatchImportSummary> {
        const summary = await this.installer.installFromFolder(folderPath);
        this.applyPreferencesToRuntime();
        return summary;
    }

    /**
     * 从 URL 导入。
     *
     * @param url 脚本地址
     */
    public async installFromUrl(url: string): Promise<IInstallResult> {
        const result = await this.installer.installFromUrl(url);
        this.afterInstall(result);
        return result;
    }

    /**
     * 从原始代码导入。
     *
     * @param code 源码
     * @param origin 来源
     * @param originPath 来源路径/URL
     */
    public async installFromRawCode(
        code: string,
        origin: ISource.ScriptOrigin = "raw",
        originPath?: string,
    ): Promise<IInstallResult> {
        const result = await this.installer.installFromRawCode(code, origin, originPath);
        this.afterInstall(result);
        return result;
    }

    /** 导入后回放偏好（新源的 order 需要在运行时里也有个位置） */
    private afterInstall(_result: IInstallResult): void {
        this.applyPreferencesToRuntime();
    }

    /**
     * 检查并（在可更新时）自动更新一个脚本的 GitHub 版本（P7 一键更新）。
     *
     * 单个「检查更新」与「检查全部更新」共用本方法（批量由渲染层串行调用）。
     *
     * 流程：
     * 1. 取脚本的 `updateUrl`（缺省 → `no-update-url`）；
     * 2. 解析为标准 GitHub 仓库 → 调 release API → 下载并校验 `.js`；
     * 3. 有新版本 → `updateFromCode()` 原地覆盖并保留元信息；
     * 4. 任一步失败 → 返回 `fallback`（由渲染层打开浏览器），**绝不覆盖本地脚本**。
     *
     * @param scriptId 脚本 id
     */
    public async updateScriptFromGitHub(scriptId: string): Promise<IGitHubUpdateOutcome> {
        const script = this.getAllScripts().find((item) => item.scriptId === scriptId);
        if (!script) {
            return {
                status: "fallback",
                reason: "no-update-url",
                message: "脚本不存在",
            };
        }
        if (!script.updateUrl) {
            return {
                status: "fallback",
                reason: "no-update-url",
                message: "这个脚本没有声明更新地址",
            };
        }

        const outcome = await resolveGitHubUpdate({
            updateUrl: script.updateUrl,
            currentVersion: script.version,
            fetch: this.deps.githubFetch ?? defaultGitHubFetch,
            userAgent: this.deps.githubUserAgent ?? "MeloDock-SourceUpdater/1.0",
            timeoutMs: this.deps.githubTimeoutMs ?? 15000,
            apiBase: this.deps.githubApiBase,
        });

        if (outcome.status !== "resolved") {
            return outcome;
        }
        // 已经是最新版本：不覆盖（但仍已完成 release/asset 的下载与校验）
        if (!outcome.updateAvailable) {
            return outcome;
        }

        try {
            const applyResult = await this.installer.updateFromCode(scriptId, outcome.code);
            this.applyPreferencesToRuntime();
            return { ...outcome, applyResult };
        } catch (error) {
            return {
                status: "error",
                message: error instanceof Error ? error.message : String(error),
            };
        }
    }

    /**
     * 卸载脚本。
     *
     * **只清理**：运行时实例 + 脚本文件 + `scriptMeta` + `sourceMeta`。
     * **绝不碰**歌单表与播放历史（验收 4）—— 歌单里的 `musicItem.platform` 可能还指向这个源，
     * 但那是「取址时会找不到源（`noSource`）」的正常降级，不是数据损坏。
     *
     * @param scriptId 脚本 id
     */
    public async uninstallScript(scriptId: string): Promise<void> {
        SourceStorage.assertValidScriptId(scriptId);
        const script = this.deps.runtime.getScriptList().find((item) => item.scriptId === scriptId);
        this.deps.runtime.removeScript(scriptId);
        await this.deps.storage.removeScript(scriptId);

        const scriptMeta = { ...this.deps.meta.getScriptMeta() };
        delete scriptMeta[scriptId];
        this.deps.meta.setScriptMeta(scriptMeta);

        const sourceMeta = { ...this.deps.meta.getSourceMeta() };
        for (const source of script?.sources ?? []) {
            delete sourceMeta[source.sourceId];
        }
        this.deps.meta.setSourceMeta(sourceMeta);
    }

    /**
     * 启用/禁用一个源（**立即生效**，PRD P0-2 验收 2）。
     *
     * @param sourceId 源 id
     * @param enabled 是否启用
     */
    public async setSourceEnabled(sourceId: string, enabled: boolean): Promise<void> {
        const exists = this.getAllSources().some((source) => source.sourceId === sourceId);
        if (!exists) {
            throw new Error(`源不存在：${sourceId}`);
        }
        if (this.deps.runtime.enableSource) {
            this.deps.runtime.enableSource(sourceId, enabled);
        }
        const sourceMeta = { ...this.deps.meta.getSourceMeta() };
        sourceMeta[sourceId] = { ...(sourceMeta[sourceId] ?? {}), enabled };
        this.deps.meta.setSourceMeta(sourceMeta);
    }

    /**
     * 设置源顺序（`orderedSourceIds` 里没出现的源排在后面，保持原相对顺序）。
     *
     * @param orderedSourceIds 源 id 顺序
     */
    /**
     * 调整**脚本**顺序（音源管理页的上下箭头用这个）。
     *
     * 注意别和 `setSourceOrder` 混了：
     * - `setScriptOrder` 决定的是管理页里的卡片顺序、以及同一平台下
     *   优先试哪个脚本；
     * - `setSourceOrder` 决定的是单个源的顺序。
     * 页面列表是按脚本 order 排的，所以调源 order 不会让卡片动。
     *
     * @param orderedScriptIds 按新优先级排列的脚本 id
     */
    public async setScriptOrder(orderedScriptIds: string[]): Promise<void> {
        const list = Array.isArray(orderedScriptIds) ? orderedScriptIds : [];
        const scriptMeta = { ...this.deps.meta.getScriptMeta() };
        list.forEach((scriptId, index) => {
            const entry = scriptMeta[scriptId];
            // 只改已存在的条目：hash 是必填字段，凭空造一个会破坏判重
            if (entry) {
                scriptMeta[scriptId] = { ...entry, order: index };
            }
        });
        this.deps.meta.setScriptMeta(scriptMeta);

        // 顺带把源级 order 也按脚本顺序重排，保证取址时用的顺序与界面一致
        const sourceMeta = { ...this.deps.meta.getSourceMeta() };
        // 先按旧顺序取出每个脚本内的相对顺序（脚本内部顺序不因卡片移动而变化）
        const currentSources = this.getAllSources();
        let cursor = 0;
        for (const scriptId of list) {
            const insideScript = currentSources
                .filter((source) => source.scriptId === scriptId)
                .sort((left, right) => left.order - right.order);
            for (const source of insideScript) {
                sourceMeta[source.sourceId] = {
                    ...(sourceMeta[source.sourceId] ?? {}),
                    order: cursor++,
                };
            }
        }
        this.deps.meta.setSourceMeta(sourceMeta);

        // 推给运行时：用刚算好的 sourceMeta 排序。
        // 这里只取一次快照（currentSources），避免循环里反复调 getAllSources
        if (this.deps.runtime.setSourceOrder) {
            const orderedIds = currentSources
                .map((source) => ({
                    sourceId: source.sourceId,
                    order: sourceMeta[source.sourceId]?.order ?? source.order,
                }))
                .sort((left, right) => left.order - right.order)
                .map((item) => item.sourceId);
            this.deps.runtime.setSourceOrder(orderedIds);
        }
    }

    public async setSourceOrder(orderedSourceIds: string[]): Promise<void> {
        const list = Array.isArray(orderedSourceIds) ? orderedSourceIds : [];
        if (this.deps.runtime.setSourceOrder) {
            this.deps.runtime.setSourceOrder(list);
        }
        const sourceMeta = { ...this.deps.meta.getSourceMeta() };
        const current = this.getAllSources();
        const orderedSet = new Set(list);
        // 未出现的源：保持其原有 order 排队（避免用户只拖了两个就把其它源打乱）
        const rest = current
            .filter((source) => !orderedSet.has(source.sourceId))
            .sort((left, right) => left.order - right.order)
            .map((source) => source.sourceId);
        [...list, ...rest].forEach((sourceId, index) => {
            sourceMeta[sourceId] = { ...(sourceMeta[sourceId] ?? {}), order: index };
        });
        this.deps.meta.setSourceMeta(sourceMeta);
    }

    /**
     * 运行时信息 + 元数据 → 可序列化的 `IScript`。
     *
     * @param info 运行时脚本信息
     * @param scriptMeta 脚本元数据
     * @param sourceMeta 源元数据
     */
    private toScript(
        info: IScriptRuntimeInfoLikeAlias,
        scriptMeta: ISource.IScriptMeta,
        sourceMeta: ISource.ISourceMeta,
    ): ISource.IScript {
        const meta = scriptMeta[info.scriptId];
        const sources: ISource.IScriptSource[] = info.sources.map((source, index) => {
            const pref = sourceMeta[source.sourceId];
            return {
                sourceId: source.sourceId,
                scriptId: info.scriptId,
                sourceKey: source.sourceKey,
                displayName: source.displayName || source.sourceKey,
                kind: "lx",
                actions: Array.isArray(source.actions) ? source.actions : [],
                qualities: Array.isArray(source.qualities) ? source.qualities : [],
                enabled: pref?.enabled ?? source.enabled,
                // 源级 order 优先用用户偏好；否则用运行时给的先后
                order: pref?.order ?? source.order ?? index,
            };
        });
        return {
            scriptId: info.scriptId,
            name: info.name,
            kind: "lx",
            author: info.author ?? meta?.author,
            version: info.version ?? meta?.version,
            description: meta?.description,
            updateUrl: meta?.updateUrl,
            state: info.state,
            errorMessage: info.errorMessage,
            hash: meta?.hash ?? "",
            origin: meta?.origin,
            originUrl: meta?.originUrl,
            installedAt: meta?.installedAt,
            updatedAt: meta?.updatedAt,
            unknownApiAccess: info.unknownApiAccess,
            sources,
        };
    }
}

/** 别名：避免 index.ts 直接依赖 installer 的内部类型名 */
type IScriptRuntimeInfoLikeAlias = ReturnType<IScriptRuntimeLike["getScriptList"]>[number];

/**
 * 生产用的注册表工厂（在 `./ipc.ts` 里注入 electron 相关依赖）。
 *
 * @param deps 依赖
 */
export function createSourceRegistry(deps: ISourceRegistryDeps): SourceRegistry {
    return new SourceRegistry(deps);
}

export type { IInstallResult } from "./installer";
export { ScriptInstaller } from "./installer";
export { SourceStorage, SOURCE_DIR_NAME } from "./storage";
export type { IRegistryMetaStore, IScriptRuntimeLike } from "./installer";
export type {
    IBatchImportSummary,
    IBatchImportItem,
    IExtractSummary,
    IFolderScanSummary,
    ISourceScriptCandidate,
} from "./batch-import";
export type {
    IGitHubUpdateOutcome,
    IGitHubUpdateResolved,
    IGitHubUpdateFallback,
    IGitHubUpdateError,
    IGitHubFallbackReason,
} from "./github-update";
