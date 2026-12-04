/**
 * @file lx-runtime/renderer.ts
 * @description
 * 落雪运行时的渲染进程客户端：只是 `window["@shared/lx-runtime"]` 的类型化包装。
 *
 * **渲染进程不许直接依赖 axios / vm / node 内置模块**（架构 CS 规则）——
 * 所有取址、探测、熔断都在主进程，这里只发 IPC。
 */
import type {
    ILxRuntimeScriptInfo,
    ILxRuntimeSource,
    IResolveAttempt,
    LxResolveResult,
} from "./main/script-types";

/** 注册脚本入参 */
export interface IRegisterScriptParams {
    scriptId?: string;
    name: string;
    code: string;
    author?: string;
    version?: string;
    path?: string;
}

/** 音乐条目最小结构（与 `IMusic.IMusicItem` 兼容） */
export interface ILxMusicItemLike {
    platform?: string;
    id?: string;
    title?: string;
    artist?: string;
    album?: string;
    duration?: number;
}

/** 取址请求 */
export interface ILxResolveRequestLike {
    item: ILxMusicItemLike;
    quality: IMusic.IQualityKey;
    whenQualityMissing?: "higher" | "lower" | "skip";
    crossPlatformResolve?: boolean;
    skipCache?: boolean;
    /** 只请求这一个原生档位（不降档），用于精确切换 / 可用性探测 */
    exactNative?: string;
    /** 探测模式：不计熔断 */
    probeMode?: boolean;
    /**
     * 取址用途（T7 / 计划 §3.7-O）。
     *
     * - 普通用户播放 / 切歌 / 显式重试：**不传**（等价 `undefined`），编排队按「用户主动」处理，
     *   命中跨平台负缓存时会 `forget` 后强制真搜索（不被 60s 负缓存秒杀）。
     * - 后台预加载：传 `"preload"`，命中负缓存时跳过、失败不写负缓存。
     *
     * 注意绝大多数预加载由主进程 `preload-queue.ts` 自行标记 `purpose:"preload"`，
     * 渲染层仅在确有必要时显式透传。
     */
    purpose?: "preload";
    /** 是否允许跨源补档（默认关） */
    crossSourceQuality?: boolean;
    /** 只问这个源（音质探测用） */
    preferredSourceId?: string;
    /**
     * 整首取址总预算（毫秒）。
     *
     * 普通播放 12s、刷歌 6s；不传由主进程按 12s（`DEFAULT_TOTAL_BUDGET_MS`）处理。
     */
    budgetMs?: number;
}

/** 运行时设置 */
export interface ILxRuntimeSettingsLike {
    quality?: IMusic.IQualityKey;
    whenQualityMissing?: "higher" | "lower" | "skip";
    crossPlatformResolve?: boolean;
    preloadQueueSize?: number;
}

/** 歌词结果 */
export interface ILxLyricResponse {
    rawLrc: string;
    lrc: string;
    translation?: string;
    wordByWord?: Array<{ t: number; d: number; text: string }>;
    sourceId: string;
}

/** 诊断信息 */
export interface ILxDiagnostics {
    scripts: ILxRuntimeScriptInfo[];
    sources: ILxRuntimeSource[];
    breaker: Array<{ sourceId: string; bucket: string; count: number; openUntil: number }>;
    pendingTimers: number;
    preload: { pending: number; done: number; failed: number; aborted: number };
}

/** 取址实时进度（与主进程 `IResolveProgressEvent` 结构一致） */
export interface IResolveProgressEventLike {
    songKey: string;
    title?: string;
    artist?: string;
    phase: "start" | "ok" | "fail" | "finish";
    sourceId?: string;
    scriptName?: string;
    platform?: string;
    quality?: string;
    message?: string;
    ok?: boolean;
    attemptCount?: number;
    /**
     * 这是音质探测（`probeMode`），不是播放取址。
     *
     * 探测会故意尝试该平台不存在的档位，必然失败；渲染侧不能把它当播放失败。
     */
    probe?: boolean;
}

/** preload 暴露的模块形态 */
interface ILxRuntimeBridge {
    registerScript: (params: IRegisterScriptParams) => Promise<ILxRuntimeScriptInfo>;
    removeScript: (scriptId: string) => Promise<boolean>;
    retryScript: (scriptId: string) => Promise<ILxRuntimeScriptInfo | null>;
    getScriptList: () => Promise<ILxRuntimeScriptInfo[]>;
    getAllSources: () => Promise<ILxRuntimeSource[]>;
    /** 全局是否存在「启用中且声明了 musicUrl」的源 */
    hasUsableMusicSource: () => Promise<boolean>;
    enableSource: (sourceId: string, enabled: boolean) => Promise<boolean>;
    setSourceOrder: (orderedSourceIds: string[]) => Promise<void>;
    resolveMusicUrl: (request: ILxResolveRequestLike) => Promise<LxResolveResult>;
    getLyric: (request: { item: ILxMusicItemLike; quality?: IMusic.IQualityKey }) => Promise<ILxLyricResponse | null>;
    getPic: (request: { item: ILxMusicItemLike; quality?: IMusic.IQualityKey }) => Promise<string | null>;
    applySettings: (settings: ILxRuntimeSettingsLike) => Promise<void>;
    clearCaches: () => Promise<void>;
    /** 单条重试用：只清解析缓存（不动匹配缓存 / 熔断） */
    clearResolveCache: () => Promise<void>;
    /** 单条重试用：只重置熔断 */
    resetBreaker: () => Promise<void>;
    getDiagnostics: () => Promise<ILxDiagnostics>;
    /**
     * 预加载队列。
     *
     * 允许 `null` 占位：数组下标必须与播放队列严格对齐（主进程按
     * `items[currentIndex + offset]` 取后续曲目），调用方不能为了过滤而删元素。
     * 主进程遇到 `null` 会直接 `continue`（`preload-queue.ts` 的 setPreloadQueue）。
     */
    setPreloadQueue: (items: Array<ILxMusicItemLike | null>, currentIndex: number) => Promise<void>;
    cancelPreload: (reason: "music-changed" | "queue-changed" | "dispose") => Promise<void>;
    /** 订阅取址实时进度，返回取消订阅函数 */
    onResolveProgress: (callback: (event: IResolveProgressEventLike) => void) => () => void;
}

const bridge = (window as unknown as Record<string, ILxRuntimeBridge>)["@shared/lx-runtime"];

const LxRuntime = {
    /**
     * 注册（导入）一个脚本。失败脚本以 `state: "error"` 返回，不抛错。
     *
     * @param params 参数
     * @returns 脚本信息
     */
    registerScript: (params: IRegisterScriptParams): Promise<ILxRuntimeScriptInfo> =>
        bridge.registerScript(params),

    /**
     * 卸载脚本。
     *
     * @param scriptId 脚本 id
     * @returns 是否确实移除
     */
    removeScript: (scriptId: string): Promise<boolean> => bridge.removeScript(scriptId),

    /**
     * 重试初始化（`state: "error"` 的脚本）。
     *
     * @param scriptId 脚本 id
     * @returns 脚本信息
     */
    retryScript: (scriptId: string): Promise<ILxRuntimeScriptInfo | null> => bridge.retryScript(scriptId),

    /**
     * 取全部脚本。
     *
     * @returns 脚本列表
     */
    getScriptList: (): Promise<ILxRuntimeScriptInfo[]> => bridge.getScriptList(),

    /**
     * 取全部源（跨脚本拍平）。
     *
     * @returns 源列表
     */
    getAllSources: (): Promise<ILxRuntimeSource[]> => bridge.getAllSources(),

    /**
     * 全局是否存在「启用中且声明了 musicUrl」的源。
     *
     * 播放前用它回答「用户到底有没有导入过音源」—— 这是**唯一**该被信任的判据：
     * legacy 插件目录（`musicfree-plugins`）与实际音源（落雪运行时的
     * `wujie-sources` + `config.json`）是两套互不相干的注册表，
     * 拿前者判后者只会得出「导入了也一直说没导入」。
     *
     * @returns 是否有可用取址源
     */
    hasUsableMusicSource: (): Promise<boolean> => bridge.hasUsableMusicSource(),

    /**
     * 启用/禁用源（立即生效）。
     *
     * @param sourceId 源 id
     * @param enabled 是否启用
     * @returns 是否找到该源
     */
    enableSource: (sourceId: string, enabled: boolean): Promise<boolean> => bridge.enableSource(sourceId, enabled),

    /**
     * 设置源顺序（决定同平台换源顺序）。
     *
     * @param orderedSourceIds 顺序
     */
    setSourceOrder: (orderedSourceIds: string[]): Promise<void> => bridge.setSourceOrder(orderedSourceIds),

    /**
     * 取播放地址（主进程完成 平台优先级→降档→换源→后缀拦截→探测→缓存→熔断）。
     *
     * 失败时返回 `{ url: null, attempts, code, message }`，**不抛错**；
     * 调用方应把 `attempts` 落进 `playFailures`（§3.15）。
     *
     * @param request 请求
     * @returns 取址结果
     */
    resolveMusicUrl: (request: ILxResolveRequestLike): Promise<LxResolveResult> => bridge.resolveMusicUrl(request),

    /**
     * 取歌词。`wordByWord` 恒 `undefined`（§3.10 逐字歌词两家都不可用）。
     *
     * @param request 请求
     * @returns 歌词或 null
     */
    getLyric: (request: { item: ILxMusicItemLike; quality?: IMusic.IQualityKey }): Promise<ILxLyricResponse | null> =>
        bridge.getLyric(request),

    /**
     * 取封面。
     *
     * @param request 请求
     * @returns URL 或 null
     */
    getPic: (request: { item: ILxMusicItemLike; quality?: IMusic.IQualityKey }): Promise<string | null> =>
        bridge.getPic(request),

    /**
     * 同步设置（音质 / 缺档策略 / 跨平台 / 预加载长度）。
     *
     * @param settings 设置
     */
    applySettings: (settings: ILxRuntimeSettingsLike): Promise<void> => bridge.applySettings(settings),

    /**
     * 设置预加载目标（渲染侧只传 items / currentIndex，size 由主进程读 AppConfig）。
     *
     * @param items 播放队列
     * @param currentIndex 当前播放下标
     */
    setPreloadQueue: (items: Array<ILxMusicItemLike | null>, currentIndex: number): Promise<void> =>
        bridge.setPreloadQueue(items, currentIndex),

    /**
     * 取消预加载。`preempted` 是主进程内部态，渲染侧不要传（D-31）。
     *
     * @param reason 原因
     */
    cancelPreload: (reason: "music-changed" | "queue-changed" | "dispose"): Promise<void> =>
        bridge.cancelPreload(reason),

    /**
     * 清空解析缓存 + 探测缓存 + 匹配缓存 + 熔断。
     */
    clearCaches: (): Promise<void> => bridge.clearCaches(),

    /**
     * **只**清解析缓存（T10 单条重试的第 ① 步）。
     *
     * 不清这一步的话，10 分钟内的旧取址结果会被直接命中 —— 包括那条坏 URL。
     */
    clearResolveCache: (): Promise<void> => bridge.clearResolveCache(),

    /**
     * **只**重置熔断（T10 单条重试的第 ② 步，**必须早于重跑**）。
     *
     * 不重置的话，重跑第一条 attempt 就是 `breakerOpen`，脚本一次都不会被调用。
     */
    resetBreaker: (): Promise<void> => bridge.resetBreaker(),

    /**
     * 诊断信息（音源管理页用）。
     *
     * @returns 诊断
     */
    getDiagnostics: (): Promise<ILxDiagnostics> => bridge.getDiagnostics(),

    /**
     * 订阅取址实时进度。
     *
     * @param callback 回调
     * @returns 取消订阅函数（组件卸载时必须调，否则热重载会叠多个监听）
     */
    onResolveProgress: (callback: (event: IResolveProgressEventLike) => void): (() => void) =>
        bridge.onResolveProgress(callback),
};

export type { IResolveAttempt };
export default LxRuntime;
