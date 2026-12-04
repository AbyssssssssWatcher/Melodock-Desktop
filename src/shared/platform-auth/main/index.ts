/**
 * @file src/shared/platform-auth/main/index.ts
 * @description
 * `PlatformAuth` 门面 + IPC 注册（T23 骨架）。
 *
 * ## 装配关系（为什么这样拆）
 *
 * ```
 * PlatformAuth（门面）
 *   ├── providers: Map<platform, IPlatformProvider>   平台差异的唯一收口
 *   ├── AccountStore                                  账号三态（永不抛错的读入口）
 *   ├── CredentialService ── ISecretStore             密文文件读写
 *   └── QrSessionManager ── ICredentialSink ──────────► CredentialService
 * ```
 *
 * `QrSessionManager` 通过 `ICredentialSink` 端口回调 `CredentialService`，而不是直接
 * import 它 —— 否则 `credential.ts`（需要 AccountStore）与 `qr-session.ts` 之间会形成
 * 循环依赖，TS 编译能过但运行时容易出现 `undefined` 类。
 *
 * ## P0-D 可整体拔掉（T23 约束 4）
 *
 * 本目录**不 import** 任何 `platform-adapter` / `recommend` / 播放器模块；
 * 反向也不允许它们 import 本目录（由 `src/renderer/core/recommend/index.ts`
 * 的 `recommendFeature` 描述符做唯一挂载点）。
 */

import { AccountStore, MemoryAccountPersistence, type IAccountPersistencePort } from "./account-store";
import { CredentialService } from "./credential";
import type { IHandlePersistencePort } from "./handle-store";
import { QrSessionManager, realScheduler, type ICredentialSink, type IScheduler } from "./qr-session";
import { createSecretStore, type ISecretCipher, type ISecretStore } from "./secret-store";
import { KgProvider } from "./providers/kg";
import { KwProvider } from "./providers/kw";
import { QishuiProvider } from "./providers/qishui";
import { BodianProvider } from "./providers/bodian";
import { TxProvider } from "./providers/tx";
import { WyProvider } from "./providers/wy";
import {
    VERDICT_ACTION,
    classifyResponse,
    isAuthFailure,
    type IVerdictPayload,
    type RequestAction,
    type RequestVerdict,
} from "./auth-failure";
import type {
    IPlatformProvider,
    IProviderLoginMethod,
    IQrSessionState,
    QrStateListener,
} from "./types";

export * from "./types";
export * from "./auth-failure";
export {
    TX_LOGIN_MODULE,
    TX_QR_TTL_MS,
    TX_REQUIRED_CREDENTIAL_KEYS,
    TX_WX_APP_ID,
    hash33,
    jarToCookie,
    readTxCookie,
    toCookieJar,
    txMusicGtk,
} from "./providers/tx";
export {
    mapWyPollCode,
    WY_REQUIRED_COOKIE_KEYS,
    WY_DROPPABLE_COOKIE_KEYS,
    ProviderNotImplementedError,
} from "./providers/wy";
export {
    FileAccountPersistence,
    MemoryAccountPersistence,
    resolveDefaultAccountsFile,
    sanitizeAccountForDisk,
} from "./account-store";
export {
    FileHandlePersistence,
    MemoryHandlePersistence,
    isValidHandle,
    resolveDefaultHandlesFile,
    sanitizeHandleForDisk,
} from "./handle-store";
export {
    applySetCookies,
    cookieNames,
    parseCookieString,
    parseSetCookie,
    readCookieValue,
    serializeCookieJar,
    setCookieNames,
} from "./cookie-jar";
export type { IFileAccountPersistenceOptions } from "./account-store";
export type {
    HandleLoadState,
    IFileHandlePersistenceOptions,
    IHandlePersistencePort,
} from "./handle-store";
export type { IParsedSetCookie } from "./cookie-jar";
export type { ISecretStore, ISecretCipher, SecretBackendName } from "./secret-store";
export type { IAccountPersistencePort } from "./account-store";

// ---------------------------------------------------------------------------
// IPC 通道（前缀统一 `@shared/platform-auth/*`）
// ---------------------------------------------------------------------------

/**
 * IPC 通道名。
 *
 * 前缀与仓库既有约定一致（`@shared/<module>/<action>`，见 `plugin-manager` / `app-config`）。
 */
export const PLATFORM_AUTH_CHANNELS = {
    /** 开始扫码登录：`(platform, method?) => IQrSessionState` */
    startQrLogin: "@shared/platform-auth/start-qr-login",
    /** 关闭扫码会话：`(sessionId) => void` */
    closeQrLogin: "@shared/platform-auth/close-qr-login",
    /** 刷新二维码（复用 sessionId）：`(sessionId) => IQrSessionState | null` */
    refreshQrCode: "@shared/platform-auth/refresh-qr-code",
    /** 取全部账号：`() => IPlatformAccount[]`（永不抛错） */
    getAccounts: "@shared/platform-auth/get-accounts",
    /** 登出：`(platform) => IPlatformAccount` */
    logout: "@shared/platform-auth/logout",
    /** 取能力信息：`() => ICapabilities` */
    getCapabilities: "@shared/platform-auth/get-capabilities",
    /** 主动校验登录态：`(platform) => IPlatformAccount` */
    checkLogin: "@shared/platform-auth/check-login",
    /** 事件：扫码状态变更（主 → 渲染） */
    qrStateChanged: "@shared/platform-auth/qr-state-changed",
    /** 事件：账号变更（主 → 渲染） */
    accountsChanged: "@shared/platform-auth/accounts-changed",
} as const;

/** 能力信息（UI 用它决定是否提示「本机不支持安全存储」） */
export interface ICapabilities {
    /** 加密后端：`dpapi` / `keychain` / `basic_text` / `none` */
    backend: string;
    /** 是否允许持久化（false → UI 提示「重启后需重新登录」） */
    persistable: boolean;
    /** 可登录平台（tier === 1） */
    loginablePlatforms: Array<{
        platform: OnlinePlatform;
        displayName: string;
        verified: boolean;
        /** 这个平台的扫码通道；只有一个通道时为空（UI 不画选择器） */
        methods?: IProviderLoginMethod[];
    }>;
}

// ---------------------------------------------------------------------------
// 构造参数
// ---------------------------------------------------------------------------

/** `PlatformAuth` 构造参数 */
export interface IPlatformAuthOptions {
    /** 自定义 provider（默认注册 wy / tx / kg / qishui / bodian / kw） */
    providers?: IPlatformProvider[];
    /** SecretStore（默认按 Electron `safeStorage` 探测） */
    secretStore?: ISecretStore;
    /** 加解密后端（与 `secretStore` 二选一，测试用） */
    cipher?: ISecretCipher;
    /** 密文目录（测试用） */
    secretsDir?: string;
    /** 账号持久化端口（默认内存） */
    accountPersistence?: IAccountPersistencePort;
    /**
     * 凭证句柄持久化端口（**生产必传 `FileHandlePersistence`**）。
     *
     * 不传 = 句柄只在内存 → 重启后「有登录态、无句柄」→ 降级 guest（真机踩过）。
     *
     * ⚠️ 默认**不传**（而不是默认一个内存实现），因为内存实现的句柄集合必然为空，
     * 若把它当成「可信的空集合」，`purgeOrphans()` 就会在每次启动删光用户密文
     * —— 那正是本次事故的形态。`canPurgeOrphans()` 对「无端口」显式返回 false。
     */
    handlePersistence?: IHandlePersistencePort;
    /** 定时器（测试用虚拟时钟） */
    scheduler?: IScheduler;
    /** 轮询间隔下限（**生产不要改**） */
    pollIntervalFloorMs?: number;
    /** 日志 */
    logger?: {
        info(...args: unknown[]): void;
        warn(...args: unknown[]): void;
        error(...args: unknown[]): void;
    };
}

// ---------------------------------------------------------------------------
// 门面
// ---------------------------------------------------------------------------

/**
 * 平台登录门面。
 *
 * 所有对外方法都遵循「**未登录是正常态**」：读操作永不抛错，写操作失败返回降级结果。
 */
export class PlatformAuth {
    private readonly providers = new Map<OnlinePlatform, IPlatformProvider>();

    private readonly accounts: AccountStore;

    private readonly credentials: CredentialService;

    private readonly sessions: QrSessionManager;

    private readonly logger?: IPlatformAuthOptions["logger"];

    private readonly qrListeners = new Set<QrStateListener>();

    private bootstrapped = false;

    constructor(options: IPlatformAuthOptions = {}) {
        this.logger = options.logger;

        const providerList = options.providers ?? [
            new WyProvider(),
            new TxProvider(),
            new KgProvider(),
            new QishuiProvider(),
            new BodianProvider(),
            new KwProvider(),
        ];
        for (const provider of providerList) {
            this.providers.set(provider.platform, provider);
        }

        const secretStore =
            options.secretStore ??
            createSecretStore({
                secretsDir: options.secretsDir,
                cipher: options.cipher,
                logger: this.logger ? { warn: this.logger.warn.bind(this.logger) } : undefined,
            });

        this.accounts = new AccountStore({
            persistence: options.accountPersistence ?? new MemoryAccountPersistence(),
            // 平台列表跟随注入的 provider，避免「自定义 provider 但账号表仍是 wy/tx」的不一致
            platforms: providerList.map((provider) => provider.platform),
            logger: this.logger ? { warn: this.logger.warn.bind(this.logger) } : undefined,
        });

        this.credentials = new CredentialService({
            store: secretStore,
            accounts: this.accounts,
            getProvider: (platform) => this.providers.get(platform),
            // 句柄落盘（重启不掉线的关键）。生产由 setup 注入 FileHandlePersistence；
            // 不传时句柄只在内存，且 `purgeOrphans()` 会因「集合不可信」而自动跳过。
            handlePersistence: options.handlePersistence,
            // 仅用于日志：真正的落盘在 CredentialService 内部 await 完成
            onHandleChanged: (platform, handle) => {
                if (handle) {
                    this.logger?.info?.(
                        `[platform-auth] ${platform} 凭证句柄已更新（${handle.secretRef}）`,
                    );
                } else {
                    this.logger?.info?.(`[platform-auth] ${platform} 凭证句柄已清除`);
                }
            },
            logger: this.logger
                ? { info: this.logger.info.bind(this.logger), warn: this.logger.warn.bind(this.logger) }
                : undefined,
        });

        const sink: ICredentialSink = {
            accept: (platform, raw) => this.credentials.accept(platform, raw),
        };

        this.sessions = new QrSessionManager({
            providers: this.providers,
            credentialSink: sink,
            scheduler: options.scheduler ?? realScheduler,
            pollIntervalFloorMs: options.pollIntervalFloorMs,
            logger: this.logger
                ? { info: this.logger.info.bind(this.logger), warn: this.logger.warn.bind(this.logger) }
                : undefined,
        });

        this.sessions.onStateChange((state) => {
            for (const listener of this.qrListeners) {
                try {
                    listener(state);
                } catch (err) {
                    this.logger?.warn?.("[platform-auth] 扫码监听器抛错（已忽略）", err);
                }
            }
        });
    }

    /**
     * 启动初始化：恢复账号 → **恢复句柄** → 启动校验 → 清理孤儿密文。
     *
     * ⚠️ 必须在 `app.whenReady()` 之后调用（`safeStorage` 的硬性要求）。
     * 整个过程**不抛错**：任何一步失败都按「未登录」继续启动（反向验收 8）。
     *
     * ⚠️ `hydrateHandles()` 必须排在 `validateOnStartup()` **之前**：
     * 否则「账号表说有登录态、句柄还没读回来」会被判成「缺少凭证句柄」→
     * 每个用户重启都会掉一次登录（真机事故，见 `handle-store.ts` 头部复盘）。
     *
     * @returns 被降级为 guest 的平台列表
     */
    async bootstrap(): Promise<OnlinePlatform[]> {
        if (this.bootstrapped) {
            return [];
        }
        this.bootstrapped = true;

        let degraded: OnlinePlatform[] = [];
        try {
            await this.accounts.hydrate();
            // 先恢复句柄，再校验 —— 顺序反了就是「重启必掉线」
            await this.credentials.hydrateHandles();
            degraded = await this.credentials.validateOnStartup(this.getLoginablePlatforms().map((item) => item.platform));
            // 保守清理：句柄集合不可信时内部会直接跳过（不会误删用户密文）
            await this.credentials.purgeOrphans();
            // 资料补全：凭证恢复后账号可能还没有昵称/头像（见方法注释）
            await this.backfillProfiles();
        } catch (err) {
            // 启动路径绝不阻塞：失败就当全新用户
            this.logger?.error?.("[platform-auth] 启动初始化失败，按未登录处理", err);
        }
        return degraded;
    }

    /**
     * 启动时补全账号资料（昵称 / 头像）。
     *
     * ## 为什么需要
     *
     * `accept()` 只在**扫码成功那一刻**调 `getUserInfo`。如果那一次没取到
     * （平台临时拒绝、或字段名后来才修正），账号就会永久停在「QQ音乐账号」
     * 这种占位名上 —— 重启也不会变，用户只能退出重扫才能刷新。
     *
     * 而 `credentials.validateOnStartup()` 只做「凭证是否还有效」的判断，
     * 不碰资料。所以这里补一刀：**只在资料确实缺失时才多发一次请求**，
     * 已有资料的用户不会有额外开销。
     *
     * 失败不影响登录态：拿不到就保持原样，下次启动再试。
     */
    private async backfillProfiles(): Promise<void> {
        for (const account of this.accounts.listAccounts()) {
            if (account.status !== "loggedIn") {
                continue;
            }
            if (account.nickname && account.avatarUrl) {
                continue;
            }
            const provider = this.providers.get(account.platform);
            if (!provider) {
                continue;
            }
            try {
                const payload = await this.credentials.getPayload(account.platform);
                if (!payload) {
                    continue;
                }
                const info = await provider.getUserInfo({ payload });
                if (!info.nickname && !info.avatarUrl) {
                    continue;
                }
                await this.accounts.markLoggedIn(
                    account.platform,
                    {
                        nickname: info.nickname || account.nickname || "",
                        avatarUrl: info.avatarUrl || account.avatarUrl,
                        userId: info.userId || account.userId,
                    },
                    account.lastLoginAt ?? Date.now(),
                );
                this.logger?.info?.(
                    `[platform-auth] ${account.platform} 账号资料已补全（昵称 ${info.nickname ? "有" : "无"}，头像 ${info.avatarUrl ? "有" : "无"}）`,
                );
            } catch (err) {
                this.logger?.warn?.(
                    `[platform-auth] ${account.platform} 账号资料补全失败（不影响登录态）`,
                    err,
                );
            }
        }
    }

    /**
     * 取可登录平台（`tier === 1`）。`verified` 单独暴露，UI 可据此标注「未实测」。
     * @returns 平台列表
     */
    getLoginablePlatforms(): Array<{
        platform: OnlinePlatform;
        displayName: string;
        verified: boolean;
        methods?: IProviderLoginMethod[];
    }> {
        return Array.from(this.providers.values())
            .filter((provider) => provider.tier === 1)
            .map((provider) => ({
                platform: provider.platform,
                displayName: provider.displayName,
                verified: provider.verified,
                ...(provider.loginMethods && provider.loginMethods.length > 1
                    ? { methods: provider.loginMethods.map((item) => ({ ...item })) }
                    : {}),
            }));
    }

    /**
     * 取全部账号。**永不抛错**，未初始化时返回全 guest。
     * @returns 账号数组
     */
    getAccounts(): IAccount.IPlatformAccount[] {
        try {
            return this.accounts.listAccounts();
        } catch (err) {
            this.logger?.warn?.("[platform-auth] 读取账号失败，返回空态", err);
            return [];
        }
    }

    /**
     * 取单个账号。**永不抛错**。
     * @param platform 平台
     * @returns 账号（一定完整）
     */
    getAccount(platform: OnlinePlatform): IAccount.IPlatformAccount {
        try {
            return this.accounts.getAccount(platform);
        } catch {
            return { platform, status: "guest" };
        }
    }

    /**
     * 取能力信息（UI 用它决定「本机不支持安全存储」提示）。
     * @returns 能力信息
     */
    getCapabilities(): ICapabilities {
        return {
            backend: this.credentials.backend(),
            persistable: this.credentials.isPersistable(),
            loginablePlatforms: this.getLoginablePlatforms(),
        };
    }

    /**
     * 开始扫码登录。
     * @param platform 平台
     * @param method 登录方式（provider 声明的通道之一；空 = 默认通道）
     * @returns 会话快照
     */
    async startQrLogin(platform: OnlinePlatform, method = ""): Promise<IQrSessionState> {
        return this.sessions.start(platform, method);
    }

    /**
     * 关闭扫码会话（关弹窗即调用）。
     * @param sessionId 会话 id
     */
    closeQrLogin(sessionId: string): void {
        this.sessions.close(sessionId);
    }

    /**
     * 刷新二维码（**复用 sessionId**，过期后不关弹窗）。
     * @param sessionId 会话 id
     * @returns 新快照
     */
    async refreshQrCode(sessionId: string): Promise<IQrSessionState | null> {
        return this.sessions.refresh(sessionId);
    }

    /**
     * 登出。
     * @param platform 平台
     * @returns 更新后的账号
     */
    async logout(platform: OnlinePlatform): Promise<IAccount.IPlatformAccount> {
        return this.credentials.logout(platform);
    }

    /**
     * 取明文凭证（供 `platformRequest` 注入 Cookie）。
     *
     * ⚠️ 返回值只应在内存中短暂持有，**不要**写日志、不要跨 IPC。
     * @param platform 平台
     * @returns 明文键值或 null
     */
    async getCredentialPayload(platform: OnlinePlatform): Promise<Record<string, string> | null> {
        return this.credentials.getPayload(platform);
    }

    /**
     * 主动校验登录态（启动时 + 鉴权失败后）。
     *
     * @param platform 平台
     * @returns 更新后的账号
     */
    async checkLogin(platform: OnlinePlatform): Promise<IAccount.IPlatformAccount> {
        const account = this.accounts.getAccount(platform);
        if (account.status === "guest") {
            return account;
        }
        const payload = await this.credentials.getPayload(platform);
        const provider = this.providers.get(platform);
        if (!payload || !provider) {
            return this.credentials.logout(platform);
        }
        try {
            const verdict = await provider.checkLogin({ payload });
            if (verdict === "expired") {
                return this.accounts.markExpired(platform);
            }
            /**
             * 资料补全：凭证恢复（或旧版本登录）后账号可能还没有昵称/头像。
             *
             * 为什么必须放在这里而不是只在登录时取：`accept()` 只在**扫码成功那一刻**
             * 调 `getUserInfo`。如果那次拿不到（例如平台临时拒绝、或字段名后来才修正），
             * 账号就会永久停在「QQ音乐账号」这种占位名上，重启也不会变 —— 用户只能
             * 退出重扫才能刷新，体验上等于「登录了但永远看不到自己是谁」。
             *
             * 这里只在资料确实缺失时才多打一次接口；失败不影响登录态。
             */
            let profile = {
                nickname: account.nickname ?? "",
                avatarUrl: account.avatarUrl,
                userId: account.userId,
            };
            if (!profile.nickname || !profile.avatarUrl) {
                try {
                    const info = await provider.getUserInfo({ payload });
                    if (info.nickname || info.avatarUrl) {
                        profile = {
                            nickname: info.nickname || profile.nickname,
                            avatarUrl: info.avatarUrl || profile.avatarUrl,
                            userId: info.userId || profile.userId,
                        };
                        this.logger?.info?.(`[platform-auth] ${platform} 账号资料已补全`);
                    }
                } catch (err) {
                    // 补资料失败不是登录失败：保持原状态，下次启动再试
                    this.logger?.warn?.(`[platform-auth] ${platform} 账号资料补全失败（不影响登录态）`, err);
                }
            }
            return this.accounts.markLoggedIn(
                platform,
                profile,
                account.lastLoginAt ?? Date.now(),
            );
        } catch (err) {
            // 网络异常 ≠ 凭证失效：保持原状态，不动登录态
            this.logger?.warn?.(`[platform-auth] ${platform} 校验时网络异常，保持原状态`, err);
            return account;
        }
    }

    /**
     * 标记登录态失效（供 `platformRequest` 在鉴权失败时调用）。
     *
     * 只动该平台的 `status` + `lastError`：不清凭证、不碰另一平台、不抛错。
     *
     * @param platform 平台
     * @param rawError 平台原始错误
     * @returns 更新后的账号
     */
    async markExpired(platform: OnlinePlatform, rawError?: string): Promise<IAccount.IPlatformAccount> {
        return this.accounts.markExpired(platform, rawError);
    }

    /**
     * 按响应判定结局（薄封装 `classifyResponse`，并附动作）。
     * @param platform 平台
     * @param payload 响应体
     * @returns `{ verdict, action }`
     */
    judge(
        platform: OnlinePlatform | string,
        payload: IVerdictPayload | null | undefined,
    ): { verdict: RequestVerdict; action: RequestAction } {
        const verdict = classifyResponse(platform, payload);
        return { verdict, action: VERDICT_ACTION[verdict] };
    }

    /**
     * 是否应标记失效（便捷方法）。
     * @param platform 平台
     * @param payload 响应体
     * @returns 是否 authFailed
     */
    isAuthFailure(platform: OnlinePlatform | string, payload: IVerdictPayload | null | undefined): boolean {
        return isAuthFailure(platform, payload);
    }

    /**
     * 订阅扫码状态变更。
     * @param listener 监听器
     * @returns 取消订阅
     */
    onQrStateChange(listener: QrStateListener): () => void {
        this.qrListeners.add(listener);
        return () => {
            this.qrListeners.delete(listener);
        };
    }

    /**
     * 订阅账号变更。
     * @param listener 监听器
     * @returns 取消订阅
     */
    onAccountsChanged(listener: (accounts: IAccount.IPlatformAccount[]) => void): () => void {
        return this.accounts.onChange(listener);
    }

    /** 当前未清理的定时器数（用于「关闭即停」自检） */
    pendingTimerCount(): number {
        return this.sessions.pendingTimerCount();
    }

    /** 当前仍活跃的会话数 */
    activeSessionCount(): number {
        return this.sessions.activeSessionCount();
    }

    /** 释放全部资源（应用退出） */
    dispose(): void {
        this.sessions.dispose();
        this.qrListeners.clear();
        for (const provider of this.providers.values()) {
            provider.dispose?.();
        }
    }
}

// ---------------------------------------------------------------------------
// IPC 注册
// ---------------------------------------------------------------------------

/** 最小可注入的 `ipcMain` 形态（便于单测，不依赖 Electron 运行时） */
export interface IIpcMainLike {
    handle(channel: string, listener: (...args: unknown[]) => unknown): void;
    removeHandler?(channel: string): void;
}

/** IPC 注册参数 */
export interface IRegisterIpcOptions {
    auth: PlatformAuth;
    ipcMain: IIpcMainLike;
    /** 向渲染进程广播（EventEmitter 或 `webContents.send` 包装） */
    broadcast: (channel: string, payload: unknown) => void;
}

/**
 * 注册 `@shared/platform-auth/*` 全部通道，并把状态变更桥到渲染进程。
 *
 * 抽成「注入 `ipcMain` + `broadcast`」而不是直接 import electron：
 * 1. 单测可以在纯 Node 下验证「IPC 全通」（T23 验收 1）；
 * 2. 避免本模块在非主进程环境被 import 时炸掉。
 *
 * @param options 注册参数
 * @returns 取消注册函数
 */
export function registerPlatformAuthIpc(options: IRegisterIpcOptions): () => void {
    const { auth, ipcMain, broadcast } = options;

    ipcMain.handle(PLATFORM_AUTH_CHANNELS.startQrLogin, async (_evt, platform, method) =>
        auth.startQrLogin(platform as OnlinePlatform, typeof method === "string" ? method : ""),
    );
    ipcMain.handle(PLATFORM_AUTH_CHANNELS.closeQrLogin, (_evt, sessionId) => {
        auth.closeQrLogin(String(sessionId));
    });
    ipcMain.handle(PLATFORM_AUTH_CHANNELS.refreshQrCode, async (_evt, sessionId) =>
        auth.refreshQrCode(String(sessionId)),
    );
    ipcMain.handle(PLATFORM_AUTH_CHANNELS.getAccounts, () => auth.getAccounts());
    ipcMain.handle(PLATFORM_AUTH_CHANNELS.logout, async (_evt, platform) =>
        auth.logout(platform as OnlinePlatform),
    );
    ipcMain.handle(PLATFORM_AUTH_CHANNELS.getCapabilities, () => auth.getCapabilities());
    ipcMain.handle(PLATFORM_AUTH_CHANNELS.checkLogin, async (_evt, platform) =>
        auth.checkLogin(platform as OnlinePlatform),
    );

    const offQr = auth.onQrStateChange((state) => {
        broadcast(PLATFORM_AUTH_CHANNELS.qrStateChanged, state);
    });
    const offAccounts = auth.onAccountsChanged((accounts) => {
        broadcast(PLATFORM_AUTH_CHANNELS.accountsChanged, accounts);
    });

    return () => {
        offQr();
        offAccounts();
        for (const channel of Object.values(PLATFORM_AUTH_CHANNELS)) {
            ipcMain.removeHandler?.(channel);
        }
    };
}

/**
 * 创建默认门面（`app.whenReady()` 之后调用 `bootstrap()`）。
 * @param options 参数
 * @returns 门面实例
 */
export function createPlatformAuth(options: IPlatformAuthOptions = {}): PlatformAuth {
    return new PlatformAuth(options);
}
