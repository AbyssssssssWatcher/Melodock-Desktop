/**
 * @file lx-runtime/preload.ts
 * @description
 * 落雪运行时的 preload 桥：把 `ipcRenderer.invoke` 包成渲染进程可直接调的方法，
 * 挂到 `window["@shared/lx-runtime"]`。
 *
 * 通道名**逐字复用** `main/ipc.ts` 的 `LX_RUNTIME_CHANNELS`，避免两处拼错。
 * 注意：preload 里不能 import 整个 `main/index.ts`（会连带把 axios / vm 打进 preload bundle），
 * 所以通道常量在这里**内联一份**。
 *
 * ## 为什么这份内联表不会悄悄漂移
 * 表上带 `satisfies Record<keyof typeof LX_RUNTIME_CHANNELS, string>`：
 * 键集合从主进程的常量表派生，主进程加/删/改名一个通道，这里少写或多写都会
 * **tsc 直接报错**。（只写 `as const` 是不够的 —— 那样两份表毫无类型关联，
 * 备注里的保证只存在于注释里。）
 *
 * 用的是 `import type`：编译期被完全擦除，`ts-loader(transpileOnly)` 也不会
 * 顺着它把 electron / axios 打进 preload bundle。
 */
import { contextBridge, ipcRenderer } from "electron";
import type { LX_RUNTIME_CHANNELS } from "./main/ipc";

/**
 * 通道名（必须与 `main/ipc.ts` 的 `LX_RUNTIME_CHANNELS` 完全一致 —— 由下面的
 * `satisfies` 在编译期强制，不是靠人看注释）。
 */
const CHANNELS = {
    registerScript: "@shared/lx-runtime/register-script",
    removeScript: "@shared/lx-runtime/remove-script",
    retryScript: "@shared/lx-runtime/retry-script",
    getScriptList: "@shared/lx-runtime/get-script-list",
    getAllSources: "@shared/lx-runtime/get-all-sources",
    /** 全局是否存在可用取址源（播放前「未导入可用音源」判据） */
    hasUsableMusicSource: "@shared/lx-runtime/has-usable-music-source",
    enableSource: "@shared/lx-runtime/enable-source",
    setSourceOrder: "@shared/lx-runtime/set-source-order",
    resolveMusicUrl: "@shared/lx-runtime/resolve-music-url",
    getLyric: "@shared/lx-runtime/get-lyric",
    getPic: "@shared/lx-runtime/get-pic",
    applySettings: "@shared/lx-runtime/apply-settings",
    clearCaches: "@shared/lx-runtime/clear-caches",
    clearResolveCache: "@shared/lx-runtime/clear-resolve-cache",
    resetBreaker: "@shared/lx-runtime/reset-breaker",
    getDiagnostics: "@shared/lx-runtime/get-diagnostics",
    setPreloadQueue: "@shared/lx-runtime/set-preload-queue",
    cancelPreload: "@shared/lx-runtime/cancel-preload",
    resolveProgress: "@shared/lx-runtime/resolve-progress",
} as const satisfies Record<keyof typeof LX_RUNTIME_CHANNELS, string>;

/** 暴露给渲染进程的模块 */
const lxRuntimeBridge = {
    registerScript: (params: IRegisterScriptParams) => ipcRenderer.invoke(CHANNELS.registerScript, params),
    removeScript: (scriptId: string) => ipcRenderer.invoke(CHANNELS.removeScript, scriptId),
    retryScript: (scriptId: string) => ipcRenderer.invoke(CHANNELS.retryScript, scriptId),
    getScriptList: () => ipcRenderer.invoke(CHANNELS.getScriptList),
    getAllSources: () => ipcRenderer.invoke(CHANNELS.getAllSources),
    /**
     * 全局是否存在「启用中且声明了 musicUrl」的源。
     *
     * 只读内存里的脚本元数据，不解析源码、不碰磁盘，可以在每次播放前调。
     */
    hasUsableMusicSource: (): Promise<boolean> => ipcRenderer.invoke(CHANNELS.hasUsableMusicSource),
    enableSource: (sourceId: string, enabled: boolean) =>
        ipcRenderer.invoke(CHANNELS.enableSource, sourceId, enabled),
    setSourceOrder: (orderedSourceIds: string[]) =>
        ipcRenderer.invoke(CHANNELS.setSourceOrder, orderedSourceIds),
    resolveMusicUrl: (request: ILxResolveRequestLike) =>
        ipcRenderer.invoke(CHANNELS.resolveMusicUrl, request),
    getLyric: (request: { item: ILxMusicItemLike; quality?: IMusic.IQualityKey }) =>
        ipcRenderer.invoke(CHANNELS.getLyric, request),
    getPic: (request: { item: ILxMusicItemLike; quality?: IMusic.IQualityKey }) =>
        ipcRenderer.invoke(CHANNELS.getPic, request),
    applySettings: (settings: ILxRuntimeSettingsLike) =>
        ipcRenderer.invoke(CHANNELS.applySettings, settings),
    clearCaches: () => ipcRenderer.invoke(CHANNELS.clearCaches),
    /** 单条重试：只清解析缓存 */
    clearResolveCache: () => ipcRenderer.invoke(CHANNELS.clearResolveCache),
    /** 单条重试：只重置熔断（不重置就只会拿到 breakerOpen） */
    resetBreaker: () => ipcRenderer.invoke(CHANNELS.resetBreaker),
    getDiagnostics: () => ipcRenderer.invoke(CHANNELS.getDiagnostics),
    /** `null` = 占位（本地歌不需要音源），保留数组下标 */
    setPreloadQueue: (items: Array<ILxMusicItemLike | null>, currentIndex: number) =>
        ipcRenderer.invoke(CHANNELS.setPreloadQueue, items, currentIndex),
    /** reason 只允许三种；`preempted` 是主进程内部态，渲染侧不要传 */
    cancelPreload: (reason: "music-changed" | "queue-changed" | "dispose") =>
        ipcRenderer.invoke(CHANNELS.cancelPreload, reason),
};

/** 注册脚本入参（preload 不能 import main，故此处声明一份结构等价类型） */
interface IRegisterScriptParams {
    scriptId?: string;
    name: string;
    code: string;
    author?: string;
    version?: string;
    path?: string;
}

/** 音乐条目最小结构 */
interface ILxMusicItemLike {
    platform?: string;
    id?: string;
    title?: string;
    artist?: string;
    album?: string;
    duration?: number;
}

/** 取址请求最小结构 */
interface ILxResolveRequestLike {
    item: ILxMusicItemLike;
    quality: IMusic.IQualityKey;
    whenQualityMissing?: "higher" | "lower" | "skip";
    crossPlatformResolve?: boolean;
    skipCache?: boolean;
}

/** 设置最小结构 */
interface ILxRuntimeSettingsLike {
    quality?: IMusic.IQualityKey;
    whenQualityMissing?: "higher" | "lower" | "skip";
    crossPlatformResolve?: boolean;
    preloadQueueSize?: number;
}

/** 订阅取址实时进度（返回取消函数） */
function onResolveProgress(callback: (event: unknown) => void): () => void {
    const listener = (_event: unknown, payload: unknown): void => callback(payload);
    ipcRenderer.on(CHANNELS.resolveProgress, listener);
    return () => {
        ipcRenderer.removeListener(CHANNELS.resolveProgress, listener);
    };
}

contextBridge.exposeInMainWorld("@shared/lx-runtime", {
    ...lxRuntimeBridge,
    onResolveProgress,
});
