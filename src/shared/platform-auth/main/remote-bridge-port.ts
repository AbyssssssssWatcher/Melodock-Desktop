/**
 * @file platform-auth/main/remote-bridge-port.ts
 * @description
 * provider 侧访问统一请求桥的**端口**（与 `platform-adapter` 那一份刻意分开）。
 *
 * ## 为什么不复用 `platform-adapter/main/remote-bridge.ts`
 *
 * 架构 CS 规则：`platform-auth`（P0-D）**不 import** `platform-adapter`（P0-A/B），
 * 反向也不允许。两个模块各自持有一份**结构化端口**（都只有 `request(operation, params)`），
 * 生产实现都指向同一个 `@main/remote-api-setup` —— 重复的只有 10 行类型声明，
 * 换来的是模块边界不被打破。
 *
 * ## 为什么是惰性 require
 *
 * `@main/remote-api-setup` 顶层 import 了 `electron`。provider 会被
 * `platform-auth` 的单测直接实例化，顶层依赖会让每个用例都要求 Electron 运行时。
 */

/** 桥支持的登录平台 */
export type ProviderBridgePlatform = "qishui" | "bodian";

/** 桥返回的错误（结构化子集） */
export interface IProviderBridgeError {
    code: string;
    message: string;
    upstreamCode?: string;
}

/** 桥返回的结果 */
export interface IProviderBridgeResult<T = unknown> {
    ok: boolean;
    data?: T;
    error?: IProviderBridgeError;
}

/** 桥的最小形态 */
export interface IProviderBridge {
    request<T = unknown>(
        operation: string,
        params?: Record<string, unknown>,
    ): Promise<IProviderBridgeResult<T>>;
    /**
     * 同步会话镜像（汽水 / 波点有，酷狗没有）。
     *
     * 扫码成功后包已经把会话写进镜像，provider 从这里取出来交给 `CredentialService`。
     *
     * @returns 会话对象或 null
     */
    sessionSnapshot?(): unknown;
}

/**
 * 默认解析器：惰性取主进程装配好的桥。
 *
 * @param platform 平台
 * @returns 桥或 null（不可用 = 登录入口降级，不抛错）
 */
export function resolveProviderBridge(platform: ProviderBridgePlatform): IProviderBridge | null {
    try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
        const setup = require("@main/remote-api-setup") as typeof import("@main/remote-api-setup");
        const api = setup.getRemoteApi();
        if (!api || typeof api.bridge !== "function") {
            return null;
        }
        const bridge = api.bridge(platform);
        return bridge && typeof bridge.request === "function" ? (bridge as IProviderBridge) : null;
    } catch {
        return null;
    }
}
