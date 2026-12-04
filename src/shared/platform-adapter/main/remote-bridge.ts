/**
 * @file platform-adapter/main/remote-bridge.ts
 * @description
 * 适配器侧访问**统一请求桥**（`src/main/remote-api`）的端口。
 *
 * ## 为什么是「结构化端口」而不是直接 import 桥
 *
 * `platform-adapter` 是被单测和渲染侧共享的纯逻辑层：
 * - 顶层 `import "@main/remote-api-setup"` 会把 `electron`、`safeStorage`、三个第三方包
 *   全部拖进每一个 adapter 单测进程（其中 `kugoumusicapi` 一被 require 就同步读 150 个文件）；
 * - 更糟的是渲染侧只要有模块间接引到适配器，就会在**渲染进程**里加载主进程模块。
 *
 * 所以这里只声明一个**结构化的最小契约**（`request(operation, params)`），
 * 生产实现由 {@link resolveDefaultRemoteBridge} 惰性 `require` 取
 * （与 `tx.ts` 取 `txSongLikeWriter` 完全同一套做法），单测直接注入假实现。
 */

/** 桥支持的三个平台（`wy` / `tx` 走既有 `platform-http`，不经过桥） */
export type RemoteBridgePlatform = "qishui" | "bodian" | "kugou";

/** 桥返回的错误（与 `remote-api/types.ts` 的 `RemoteErrorCode` 对齐，这里放宽成 string） */
export interface IRemoteBridgeErrorLike {
    /** `unsupported` / `invalid-response` / `auth-required` / `unavailable` / `network` / `not-playable` */
    code: string;
    /** 固定英文文案（**不含凭证**） */
    message: string;
    /** 平台业务码（纯数字串，可能缺失） */
    upstreamCode?: string;
}

/** 桥返回的结果（判别联合的宽松版：`ok:false` 时 `error` 必然存在） */
export interface IRemoteBridgeResultLike<T = unknown> {
    ok: boolean;
    data?: T;
    error?: IRemoteBridgeErrorLike;
}

/** 桥的最小形态（只暴露适配器真正用到的那个方法） */
export interface IRemoteBridgeLike {
    /**
     * 发一次请求（**永不抛异常**，失败收敛成 `{ ok:false, error }`）。
     *
     * @param operation 操作名（必须在主进程白名单里）
     * @param params 平台参数
     * @returns 统一结果
     */
    request<T = unknown>(
        operation: string,
        params?: Record<string, unknown>,
    ): Promise<IRemoteBridgeResultLike<T>>;
}

/** 按平台取桥的解析器（单测注入假实现） */
export type RemoteBridgeResolver = (platform: RemoteBridgePlatform) => IRemoteBridgeLike | null;

/**
 * 默认解析器：惰性取主进程装配好的桥。
 *
 * 拿不到（单测环境 / 装配失败 / 应用还没 ready）一律返回 `null`，
 * 调用方按「平台能力不可用」处理（`available:false`），**不抛错**。
 *
 * @param platform 平台
 * @returns 桥或 null
 */
export function resolveDefaultRemoteBridge(platform: RemoteBridgePlatform): IRemoteBridgeLike | null {
    try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
        const setup = require("@main/remote-api-setup") as typeof import("@main/remote-api-setup");
        const api = setup.getRemoteApi();
        if (!api || typeof api.bridge !== "function") {
            return null;
        }
        const bridge = api.bridge(platform);
        return bridge && typeof bridge.request === "function" ? bridge : null;
    } catch {
        return null;
    }
}

/**
 * 取桥：优先用注入的解析器，否则走默认惰性解析。
 *
 * @param resolver 注入的解析器（`deps.remoteBridge`）
 * @param platform 平台
 * @returns 桥或 null
 */
export function pickRemoteBridge(
    resolver: RemoteBridgeResolver | undefined,
    platform: RemoteBridgePlatform,
): IRemoteBridgeLike | null {
    if (typeof resolver === "function") {
        try {
            return resolver(platform) ?? null;
        } catch {
            return null;
        }
    }
    return resolveDefaultRemoteBridge(platform);
}

/**
 * 桥调用结果的**失败分类**（把 6 个 code 折成适配器关心的三态）。
 *
 * @param result 桥返回
 * @returns `ok` / `needLogin` / `unavailable`
 */
export function classifyBridgeFailure(
    result: IRemoteBridgeResultLike<unknown> | null | undefined,
): "ok" | "needLogin" | "unavailable" {
    if (result?.ok) {
        return "ok";
    }
    const code = result?.error?.code;
    if (code === "auth-required") {
        return "needLogin";
    }
    return "unavailable";
}

/**
 * 分页读取的通用上限（防止某个平台 `hasMore` 永远为 true 时打爆接口）。
 *
 * 500 页 × 100 首 = 5 万首，远超任何真实账号的收藏量。
 */
export const REMOTE_PAGE_LIMIT = 500;
