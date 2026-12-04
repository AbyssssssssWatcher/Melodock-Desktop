/**
 * @file src/main/remote-api/qishui-bridge.ts
 * @description
 * 汽水音乐的**统一请求桥**（把 `qishui-music-api` 包成 `IRemoteApiBridge`）。
 *
 * ## 三件事，顺序不能换
 *
 * 1. **白名单**（`allowlist.ts`）：不在表里的操作**在发任何请求之前**就返回
 *    `unsupported`。这一层是唯一防线 —— 包本身对未知操作也会拒，但它拒之前
 *    已经把参数收下了；更关键的是「白名单外的一个操作」不该被记录成「包不太行」。
 * 2. **登录态**：需要账号的操作在未登录时直接 `auth-required`，**不发请求**。
 *    汽水的包在未登录时仍会去打公共令牌端点（`client/token/get`），
 *    对「肯定失败」的写操作来说纯属给账号风控记账。
 * 3. **调用 + 收敛**：包抛的异常 / 返回的错误码一律收敛成 6 个固定 code，
 *    上游细节只进主进程日志（且只写 `operation` / `status` / `error_code`）。
 *
 * ## 为什么 `fetch` 是注入的
 *
 * 汽水的包把网络层完全交给宿主（`options.fetch`）。我们注入
 * `http-fetch.createBridgeFetch()`：自带代理跟随、无 cookie jar、错误文案固定。
 * 单测注入一个计数假 fetch 就能断言「白名单外/未登录时一个请求都没发」。
 *
 * ## 懒加载
 *
 * 包实例在**第一次真正请求**时才创建：`createQishuiApi()` 会校验 deviceId，
 * 而 deviceId 来自 `device-store`（读文件）。启动阶段不碰它，能少一次文件 IO。
 */

import type {
    QishuiApi,
    QishuiBridgeResult,
    QishuiOperation,
    QishuiParams,
    QishuiSession,
} from "qishui-music-api";

import { isAuthRequiredOperation, isOperationAllowed } from "./allowlist";
import type { BridgeFetch } from "./http-fetch";
import type { IBridgeSessionCache } from "./session-cache";
import {
    classifyUpstreamError,
    remoteFailure,
    remoteSuccess,
    summarizeUpstreamFailure,
    type IRemoteApiBridge,
    type IRemoteApiLogger,
    type IRemoteApiResult,
    type IRemoteApiStatus,
} from "./types";

/** 包工厂（可注入，单测用来断言「从未被调用」） */
export type QishuiApiFactory = (options: {
    deviceId: string;
    sessions: IBridgeSessionCache<QishuiSession>;
    fetch: BridgeFetch;
    log: (message: string) => void;
}) => QishuiApi;

/** 构造参数 */
export interface IQishuiBridgeOptions {
    /** 同步会话镜像（`platform = qishui`） */
    sessions: IBridgeSessionCache<QishuiSession>;
    /** 注入的出网实现 */
    fetch: BridgeFetch;
    /** 日志口 */
    logger: IRemoteApiLogger;
    /** 包工厂（缺省 = 惰性 `require("qishui-music-api").createQishuiApi`） */
    createApi?: QishuiApiFactory;
    /**
     * 重建会话镜像（可选）。
     *
     * ## 为什么需要它（用户反馈「汽水收藏歌单要退出重登才读到」）
     *
     * 登录成功时主进程会广播 `accountsChanged`，`remote-api` 的监听器用
     * `void syncSessions()` **异步**重建镜像；而渲染层收到同一条广播后**立即**发起
     * 「我喜欢 / 收藏歌单」请求，两者存在竞态：请求可能先到，此时镜像还是 null →
     * 桥回 `auth-required`，页面被判成「未登录」，用户只能退出重登刷新。
     *
     * 这里给桥一个「按需重建」的口子：auth-required 操作且镜像为空时，先尝试重建一次
     * 镜像（读已落盘的凭证），再复核登录态。这样「正常登录后即可直接读取」，
     * 不再依赖与广播的时序。失败 / 仍未登录则照常回 `auth-required`（不编数据）。
     */
    refreshSessions?: () => Promise<void>;
}

/**
 * 默认包工厂（惰性 require：只有真正发请求时才把包拉进进程）。
 *
 * @param options 包参数
 * @returns 包实例
 */
const defaultQishuiApiFactory: QishuiApiFactory = (options) => {
    const module = require("qishui-music-api") as {
        createQishuiApi: (input: {
            deviceId: string;
            sessions: IBridgeSessionCache<QishuiSession>;
            fetch: BridgeFetch;
            log: (message: string) => void;
        }) => QishuiApi;
    };
    return module.createQishuiApi(options);
};

/**
 * 创建汽水桥。
 *
 * @param options 构造参数
 * @returns 桥实例
 */
export function createQishuiBridge(options: IQishuiBridgeOptions): IRemoteApiBridge {
    const { sessions, fetch, logger } = options;
    const createApi = options.createApi ?? defaultQishuiApiFactory;

    /** 惰性创建的包实例 */
    let api: QishuiApi | null = null;
    /** 创建失败的原因（缓存，避免每次请求都重试一次 require） */
    let loadFailure: string | null = null;

    /**
     * 取（必要时创建）包实例。
     *
     * @returns 包实例
     * @throws 创建失败时抛固定文案的错误
     */
    function ensureApi(): QishuiApi {
        if (api) {
            return api;
        }
        if (loadFailure) {
            throw new Error(loadFailure);
        }
        try {
            api = createApi({
                deviceId: sessions.deviceId,
                sessions,
                fetch,
                // 包自己的 log 只收「不含地址与凭证」的诊断文本（它保证过）
                log: (message: string) => logger.info(`[remote-api][qishui] ${message}`),
            });
            return api;
        } catch (error) {
            loadFailure = "qishui api is unavailable";
            logger.error("[remote-api][qishui] api could not be created", {
                kind: error instanceof Error ? error.name : "object",
            });
            throw new Error(loadFailure);
        }
    }

    /**
     * 把包的结果收敛成统一结果。
     *
     * @param result 包返回
     * @returns 统一结果
     */
    function normalize<T>(result: QishuiBridgeResult<T>): IRemoteApiResult<T> {
        if (result.ok) {
            return remoteSuccess(result.data);
        }
        // ⚠️ 显式窄化：本仓 tsconfig 没开 strictNullChecks，判别联合的自动窄化不可靠，
        // 不能写 `result.error` 直接取（会报 "Property 'error' does not exist"）。
        const failure = result as Extract<QishuiBridgeResult<T>, { ok: false }>;
        const mapped = classifyUpstreamError(failure.error);
        return remoteFailure(mapped.code, failure.error.upstreamCode);
    }

    return {
        platform: "qishui",

        async request<T = unknown>(
            operation: string,
            params: Record<string, unknown> = {},
        ): Promise<IRemoteApiResult<T>> {
            // 1. 白名单（先于一切：连包都不碰）
            if (!isOperationAllowed("qishui", operation)) {
                logger.warn("[remote-api][qishui] operation refused by allowlist", { operation });
                return remoteFailure("unsupported");
            }

            // 2. 登录态（同样不发请求）
            if (isAuthRequiredOperation("qishui", operation) && !sessions.get()) {
                /**
                 * 镜像可能因「登录广播 → 渲染层立即取数」的竞态还没重建（见
                 * {@link IQishuiBridgeOptions.refreshSessions}）：先按需重建一次再复核。
                 * 这样正常登录后首次读取即可成功，不必退出重登。
                 */
                if (typeof options.refreshSessions === "function") {
                    try {
                        await options.refreshSessions();
                    } catch {
                        // 重建失败：按未登录处理（不编数据）
                    }
                }
                if (!sessions.get()) {
                    return remoteFailure("auth-required");
                }
            }

            // 3. 调用
            let client: QishuiApi;
            try {
                client = ensureApi();
            } catch {
                return remoteFailure("unavailable");
            }

            try {
                const result = await client.request<T>(
                    operation as QishuiOperation,
                    params as QishuiParams,
                );
                if (!result.ok) {
                    const failure = result as Extract<QishuiBridgeResult<T>, { ok: false }>;
                    logger.warn(
                        "[remote-api][qishui] upstream refused the request",
                        summarizeUpstreamFailure(operation, failure.error),
                    );
                }
                return normalize(result);
            } catch (error) {
                // 包的 `request` 名义上不抛，但注入的 fetch 若在包边界外抛错仍会到这里
                logger.error(
                    "[remote-api][qishui] request failed",
                    summarizeUpstreamFailure(operation, error),
                );
                const mapped = classifyUpstreamError(error);
                return remoteFailure(mapped.code, mapped.upstreamCode);
            }
        },

        status(): IRemoteApiStatus {
            // ⚠️ 这里**故意不创建实例**：`status()` 会在启动时被调用，而创建实例
            // 需要 `require` 包。为了保持「懒加载」的语义，`available` 的含义是
            // 「尚未发现不可用」（= 没有缓存的加载失败），不是「刚刚成功 require 过」。
            // 真的需要验证可用性时，发一次 `request()` 就知道了。
            const available = loadFailure === null;
            return {
                available,
                authenticated: sessions.get() !== null,
                error: available ? null : "qishui api is unavailable",
            };
        },

        sessionSnapshot(): unknown {
            // 只回镜像里的当前值：包在扫码成功时已经 `sessions.set` 过
            return sessions.get();
        },

        dispose(): void {
            api = null;
            loadFailure = null;
        },
    };
}
