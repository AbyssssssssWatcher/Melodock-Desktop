/**
 * @file lx-runtime/main/index.ts
 * @description
 * 落雪运行时**门面**（ARCHITECTURE §3，T07 正式实现）。
 *
 * ## 职责边界
 * - **负责**：多脚本共存、脚本内多源（1:N）、源级启用/排序、`init` 生命周期、
 *   三 action（musicUrl / lyric / pic）、取址编排（优先级 / 降档 / 换源 / 后缀拦截 / 探测 / 双缓存 / 熔断）、
 *   预加载队列。
 * - **不负责**：脚本落盘与导入（T06 `SourceRegistry`）、UI（T07 之外）、播放器接入（T08）、
 *   Dexie 与 `playFailures` 落库（渲染进程，§3.15）。
 *
 * ## 为什么 `index.ts` 不 import electron
 * IPC 注册单独放在 `ipc.ts`。这样本文件可以在纯 Node（`npx tsx`）里被验证脚本直接跑
 * —— T07 新增的 6 条验收（循环顺序 / 后缀拦截 / 双缓存 / 熔断）全是纯函数与注入式依赖，
 * 不该为跑测试而拉起 Electron。
 *
 * ## 多脚本共存的关键：`sourceId = ${scriptId}::${sourceKey}`
 * 两个脚本都声明 `wy` 时，它们是**两个独立的可管理单元**（各自的启用状态、熔断计数、排序）
 * 而 `musicItem.platform` 只存逻辑平台 key（`"wy"`），所以 `musicItem.platform` 与
 * `sourceKey` 天然对齐，DB 主键 `[platform+id]` 稳定（§2.3 / §3.6）。
 *
 * **例外（T5b）**：脚本可能把平台声明成别名（实测汽水脚本声明 `qs`，而歌曲 platform
 * 是 `qishui`）。所以「按平台取源」一律比较 `canonicalPlatformKey(sourceKey)` 得到的
 * `source.platform`（见 `common/platform-alias.ts`），`sourceKey` / `sourceId` 保持原值。
 */
import { LxScriptInstance } from "./script-instance";
import {
    resolveMusicUrl,
    WJ_ERROR_ALL_FAILED,
    LxPreemptedError,
    type IOrchestratorSource,
    type IResolveRequest,
} from "./resolve-orchestrator";
import { getResolveCache, clearResolveCache, type ResolveCache } from "./resolve-cache";
import { getSourceBreaker, resetSourceBreaker, type SourceBreaker } from "./source-breaker";
import { toMusicInfo } from "./music-info";
import { PreloadQueue, type PreloadCancelReason } from "./preload-queue";
import { clearCrossMatchCache } from "./cross-match";
import { clearProbeCache } from "../../media-probe/main/cache";
import type { ILxRuntimeScriptInfo, ILxRuntimeSource, IResolveAttempt, LxResolveResult } from "./script-types";
import { isResolveSuccess } from "./script-types";
import type { LxLogger } from "./sandbox";
import { MF_QUALITY_ANCHOR, type QualityWhenMissing } from "./quality-map";
import { LxStructuredError, LxErrorCode } from "./spike-runner";
import { rankPlatforms, rankSources, type IStatSummary, type RoutingMode } from "../../source-routing/rank";
import { getPlatformPriority, UNIVERSAL_POOL } from "./platform-priority";
import { DEFAULT_MIN_SAMPLES, ProbeCursor, type IProbeCandidate, type IProbeCursor } from "./probe-cursor";
import { canonicalPlatformKey } from "@/common/platform-alias";

/**
 * T4：轮换探测游标总开关。
 *
 * `false` 时**完全退回旧行为**（不计算候选、不注入探针、不记录调用），
 * 便于线上 hotfix / 回滚（计划 §7-2）。
 */
export const PROBE_CURSOR_ENABLED = true;

/** 注册脚本的参数 */
export interface IRegisterScriptParams {
    /** 脚本 id（不传则用 name 生成） */
    scriptId?: string;
    /** 展示名 */
    name: string;
    /** 脚本源码 */
    code: string;
    /** 作者 */
    author?: string;
    /** 脚本自报版本 */
    version?: string;
    /** 源文件路径（仅展示用） */
    path?: string;
}

/** 运行时构造参数 */
export interface ILxRuntimeOptions {
    /** 日志器 */
    logger?: LxLogger;
    /**
     * 代理策略。`false` = 直连。
     * **必须由设置页注入**，绝不读 `HTTP_PROXY` / `HTTPS_PROXY` 环境变量（§4.7a）。
     */
    proxy?: false | { protocol?: string; host: string; port: number };
    /**
     * 取址实时进度回调。
     *
     * 主进程靠它在「开始试某个源 / 成功 / 失败 / 整首结束」时通知渲染进程，
     * 「源」弹窗的逐行状态与失败日志都建立在这条流上。
     */
    onResolveProgress?: (event: import("./resolve-orchestrator").IResolveProgressEvent) => void;
    /**
     * P2：一次真实源请求的统计样本（成功 / 失败 / 超时）。
     *
     * 由 `resolveMusicUrl` 在 `resolveSourceOnce` 出口回调；音质探测已在编排层过滤，
     * 预加载计入。实现方应自行去抖落盘；**抛错会被吞掉，绝不影响播放**。
     */
    onSourceStat?: (sample: { sourceId: string; platform: string; ok: boolean; ms: number }) => void;
    /**
     * P2：读取当前统计摘要（源 / 平台两套，供自动排序使用）。
     *
     * 返回：
     * - `sources`：`sourceId → IStatSummary`（供 `rankSources`）
     * - `platforms`：`platform → IStatSummary`（供 `rankPlatforms`）
     *
     * 未提供 / 抛错都按「无样本」处理（退化为基线顺序，零行为变化）。
     */
    getSourceStatSummary?: () => {
        sources: Record<string, IStatSummary>;
        platforms: Record<string, IStatSummary>;
    };
    /**
     * 实际取址时的随机源（返回 `[0,1)`），仅用于自动排序中「成功率 / 延迟全等」时的平局。
     *
     * 由编排层在**真实取址**时传给 `rankSources` / `rankPlatforms`，让同权重源 / 平局平台
     * 随机轮换，避免排在前面的源长期霸占请求（计划 §3.3）。
     *
     * 默认 `Math.random`；UI 预览**不传**（稳定展示）。测试可注入固定序列以保证可复现。
     */
    rng?: () => number;
    /**
     * T4：轮换探测游标（不传则内部新建一个内存实例）。
     *
     * 注入点主要给单测观察 `noteAttempt`；业务侧保持默认即可。
     */
    probeCursor?: IProbeCursor;
    /** 同步段超时，默认 3000 */
    syncTimeoutMs?: number;
    /** inited 超时，默认 10000 */
    initedTimeoutMs?: number;
    /** 单次请求超时，默认 15000 */
    requestTimeoutMs?: number;
    /** 解析缓存（不传用全局单例） */
    resolveCache?: ResolveCache;
    /** 熔断器（不传用全局单例） */
    breaker?: SourceBreaker;
    /** 跨平台匹配实现（T11/T12 未就绪时不传 → 只试自身平台） */
    matchMusicItem?: (item: IResolveRequest["item"], target: string) => Promise<{
        matched: { platform: string; id: string } | null;
        code?: string;
        message: string;
    }>;
    /** 流探测实现（单测注入） */
    probe?: (url: string, opts?: { timeoutMs?: number; signal?: AbortSignal }) => Promise<{
        ok: boolean;
        verdict: string;
        status?: number;
        contentType?: string;
        verifiedAt?: number;
        fromCache: boolean;
        detail?: string;
    }>;
    /** 平台额外 id 数据解析（kg 的 hash / mg 的版权 id），由调用方按平台补 */
    getPlatformPayload?: (item: IResolveRequest["item"], platform: string) => Record<string, unknown> | undefined;
}

/** 歌词结果（与 `ILyric.ILyricSource` 结构兼容） */
export interface ILxLyricResult {
    /** 原始 LRC */
    rawLrc: string;
    /** 兼容字段 */
    lrc: string;
    /** 翻译 */
    translation?: string;
    /** 逐字：恒 undefined（§3.10，两家都拿不到） */
    wordByWord?: Array<{ t: number; d: number; text: string }>;
    /** 命中的源 */
    sourceId: string;
}

/**
 * 按平台内路由设置给编排层源排序（P4，纯函数，单测可直接调用）。
 *
 * - `setting` 缺省 / `auto_success` + 空 stats → 退化为 `baselineOrder`（即旧 `source.order`）；
 * - `manual` → `manualOrder` 里的在前，缺项按基线追加末尾；
 * - unknown 排序模式按 `auto_success` 处理。
 *
 * @param sources 已按旧 order 排好的源
 * @param setting 平台内排序设置
 * @param stats sourceId → 统计摘要（本轮传空）
 * @param rng 可选随机源（返回 `[0,1)`），仅用于「实际取址」时同权重源之间的随机平局；
 *            不传则平局退回 `baselineOrder`（旧确定性行为）。UI 预览不传，保证列表稳定。
 * @returns 排序后的源（不修改入参）
 */
export function orderOrchestratorSources(
    sources: IOrchestratorSource[],
    setting?: ISource.IPlatformSourceSetting | null,
    stats: Record<string, IStatSummary> = {},
    rng?: () => number,
): IOrchestratorSource[] {
    if (sources.length <= 1) {
        return [...sources];
    }
    const mode = (setting?.mode ?? "auto_success") as RoutingMode;
    const manualOrder = Array.isArray(setting?.manualOrder) ? setting.manualOrder : [];
    const ranked = rankSources({
        sources: sources.map((source) => ({ sourceId: source.sourceId, baselineOrder: source.order })),
        mode,
        manualOrder,
        stats,
        rng,
    });
    const byId = new Map(sources.map((source) => [source.sourceId, source]));
    const ordered: IOrchestratorSource[] = [];
    for (const sourceId of ranked) {
        const source = byId.get(sourceId);
        if (source) {
            ordered.push(source);
            byId.delete(sourceId);
        }
    }
    // 兜底：rankSources 理论上覆盖全部输入，防御性追加未命中项（不改变已排好的位置）
    for (const source of sources) {
        if (byId.has(source.sourceId)) {
            ordered.push(source);
        }
    }
    return ordered;
}

/**
 * 落雪运行时门面。
 *
 * 主进程单例（`getLxRuntime()`），IPC 由 `ipc.ts` 注册。
 */
export class LxRuntime {
    /** 脚本实例表：scriptId → instance */
    private readonly instances = new Map<string, LxScriptInstance>();

    /** 源级启用状态覆盖（sourceId → enabled），T06 持久化后由它注入 */
    private readonly sourceEnabledOverride = new Map<string, boolean>();

    /** 源级排序覆盖（sourceId → order） */
    private readonly sourceOrderOverride = new Map<string, number>();

    /**
     * P3+P4：平台 / 平台内源路由（由 `SourceRegistry` 推送）。
     *
     * `null` = 未配置 → 完全沿用历史行为（基线顺序、全部平台参与）。
     * 存储的是**归一化后的配置**（平台内 manualOrder 已按当前源基线补全）。
     */
    private sourceRouting: ISource.ISourceRoutingConfig | null = null;

    /** 技能配置 */
    private readonly options: ILxRuntimeOptions;

    private readonly resolveCache: ResolveCache;

    private readonly breaker: SourceBreaker;

    private readonly logger: LxLogger;

    /**
     * 实际取址时的随机源（默认 `Math.random`）。仅用于自动排序平局的随机轮换；
     * 每次调用返回新值，保证同一轮排序里各 entry 拿到不同的随机键。
     */
    private readonly rng: () => number;

    /**
     * T4：轮换探测游标（内存态，随运行时生命周期；不落盘）。
     *
     * 每次真实请求后 `noteAttempt`，每次取址前 `pickCold` 选出一个「最冷」源
     * 注入到候选首位，保证每个启用源在 N 次取址内都被调用过。
     */
    private readonly probeCursor: IProbeCursor;

    private preloadQueue: PreloadQueue | null = null;

    private currentQuality: IMusic.IQualityKey = "standard";

    private currentWhenMissing: QualityWhenMissing = "lower";

    private currentCrossPlatform = true;

    private preloadQueueSize = 2;

    public constructor(options: ILxRuntimeOptions = {}) {
        this.options = options;
        this.resolveCache = options.resolveCache ?? getResolveCache();
        this.breaker = options.breaker ?? getSourceBreaker();
        this.logger = options.logger ?? {
            info: () => undefined,
            warn: () => undefined,
            error: () => undefined,
            debug: () => undefined,
        };
        // 每次调用都取新随机值（不能用「只算一次再复用」的写法，否则同轮各 entry 同值 → 随机失效）
        this.rng = options.rng ?? (() => Math.random());
        this.probeCursor = options.probeCursor ?? new ProbeCursor();
    }

    // ------------------------------------------------------------------
    // 脚本生命周期
    // ------------------------------------------------------------------

    /**
     * 注册并初始化一个脚本。
     *
     * 初始化失败**不抛错**：脚本以 `state: "error"` 注册，不影响其它脚本（§3.5）。
     *
     * @param params 参数
     * @returns 脚本信息（含 `state` 与 `sources`）
     */
    public async registerScript(params: IRegisterScriptParams): Promise<ILxRuntimeScriptInfo> {
        const scriptId = String(params.scriptId ?? params.name ?? "").trim() || `script-${Date.now()}`;
        // 同 id 重复注册 = 升级：先释放旧实例，避免双份 timer
        if (this.instances.has(scriptId)) {
            this.removeScript(scriptId);
        }
        const instance = new LxScriptInstance({
            scriptId,
            name: params.name,
            code: params.code,
            filename: params.path ? params.path.split(/[\\/]/).pop() : `${scriptId}.js`,
            author: params.author,
            version: params.version,
            logger: this.logger,
            syncTimeoutMs: this.options.syncTimeoutMs,
            initedTimeoutMs: this.options.initedTimeoutMs,
            requestTimeoutMs: this.options.requestTimeoutMs,
            proxy: this.options.proxy,
        });
        this.instances.set(scriptId, instance);
        try {
            await instance.init();
        } catch (error) {
            this.logger.error("脚本初始化失败（已注册为 error，不影响其它脚本）", {
                scriptId,
                message: error instanceof Error ? error.message : String(error),
            });
        }
        return instance.getInfo();
    }

    /**
     * 卸载脚本（释放沙箱 + 清该脚本的源覆盖状态）。
     *
     * @param scriptId 脚本 id
     * @returns 是否确实移除了
     */
    public removeScript(scriptId: string): boolean {
        const instance = this.instances.get(scriptId);
        if (!instance) {
            return false;
        }
        for (const source of instance.getSources()) {
            this.sourceEnabledOverride.delete(source.sourceId);
            this.sourceOrderOverride.delete(source.sourceId);
            this.breaker.recordSuccess(source.sourceId);
        }
        instance.dispose();
        this.instances.delete(scriptId);
        return true;
    }

    /**
     * 重新初始化一个脚本（`state: "error"` 的脚本「重试」按钮）。
     *
     * @param scriptId 脚本 id
     * @returns 脚本信息；脚本不存在时返回 null
     */
    public async retryScript(scriptId: string): Promise<ILxRuntimeScriptInfo | null> {
        const instance = this.instances.get(scriptId);
        if (!instance) {
            return null;
        }
        instance.dispose();
        try {
            await instance.init();
        } catch (error) {
            this.logger.warn("脚本重试仍失败", { scriptId, message: error instanceof Error ? error.message : String(error) });
        }
        return instance.getInfo();
    }

    /**
     * 取全部脚本信息（可序列化，供 IPC）。
     *
     * @returns 脚本列表（按注册顺序）
     */
    public getScriptList(): ILxRuntimeScriptInfo[] {
        return [...this.instances.values()].map((instance) => {
            const info = instance.getInfo();
            return { ...info, sources: info.sources.map((source) => this.applySourceOverride(source)) };
        });
    }

    /**
     * 取全部源（跨脚本拍平，供 UI 列表与单测）。
     *
     * @returns 源列表
     */
    public getAllSources(): ILxRuntimeSource[] {
        const all: ILxRuntimeSource[] = [];
        for (const instance of this.instances.values()) {
            for (const source of instance.getSources()) {
                all.push(this.applySourceOverride(source));
            }
        }
        return all.sort((left, right) => left.order - right.order);
    }

    /**
     * 取某平台的可用源（换源顺序 = `order` 升序）。
     *
     * 平台匹配走**归一后的** `source.platform`（`qs → qishui`，见 `common/platform-alias.ts`）：
     * 脚本把汽水声明成 `qs` 时，`resolveByPlatform("qishui")` 也能取到源。
     * 源自身的 `sourceKey` / `sourceId` 保持脚本声明原值（脚本内部路由与历史统计 key 都不变）。
     *
     * @param platform 平台 key（`qs` / `qishui` / `wy` …，含别名都行）
     * @param action 需要的 action（默认 musicUrl）
     * @returns 源列表
     */
    public resolveByPlatform(platform: string, action: string = "musicUrl"): ILxRuntimeSource[] {
        const canonical = canonicalPlatformKey(platform);
        return this.getAllSources()
            .filter(
                (source) =>
                    // 兜底 `canonicalPlatformKey(sourceKey)`：兼容旧运行时对象 / 手写夹具（无 platform 字段）
                    (source.platform || canonicalPlatformKey(source.sourceKey)) === canonical &&
                    LxRuntime.isActionUsable(source, action),
            )
            .sort((left, right) => left.order - right.order);
    }

    /**
     * **全局**是否存在「启用中且声明了 musicUrl」的源（跨脚本、跨平台拍平）。
     *
     * ## 为什么需要它（而不是让调用方自己去数文件/数脚本）
     * 播放前的「未导入可用音源」提示必须由**播放真正会用的那套注册表**回答，
     * 否则会出现「明明导入了 5 个脚本，还一直说没导入」——那正是历史遗留的
     * legacy 插件目录（`musicfree-plugins`）与实际音源（落雪运行时）两套注册表
     * 互不相干造成的假提示。
     *
     * 同一份判据（`enabled && actions.includes(action)`）被 `resolveByPlatform`
     * 与编排层的 `source.enabled && source.supportsMusicUrl` 共用，
     * 所以「这里说有源」与「真正取址时会去试源」不会出现分歧。
     *
     * ## 成本
     * 只遍历**已加载**的脚本实例元数据（`getAllSources()`），不解析脚本源码、
     * 不发 IPC、不碰磁盘 —— 几十个源的一次过滤 + 一次排序，微秒量级，
     * 可以在每次播放前调用。
     *
     * ## 语义边界（重要）
     * 返回 `false` 只意味着「一个源都没有」，**不代表**「当前这首能播」：
     * 用户只装了网易云的源、去播 QQ 的歌，这里仍然返回 `true` —— 那种情况
     * 由编排层给 `WJ-1005`（`平台 xx 下没有启用中且支持 musicUrl 的音源`）。
     * 若在这里按平台判，提示会变成「未导入可用音源」，那是**假话**，
     * 还会把用户引去重复导入他已经导入过的东西。
     *
     * @returns 是否存在可用的取址源
     */
    public hasUsableMusicSource(): boolean {
        return this.getAllSources().some((source) => LxRuntime.isActionUsable(source, "musicUrl"));
    }

    /**
     * 启用/禁用一个源（立即生效，无需重启）。
     *
     * @param sourceId 源 id
     * @param enabled 是否启用
     * @returns 是否找到该源
     */
    public enableSource(sourceId: string, enabled: boolean): boolean {
        const exists = this.getAllSources().some((source) => source.sourceId === sourceId);
        if (!exists) {
            return false;
        }
        this.sourceEnabledOverride.set(sourceId, enabled);
        return true;
    }

    /**
     * 设置源顺序（`orderedSourceIds` 里未出现的源排在后面，保持原有相对顺序）。
     *
     * @param orderedSourceIds 源 id 顺序
     */
    public setSourceOrder(orderedSourceIds: string[]): void {
        orderedSourceIds.forEach((sourceId, index) => {
            this.sourceOrderOverride.set(sourceId, index);
        });
    }

    /**
     * P3+P4：设置平台 / 平台内源路由（由 `SourceRegistry.setRouting` 即时推送）。
     *
     * @param routing 归一化后的路由；`null` = 回到历史行为
     */
    public setSourceRouting(routing: ISource.ISourceRoutingConfig | null): void {
        this.sourceRouting = routing;
    }

    /**
     * 读取当前路由（诊断/单测用）。
     *
     * @returns 当前路由或 null
     */
    public getSourceRouting(): ISource.ISourceRoutingConfig | null {
        return this.sourceRouting;
    }

    /**
     * 读取探测游标（诊断 / 单测用）。
     *
     * @returns 游标实例（只读使用；不要用于业务写入）
     */
    public getProbeCursor(): IProbeCursor {
        return this.probeCursor;
    }

    /**
     * 安全读取统计摘要（P2）。
     *
     * 未注入 provider / 抛错都返回空对象 → `rankSources` / `rankPlatforms` 退化为基线
     * （= 旧顺序，零行为变化）。**统计故障绝不影响播放**。
     *
     * @returns 源维度 + 平台维度摘要
     */
    private getStatSummarySafe(): {
        sources: Record<string, IStatSummary>;
        platforms: Record<string, IStatSummary>;
    } {
        try {
            const summary = this.options.getSourceStatSummary?.();
            return {
                sources:
                    summary?.sources && typeof summary.sources === "object" ? summary.sources : {},
                platforms:
                    summary?.platforms && typeof summary.platforms === "object" ? summary.platforms : {},
            };
        } catch (error) {
            this.logger.warn("[source-stats] 读取统计摘要失败，按无样本处理", {
                message: error instanceof Error ? error.message : String(error),
            });
            return { sources: {}, platforms: {} };
        }
    }

    /**
     * 把路由配置转成编排层需要的「平台顺序 + 启用白名单」。
     *
     * `stats` 来自真实统计（P2）：有样本时按成功率 / 延迟排序；无样本时同权重平台之间
     * 由注入的 `rng` 随机平局（实际取址随机轮换）。**未配置路由时返回 null**（编排层回落到基线）。
     *
     * @returns 平台路由；未配置时 null（编排层回落到基线）
     */
    private getPlatformRouteForOrchestrator(): { order: string[]; enabled: string[] } | null {
        const routing = this.sourceRouting;
        if (!routing) {
            return null;
        }
        const route = routing.platformRoute ?? {
            mode: "auto_success" as RoutingMode,
            manualOrder: [],
            enabled: {},
        };
        const order = rankPlatforms({
            platforms: [...UNIVERSAL_POOL],
            baselineOrder: [...UNIVERSAL_POOL],
            mode: (route.mode ?? "auto_success") as RoutingMode,
            manualOrder: Array.isArray(route.manualOrder) ? route.manualOrder : [],
            stats: this.getStatSummarySafe().platforms,
            // 实际取址：平局平台随机轮换（UI 预览不走这里，保持稳定）
            rng: this.rng,
        });
        const enabled = UNIVERSAL_POOL.filter((platform) => route.enabled?.[platform] !== false);
        return { order, enabled };
    }

    /**
     * 按平台内路由设置给源排序（P4 + P2）。
     *
     * 默认 `auto_success` + 无样本 → 以 `baselineOrder`（即旧 `source.order`）为基；实际取址会
     * 在同权重源之间用注入的 `rng` 随机平局（无 `stats` 时即纯随机轮换，让每个启用源都有被调用机会）。
     * **未配置路由（`sourceRouting === null`）直接早退**，返回原始基线顺序（逐字节不变）。
     * `manual` 缺项由 `rankSources` 追加末尾；有真实统计时（P2）`auto_success` / `auto_latency` 按样本生效。
     *
     * @param platform 平台 key
     * @param sources 已按旧 order 排好的源
     * @returns 排序后的源
     */
    private applySourceRouting(platform: string, sources: IOrchestratorSource[]): IOrchestratorSource[] {
        if (!this.sourceRouting) {
            return sources;
        }
        return orderOrchestratorSources(
            sources,
            this.sourceRouting.platformSource?.[platform] ?? null,
            this.getStatSummarySafe().sources,
            // 实际取址：同权重源随机轮换（UI 预览不传，保持基线稳定）
            this.rng,
        );
    }

    // ------------------------------------------------------------------
    // 取址
    // ------------------------------------------------------------------

    /**
     * T4：为本次取址计算「轮换探测目标」并写入请求字段。
     *
     * 候选 = 当前**启用且声明 musicUrl** 的源（跨脚本拍平），并且必须属于
     * 「本次实际会尝试的平台」（{@link getPlatformPriority} 的结果集）。
     *
     * P1-1：运行时只尝试 `UNIVERSAL_POOL` 内、通过 `platformRoute.enabled` 的平台。
     * 若把关闭平台 / 非池自定义平台的源也放进候选，它们的 `attempts` 永远是 0
     * （编排层不会请求它们）→ 永远最冷 → 每轮被选中 → 被丢弃 → 可达源永不获探测。
     * 所以这里直接复用平台优先级函数（与编排层同一份逻辑），只保留可达平台内的源，
     * 关闭 / 非池平台源不进候选，零请求语义不变。
     *
     * 任何异常都退回「不探测」（探测只是公平性优化，绝不能影响播放）。
     *
     * @param request 取址请求
     * @param platformRoute 本次平台顺序 + 启用白名单（`null` = 未配置路由，沿用全池）
     * @returns 带探测字段的请求（无需探测时原样返回）
     */
    private attachProbeTarget(
        request: IResolveRequest,
        platformRoute: { order: string[]; enabled: string[] } | null,
    ): IResolveRequest {
        if (!PROBE_CURSOR_ENABLED) {
            return request;
        }
        // 音质探测 / 指定档位 / 指定源：编排层也会忽略，这里提前退出省一次候选扫描
        if (request.probeMode === true || request.preferredSourceId || request.exactNative) {
            return request;
        }
        // 用户关闭跨平台兜底：编排层不会注入，保持一致
        if (request.crossPlatformResolve === false) {
            return request;
        }
        /**
         * 本次实际可达的平台集合（与编排层同源，不复制平台优先级逻辑）。
         *
         * 归一后再比较：`source.platform` 是别名词典归一后的 key（`qs → qishui`）。
         */
        const reachablePlatforms = new Set(
            getPlatformPriority(request.item, {
                crossPlatformResolve: request.crossPlatformResolve,
                enabledPlatforms: platformRoute?.enabled,
                platformOrder: platformRoute?.order,
            }).map((platform) => canonicalPlatformKey(platform)),
        );
        const candidates: IProbeCandidate[] = [];
        for (const source of this.getAllSources()) {
            if (!LxRuntime.isActionUsable(source, "musicUrl")) {
                continue;
            }
            // T5b：探测候选的平台用别名归一值（qs → qishui）；否则脚本声明 qs 时，
            // 探测平台 qs 对不上池里的 qishui，探测永远被丢弃
            const platform = source.platform || canonicalPlatformKey(source.sourceKey);
            // P1-1：关闭平台 / 非池自定义平台的源不进候选，避免「不可达源永远最冷」
            if (!reachablePlatforms.has(platform)) {
                continue;
            }
            candidates.push({ sourceId: source.sourceId, platform });
        }
        const preferPlatform = canonicalPlatformKey(String(request.item?.platform ?? ""));
        let probe: IProbeCandidate | null = null;
        try {
            probe = this.probeCursor.pickCold(candidates, {
                preferPlatform: preferPlatform || undefined,
                minSamples: DEFAULT_MIN_SAMPLES,
            });
        } catch (error) {
            this.logger.warn("[probe-cursor] 计算探测目标失败（已忽略）", {
                message: error instanceof Error ? error.message : String(error),
            });
            return request;
        }
        if (!probe) {
            return request;
        }
        return {
            ...request,
            probeSourceId: probe.sourceId,
            probeSourcePlatform: probe.platform,
        };
    }

    /**
     * 取播放地址（走完整编排流水线）。
     *
     * @param request 请求
     * @returns 成功结果或带 `attempts` 的失败结果（**永不抛错**）
     */
    public async resolveMusicUrl(request: IResolveRequest): Promise<LxResolveResult> {
        /**
         * P3 平台顺序 / 启用白名单只算一次：探测候选过滤与编排层共用同一份。
         *
         * 不在这里缓存的话，「过滤探测候选」会额外调用一次 `getPlatformRouteForOrchestrator`，
         * 多消耗一次注入的 `rng`，让实际取址的平台随机顺序与改造前不一致。
         */
        const platformRoute = this.getPlatformRouteForOrchestrator();
        // T4：探测目标由游标算好后随请求传入（只从本次可达平台的启用源里挑）
        const effectiveRequest = this.attachProbeTarget(request, platformRoute);
        const result = await resolveMusicUrl(effectiveRequest, {
            getSources: (platform) => this.buildOrchestratorSources(platform),
            callMusicUrl: async (source, params) => {
                const instance = this.instances.get(source.scriptId);
                if (!instance) {
                    throw new LxStructuredError("call", LxErrorCode.INITED_FAILED, "脚本已被卸载");
                }
                // R1-3：signal / priority 必须透传到脚本实例，再由 host-context 传进 lx.request；
                // 以前只传三参，预加载的 abort 到不了 host 串行锁，慢请求会一直占着锁。
                const result = await instance.callMusicUrl(source.sourceKey, params.musicInfo, params.quality, {
                    signal: params.signal,
                    priority: params.priority,
                });
                return result.value ?? "";
            },
            toMusicInfo: (item, platform, songId) =>
                toMusicInfo(
                    { ...item, platform, id: songId },
                    { platformPayload: this.options.getPlatformPayload?.(item, platform) as never },
                ),
            matchMusicItem: this.options.matchMusicItem,
            probe: this.options.probe as never,
            breaker: this.breaker,
            resolveCache: this.resolveCache,
            // P3：平台顺序 + 启用白名单（未配置路由时为 null → 编排层沿用基线）
            // 与探测候选过滤共用同一份，保证「探测选中的平台」必定在本次 platforms 里
            getPlatformRoute: () => platformRoute,
            // P2：真实源请求统计样本（编排层已过滤音质探测；回调异常绝不影响播放）
            onSourceStat: (sample) => {
                // T4：任何真实源请求（成功 / 失败 / 超时）都算一次调用，供轮换探测游标使用
                if (PROBE_CURSOR_ENABLED) {
                    try {
                        this.probeCursor.noteAttempt(sample.sourceId);
                    } catch (error) {
                        this.logger.warn("[probe-cursor] 记录调用失败（已忽略）", {
                            message: error instanceof Error ? error.message : String(error),
                        });
                    }
                }
                try {
                    this.options.onSourceStat?.(sample);
                } catch (error) {
                    this.logger.warn("[source-stats] 记录样本失败（已忽略）", {
                        message: error instanceof Error ? error.message : String(error),
                    });
                }
            },
            onWarn: (message, extra) => this.logger.warn(message, extra),
            // 实时进度：渲染侧「源」弹窗/日志靠它显示每一行在干什么
            onProgress: (event) => this.options.onResolveProgress?.(event),
        });

        // 收尾事件：成功/失败都要发，日志与「源」角标靠它落记录
        this.options.onResolveProgress?.({
            songKey: `${request.item.platform ?? ""}:${request.item.id ?? ""}`,
            title: request.item.title,
            artist: request.item.artist,
            phase: "finish",
            ok: result.ok === true,
            // 探测（`probeMode`）绝不是「播放失败」，渲染侧靠这个标记区分
            probe: request.probeMode === true,
            attemptCount: result.ok ? 0 : (result as { attempts: unknown[] }).attempts.length,
            message: result.ok
                ? undefined
                : `尝试 ${(result as { attempts: unknown[] }).attempts.length} 次仍未取到`,
        });
        return result;
    }

    /**
     * 取歌词（先试自身平台，再按优先级兜底；命中脚本没给歌词时返回 null）。
     *
     * @param request 请求（只需要 `item`）
     * @returns 歌词或 null
     */
    public async getLyric(request: { item: IResolveRequest["item"]; quality?: IMusic.IQualityKey }): Promise<ILxLyricResult | null> {
        const result = await this.callActionWithFallback("lyric", request.item, request.quality ?? this.currentQuality);
        if (!result) {
            return null;
        }
        const payload = result.value as { lyric?: string; rawLrc?: string; tlyric?: string; translation?: string } | null;
        const rawLrc = String(payload?.rawLrc ?? payload?.lyric ?? "");
        if (!rawLrc.trim()) {
            return null;
        }
        const translation = String(payload?.translation ?? payload?.tlyric ?? "").trim();
        return {
            rawLrc,
            lrc: rawLrc,
            translation: translation || undefined,
            // 逐字恒 undefined（§3.10：wy 需 eapi 加密、tx QRC 密钥已换，两家匿名都拿不到）
            wordByWord: undefined,
            sourceId: result.sourceId,
        };
    }

    /**
     * 取封面。
     *
     * @param request 请求（只需要 `item`）
     * @returns 封面 URL 或 null
     */
    public async getPic(request: { item: IResolveRequest["item"]; quality?: IMusic.IQualityKey }): Promise<string | null> {
        const result = await this.callActionWithFallback("pic", request.item, request.quality ?? this.currentQuality);
        const value = result?.value;
        return typeof value === "string" && value ? value : null;
    }

    // ------------------------------------------------------------------
    // 预加载
    // ------------------------------------------------------------------

    /**
     * 应用设置（音质 / 缺档策略 / 跨平台 / 预加载长度）。
     *
     * @param settings 设置
     */
    public applySettings(settings: {
        quality?: IMusic.IQualityKey;
        whenQualityMissing?: QualityWhenMissing;
        crossPlatformResolve?: boolean;
        preloadQueueSize?: number;
    }): void {
        if (settings.quality) {
            // 只接受用户四档（E27）：渲染层若传来原生档位（历史脏值 / 协议漂移），
            // 让它进 `currentQuality` 会让预加载与播放按不同语义拼缓存键。
            if (Object.prototype.hasOwnProperty.call(MF_QUALITY_ANCHOR, settings.quality)) {
                this.currentQuality = settings.quality;
            } else {
                this.logger.warn("applySettings: 非法的 quality，已忽略", { quality: settings.quality });
            }
        }
        if (settings.whenQualityMissing) {
            this.currentWhenMissing = settings.whenQualityMissing;
        }
        if (typeof settings.crossPlatformResolve === "boolean") {
            this.currentCrossPlatform = settings.crossPlatformResolve;
        }
        if (typeof settings.preloadQueueSize === "number") {
            this.preloadQueueSize = Math.max(1, settings.preloadQueueSize);
        }
    }

    /**
     * 取预加载队列（惰性创建，与解析缓存共用同一实例）。
     *
     * @returns 队列
     */
    public getPreloadQueue(): PreloadQueue {
        if (!this.preloadQueue) {
            this.preloadQueue = new PreloadQueue({
                size: this.preloadQueueSize,
                cache: this.resolveCache,
                getQuality: () => this.currentQuality,
                resolve: async (request) => {
                    // 被抢占时 resolveMusicUrl 会抛 LxPreemptedError（不是失败），
                    // 由队列按 `preempted` 分支处理：不计熔断、不写 playFailures。
                    const result = await this.resolveMusicUrl(request);
                    return isResolveSuccess(result) ? { ok: true, url: result.url } : { ok: false };
                },
                onWarn: (message, extra) => this.logger.warn(message, extra),
            });
        }
        return this.preloadQueue;
    }

    /**
     * 设置预加载目标（幂等，内部算差集）。
     *
     * 渲染侧只传 `items` / `currentIndex`；`size` 由主进程读 `AppConfig` 后注入
     * （T08 骨架 §6 假设 5）。
     *
     * @param items 播放队列
     * @param currentIndex 当前播放下标
     */
    public setPreloadQueue(
        items: Array<{ platform?: string; id?: string; title?: string; artist?: string; duration?: number } | null>,
        currentIndex: number,
    ): void {
        this.getPreloadQueue().setPreloadQueue(items, currentIndex);
    }

    /**
     * 取消预加载。
     *
     * 渲染侧只传 `music-changed` / `queue-changed` / `dispose`；
     * `preempted` 是**主进程内部态**（用户主动取址抢占），渲染侧不要传。
     *
     * @param reason 原因
     */
    public cancelPreload(reason: PreloadCancelReason): void {
        this.preloadQueue?.cancelPreload(reason);
    }

    /**
     * 清全部缓存 + 熔断（音源管理页「清空缓存」/「恢复全部音源」）。
     */
    public clearAllCaches(): void {
        clearResolveCache();
        clearProbeCache();
        clearCrossMatchCache();
        resetSourceBreaker();
    }

    /**
     * **只**清解析缓存（单条重试用，T10）。
     *
     * 为什么不复用 `clearAllCaches`：重试只需要让「这首的歌」重新取址，
     * 顺手清掉匹配缓存会让别的歌的跨平台结果也失效，属于白干。
     *
     * @returns void
     */
    public clearResolveCacheOnly(): void {
        clearResolveCache();
    }

    /**
     * **只**重置熔断（单条重试用，T10）。
     *
     * 为什么必须单独有这一步：用户点「重试」时最可能的状态就是「这个源刚被熔断」。
     * 不重置的话，重跑的第一条 attempt 直接是 `breakerOpen`，脚本连一次都没被调用 ——
     * 用户看到的就是「点了完全没反应」。
     *
     * @returns void
     */
    public resetBreaker(): void {
        resetSourceBreaker();
    }

    /**
     * 释放全部脚本（应用退出 / 测试收尾）。
     */
    public dispose(): void {
        this.preloadQueue?.cancelPreload("dispose");
        this.preloadQueue = null;
        for (const instance of this.instances.values()) {
            instance.dispose();
        }
        this.instances.clear();
    }

    /**
     * 存活 timer 总数（泄漏检查）。
     *
     * @returns timer 数
     */
    public getPendingTimerCount(): number {
        let total = 0;
        for (const instance of this.instances.values()) {
            total += instance.getPendingTimerCount();
        }
        return total;
    }

    /**
     * 诊断：全部 attempts 的失败桶（供"某源近期成功率"）。
     *
     * @returns 熔断快照
     */
    public getBreakerSnapshot(): ReturnType<SourceBreaker["snapshot"]> {
        return this.breaker.snapshot();
    }

    // ------------------------------------------------------------------
    // 内部实现
    // ------------------------------------------------------------------

    /**
     * 「这个源能不能被用来做某个 action」的**唯一判据**。
     *
     * 抽出来是为了让 `resolveByPlatform`（按平台换源）与 `hasUsableMusicSource`
     * （全局有没有源）共用同一份定义 —— 两边口径一旦分叉，
     * 就会出现「说有源、却一个都不去试」这种自相矛盾的行为。
     *
     * @param source 源
     * @param action 需要的 action
     * @returns 是否可用
     */
    private static isActionUsable(source: ILxRuntimeSource, action: string): boolean {
        return source.enabled === true && Array.isArray(source.actions) && source.actions.includes(action);
    }

    /**
     * 应用源的启用/排序覆盖。
     *
     * @param source 原始源
     * @returns 覆盖后的源
     */
    private applySourceOverride(source: ILxRuntimeSource): ILxRuntimeSource {
        const enabled = this.sourceEnabledOverride.get(source.sourceId) ?? source.enabled;
        const order = this.sourceOrderOverride.get(source.sourceId) ?? source.order;
        return { ...source, enabled, order };
    }

    /**
     * 把运行时源转成编排层源。
     *
     * 平台先归一（`qs → qishui`，见 `common/platform-alias.ts`）再取源 / 查路由：
     * 路由配置与 `UNIVERSAL_POOL` 的 key 都是归一值，用脚本原始 key 会取不到源、
     * 也读不到该平台的排序设置。
     *
     * @param platform 平台（可含别名）
     * @returns 编排层源列表
     */
    private buildOrchestratorSources(platform: string): IOrchestratorSource[] {
        const canonical = canonicalPlatformKey(platform);
        // resolveByPlatform 内部同样会归一；这里传 canonical 是为了让 applySourceRouting
        // 用与 `platformSource` 相同的 key 读排序设置（平台源排序不应因别名而丢失）
        const sources = this.resolveByPlatform(canonical, "musicUrl").map((source) => ({
            sourceId: source.sourceId,
            // 脚本声明原 key：depts.callMusicUrl 会原样传给脚本
            sourceKey: source.sourceKey,
            scriptId: source.scriptId,
            scriptName: this.instances.get(source.scriptId)?.name ?? source.scriptId,
            enabled: source.enabled,
            order: source.order,
            qualities: source.qualities,
            supportsMusicUrl: source.actions.includes("musicUrl"),
        }));
        // P4：按 `private.sourceRouting.platformSource` 排序（未配置 = 原样返回，零行为变化）
        return this.applySourceRouting(canonical, sources);
    }

    /**
     * 调 lyric / pic：按平台优先级逐个源试，第一个非空即返回。
     *
     * 与取址不同，这里**不做流探测、不写解析缓存、不计熔断**
     * （歌词/封面失败不影响播放，没必要拉黑源）。
     *
     * @param action lyric 或 pic
     * @param item 音乐条目
     * @param quality 档位
     * @returns 命中的结果 + 源 id，全失败返回 null
     */
    private async callActionWithFallback(
        action: "lyric" | "pic",
        item: IResolveRequest["item"],
        _quality: IMusic.IQualityKey,
    ): Promise<{ value: unknown; sourceId: string } | null> {
        const platform = String(item?.platform ?? "").trim();
        const id = String(item?.id ?? "").trim();
        if (!platform || !id) {
            return null;
        }
        const sources = this.resolveByPlatform(platform, action);
        if (sources.length === 0) {
            // 源没声明该 action：按验收 7 记 WJ-1005 并返回 null
            this.logger.warn("没有源声明该 action", { platform, action, code: LxErrorCode.ACTION_UNREGISTERED });
            return null;
        }
        const musicInfo = toMusicInfo({ ...item, platform, id }, {});
        for (const source of sources) {
            const instance = this.instances.get(source.scriptId);
            if (!instance) {
                continue;
            }
            // 歌词/封面对档位不敏感，直接用最优声明档位，避免多打一轮
            const nativeQuality = source.qualities[0] ?? "320k";
            const attempts: IResolveAttempt[] = [];
            try {
                const result =
                    action === "lyric"
                        ? await instance.callLyric(source.sourceKey, musicInfo, nativeQuality)
                        : await instance.callPic(source.sourceKey, musicInfo, nativeQuality);
                if (result.value) {
                    return { value: result.value, sourceId: source.sourceId };
                }
                // 只有失败才记 attempt（九态里没有 "ok"）
                attempts.push({
                    scriptName: instance.name,
                    sourceId: source.sourceId,
                    sourceKey: source.sourceKey,
                    platform,
                    quality: nativeQuality,
                    verdict: "noUrl",
                    message: `${action} 返回空`,
                });
            } catch (error) {
                this.logger.warn(`${action} 失败`, {
                    sourceId: source.sourceId,
                    message: error instanceof Error ? error.message : String(error),
                });
            }
        }
        return null;
    }
}

/** 全局单例 */
let globalLxRuntime: LxRuntime | null = null;

/**
 * 取全局运行时（主进程单例）。
 *
 * @param options 首次创建时的参数（后续调用忽略）
 * @returns 运行时
 */
export function getLxRuntime(options?: ILxRuntimeOptions): LxRuntime {
    if (!globalLxRuntime) {
        globalLxRuntime = new LxRuntime(options);
    }
    return globalLxRuntime;
}

/**
 * 重置全局运行时（测试 / 热重载）。
 */
export function resetLxRuntime(): void {
    globalLxRuntime?.dispose();
    globalLxRuntime = null;
}

export { resolveMusicUrl, WJ_ERROR_ALL_FAILED, LxPreemptedError };
export type { IResolveRequest, IOrchestratorSource };
export type { ILxRuntimeScriptInfo, ILxRuntimeSource, IResolveAttempt, LxResolveResult };
