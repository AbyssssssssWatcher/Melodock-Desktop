/**
 * @file main/folia/provider-bridge.ts
 * @description
 * 把 `/melo/provider/*` 的请求转给主窗口渲染层，再把答案带回来。
 *
 * ## 为什么需要这一层
 *
 * 曲库（歌单 / 歌曲 / 收藏 / 日推）全部在渲染进程的 IndexedDB 与推荐引擎里，
 * 主进程没有这些数据。HTTP 请求打到主进程后，只能通过 IPC 问主窗口：
 *
 * ```
 * Folia 页面 ──HTTP──> 主进程 ──IPC──> 主窗口渲染层（取数）
 *                          <──IPC──┘
 * ```
 *
 * 通道名与 `preload/folia.ts` **逐字一致**（preload 独立打包，不 import 主进程模块）。
 *
 * ## 超时：**按 action 分类**（不是统一的 10 秒）
 *
 * 旧实现一律 10 秒。可 `local` / `playlists` 是毫秒级的本地读，而 `daily` / `explore`
 * / `search` 要打多平台接口，慢网下次轮就要十几秒 —— 统一 10 秒等于把「慢」判成
 * 「没有数据」，Folia 那边就是「推荐 / 探索 / 搜索页永远空」。分类口径见
 * `provider-timeout.ts`（`resolveProviderTimeoutMs`）。
 *
 * ## 合并同时进行的相同请求
 *
 * Folia 的界面在失败后会给「刷新」，而每个重试都是一次全新的平台取数；
 * 慢网下重试还会叠在没结束的请求上。这里按 `action + params` 合并**正在跑**的
 * 同名请求（{@link providerRequestKey}）：多个调用方共享同一次往返，
 * 平台请求数不随重试次数翻倍。
 *
 * 峰值过后立即清空（不缓存结果）：Folia 的「刷新」语义就是「要新数据」，
 * 缓存住会让刷新变成假动作。
 */

import { BrowserWindow } from "electron";

import { providerRequestKey, resolveProviderTimeoutMs } from "./provider-timeout";
import type { IFoliaProviderSource } from "./provider-api";

/** 通道（与 preload 逐字一致） */
export const FOLIA_PROVIDER_CHANNELS = {
    request: "@main/folia/provider-request",
    response: "@main/folia/provider-response",
} as const;

/** 等渲染层回答的最长时间（未知 action 的缺省值；具体 action 见 `provider-timeout.ts`） */
const RESPONSE_TIMEOUT_MS = 8_000;

/** 主窗口 URL 里独有的片段（`http://localhost:3000/main_window#/...`） */
const MAIN_WINDOW_URL_HINT = "main_window";

interface IPendingRequest {
    resolve: (value: unknown) => void;
    timer: ReturnType<typeof setTimeout>;
}

/**
 * 宿主日志（懒加载）。
 *
 * 顶层 `import logger` 会把 electron 相关模块链拉进单测进程；这里按需 require 并吞掉失败
 * （与 `provider-api.ts` 的 `getLogger` 同一手法）。
 *
 * @returns logger；不可用时 null
 */
function getLogger(): { logInfo: (message: string, extra?: unknown) => void } | null {
    try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- 懒加载：单测进程里 electron 不可用
        const module = require("@shared/logger/main") as {
            default?: { logInfo: (message: string, extra?: unknown) => void };
        };
        return module?.default ?? null;
    } catch {
        return null;
    }
}

export class FoliaProviderBridge implements IFoliaProviderSource {
    private readonly pending = new Map<string, IPendingRequest>();

    /**
     * 正在跑的相同请求（合并用）。
     *
     * key = {@link providerRequestKey}；value = 与 {@link request} 同样的 Promise。
     * 请求结束后立即删除（不缓存结果，见头注释）。
     */
    private readonly inflight = new Map<string, Promise<unknown>>();

    private sequence = 0;

    /**
     * 问渲染层要一个 action 的数据。
     *
     * @param action 接口名
     * @param params 参数
     * @returns 渲染层的答案；没有主窗口 / 超时返回 null
     */
    async request(action: string, params: Record<string, unknown>): Promise<unknown> {
        const targets = this.targetWindows();
        if (!targets.length) {
            return null;
        }

        const key = providerRequestKey(action, params);
        const running = this.inflight.get(key);
        if (running) {
            getLogger()?.logInfo(`[folia] provider ${action} 合并到正在进行的同一次请求`);
            return running;
        }

        const timeoutMs = resolveProviderTimeoutMs(action) || RESPONSE_TIMEOUT_MS;
        /**
         * 先在本地记下这一份 Promise 再登记，收尾时按**引用相等**清理：
         * 否则「后一个同名请求已登记、前一个刚结束」时会误删后者的条目。
         */
        let tracked: Promise<unknown> | null = null;
        const release = (): void => {
            if (tracked && this.inflight.get(key) === tracked) {
                this.inflight.delete(key);
            }
        };
        tracked = this.dispatch(action, params, targets, timeoutMs).then(
            (value) => {
                release();
                return value;
            },
            (error: unknown) => {
                release();
                throw error;
            },
        );
        this.inflight.set(key, tracked);
        return tracked;
    }

    /**
     * 真正发一次 IPC 并等回答。
     *
     * @param action 接口名（日志用）
     * @param params 参数
     * @param targets 主窗口
     * @param timeoutMs 应答预算
     * @returns 渲染层的答案；超时为 null
     */
    private dispatch(
        action: string,
        params: Record<string, unknown>,
        targets: BrowserWindow[],
        timeoutMs: number,
    ): Promise<unknown> {
        const id = `p${++this.sequence}`;
        return new Promise<unknown>((resolve) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                /**
                 * 超时必须留痕：以前这里是**静默** resolve(null)，线上表现是
                 * 「某些页面永远空」，而日志里一句话都没有 —— 这正是这次缺陷 A
                 * 排查时最费时间的点。
                 */
                getLogger()?.logInfo(`[folia] provider ${action} 渲染层应答超时（${timeoutMs}ms），按无数据处理`, {
                    params,
                });
                resolve(null);
            }, timeoutMs);
            this.pending.set(id, { resolve, timer });
            for (const window of targets) {
                if (!window.isDestroyed()) {
                    window.webContents.send(FOLIA_PROVIDER_CHANNELS.request, { id, action, params });
                }
            }
        });
    }

    /**
     * 当前可以作为应答方的主窗口。
     *
     * @returns 主窗口列表（可能为空）
     */
    private targetWindows(): BrowserWindow[] {
        return BrowserWindow.getAllWindows().filter(
            (window) =>
                !window.isDestroyed()
                && String(window.webContents.getURL() || "").includes(MAIN_WINDOW_URL_HINT),
        );
    }

    /**
     * 渲染层的回答。
     *
     * @param payload `{ id, data }`；不认识的 id 直接忽略（超时后才到的答案）
     */
    handleResponse(payload: unknown): void {
        const { id, data } = (payload ?? {}) as { id?: string; data?: unknown };
        const key = String(id ?? "");
        const entry = key ? this.pending.get(key) : undefined;
        if (!entry) {
            return;
        }
        this.pending.delete(key);
        clearTimeout(entry.timer);
        entry.resolve(data ?? null);
    }
}
