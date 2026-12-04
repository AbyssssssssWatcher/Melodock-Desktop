/**
 * @file src/main/remote-api-setup.ts
 * @description
 * 主进程侧 `remote-api` 的**唯一装配点**（仿 `platform-auth-setup.ts`）。
 *
 * ## 这里做的三件事（顺序不能换）
 *
 * 1. 把 `PlatformAuth` 适配成桥需要的三方法端口（读凭证 / 订阅账号变更）；
 * 2. `createRemoteApi(...)` —— 造设备存储、会话镜像、三个桥；
 * 3. `await remoteApi.syncSessions()` —— **必须 await**：首屏如果立刻要拉
 *    「我喜欢」或做兜底匹配，镜像还没灌进去就会被判成「未登录」，
 *    症状是「刚启动时收藏不同步，过几秒才好」。
 *
 * ## 为什么单独成文件
 *
 * `src/main/index.ts` 已经很长了，而这里的装配有 30 行以上的适配代码。
 * 单独成文件后，「登录态为什么没进桥」这类问题一眼能看完。
 *
 * ## 安全约束（与 platform-auth-setup 同一口径）
 *
 * 本文件**不碰**任何明文凭证以外的字段：`getCredentialPayload()` 的返回值
 * 只递给 `syncSessions()`，不进日志、不进 IPC、不落盘。
 *
 * ## 失败策略
 *
 * 全程**不抛错**：桥不可用只是「汽水 / 波点 / 酷狗的能力不可用」，
 * 不能让主窗口起不来。任何一步失败都记日志并按「只有 wy / tx」继续启动。
 */

import { app } from "electron";

import logger from "@shared/logger/main";
import { getPlatformAuth } from "@main/platform-auth-setup";

import { createRemoteApi, type IRemoteApi, type IRemoteApiAuthPort } from "./remote-api";
import type { IRemoteApiLogger } from "./remote-api/types";

/** 单例（重复调用返回同一个；重复构造会重复订阅账号变更） */
let remoteApi: IRemoteApi | null = null;

/** 是否已挂过 `will-quit` 清理 */
let quitHookInstalled = false;

/**
 * 主进程日志适配：**只写固定文案 + 白名单字段**。
 *
 * ⚠️ 不要把 `extra` 原样拼进 message：`extra` 里虽然只有
 * `operation` / `status` / `error_code`，但将来仍可能有人塞错东西，
 * 所以交给 `logger.logInfo` 的第二个参数（它会 `safeStringify`），不进 message。
 */
const bridgeLogger: IRemoteApiLogger = {
    info(message: string, extra?: unknown): void {
        logger.logInfo(`[remote-api] ${message}`, extra);
    },
    warn(message: string, extra?: unknown): void {
        logger.logInfo(`[remote-api][warn] ${message}`, extra);
    },
    error(message: string, extra?: unknown): void {
        // 故意用 logInfo（而不是 logError）：`logError` 会额外打 `error.stack`，
        // 而这里的 message 是我们自己拼的固定文案，没有 stack 可打。
        logger.logInfo(`[remote-api][error] ${message}`, extra);
    },
};

/**
 * 装配并启动统一请求桥。
 *
 * **必须在 `app.whenReady()` + `setupPlatformAuth()` 之后调用**。
 *
 * @returns 门面实例；装配失败返回 null（调用方按「桥不可用」继续启动）
 */
export async function setupRemoteApi(): Promise<IRemoteApi | null> {
    if (remoteApi) {
        return remoteApi;
    }

    const auth = getPlatformAuth();
    if (!auth) {
        // 平台登录没起来：桥没有凭证来源，装配也没有意义
        logger.logInfo("[remote-api] skipped: platform-auth is not ready");
        return null;
    }

    try {
        const authPort: IRemoteApiAuthPort = {
            getCredentialPayload: (platform) => auth.getCredentialPayload(platform),
            onAccountsChanged: (listener) => auth.onAccountsChanged(listener),
        };

        const created = createRemoteApi({
            auth: authPort,
            logger: bridgeLogger,
            userDataDir: app.getPath("userData"),
        });

        // 首屏就要用：**必须 await**（见文件头说明）
        await created.syncSessions();
        remoteApi = created;

        const statuses = (["qishui", "bodian", "kugou"] as const).map((platform) => {
            const snapshot = created.bridge(platform).status();
            return `${platform}:${snapshot.available ? "up" : "down"}/${snapshot.authenticated ? "authed" : "guest"}`;
        });
        logger.logInfo(`[remote-api] 就绪：${statuses.join(" ")}`);

        if (!quitHookInstalled) {
            quitHookInstalled = true;
            app.on("will-quit", disposeRemoteApi);
        }

        return created;
    } catch (error) {
        // 桥不可用不能拖垮启动
        logger.logInfo("[remote-api] setup failed; continuing without remote bridges", {
            kind: error instanceof Error ? error.name : "object",
        });
        return null;
    }
}

/**
 * 取门面（未初始化时返回 null）。
 *
 * @returns 门面或 null
 */
export function getRemoteApi(): IRemoteApi | null {
    return remoteApi;
}

/**
 * 释放资源（退出 / 测试用）。
 */
export function disposeRemoteApi(): void {
    remoteApi?.dispose();
    remoteApi = null;
}
