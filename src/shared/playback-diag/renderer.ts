/**
 * @file shared/playback-diag/renderer.ts
 * @description
 * 播放诊断日志的渲染进程客户端。
 *
 * ## 三条硬约束
 * 1. **永不抛错**：日志是排障基础设施，任何环节失败都不能影响播放；
 * 2. **Node 单测安全**：没有 `window` / 没有 preload 桥时全部退化为 no-op；
 * 3. **开关缓存**：主进程会权威地再次校验，这里缓存一份只为省掉明显无用的 IPC。
 */
import type { IPlaybackDiagInput, IPlaybackDiagState } from "./channels";

/** preload 暴露的桥 */
interface IPlaybackDiagBridge {
    log: (payload: IPlaybackDiagInput | IPlaybackDiagInput[]) => void;
    getState: () => Promise<IPlaybackDiagState>;
    openDir: () => Promise<boolean>;
}

/**
 * 取 preload 桥；不存在返回 `null`（Node / 未注入时）。
 */
function getBridge(): IPlaybackDiagBridge | null {
    try {
        if (typeof window === "undefined") {
            return null;
        }
        return (window as unknown as Record<string, IPlaybackDiagBridge>)["@shared/playback-diag"] ?? null;
    } catch {
        return null;
    }
}

/**
 * 渲染侧缓存的开关（`null` = 还没从主进程拿到，按「允许」处理，
 * 让主进程做最终把关，避免启动早期漏事件）。
 */
let cachedEnabled: boolean | null = null;

/**
 * 更新渲染侧开关缓存（bootstrap 拿到主进程状态后调用）。
 *
 * @param enabled 是否启用
 */
export function setPlaybackDiagEnabled(enabled: boolean): void {
    cachedEnabled = enabled;
}

/** 当前渲染侧缓存是否允许发送 */
export function isPlaybackDiagEnabled(): boolean {
    return cachedEnabled !== false;
}

/**
 * 投递一条或一批事件（fire-and-forget，永不抛错）。
 *
 * @param payload 事件
 */
export function sendPlaybackDiag(payload: IPlaybackDiagInput | IPlaybackDiagInput[]): void {
    try {
        if (!isPlaybackDiagEnabled()) {
            return;
        }
        const bridge = getBridge();
        if (!bridge) {
            return;
        }
        bridge.log(payload);
    } catch {
        // 忽略
    }
}

/**
 * 取主进程生效状态（bootstrap 初始化 / 设置页用）。
 *
 * @returns 状态；桥不可用或失败时返回 `null`
 */
export async function getPlaybackDiagState(): Promise<IPlaybackDiagState | null> {
    try {
        const bridge = getBridge();
        if (!bridge) {
            return null;
        }
        return await bridge.getState();
    } catch {
        return null;
    }
}

/**
 * 在系统文件管理器里打开日志目录。
 *
 * @returns 是否成功
 */
export async function openPlaybackLogDir(): Promise<boolean> {
    try {
        const bridge = getBridge();
        if (!bridge) {
            return false;
        }
        return await bridge.openDir();
    } catch {
        return false;
    }
}
