/**
 * @file renderer/core/media-source/singleton.ts
 * @description
 * `MediaSourceService` 的**生产装配**（唯一 import Dexie / plugin-manager / toast 的地方）。
 *
 * `index.ts` 是纯实现（依赖注入，可单测）；本文件把它们接上真实实现。
 * `track-player` 从这里取 `MediaSourceService` —— 不要去 import `index.ts` 的工厂自己装配，
 * 否则会绕过去重表（每装配一次就是一份新的 inflight Map）。
 */
import { localPluginName } from "@/common/constant";
import AppConfig from "@shared/app-config/renderer";
import PluginManager from "@shared/plugin-manager/renderer";
import logger from "@shared/logger/renderer";
import { toast } from "react-toastify";
import { probeMediaUrl } from "@shared/media-probe/renderer";
import { createMediaSourceService } from "./index";
import { failureStore } from "./failure-store";
import { clearResolveMeta, setResolveMeta } from "./store";
import { clearResolveCache, hasUsableMusicSource, resetBreaker, resolveMusicUrl } from "./lx-bridge";

/** 生产单例（全应用唯一一份，含唯一的在飞去重表） */
export const MediaSourceService = createMediaSourceService({
    resolveMusicUrl,
    probe: probeMediaUrl,
    /**
     * ①.5 守卫的**主要**判据：问**播放真正会用的那套注册表**（落雪运行时里已加载的脚本实例）。
     *
     * 刻意**不用** `PluginManager.getSortedSupportedPlugin("getMediaSource")` 当**唯一**判据：
     * 那个读的是 legacy MusicFree 插件目录（`userData/musicfree-plugins`），
     * 而用户从「音源管理」导入的脚本落在 `userData/wujie-sources` —— 两套注册表互不相干。
     * 用前者判后者，用户导入完 5 个脚本后依然恒为「一个源都没有」，播放会被彻底堵死。
     *
     * 但它也不足以单独成判：legacy 插件那条路仍然活着（见下面的 `plugins`），
     * 所以 `index.ts` 的 ①.5 是「本函数说没源 **且** legacy 插件列表也为空」才拦。
     */
    hasUsableMusicSource,
    plugins: {
        /**
         * 只服务于 ④ MF 兜底（legacy MF 插件）+ ①.5 的**次要**条件。
         *
         * ⚠️ 不要拿它**单独**判「有没有导入音源」：用户从「音源管理」导入的脚本
         * 不在这个目录里，单独判会恒为空（adbf257 的回归）。
         */
        listMusicSourcePlugins: () => PluginManager.getSortedSupportedPlugin("getMediaSource"),
        getMediaSource: (platform, item, quality) =>
            PluginManager.callPluginDelegateMethod({ platform }, "getMediaSource", item, quality),
    },
    recordFailure: (input) => failureStore.record(input),
    failures: {
        markResolved: (id) => failureStore.markResolved(id),
        bumpRetryCount: (id) => failureStore.bumpRetryCount(id),
        clear: () => failureStore.clear(),
    },
    retryHooks: {
        clearResolveCache: () => clearResolveCache(),
        resetBreaker: () => resetBreaker(),
    },
    toastWarn: (message) => toast.warn(message),
    meta: {
        set: (item, result) => setResolveMeta(item, result),
        clear: () => clearResolveMeta(),
    },
    getWhenQualityMissing: () => AppConfig.getConfig("playMusic.whenQualityMissing"),
    // 历史缓存键双读：老版本可能用默认档位拼键（当时 currentQuality 被原生档位污染过）
    getDefaultQuality: () => AppConfig.getConfig("playMusic.defaultQuality"),
    // 跨源补档已下线：取址按档位从上向下依次匹配，不再去别的源补档。
    // 配置键保留（类型 / 默认值 / 迁移都不动），这里硬编码 false，
    // 免得老用户配置里残留的 true 变成一个没有 UI 可关的活开关。
    getCrossSourceQuality: () => false,
    isLocalPlatform: (platform) => platform === localPluginName,
    logger: {
        logError: (tag, error, extra) => logger.logError(tag, error, extra),
    },
});

export default MediaSourceService;
export { createMediaSourceService, MediaSourceNoSourceError, MediaSourceUnavailableError } from "./index";
export type {
    IFetchResult,
    IFailureDeps,
    IMediaSourceService,
    IMediaSourceDeps,
    IRetryHooks,
    IRetryOutcome,
} from "./index";
