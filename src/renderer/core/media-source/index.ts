/**
 * @file renderer/core/media-source/index.ts
 * @description
 * `MediaSourceService` 的**纯实现**（依赖全部注入，T08 Block C / D）。
 *
 * ## 为什么要依赖注入（不是"为了测试而重构"）
 * 1. `commitFailure` 里「**写库抛错仍要 Toast**」这条，靠手点永远测不出来 ——
 *    得先让数据库写失败、再肉眼确认弹窗还在。而它恰恰对应真实体验：库坏了、界面静默，用户完全不知道发生了什么。
 * 2. T10 的音源管理页要用假数据渲染失败记录与重试按钮，注入式能直接喂。
 * 3. `preloader.ts` 已经是这个结构，两个模块保持一致，后面的人好懂。
 *
 * **本文件不 import Dexie / plugin-manager / react-toastify / app-config**，
 * 真实实现都在 `singleton.ts` 里注入 —— 这样本文件在 Node（`node:test`）里能裸跑。
 *
 * ## fetch 各步（顺序不可调，ARCHITECTURE §3.13.4 / §2.2）
 * ① 本地分支（不探测、不记失败）→ ② 在飞去重 → ②.5 播放缓存 →
 * ①.5 无音源时直接给可执行提示 → ③ lx 取址 → ④ MF 兜底（必过探测）→ ⑤ 全失败 commitFailure
 *
 * （「①.5」是历史叫法，**实际位置在 ②.5 播放缓存之后**：已落盘的歌是本机文件、断网也能放，
 * 不该因为用户后来清空了音源脚本就被一起封掉。）
 *
 * ①.5 是为「安装包不带任何音源脚本」准备的：那种环境下取址必然全失败，
 * 走完整条链路只会让用户看到「所有音源均无法播放」，那不是他能理解、也不可执行的信息。
 *
 * ①.5 的判据必须**两个注册表都空**才算「一个源都没有」，少一个就会误封：
 * - `hasUsableMusicSource()`：落雪运行时的脚本实例 —— 用户从「音源管理」导入的脚本只在这里，
 *   拿 legacy 插件目录判它就会「导入 5 个脚本仍说没导入」，把播放彻底堵死（adbf257 的回归）；
 * - `listMusicSourcePlugins()`：legacy MF 插件目录 —— 侧边栏「插件管理」这条路**仍然活着**，
 *   只装了 legacy 插件、没导入任何落雪脚本的用户原本靠 ④ MF 兜底播出，
 *   只看前者会让他们连 ④ 都不试（本次修的回归）。
 * 两个都空才是真正的「无从取址」，才该给「未导入可用音源」这句可执行提示。
 *
 * ## retryFailure 五步（T10 单条重试，顺序同样不可调）
 * ① `retryCount +1` → ② 清解析缓存 → ③ 重置熔断 → ④ 带 `skipCache` 重跑五步取址 → ⑤ 成功则 `markResolved`
 *
 * ②③ 必须都在 ④ 之前：不先清缓存，10 分钟内的旧结果（含坏 URL）会被直接命中；
 * 不先重置熔断，重跑第一条 attempt 就是 `breakerOpen`，脚本一次都不会被调用 ——
 * 用户看到的就是「点了完全没反应」。
 */
import type { LxResolveResult } from "@shared/lx-runtime/main/script-types";
import { isResolveSuccess } from "@shared/lx-runtime/main/script-types";
import {
    inferNativeQualityFromMeasured,
    type IMeasuredAudioFormat,
} from "@shared/lx-runtime/main/measured-quality";
import type { IProbeResult } from "@shared/media-probe/renderer";
import { MediaSourceInputError, MediaSourcePreempted } from "./lx-bridge-errors";
import { makeFailureId, type IRecordInput } from "./failure-core";
import { markResolvingSong } from "./resolve-key";
import { mediaCacheKeyCandidates } from "./cache-key";
import {
    isMediaCacheAvailable,
    lookupMediaCache,
    mediaCacheKey,
    saveMediaCache,
    type ICachedMedia,
} from "@shared/media-cache/renderer";

/** 全失败时抛出的错误（由 `track-player` 的既有 catch 按 `playMusic.playError` 处理） */
export class MediaSourceUnavailableError extends Error {
    /** 全部失败尝试（诊断用） */
    public readonly attempts: IPlayFailure.IResolveAttempt[];

    public constructor(message: string, attempts: IPlayFailure.IResolveAttempt[]) {
        super(message);
        this.name = "MediaSourceUnavailableError";
        this.attempts = attempts;
    }
}

/**
 * 「**一个音源脚本都没有**」时抛出的错误。
 *
 * 语义严格限定为「全局没有任何启用中且支持 musicUrl 的源」，
 * **不包含**「有源但当前平台没有对应源」—— 后者只是这一首取不到，
 * 走的是 `commitFailure` 的既有失败链路，不该用这条提示。
 *
 * ## 为什么不复用 `MediaSourceUnavailableError` 就够了
 * 「没导入音源」和「导入了但都取不到地址」对用户的含义完全不同：
 * 前者要做的是去导入音源，后者要做的是重试 / 换源。调用方（播放器）也需要区分它们 ——
 * 没音源时换下一首照样会失败，不该再自动跳歌、更不该攒出「连续多首播放失败」。
 *
 * ## 为什么是**继承**关系
 * 所有既有的 `instanceof MediaSourceUnavailableError` 判定（`retryFailure` 等）
 * 必须继续成立，否则「没音源」会被当成结构性错误一路抛到 React 组件里 ——
 * 而它其实只是一个业务失败（`{ ok: false }`）。
 */
export class MediaSourceNoSourceError extends MediaSourceUnavailableError {
    /**
     * @param message 面向日志 / 诊断的说明（用户看到的 Toast 文案由调用处决定）
     */
    public constructor(message: string) {
        // `attempts` 必为空：一次尝试都没发生（根本没源可试）
        super(message, []);
        this.name = "MediaSourceNoSourceError";
    }
}

/** MF 插件的最小接口（只声明用到的部分） */
export interface IMediaSourcePlugin {
    /** 插件声明的平台 key */
    platform: string;
}

/**
 * 失败记录相关的依赖（全部注入，服务层**不 import Dexie**）。
 *
 * 三个方法都是 `playFailures` 表上的既有能力（`failure-store-core.IFailureStore`），
 * 这里只声明用到的部分，避免服务层被整个 store 绑住。
 */
export interface IFailureDeps {
    /**
     * 重试成功：写 `resolvedAt`（**不删行** —— 保留诊断价值）。
     *
     * @param id 记录 id（`makeFailureId(platform, musicId)`）
     */
    markResolved: (id: string) => Promise<void>;
    /**
     * 用户手动重试前 `retryCount + 1`（**自动失败不自增**）。
     *
     * @param id 记录 id
     */
    bumpRetryCount: (id: string) => Promise<void>;
    /** 清空整表（**只清记录**，不动熔断、不动缓存） */
    clear: () => Promise<void>;
}

/**
 * 重试前置的失效钩子（都打到主进程）。
 *
 * 分成两个而不是一个 `clearAll`：重试只需要「这首」重新取址，
 * 顺手清掉匹配缓存属于白干；而熔断重置的时机要求比清缓存更严格。
 */
export interface IRetryHooks {
    /** 清解析缓存（主进程 `resolve-cache`） */
    clearResolveCache: () => Promise<void>;
    /** 重置熔断（主进程 `source-breaker`） */
    resetBreaker: () => Promise<void>;
}

/** 取址服务依赖（生产实现在 `singleton.ts` 注入） */
export interface IMediaSourceDeps {
    /** lx 取址（通常是 `lx-bridge.resolveMusicUrl`） */
    resolveMusicUrl: (
        item: IMusic.IMusicItem,
        quality: IMusic.IQualityKey,
        options?: {
            skipCache?: boolean;
            exactNative?: string;
            probeMode?: boolean;
            crossSourceQuality?: boolean;
            preferredSourceId?: string;
            /** 整首取址总预算（毫秒；普通 12s / 刷歌 6s，不传由主进程默认 12s） */
            budgetMs?: number;
        },
    ) => Promise<LxResolveResult>;
    /** 流探测（通常是 `@shared/media-probe/renderer` 的 `probeMediaUrl`） */
    probe: (
        url: string,
        options?: { timeoutMs?: number; skipCache?: boolean; collectBytes?: number },
    ) => Promise<IProbeResult>;
    /** 插件能力（只读 + 取源） */
    plugins: {
        /**
         * 支持 getMediaSource 的**legacy MF 插件**（已按用户排序）。
         *
         * ⚠️ 它读的是 `musicfree-plugins` 目录，**不是**落雪运行时的音源注册表
         * （`wujie-sources`）。所以它只能作为 ①.5 判据的**次要**条件
         * （「legacy 里也一个都没有」）与 ④ MF 兜底的来源 —— 单独拿它回答
         * 「用户导入过音源没有」会得出恒为假的结论（那正是 adbf257 的回归）。
         */
        listMusicSourcePlugins: () => IMediaSourcePlugin[];
        /** 调插件取源 */
        getMediaSource: (
            platform: string,
            item: IMusic.IMusicItem,
            quality: IMusic.IQualityKey,
        ) => Promise<IPlugin.IMediaSourceResult | null>;
    };
    /**
     * 全局是否存在「启用中且声明了 musicUrl」的落雪音源（①.5 守卫的**主要**判据）。
     *
     * 生产实现是 `lx-bridge.hasUsableMusicSource`，也就是问主进程的落雪运行时；
     * 它只读已加载的脚本实例元数据，成本是微秒级，可以每次播放都问。
     *
     * ⚠️ 它答的是「落雪运行时里有没有源」，**不覆盖** legacy MF 插件那条路：
     * 只装了 legacy 插件的用户这里恒为 `false`，但 ④ MF 兜底仍能播出 ——
     * 所以 ①.5 必须叠加 `listMusicSourcePlugins()` 一起判，不能只问它。
     */
    hasUsableMusicSource: () => Promise<boolean>;
    /** 失败落库（通常是 `failureStore.record`） */
    recordFailure: (input: IRecordInput) => Promise<void>;
    /** 失败记录的读取/状态变更（重试用，通常是 `failureStore` 的同名方法） */
    failures: IFailureDeps;
    /** 重试前置的失效钩子（清解析缓存 + 重置熔断） */
    retryHooks: IRetryHooks;
    /** Toast（通常是 `react-toastify` 的 `toast.warn`） */
    toastWarn: (message: string) => void;
    /** 取址元信息写入（`currentResolveMetaStore`） */
    meta: {
        set: (
            item: { platform?: string; id?: string },
            result: {
                actualPlatform: string;
                sourceId: string;
                /** 实测原生档位；缺失表示推不出，**不要**回落请求档位 */
                nativeQuality?: string;
                verifiedAt?: number;
                /** 容器头实测参数（插件源走渲染侧探测时由主进程解析） */
                measured?: IProbeResult["format"];
                measuredBytes?: number;
            },
        ) => void;
        clear: () => void;
    };
    /** 读取配置 */
    getWhenQualityMissing: () => "higher" | "lower" | "skip";
    /** 是否允许跨源补档（`playMusic.crossSourceQuality`） */
    getCrossSourceQuality?: () => boolean;
    /**
     * 读取 `playMusic.defaultQuality`。
     *
     * 只用于「历史缓存键双读」：老版本的缓存键可能由默认档位拼成（当时
     * `currentQuality` 被原生档位污染过），新键读不到时再按默认档位试一次。
     * 不传时退化为只读新键（单测 / 精简装配）。
     */
    getDefaultQuality?: () => IMusic.IQualityKey;
    /**
     * 播放缓存探测（**单测注入点**）。
     *
     * 默认直接用 `@shared/media-cache/renderer` 的实现；测试环境没有 window 桥，
     * 注入后可以断言「重试时到底有没有去查缓存」（R1-4 的 `skipPlaybackCache`）。
     */
    isMediaCacheAvailable?: () => boolean;
    /** 播放缓存读取（单测注入点，说明见 {@link IMediaSourceDeps.isMediaCacheAvailable}） */
    lookupMediaCache?: (key: string) => Promise<ICachedMedia | null>;
    /** 判断是否本地平台（`platform === localPluginName`） */
    isLocalPlatform: (platform: string) => boolean;
    /** 日志 */
    logger: { logError: (tag: string, error: Error, extra?: unknown) => void };
    /** 当前时间（单测注入） */
    now?: () => number;
}

/** 取址结果（与 `track-player` 既有返回形状一致） */
export interface IFetchResult {
    /** 实际使用的 MF 四档 */
    quality: IMusic.IQualityKey;
    /** 播放源 */
    mediaSource?: IPlugin.IMediaSourceResult;
    /**
     * 容器头实测参数。
     *
     * 音质探测要靠它判断「要了 hires、服务端是不是真给了 high-res 参数」；
     * 只看到「有 URL」就判成功，会把 16/44.1 的文件当成 Hi-Res 列出来。
     */
    measured?: {
        codec: string;
        lossless: boolean;
        sampleRate?: number;
        bitDepth?: number;
        channels?: number;
        bitrate?: number;
        duration?: number;
    };
    /**
     * 音频文件字节数（R8 缓存补录）。
     *
     * 网络取址时来自探测；缓存命中时来自索引（旧索引由 `size` 回落）。
     * 缺失就是 `undefined` —— 不估算、不补 0。
     */
    measuredBytes?: number;
}

/**
 * 单条重试的结果（判别联合，**不用 `url === null` 这种写法**）。
 *
 * 失败是**正常业务结果**，不抛异常：T10 的列表行要留着、按钮要恢复可点，
 * 抛异常会让调用方每次都写一遍 try/catch。只有「结构性错误」
 * （`WJ-1014` mapper bug / `WJ-1015` 被抢占）才向上抛。
 */
export type IRetryOutcome =
    | ({ ok: true } & IFetchResult)
    | {
        ok: false;
        /** 本次重试的失败尝试（已落库 + 已 Toast） */
        attempts: IPlayFailure.IResolveAttempt[];
        /** 失败摘要 */
        message: string;
    };

/** 取址服务实例 */
export interface IMediaSourceService {
    /**
     * 取播放源（五步）。
     *
     * @param item 歌曲
     * @param mfQuality 用户四档
     * @returns `{ quality, mediaSource }`
     */
    fetch(
        item: IMusic.IMusicItem,
        mfQuality: IMusic.IQualityKey,
        options?: {
            exactNative?: string;
            probeMode?: boolean;
            preserveMetaOnFailure?: boolean;
            preferredSourceId?: string;
            /**
             * 跳过播放缓存（**只给下载器用**）。
             *
             * 下载器要的是「能落成文件的原始音频地址」。若这首歌恰好已被播放缓存，
             * 返回的是 `melodock-cache://` 自定义协议地址 —— 它不是 http，
             * 下载器拿不到扩展名、也读不了魔数头，只会存出一个坏文件。
             */
            skipPlaybackCache?: boolean;
            /** 整首取址总预算（毫秒；普通 12s / 刷歌 6s） */
            budgetMs?: number;
            /**
             * 静默失败 Toast（R6 失败提示聚合）。
             *
             * `true` = 全失败时**只落库、不弹「所有音源均无法播放」**，由播放器在
             * 「连续失败达阈值」时统一弹一次概览。手动重试（`retryFailure`）显式传
             * `false`，保证用户点了重试仍能看到结果。
             */
            silentFailureToast?: boolean;
        },
    ): Promise<IFetchResult>;
    /** 当前在飞请求数（单测断言去重生效） */
    getInflightCount(): number;
    /**
     * 只落库 + Toast，不重新取址（供 T10 的「单条重试」在重试**仍然失败**时复用）。
     *
     * @param item 歌曲
     * @param attempts 失败尝试
     * @param options `silent: true` 时只落库、不弹逐首 Toast（R6 失败聚合）
     */
    commitFailure: (
        item: IMusic.IMusicItem,
        attempts: IPlayFailure.IResolveAttempt[],
        options?: { silent?: boolean },
    ) => Promise<void>;
    /**
     * 单条重试（T10 的「重试」按钮）。
     *
     * 固定五步：① `retryCount +1` → ② 清解析缓存 → ③ 重置熔断 →
     * ④ 带 `skipCache` 重跑完整取址 → ⑤ 成功则 `markResolved`。
     *
     * 失败**不抛错**（返回 `ok: false` + `attempts`），且已由 `commitFailure` 落库 + Toast。
     * 只有 `MediaSourceInputError` / `MediaSourcePreempted` 会向上抛。
     *
     * @param item 歌曲
     * @param mfQuality 用户四档
     * @returns 判别联合结果
     */
    retryFailure(item: IMusic.IMusicItem, mfQuality: IMusic.IQualityKey): Promise<IRetryOutcome>;
    /**
     * 清空失败记录（T10 的「清空列表」）。
     *
     * **只清表**：不动熔断状态、不动解析/探测缓存。
     * 「我不想再看到这些记录」不等于「帮我修好」—— 顺手重置熔断会让用户以为音源被修好了。
     */
    clearFailures: () => Promise<void>;
}

/**
 * 构造取址服务。
 *
 * @param deps 依赖
 * @returns 服务实例
 */
export function createMediaSourceService(deps: IMediaSourceDeps): IMediaSourceService {
    /** 在飞请求表（去重） */
    const inflight = new Map<string, Promise<IFetchResult>>();

    /** 当前时间 */
    const now = deps.now ?? ((): number => Date.now());

    /** 播放缓存是否可用（允许单测注入，见 `IMediaSourceDeps`） */
    const cacheAvailable = deps.isMediaCacheAvailable ?? isMediaCacheAvailable;

    /** 播放缓存读取（允许单测注入，见 `IMediaSourceDeps`） */
    const lookupCache = deps.lookupMediaCache ?? lookupMediaCache;

    /**
     * 唯一落库 + 唯一 Toast 入口。
     *
     * @param item 歌曲
     * @param attempts 失败尝试
     */
    async function commitFailure(
        item: IMusic.IMusicItem,
        attempts: IPlayFailure.IResolveAttempt[],
        options: { silent?: boolean } = {},
    ): Promise<void> {
        const silent = options.silent === true;
        if (!attempts.length) {
            // 契约要求 ok:false 时 attempts 必非空；真为空说明上游有问题 → 显性化
            deps.logger.logError("media-source", new Error("commitFailure 收到空 attempts"), {
                platform: item.platform,
                id: item.id,
            });
            if (!silent) {
                deps.toastWarn(`无法播放《${item.title}》`);
            }
            return;
        }
        try {
            await deps.recordFailure({
                platform: item.platform,
                musicId: item.id,
                title: item.title,
                artist: item.artist,
                cover: item.artwork,
                attempts,
            });
        } catch (error) {
            // 写库失败**不能吞掉 Toast**：用户的痛点是没声音，不是"没记录"
            deps.logger.logError("media-source", error as Error, { platform: item.platform, id: item.id });
        }
        // R6：静默模式下逐首不弹（由播放器统一弹「连续失败概览」）；落库照旧，明细不丢
        if (!silent) {
            deps.toastWarn(`所有音源均无法播放《${item.title}》`);
        }
    }

    /**
     * MF 兜底：lx 全失败后才试，每个 URL 都必须过探测。
     *
     * @param item 歌曲
     * @param mfQuality 用户四档
     * @param attempts 已有的 lx 尝试（会被追加）
     * @returns 成功时返回结果，全失败返回 null
     */
    async function tryMfFallback(
        item: IMusic.IMusicItem,
        mfQuality: IMusic.IQualityKey,
        attempts: IPlayFailure.IResolveAttempt[],
    ): Promise<IFetchResult | null> {
        const whenMissing = deps.getWhenQualityMissing();
        // 只在两个相邻档之间退让，避免把"高"退成"低"过多轮
        const qualityOrder: IMusic.IQualityKey[] =
            whenMissing === "skip"
                ? [mfQuality]
                : mfQuality === "super"
                    ? ["super", "high"]
                    : mfQuality === "high"
                        ? ["high", "standard"]
                        : [mfQuality];

        for (const plugin of deps.plugins.listMusicSourcePlugins()) {
            if (!plugin?.platform || deps.isLocalPlatform(plugin.platform)) {
                continue;
            }
            for (const quality of qualityOrder) {
                const startedAt = now();
                let candidate: IPlugin.IMediaSourceResult | null = null;
                try {
                    candidate = await deps.plugins.getMediaSource(plugin.platform, item, quality);
                } catch (error) {
                    attempts.push({
                        scriptName: `插件:${plugin.platform}`,
                        sourceId: `mf:${plugin.platform}`,
                        sourceKey: plugin.platform,
                        platform: plugin.platform,
                        quality,
                        verdict: "error",
                        code: "MF-ERROR",
                        message: error instanceof Error ? error.message : String(error),
                        elapsedMs: now() - startedAt,
                    });
                    continue;
                }
                if (!candidate?.url) {
                    attempts.push({
                        scriptName: `插件:${plugin.platform}`,
                        sourceId: `mf:${plugin.platform}`,
                        sourceKey: plugin.platform,
                        platform: plugin.platform,
                        quality,
                        verdict: "noUrl",
                        code: "MF-NO-URL",
                        message: "插件未返回播放地址",
                        elapsedMs: now() - startedAt,
                    });
                    continue;
                }
                // 插件源不是免检通道：同样可能返回「200 头但 404」的假成功地址。
                // 顺带收 64KB 头部，用来读出真实编码参数（与探测同一次请求）
                const probe = await deps.probe(candidate.url, { collectBytes: 64 * 1024 });
                if (!probe.ok) {
                    attempts.push({
                        scriptName: `插件:${plugin.platform}`,
                        sourceId: `mf:${plugin.platform}`,
                        sourceKey: plugin.platform,
                        platform: plugin.platform,
                        quality,
                        verdict: probe.verdict === "timeout" ? "probeTimeout" : "probeFailed",
                        code: probe.verdict === "timeout" ? "WJ-1012" : "WJ-1007",
                        message: `地址探测失败：${probe.verdict}${probe.detail ? `（${probe.detail}）` : ""}`,
                        elapsedMs: now() - startedAt,
                    });
                    continue;
                }
                /**
                 * `nativeQuality` 必须来自**实测**（音质标识失真修复）。
                 *
                 * 这里的 `quality` 是循环请求的四档，不是服务端真给的档位；
                 * 直接写它会制造「请求 high 却标无损」的脏值，还会被老缓存带进
                 * 下一轮展示。MF 兜底同样拿到了 `probe.format / totalLength`，
                 * 用同一套容器头反推；推不出就不填（UI 显示「未知」）。
                 */
                deps.meta.set(item, {
                    actualPlatform: plugin.platform,
                    sourceId: `mf:${plugin.platform}`,
                    nativeQuality: inferNativeQualityFromMeasured(
                        probe.format as IMeasuredAudioFormat | undefined,
                        probe.totalLength,
                    ),
                    verifiedAt: probe.verifiedAt,
                    measured: probe.format,
                    measuredBytes: probe.totalLength,
                });
                return { quality, mediaSource: candidate };
            }
        }
        return null;
    }

    /**
     * 五步取址。
     *
     * @param item 歌曲
     * @param mfQuality 用户四档
     * @param options `skipCache`：绕过主进程的解析缓存与探测缓存（单条重试用）
     * @returns `{ quality, mediaSource }`
     */
    async function fetchMediaSource(
        item: IMusic.IMusicItem,
        mfQuality: IMusic.IQualityKey,
        options: {
            skipCache?: boolean;
            exactNative?: string;
            probeMode?: boolean;
            preserveMetaOnFailure?: boolean;
            preferredSourceId?: string;
            skipPlaybackCache?: boolean;
            /** 整首取址总预算（毫秒） */
            budgetMs?: number;
            /** 静默失败 Toast（R6）：`true` 时全失败只落库、不逐首弹（见 {@link IMediaSourceService.fetch}） */
            silentFailureToast?: boolean;
        } = {},
    ): Promise<IFetchResult> {
        // ---- ① 本地分支：不探测、不记失败（回归项）----
        if (deps.isLocalPlatform(item.platform)) {
            deps.meta.clear();
            const local = await deps.plugins.getMediaSource(item.platform, item, mfQuality);
            return { quality: mfQuality, mediaSource: local ?? undefined };
        }

        // ---- ②.5 播放缓存：命中就直接用本地文件，完全不走网络 ----
        // 请求档位参与键：不同档位是不同文件，不能混用
        const cacheKey = mediaCacheKey(item.platform, item.id, mfQuality);
        // 没有桥（单测环境）就完全跳过，避免多一次 await 改变调用时序
        // 下载器显式 skipPlaybackCache：它要的是 http 原始地址，自定义协议地址没法落盘
        let cached: ICachedMedia | null = null;
        if (!options.skipPlaybackCache && cacheAvailable()) {
            // **双读**：新键（用户四档）优先；历史版本可能留下按默认档位拼的旧键。
            // 不清空缓存 —— 已落盘的歌断网也要能放，清空等于让用户重新下载一次。
            const fallbackQuality = deps.getDefaultQuality?.();
            const candidates = mediaCacheKeyCandidates(item.platform, item.id, mfQuality, fallbackQuality);
            for (const key of candidates) {
                cached = await lookupCache(key);
                if (cached) {
                    break;
                }
            }
        }
        if (cached) {
            /**
             * 缓存命中只信**索引里的实测**（R8 后续修复）：
             * 旧索引的 `native` 可能是历史脏值（request 档位 / master），不能直接展示；
             * 用 `format + measuredBytes` 反推，推不出就留空，由 UI 显示“未知”。
             */
            const cachedNative = inferNativeQualityFromMeasured(
                cached.format as IMeasuredAudioFormat | undefined,
                cached.measuredBytes,
            );
            if (!options.probeMode) {
                deps.meta.set(item, {
                    actualPlatform: item.platform,
                    // 缓存里记了当时命中的源，恢复它菜单才能显示「这个源有哪些档」
                    sourceId: cached.sourceId ?? "cache",
                    nativeQuality: cachedNative,
                    verifiedAt: Date.now(),
                    measured: cached.format as never,
                    // R8：缓存命中也能显示大小；缺失就是 undefined（绝不估算）
                    measuredBytes: cached.measuredBytes,
                });
            }
            return {
                // **返回用户档位**，不是缓存里记的原生档位（E27）：
                // 原生档位只属于 resolve meta，写进 `currentQuality` 会污染界面与缓存键。
                quality: mfQuality,
                mediaSource: { url: cached.url },
                measured: cached.format as never,
                measuredBytes: cached.measuredBytes,
            };
        }

        // ---- ①.5 **全局一个音源都没有**：不做无意义的取址，直接给可执行的提示 ----
        // （编号是历史叫法）位置刻意在「②.5 播放缓存」**之后**、本地分支**之后**、③ lx 取址**之前**：
        // - 本地分支在上面：本地歌曲不需要任何音源脚本，必须照常播放（回归项）；
        // - 播放缓存也在上面：已落盘的网络歌曲是本地文件、断网也能放，不该因为用户后来
        //   清空了音源脚本就把已经缓存下来的歌一起封掉。缓存命中时根本不该问这个问题
        //   （多一次 IPC，且答案是「没源」也不影响播放）。
        //   → 所以只有「缓存也没命中、真要去网上取」时才会走到这里，正是该提示的场景。
        //
        // 判据必须**两个注册表都空**才算「一个源都没有」：
        // ① 落雪运行时（`hasUsableMusicSource`）—— 用户通过侧边栏「音源管理」导入的脚本落在这里，
        //    legacy 的 `musicfree-plugins` 永远是空的 → 只看 legacy 判会得到恒为真的守卫
        //    （导入前后表现完全一样，这正是 adbf257 的回归本身）；
        // ② legacy MF 插件（`listMusicSourcePlugins`）—— 「插件管理」这条路仍然活着，
        //    只装了 legacy 插件、没导入落雪脚本的用户靠 ④ MF 兜底播出 → 只看 ① 会让这类用户
        //    连 ④ 都不试就被拦住（这就是只问 ① 引入的回归）。
        //
        // 而且只在「**一个源都没有**」时才拦：有源但当前平台没有对应源（例如只装了网易云
        // 的源去播 QQ 的歌）**不拦** —— 那种情况说「未导入可用音源」是假话，还会把用户
        // 引去重复导入。让它走原链路，由 `resolve-orchestrator` 给出
        // `WJ-1005`（平台 xx 下没有启用中且支持 musicUrl 的音源）再走既有失败提示。
        //
        // 「便宜的判断放前面」：`hasUsableMusicSource()` 只是一次内存态查询，而
        // `listMusicSourcePlugins()` 内部要走 `getSortedSupportedPlugin` → `AppConfig.getConfig`
        // → `filter` + `sort`。这里在每次网络取址都会执行，探测模式（预加载 / 档位探测）还会高频
        // 命中，所以要靠 `||` 的短路把它挡在命中之后；同时也避免 legacy 查询的异常（`getConfig`
        // 读坏配置、sort 比较器抛错）把这条取址主链路整条中断 —— 它原本只属于 ④ MF 兜底。
        const hasAnyRegistrySource =
            (await deps.hasUsableMusicSource()) || deps.plugins.listMusicSourcePlugins().length > 0;
        if (!hasAnyRegistrySource) {
            if (!options.probeMode) {
                // 探测模式（预加载 / 档位探测）静默失败：它只是后台在问「这档有没有」，
                // 每探一次就弹一条 Toast 会把界面刷满，而且用户没有可执行的动作。
                if (!options.preserveMetaOnFailure) {
                    // 手动切档失败时音频还在放原来那一条，清掉胶囊会从「无损」跳成「未知」
                    deps.meta.clear();
                }
                // 用户原话是「未导入可用音源」：文案里必须有这几个字，并指向能解决问题的入口
                deps.toastWarn("未导入可用音源，无法播放网络歌曲。请到左下角「音源管理」导入音源脚本");
            }
            // **不调 `commitFailure`**：没音源不是「这个源挂了」。
            // 落一条失败记录只会让「播放失败列表」里堆满永远重试不成功的行。
            throw new MediaSourceNoSourceError(`未导入可用音源，无法播放网络歌曲（《${item.title}》）`);
        }

        // ---- ③ lx 取址 ----
        // 标记「为这首歌取播放源」：进度事件据此过滤掉后台预加载的噪音
        if (!options.probeMode) {
            markResolvingSong(`${item.platform}:${item.id}`);
        }
        const lxResult = await deps.resolveMusicUrl(item, mfQuality, {
            skipCache: options.skipCache,
            exactNative: options.exactNative,
            probeMode: options.probeMode,
            crossSourceQuality: deps.getCrossSourceQuality?.() === true,
            preferredSourceId: options.preferredSourceId,
            budgetMs: options.budgetMs,
        });
        if (isResolveSuccess(lxResult)) {
            // 探测模式不写「当前播放源」元信息：探测会用不同档位反复打同一个 store，
            // 写进去会把播放页的「当前音质 / 使用中的源」刷成探测结果
            if (!options.probeMode) {
                deps.meta.set(item, lxResult);
            }
            // 后台落盘：下次同一首直接读本地，也支持断网播放。
            // **探测不落盘**：一次档位探测会跑 5 个地址，全下下来既费流量又没意义
            if (!options.probeMode) {
                saveMediaCache(
                    lxResult.url,
                    cacheKey,
                    lxResult.measured as unknown as Record<string, unknown>,
                    lxResult.nativeQuality,
                    lxResult.sourceId,
                    // 旁车元数据：源文件没内嵌标签时，本地音乐列表仍能显示真实信息
                    {
                        title: typeof item.title === "string" ? item.title : undefined,
                        artist: typeof item.artist === "string" ? item.artist : undefined,
                        album: typeof item.album === "string" ? item.album : undefined,
                        artwork: typeof item.artwork === "string" ? item.artwork : undefined,
                    },
                );
            }
            return {
                // **返回用户档位**（E27）：`lxResult.nativeQuality` 是脚本实际给的原生档位，
                // 它只该进 resolve meta（上面 `deps.meta.set` 已写），不能覆盖 `currentQuality`。
                quality: mfQuality,
                mediaSource: { url: lxResult.url },
                measured: lxResult.measured,
            };
        }

        // ---- ④ MF 兜底 ----
        const attempts: IPlayFailure.IResolveAttempt[] = [...lxResult.attempts];
        if (!options.probeMode) {
            const mfResult = await tryMfFallback(item, mfQuality, attempts);
            if (mfResult) {
                return mfResult;
            }
        }

        // ---- ⑤ 全失败：全失败 = 一个源都没给出可播地址 ----
        if (options.probeMode) {
            // 探测失败是预期结果，不落库、不弹 Toast、不清 meta
            throw new MediaSourceUnavailableError(
                `探测未取到《${item.title}》的该档位`,
                attempts,
            );
        }
        /**
         * 是否清空「当前播放」元信息。
         *
         * - **首次播放失败**：本来就没在放，清掉是对的（否则胶囊会一直显示上一首）；
         * - **手动切档失败**：音频还在放原来那一条，清掉会让胶囊从「无损」跳成
         *   「未知」，界面和事实相反 —— 调用方传 `preserveMetaOnFailure` 保住它。
         */
        if (options.preserveMetaOnFailure) {
            // 手动切档失败：只抛给调用方，由它提示「这首取不到 X，已保持原音质」。
            // 再走一遍 commitFailure 会额外弹「所有音源均无法播放」并落一条失败记录，
            // 用户看到的就是连着三条 Toast。
            throw new MediaSourceUnavailableError(
                `《${item.title}》取不到所选档位`,
                attempts,
            );
        }
        deps.meta.clear();
        await commitFailure(item, attempts, { silent: options.silentFailureToast === true });
        throw new MediaSourceUnavailableError(
            `所有音源均无法播放《${item.title}》（${attempts.length} 次尝试）`,
            attempts,
        );
    }

    /**
     * 执行一个「前置失效钩子」，**单个失败不阻断重试**。
     *
     * 这里刻意吞错：清缓存 / 重置熔断都只是「让重试更可能成功」的优化，
     * 任何一步失败都不该让用户点不动那个按钮。真正决定成败的是重跑那一步。
     *
     * @param tag 日志标签
     * @param hook 钩子
     */
    async function runHook(tag: string, hook: () => Promise<void>): Promise<void> {
        try {
            await hook();
        } catch (error) {
            deps.logger.logError("media-source", error as Error, { hook: tag });
        }
    }

    /**
     * 单条重试（五步，顺序不可调）。
     *
     * @param item 歌曲
     * @param mfQuality 用户四档
     * @returns 判别联合结果（业务失败不抛错）
     */
    async function retryFailure(
        item: IMusic.IMusicItem,
        mfQuality: IMusic.IQualityKey,
    ): Promise<IRetryOutcome> {
        const failureId = makeFailureId(item.platform, item.id);

        // ---- ① 手动重试 +1（放最前：即使后面重跑失败，这一次「用户点过」也必须记上）----
        await runHook("bumpRetryCount", () => deps.failures.bumpRetryCount(failureId));

        // ---- ② 清解析缓存（10min 内的旧结果里可能躺着那条坏 URL）----
        await runHook("clearResolveCache", () => deps.retryHooks.clearResolveCache());

        // ---- ③ 重置熔断（**必须早于 ④**，否则重跑第一条就是 breakerOpen）----
        await runHook("resetBreaker", () => deps.retryHooks.resetBreaker());

        // ---- ④ 重跑完整五步（skipCache：绕过解析缓存 + 探测缓存，真发一次请求）----
        // 这里**不走在飞去重表**：用户显式点重试就是要一次新的取址，
        // 撞上并发 fetch 时宁可多一次请求，也不要让他点了却拿到别人的旧结果。
        //
        // **必须同时跳过播放缓存**（R1-4）：失败重试的典型场景就是「缓存文件坏了 / 半截」，
        // 只传 skipCache 会绕过解析缓存，却仍然命中坏掉的本地缓存，重试等于没试。
        try {
            const result = await fetchMediaSource(item, mfQuality, {
                skipCache: true,
                skipPlaybackCache: true,
                // 手动重试是用户显式动作：失败必须让他看到结果，**不静默**
                silentFailureToast: false,
            });
            // ---- ⑤ 成功：置「已恢复」（不删行，保留诊断价值）----
            await runHook("markResolved", () => deps.failures.markResolved(failureId));
            return { ok: true, ...result };
        } catch (error) {
            if (error instanceof MediaSourceUnavailableError) {
                // 失败已由 fetchMediaSource 内部的 commitFailure 落库 + Toast（唯一入口，不重复）
                return { ok: false, attempts: error.attempts, message: error.message };
            }
            // WJ-1014（mapper bug）/ WJ-1015（被抢占）不是「取不到地址」，原样上抛给调用方
            throw error;
        }
    }

    /**
     * 清空失败记录（**只清表**）。
     */
    async function clearFailures(): Promise<void> {
        await deps.failures.clear();
    }

    return {
        fetch(
            item: IMusic.IMusicItem,
            mfQuality: IMusic.IQualityKey,
            options: {
                exactNative?: string;
                probeMode?: boolean;
                preserveMetaOnFailure?: boolean;
                preferredSourceId?: string;
                skipPlaybackCache?: boolean;
                budgetMs?: number;
                /** 静默失败 Toast（R6）：`true` 时全失败只落库、不逐首弹 */
                silentFailureToast?: boolean;
            } = {},
        ): Promise<IFetchResult> {
            // ---- ② 在飞去重 ----
            // 去重键带上 exactNative：不然「探测 Hi-Res」和「播放无损」会撞成同一个请求
            // 也必须带上 skipPlaybackCache：下载器要的是 http 地址，播放要的是本地缓存地址，
            // 共用去重键会让先到的那次决定后到者的结果（表现为下载到 .mp3 坏文件 / 播不出缓存）
            const key = `${item.platform}:${item.id}:${mfQuality}:${options.exactNative ?? ""}:${options.preserveMetaOnFailure ? "keep" : ""}:${options.skipPlaybackCache ? "nocache" : ""}`;
            const existing = inflight.get(key);
            if (existing) {
                return existing;
            }
            const task = fetchMediaSource(item, mfQuality, options).finally(() => {
                inflight.delete(key);
            });
            inflight.set(key, task);
            return task;
        },
        getInflightCount(): number {
            return inflight.size;
        },
        commitFailure,
        retryFailure,
        clearFailures,
    };
}

export { MediaSourceInputError, MediaSourcePreempted };
export type { LxResolveResult, IProbeResult };
