/**
 * @file media-probe/main/ipc.ts
 * @description
 * `probeMediaUrl` 的 IPC 暴露（主进程侧）。
 *
 * ## 为什么必须走 IPC，而不是渲染进程自己 fetch
 * 探测实现依赖 `node:http`（GET + `Range: bytes=0-1`、读到首字节即 destroy）。
 * 如果渲染进程用 `fetch` 重新实现一遍，就会**有两套判据**：
 * `content-type` 白名单、206 判定、3s 超时值迟早不一致 ——
 * 后果是「同一个地址在插件源判成功、在脚本源判失败」，这是最难查的一类不一致。
 *
 * ## 契约
 * 入参只允许 `{ url, timeoutMs? }`：**不传 `AbortSignal`**（IPC 无法序列化），
 * 取消由主进程侧的超时兜底。
 * 返回值就是 `IProbeResult`，**IPC 层不做任何加工**。
 */
import { ipcMain } from "electron";
import { probeMediaUrl, type IProbeResult } from "./index";

/** 通道名（preload 侧必须逐字一致） */
export const MEDIA_PROBE_CHANNELS = {
    probe: "@shared/media-probe/probe",
} as const;

/** 探测入参（跨 IPC 只能是纯数据） */
export interface IProbeIpcParams {
    /** 播放地址 */
    url: string;
    /** 超时毫秒，默认 3000 */
    timeoutMs?: number;
    /** 跳过探测缓存（单条重试时用） */
    skipCache?: boolean;
    /** 顺带收集多少字节用于解析容器头（0 或不传 = 不解析） */
    collectBytes?: number;
}

/**
 * 注册 media-probe 的 IPC handler。
 *
 * 幂等：重复调用先 `removeHandler`，避免 Electron Forge 热重载时报
 * "Attempted to register a second handler"。
 */
export function setupMediaProbeIpc(): void {
    ipcMain.removeHandler(MEDIA_PROBE_CHANNELS.probe);
    ipcMain.handle(
        MEDIA_PROBE_CHANNELS.probe,
        async (_event, params: IProbeIpcParams): Promise<IProbeResult> => {
            const url = String(params?.url ?? "").trim();
            if (!url) {
                return { ok: false, verdict: "network", fromCache: false, detail: "url 为空" };
            }
            // 主进程侧把 timeoutMs 收敛到合理区间：IPC 入参不可信，防止传 0 或 10 分钟
            const timeoutMs = Math.min(15_000, Math.max(500, Number(params?.timeoutMs ?? 3000)));
            // collectBytes 同样收敛区间：最多 128KB，防止 IPC 调用方要一整首
            const collectBytes = Math.min(131_072, Math.max(0, Number(params?.collectBytes ?? 0)));
            return probeMediaUrl(url, {
                timeoutMs,
                skipCache: params?.skipCache === true,
                collectBytes,
            });
        },
    );
}

/**
 * 移除 handler（应用退出 / 测试）。
 */
export function teardownMediaProbeIpc(): void {
    ipcMain.removeHandler(MEDIA_PROBE_CHANNELS.probe);
}
