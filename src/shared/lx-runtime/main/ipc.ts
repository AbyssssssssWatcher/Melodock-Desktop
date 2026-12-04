/**
 * @file lx-runtime/main/ipc.ts
 * @description
 * `LxRuntime` 的 IPC 注册（主进程侧）。
 *
 * **为什么和 `index.ts` 分开**：`index.ts` 是纯 Node 的运行时门面，可被 `npx tsx`
 * 直接验证；一旦 import electron 就只能跑在 Electron 里。T07 的 6 条新验收全是纯逻辑，
 * 不该为跑测试拉起 Electron。所以这里单独放 electron 依赖。
 *
 * IPC 通道命名沿用项目既有约定（`@shared/<module>/<action>`）。
 */
import { BrowserWindow, ipcMain } from "electron";
import { getLxRuntime, type ILxRuntimeOptions, type IRegisterScriptParams } from "./index";
import type { IResolveRequest } from "./resolve-orchestrator";
import type { PreloadCancelReason } from "./preload-queue";

/** 通道名（preload 侧必须逐字一致） */
export const LX_RUNTIME_CHANNELS = {
    registerScript: "@shared/lx-runtime/register-script",
    removeScript: "@shared/lx-runtime/remove-script",
    retryScript: "@shared/lx-runtime/retry-script",
    getScriptList: "@shared/lx-runtime/get-script-list",
    getAllSources: "@shared/lx-runtime/get-all-sources",
    /** 全局是否存在「启用中且声明了 musicUrl」的源（播放前的「未导入可用音源」判据） */
    hasUsableMusicSource: "@shared/lx-runtime/has-usable-music-source",
    enableSource: "@shared/lx-runtime/enable-source",
    setSourceOrder: "@shared/lx-runtime/set-source-order",
    resolveMusicUrl: "@shared/lx-runtime/resolve-music-url",
    getLyric: "@shared/lx-runtime/get-lyric",
    getPic: "@shared/lx-runtime/get-pic",
    applySettings: "@shared/lx-runtime/apply-settings",
    clearCaches: "@shared/lx-runtime/clear-caches",
    /** 单条重试用：只清解析缓存（不动匹配缓存 / 熔断） */
    clearResolveCache: "@shared/lx-runtime/clear-resolve-cache",
    /** 单条重试用：只重置熔断 */
    resetBreaker: "@shared/lx-runtime/reset-breaker",
    getDiagnostics: "@shared/lx-runtime/get-diagnostics",
    setPreloadQueue: "@shared/lx-runtime/set-preload-queue",
    cancelPreload: "@shared/lx-runtime/cancel-preload",
    /** 主 → 渲染：取址实时进度（源弹窗状态 / 失败日志） */
    resolveProgress: "@shared/lx-runtime/resolve-progress",
} as const;

/**
 * 注册全部 lx-runtime IPC handler。
 *
 * 幂等：重复调用会先 `removeHandler`，避免 forge 热重载时报
 * "Attempted to register a second handler"。
 *
 * @param options 运行时选项（必须在首次调用前给定代理等配置）
 */
export function setupLxRuntimeIpc(options?: ILxRuntimeOptions): void {
    /**
     * 进度广播：任何窗口都能收到（主窗口 + 可能存在的歌词窗口）。
     *
     * `webContents.send` 在窗口销毁后调用会抛错，所以逐个判 `isDestroyed()`。
     */
    const runtime = getLxRuntime({
        ...options,
        onResolveProgress: (event) => {
            for (const win of BrowserWindow.getAllWindows()) {
                if (!win.isDestroyed()) {
                    win.webContents.send(LX_RUNTIME_CHANNELS.resolveProgress, event);
                }
            }
            options?.onResolveProgress?.(event);
        },
    });

    const handle = <TArgs extends unknown[], TResult>(
        channel: string,
        listener: (...args: TArgs) => TResult | Promise<TResult>,
    ): void => {
        ipcMain.removeHandler(channel);
        ipcMain.handle(channel, (_event, ...args: unknown[]) => listener(...(args as TArgs)));
    };

    handle<[IRegisterScriptParams], unknown>(LX_RUNTIME_CHANNELS.registerScript, (params) =>
        runtime.registerScript(params),
    );
    handle<[string], boolean>(LX_RUNTIME_CHANNELS.removeScript, (scriptId) => runtime.removeScript(scriptId));
    handle<[string], unknown>(LX_RUNTIME_CHANNELS.retryScript, (scriptId) => runtime.retryScript(scriptId));
    handle<[], unknown>(LX_RUNTIME_CHANNELS.getScriptList, () => runtime.getScriptList());
    handle<[], unknown>(LX_RUNTIME_CHANNELS.getAllSources, () => runtime.getAllSources());
    handle<[], boolean>(LX_RUNTIME_CHANNELS.hasUsableMusicSource, () => runtime.hasUsableMusicSource());
    handle<[string, boolean], boolean>(LX_RUNTIME_CHANNELS.enableSource, (sourceId, enabled) =>
        runtime.enableSource(sourceId, enabled),
    );
    handle<[string[]], void>(LX_RUNTIME_CHANNELS.setSourceOrder, (orderedSourceIds) => {
        runtime.setSourceOrder(orderedSourceIds);
    });
    handle<[IResolveRequest], unknown>(LX_RUNTIME_CHANNELS.resolveMusicUrl, (request) =>
        runtime.resolveMusicUrl(request),
    );
    handle<[{ item: IResolveRequest["item"]; quality?: IMusic.IQualityKey }], unknown>(
        LX_RUNTIME_CHANNELS.getLyric,
        (request) => runtime.getLyric(request),
    );
    handle<[{ item: IResolveRequest["item"]; quality?: IMusic.IQualityKey }], unknown>(
        LX_RUNTIME_CHANNELS.getPic,
        (request) => runtime.getPic(request),
    );
    handle<[Parameters<typeof runtime.applySettings>[0]], void>(LX_RUNTIME_CHANNELS.applySettings, (settings) => {
        runtime.applySettings(settings);
    });
    handle<[], void>(LX_RUNTIME_CHANNELS.clearCaches, () => {
        runtime.clearAllCaches();
    });
    handle<[], void>(LX_RUNTIME_CHANNELS.clearResolveCache, () => {
        runtime.clearResolveCacheOnly();
    });
    handle<[], void>(LX_RUNTIME_CHANNELS.resetBreaker, () => {
        runtime.resetBreaker();
    });
    handle<[Array<{ platform?: string; id?: string; title?: string; artist?: string; duration?: number } | null>, number], void>(
        LX_RUNTIME_CHANNELS.setPreloadQueue,
        (items, currentIndex) => {
            runtime.setPreloadQueue(items, currentIndex);
        },
    );
    handle<[PreloadCancelReason], void>(LX_RUNTIME_CHANNELS.cancelPreload, (reason) => {
        runtime.cancelPreload(reason);
    });
    handle<[], unknown>(LX_RUNTIME_CHANNELS.getDiagnostics, () => ({
        scripts: runtime.getScriptList(),
        sources: runtime.getAllSources(),
        breaker: runtime.getBreakerSnapshot(),
        pendingTimers: runtime.getPendingTimerCount(),
        preload: runtime.getPreloadQueue().getStats(),
    }));
}

/**
 * 卸载全部 handler（应用退出 / 测试）。
 */
export function teardownLxRuntimeIpc(): void {
    for (const channel of Object.values(LX_RUNTIME_CHANNELS)) {
        ipcMain.removeHandler(channel);
    }
}
