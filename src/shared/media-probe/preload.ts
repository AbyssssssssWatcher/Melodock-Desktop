/**
 * @file media-probe/preload.ts
 * @description
 * 流探测的 preload 桥：把 `probeMediaUrl` 暴露给渲染进程。
 *
 * 通道名逐字复用 `main/ipc.ts` 的 `MEDIA_PROBE_CHANNELS`。
 * preload 不能 import `main/ipc.ts`（会把 electron 主进程模块与 `node:http` 打进 preload bundle），
 * 所以这里内联一份常量 —— **#19 的静态断言会校验两侧集合互相包含**，拼错会直接红。
 */
import { contextBridge, ipcRenderer } from "electron";

/** 通道名（必须与 `main/ipc.ts` 的 `MEDIA_PROBE_CHANNELS` 完全一致） */
const CHANNELS = {
    probe: "@shared/media-probe/probe",
} as const;

/**
 * 探测入参（跨 IPC 只能是纯数据，**不含 AbortSignal**）。
 */
interface IProbeParams {
    url: string;
    timeoutMs?: number;
    skipCache?: boolean;
    /** 顺带收集多少字节用于解析容器头 */
    collectBytes?: number;
}

/** 探测结论（与主进程 `IProbeResult` 结构一致） */
interface IProbeResult {
    ok: boolean;
    status?: number;
    contentType?: string;
    contentLength?: number;
    totalLength?: number;
    readBytes?: number;
    verifiedAt?: number;
    /** 从容器头实测出的编码参数 */
    format?: {
        codec: string;
        lossless: boolean;
        sampleRate?: number;
        bitDepth?: number;
        channels?: number;
        bitrate?: number;
        duration?: number;
    };
    fromCache: boolean;
    verdict: "ok" | "badStatus" | "emptyBody" | "timeout" | "network" | "badContentType";
    detail?: string;
}

contextBridge.exposeInMainWorld("@shared/media-probe", {
    probe: (params: IProbeParams): Promise<IProbeResult> =>
        ipcRenderer.invoke(CHANNELS.probe, params),
});
