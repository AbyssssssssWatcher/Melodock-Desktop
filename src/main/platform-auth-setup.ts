/**
 * @file src/main/platform-auth-setup.ts
 * @description
 * 主进程侧 `platform-auth` 的**唯一装配点**（T24 接线）。
 *
 * ## 这里做的四件事（顺序不能换）
 *
 * 1. `createPlatformAuth({ accountPersistence, handlePersistence, logger })` —— 注入两个文件型
 *    持久化：账号展示信息（`accounts.json`）+ 凭证句柄（`credential-handles.json`）。
 *    **少任何一个都会「重启掉线」**：只落账号 → 有登录态无句柄 → 降级 guest；
 *    只落句柄 → 界面显示未登录。
 * 2. `await auth.bootstrap()` —— 恢复账号 → **恢复句柄** → 校验密文是否真能解开 → 清理孤儿密文。
 *    必须 `await`：设置页一打开就要看到正确的登录态，晚一步会「闪一下未登录」。
 * 3. `configurePlatformHttp({ cookieProvider })` —— **把登录态接进出网口**。
 *    这是「用登录态拉日推 / 私人 FM」的前提：所有 `platformRequest` 会自动带上
 *    `Cookie`，并且鉴权失败时自动匿名降级一次；
 * 4. `registerPlatformAuthIpc({ auth, ipcMain, broadcast })` —— 7 个 invoke 通道 +
 *    2 个推送通道（扫码状态 / 账号变更）。
 *
 * ## 为什么单独成文件
 *
 * `src/main/index.ts` 已经 450+ 行，再塞 40 行登录装配会淹没掉启动顺序。
 * 这里只做装配，不含业务逻辑，方便单测/排查「登录为什么没生效」时一眼看完。
 *
 * ## 安全约束
 *
 * `cookieProvider` 的返回值是**明文 cookie 串**，只允许短暂存在于内存里：
 * 不打日志、不进 IPC、不进 accounts.json。这里只把 `payload.cookie` 递出去，
 * 其它字段（uin / qqmusic_key 等）不参与拼头。
 */

import { app, BrowserWindow, ipcMain } from "electron";
import logger from "@shared/logger/main";
import { configurePlatformHttp } from "@shared/platform-http/main/index";
import {
    FileAccountPersistence,
    FileHandlePersistence,
    PLATFORM_AUTH_CHANNELS,
    createPlatformAuth,
    registerPlatformAuthIpc,
    type PlatformAuth,
} from "@shared/platform-auth/main";

/** 单例（`bootstrap()` 可能被重复调用；重复构造会二次注册 IPC） */
let platformAuth: PlatformAuth | null = null;

/** 取消 IPC 注册的函数 */
let unregisterIpc: (() => void) | null = null;

/**
 * 把状态变更广播给**所有**窗口（主窗口 + 可能存在的歌词窗口 / 设置窗口）。
 *
 * `webContents.send` 在窗口销毁后调用会抛错，所以逐个判 `isDestroyed()`。
 *
 * @param channel 通道名
 * @param payload 载荷（已由主进程投影，不含 pollKey）
 */
function broadcastToAllWindows(channel: string, payload: unknown): void {
    for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) {
            win.webContents.send(channel, payload);
        }
    }
}

/**
 * 向**单个**窗口补发一次账号快照。
 *
 * @param win 目标窗口
 */
function replayAccountsTo(win: BrowserWindow): void {
    if (!platformAuth || win.isDestroyed()) {
        return;
    }
    win.webContents.send(PLATFORM_AUTH_CHANNELS.accountsChanged, platformAuth.getAccounts());
}

/**
 * 注册「窗口加载完成后补发一次账号快照」的兜底。
 *
 * ## 为什么需要它（而不是只发一次广播）
 *
 * 启动时的 `bootstrap()` 做的是**恢复**账号，不是**变更**账号，所以 `AccountStore`
 * 不会 emit → 渲染层收不到任何 `accountsChanged`。渲染层只能靠首拉 `getAccounts()`。
 *
 * 首拉的竞态已经在 `src/main/index.ts` 侧治根（把 `setupPlatformAuth()` 提到
 * `showMainWindow()` 之前，保证 handler 先于窗口存在）。这里再加一层**与顺序无关**的兜底：
 * 即使将来有人把注册顺序又调乱，只要窗口加载过一次，就一定能收到一份账号快照，
 * 从「永久停在未登录」变成「最多晚一个 did-finish-load」。
 *
 * 注意：这里**不替代**渲染层的首拉 —— 拉取仍是最权威的来源（事件可能被丢，
 * 比如订阅晚于本次发送）；这一发只是让「订阅到位却永远没数据」这种死角不可能发生。
 */
function installAccountsReplay(): void {
    app.on("browser-window-created", (_event, win) => {
        win.webContents.on("did-finish-load", () => {
            replayAccountsTo(win);
        });
    });
    // 已经存在的窗口（setup 被延后调用时）立刻补一发
    for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed() && !win.webContents.isLoading()) {
            replayAccountsTo(win);
        }
    }
}

/**
 * 装配并启动平台账号登录。
 *
 * **必须在 `app.whenReady()` 之后调用**（`safeStorage` 的硬性要求）。
 * 全程不抛错：任何一步失败都按「未登录」继续启动。
 *
 * @returns 门面实例（重复调用返回同一个）
 */
export async function setupPlatformAuth(): Promise<PlatformAuth> {
    if (platformAuth) {
        return platformAuth;
    }

    const auth = createPlatformAuth({
        // 账号展示信息落 userData/accounts.json（**不含任何凭证**，凭证走 safeStorage 密文）
        accountPersistence: new FileAccountPersistence({
            logger: { warn: (...args) => logger.logInfo("[platform-auth][warn]", args) },
        }),
        // 凭证句柄落 userData/credential-handles.json（只有 secretRef 指针，没有密钥）。
        // ⚠️ 不注入这个端口 = 句柄只在内存 = 重启后「有登录态无句柄」→ 降级 guest，
        // 且孤儿清理会把好密文一起删掉（真机事故，见 handle-store.ts 头部复盘）。
        handlePersistence: new FileHandlePersistence({
            logger: { warn: (...args) => logger.logInfo("[platform-auth][warn]", args) },
        }),
        logger: {
            info: (...args) => logger.logInfo("[platform-auth]", args),
            warn: (...args) => logger.logInfo("[platform-auth][warn]", args),
            error: (...args) => {
                const error = args.find((item) => item instanceof Error) as Error | undefined;
                logger.logError("[platform-auth]", error ?? new Error(String(args[0] ?? "")), args);
            },
        },
    });
    platformAuth = auth;

    // 账号恢复 + 密文校验 + 孤儿清理。失败只记日志，绝不阻断启动。
    const degraded = await auth.bootstrap();
    if (degraded.length) {
        logger.logInfo("[platform-auth] 启动校验降级为未登录的平台", degraded);
    }

    /**
     * 把登录态注入唯一出网口。
     *
     * ⚠️ 必须放在 `bootstrap()` 之后：此处读的是 `CredentialService` 里的句柄，
     * 太早注入会读到空表，首屏推荐请求就全是匿名的。
     */
    configurePlatformHttp({
        cookieProvider: async (platform) => {
            try {
                const payload = await auth.getCredentialPayload(platform as OnlinePlatform);
                return payload?.cookie ?? null;
            } catch {
                // 读凭证失败一律按匿名处理（未登录是正常态，不要抛）
                return null;
            }
        },
    });

    unregisterIpc = registerPlatformAuthIpc({
        auth,
        ipcMain,
        broadcast: broadcastToAllWindows,
    });

    // 兜底：无条件向外发一次当前账号快照。
    // 启动是「恢复」不是「变更」，不会自然产生 accountsChanged；这一发让
    // 「订阅早于注册 / 订阅晚于首拉」这类时序问题都能自愈（详见 installAccountsReplay）。
    broadcastToAllWindows(PLATFORM_AUTH_CHANNELS.accountsChanged, auth.getAccounts());
    installAccountsReplay();

    const capabilities = auth.getCapabilities();
    logger.logInfo(
        `[platform-auth] 就绪：backend=${capabilities.backend} persistable=${capabilities.persistable} 可登录平台=${capabilities.loginablePlatforms
            .map((item) => `${item.platform}${item.verified ? "" : "(未实测)"}`)
            .join("/")}`,
    );

    // 应用退出：停轮询、清监听器。窗口都关了还留着 1.2s 一次的轮询没有意义。
    app.on("will-quit", disposePlatformAuth);

    return auth;
}

/**
 * 取门面（未初始化时返回 null，调用方按「未登录」处理）。
 * @returns 门面或 null
 */
export function getPlatformAuth(): PlatformAuth | null {
    return platformAuth;
}

/**
 * 释放资源（退出 / 测试用）。
 */
export function disposePlatformAuth(): void {
    unregisterIpc?.();
    unregisterIpc = null;
    platformAuth?.dispose();
    platformAuth = null;
}

/** 供诊断：当前是否有会话在轮询（`webContents` 调试面板会用到） */
export function platformAuthSnapshot(): {
    ready: boolean;
    channels: typeof PLATFORM_AUTH_CHANNELS;
    activeSessions: number;
    pendingTimers: number;
} {
    return {
        ready: Boolean(platformAuth),
        channels: PLATFORM_AUTH_CHANNELS,
        activeSessions: platformAuth?.activeSessionCount() ?? 0,
        pendingTimers: platformAuth?.pendingTimerCount() ?? 0,
    };
}
