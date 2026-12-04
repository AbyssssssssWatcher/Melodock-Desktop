/**
 * @file src/main/remote-api/bodian-bridge.ts
 * @description
 * 波点音乐的**统一请求桥**（把 `bodian-music-api` 包成 `IRemoteApiBridge`）。
 *
 * ## 与汽水桥的三处差异（都是包强加的口径，不是我们的设计偏好）
 *
 * 1. **出网口是 `requestFactory` 而不是 `fetch`**：波点自己用 `node:https` 发请求，
 *    宿主只能换掉「怎么发」（`requestFactory`），换不掉「发什么」；
 * 2. **`deviceId` 必须是 32 位小写 hex**，包内直接 `throw new TypeError(...)`，
 *    没有任何宽容度。`device-store` 已经保证这一点；
 * 3. **多一个 `region-restricted` 错误码**（业务码 407，仅限中国大陆网络）。
 *    统一接口里没有这一态，收敛成 `unavailable` —— 语义是「现在拿不到、以后可能拿到」，
 *    不能收敛成 `not-playable`（那会让上层永久放弃这首歌）。
 *
 * ## 轮询节奏（**本文件不负责，但必须在这里写清楚**）
 *
 * 包文档要求 `login_qr_check` **间隔至少 2 秒**，低于它会被平台风控。
 * 这个节奏由 `platform-auth` 的 `PLATFORM_POLL_INTERVAL_MS.bodian = 2000` 保证，
 * 桥只负责透传单次调用，**绝不自己 setInterval**。
 */

import type {
    BodianApi,
    BodianParams,
    BodianOperation,
    BodianResult,
    BodianSession,
} from "bodian-music-api";

import { isAuthRequiredOperation, isOperationAllowed } from "./allowlist";
import type { BridgeRequestFactory } from "./http-fetch";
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

/** 包工厂（可注入） */
export type BodianApiFactory = (options: {
    deviceId: string;
    sessions: IBridgeSessionCache<BodianSession>;
    requestFactory: BridgeRequestFactory;
}) => BodianApi;

/** 构造参数 */
export interface IBodianBridgeOptions {
    /** 同步会话镜像（`platform= bodian`） */
    sessions: IBridgeSessionCache<BodianSession>;
    /** 注入的出网实现 */
    requestFactory: BridgeRequestFactory;
    /** 日志口 */
    logger: IRemoteApiLogger;
    /** 包工厂（缺省 = 惰性 `require("bodian-music-api").createBodianApi`） */
    createApi?: BodianApiFactory;
    /**
     * 重建会话镜像（可选）。
     *
     * 与汽水桥同因同治：登录广播后渲染层立即取数时，镜像可能还没重建 → 误判未登录。
     * auth-required 操作且镜像为空时先按需重建一次再复核，避免用户「退出重登才读到」。
     */
    refreshSessions?: () => Promise<void>;
}

/**
 * 默认包工厂（惰性 require）。
 *
 * @param options 包参数
 * @returns 包实例
 */
const defaultBodianApiFactory: BodianApiFactory = (options) => {
    const module = require("bodian-music-api") as {
        createBodianApi: (input: {
            deviceId: string;
            sessions: IBridgeSessionCache<BodianSession>;
            requestFactory: BridgeRequestFactory;
        }) => BodianApi;
    };
    return module.createBodianApi(options);
};

/**
 * 创建波点桥。
 *
 * @param options 构造参数
 * @returns 桥实例
 */
export function createBodianBridge(options: IBodianBridgeOptions): IRemoteApiBridge {
    const { sessions, requestFactory, logger } = options;
    const createApi = options.createApi ?? defaultBodianApiFactory;

    /** 惰性创建的包实例 */
    let api: BodianApi | null = null;
    /** 创建失败原因（缓存） */
    let loadFailure: string | null = null;

    /**
     * 取（必要时创建）包实例。
     *
     * @returns 包实例
     * @throws 创建失败时抛固定文案的错误
     */
    function ensureApi(): BodianApi {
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
                requestFactory,
            });
            return api;
        } catch (error) {
            loadFailure = "bodian api is unavailable";
            logger.error("[remote-api][bodian] api could not be created", {
                kind: error instanceof Error ? error.name : "object",
            });
            throw new Error(loadFailure);
        }
    }

    /**
     * 把包的结果收敛成统一结果。
     * @param result 包返回
     * @returns 统一结果
     */
    function normalize<T>(result: BodianResult<T>): IRemoteApiResult<T> {
        if (result.ok) {
            return remoteSuccess(result.data);
        }
        // ⚠️ 显式窄化：tsconfig 未开 strictNullChecks，判别联合自动窄化不可靠
        const failure = result as Extract<BodianResult<T>, { ok: false }>;
        const mapped = classifyUpstreamError(failure.error);
        return remoteFailure(mapped.code);
    }

    return {
        platform: "bodian",

        async request<T = unknown>(
            operation: string,
            params: Record<string, unknown> = {},
        ): Promise<IRemoteApiResult<T>> {
            // 1. 白名单
            if (!isOperationAllowed("bodian", operation)) {
                logger.warn("[remote-api][bodian] operation refused by allowlist", { operation });
                return remoteFailure("unsupported");
            }

            // 2. 登录态
            if (isAuthRequiredOperation("bodian", operation) && !sessions.get()) {
                // 镜像可能因登录广播竞态还没重建：先按需重建一次再复核（见 refreshSessions）
                if (typeof options.refreshSessions === "function") {
                    try {
                        await options.refreshSessions();
                    } catch {
                        // 重建失败按未登录处理
                    }
                }
                if (!sessions.get()) {
                    return remoteFailure("auth-required");
                }
            }

            // 3. 调用
            let client: BodianApi;
            try {
                client = ensureApi();
            } catch {
                return remoteFailure("unavailable");
            }

            try {
                const result = await client.request<T>(
                    operation as BodianOperation,
                    params as BodianParams,
                );
                if (!result.ok) {
                    const failure = result as Extract<BodianResult<T>, { ok: false }>;
                    logger.warn(
                        "[remote-api][bodian] upstream refused the request",
                        summarizeUpstreamFailure(operation, failure.error),
                    );
                }
                return normalize(result);
            } catch (error) {
                logger.error(
                    "[remote-api][bodian] request failed",
                    summarizeUpstreamFailure(operation, error),
                );
                const mapped = classifyUpstreamError(error);
                return remoteFailure(mapped.code, mapped.upstreamCode);
            }
        },

        status(): IRemoteApiStatus {
            // 同 qishui：**不在这里触发 require**（`status()` 会在启动时被调用）
            const available = loadFailure === null;
            return {
                available,
                authenticated: sessions.get() !== null,
                error: available ? null : "bodian api is unavailable",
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
