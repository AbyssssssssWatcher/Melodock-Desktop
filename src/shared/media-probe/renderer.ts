/**
 * @file media-probe/renderer.ts
 * @description
 * 渲染进程侧的流探测客户端。**渲染进程绝不允许自己用 `fetch` 实现探测**
 * （否则会有两套判据：`content-type` 白名单、206 判定、超时值迟早不一致，
 * 后果是「同一地址在插件源判成功、在脚本源判失败」）。
 *
 * 所有探测都必须经这里 → IPC → 主进程 `probeMediaUrl`（唯一判据）。
 */
import type { IProbeResult } from "./main/index";

/** preload 暴露的模块形态 */
interface IMediaProbeBridge {
    probe: (params: {
        url: string;
        timeoutMs?: number;
        skipCache?: boolean;
        collectBytes?: number;
    }) => Promise<IProbeResult>;
}

const bridge = (window as unknown as Record<string, IMediaProbeBridge>)["@shared/media-probe"];

/** 默认探测超时（`playMusic.probeTimeoutMs`） */
export const DEFAULT_PROBE_TIMEOUT_MS = 3000;

/**
 * 探测一个播放地址是否真的能拉流（走主进程）。
 *
 * **永不抛错**：IPC 失败也收敛成 `ok:false`，避免调用方为了探测再加一层 try/catch。
 *
 * @param url 播放地址
 * @param options 超时 / 跳过缓存
 * @returns 探测结果
 */
export async function probeMediaUrl(
    url: string,
    options: { timeoutMs?: number; skipCache?: boolean; collectBytes?: number } = {},
): Promise<IProbeResult> {
    const target = String(url ?? "").trim();
    if (!target) {
        return { ok: false, verdict: "network", fromCache: false, detail: "url 为空" };
    }
    try {
        return await bridge.probe({
            url: target,
            timeoutMs: options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
            skipCache: options.skipCache,
            collectBytes: options.collectBytes,
        });
    } catch (error) {
        return {
            ok: false,
            verdict: "network",
            fromCache: false,
            detail: `探测 IPC 失败：${error instanceof Error ? error.message : String(error)}`,
        };
    }
}

export type { IProbeResult };
