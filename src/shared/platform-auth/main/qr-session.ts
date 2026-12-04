/**
 * @file src/shared/platform-auth/main/qr-session.ts
 * @description
 * 二维码扫码会话状态机（ARCHITECTURE §4.2；P0-17）。
 *
 * ## 三条硬约束及其实现方式
 *
 * | 约束 | 实现 |
 * | --- | --- |
 * | 状态变化 3s 内反映到 UI | 轮询间隔取 `provider.pollIntervalMs`（≥1000ms），状态变更立刻 emit |
 * | 过期后**不关**弹窗（验收 4） | `expired` 只切状态、保留 session；`refresh()` 复用同一 sessionId |
 * | **不在后台持续请求**（PRD 风险 2） | `close()` 清空全部 timer + 提升 generation 丢弃在途结果；硬上限 `expiresAt + 30s` |
 * | `pollKey` 不落盘、不出主进程 | 只存 `InternalSession.pollKey`（私有 Map），对外快照由 `toSnapshot()` 白名单投影 |
 *
 * ## 为什么用「可注入 scheduler」而不是 `await sleep()`
 *
 * 单测要验证「801→802→803 在 3s 内推到 UI」「close 后不再轮询」「超时不留 timer」。
 * 用真实定时器测这三条，一条用例就要真等 1~2s，既慢又容易在 CI 上抖。
 * 注入 scheduler 后测试可以虚拟推进时间，同时**生产路径仍是真实的 1000ms 下限**，
 * 不会因为「为了方便测试」把 PRD 的防高频约束改小。
 */

import crypto from "node:crypto";
import {
    MIN_POLL_INTERVAL_MS,
    SESSION_HARD_TIMEOUT_GRACE_MS,
    type IPlatformProvider,
    type IQrCodeView,
    type IQrSessionState,
    type IProviderCredential,
    type QrSessionStatus,
    type QrStateListener,
} from "./types";

/** 定时器抽象（便于虚拟推进时间） */
export interface IScheduler {
    /**
     * @param fn 回调
     * @param ms 延迟
     * @returns handle
     */
    setTimeout(fn: () => void, ms: number): unknown;
    /**
     * @param handle setTimeout 返回的 handle
     */
    clearTimeout(handle: unknown): void;
    /** 当前时间戳 */
    now(): number;
}

/** 真实定时器实现 */
export const realScheduler: IScheduler = {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    now: () => Date.now(),
};

/**
 * 凭证落盘端口。
 *
 * 用「端口 + 注入」而不是直接 import `CredentialService`，是为了**打断循环依赖**
 * （`credential.ts` 需要 `AccountStore`，而 session 需要写入凭证；三者由 `index.ts` 装配）。
 * 副作用是单测可以塞一个假实现，完全不碰文件系统。
 */
export interface ICredentialSink {
    /**
     * 用明文凭证完成「加密落盘 + 拉用户信息 + 更新账号状态」。
     * @param platform 平台
     * @param raw 明文凭证（仅内存）
     * @returns 更新后的账号对象
     */
    accept(platform: OnlinePlatform, raw: IProviderCredential): Promise<IAccount.IPlatformAccount>;
}

/** 构造参数 */
export interface IQrSessionManagerOptions {
    /** 平台 → provider */
    providers: Map<OnlinePlatform, IPlatformProvider>;
    /** 凭证落盘端口 */
    credentialSink: ICredentialSink;
    /** 定时器（默认真实定时器） */
    scheduler?: IScheduler;
    /** 轮询间隔下限（默认 `MIN_POLL_INTERVAL_MS`，**生产不要改**） */
    pollIntervalFloorMs?: number;
    /** 硬超时余量（默认 30s） */
    hardTimeoutGraceMs?: number;
    /** 日志 */
    logger?: { info(...args: unknown[]): void; warn(...args: unknown[]): void };
}

/** 内部会话（含 pollKey，**禁止整体外传**） */
interface IInternalSession {
    sessionId: string;
    platform: OnlinePlatform;
    status: QrSessionStatus;
    /** 本次会话选的登录方式 id（`""` = 默认通道）；refresh 时保留 */
    method: string;
    qr?: IQrCodeView;
    account?: IAccount.IPlatformAccount;
    error?: { code: string; message: string };
    updatedAt: number;
    /** 轮询键：仅内存 */
    pollKey?: string;
    /** 当前代次；每次 close/refresh 自增，用于丢弃在途结果 */
    generation: number;
    /** 未触发的定时器 handle */
    timers: Set<unknown>;
    /** 连续异常计数（用于区分「临时网络抖动」与「平台真挂了」） */
    errorStreak: number;
}

/** 单个会话连续异常上限：超过即判定会话失败，避免无限重试 */
const MAX_ERROR_STREAK = 5;

/**
 * 把调用方给的登录方式收敛成「这个 provider 真的有的那一个」。
 *
 * 渲染层的选择器与主进程的通道表是两份数据（中间隔着 IPC），传进来的 id 可能是
 * 旧版本留下的、或者根本没有。**不能**原样透传：provider 收到不认识的 id 会退成
 * 默认通道，但会话快照里记的还是那个假 id，界面就会一直高亮一个并不存在的选项。
 *
 * @param provider provider
 * @param method 调用方给的 id
 * @returns 合法的 id；`""` 表示默认通道
 */
function resolveMethod(provider: IPlatformProvider, method: string): string {
    const methods = provider.loginMethods ?? [];
    if (methods.length === 0) {
        return "";
    }
    return methods.some((item) => item.id === method) ? method : "";
}

/**
 * 二维码会话管理器。
 *
 * 生命周期：`start()` → （可选 `refresh()`）→ `close()`。
 * 所有方法**不抛错**（除 `start` 在平台无 provider 时抛，那属于调用方 bug）。
 */
export class QrSessionManager {
    private readonly providers: Map<OnlinePlatform, IPlatformProvider>;

    private readonly credentialSink: ICredentialSink;

    private readonly scheduler: IScheduler;

    private readonly pollIntervalFloorMs: number;

    private readonly hardTimeoutGraceMs: number;

    private readonly logger?: { info(...args: unknown[]): void; warn(...args: unknown[]): void };

    private readonly sessions = new Map<string, IInternalSession>();

    private readonly listeners = new Set<QrStateListener>();

    constructor(options: IQrSessionManagerOptions) {
        this.providers = options.providers;
        this.credentialSink = options.credentialSink;
        this.scheduler = options.scheduler ?? realScheduler;
        this.pollIntervalFloorMs = options.pollIntervalFloorMs ?? MIN_POLL_INTERVAL_MS;
        this.hardTimeoutGraceMs = options.hardTimeoutGraceMs ?? SESSION_HARD_TIMEOUT_GRACE_MS;
        this.logger = options.logger;
    }

    /**
     * 订阅状态变更。
     * @param listener 监听器
     * @returns 取消订阅函数
     */
    onStateChange(listener: QrStateListener): () => void {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    }

    /**
     * 取会话快照（对 renderer 安全，**不含 pollKey**）。
     * @param sessionId 会话 id
     * @returns 快照；不存在时返回 null
     */
    getState(sessionId: string): IQrSessionState | null {
        const session = this.sessions.get(sessionId);
        return session ? QrSessionManager.toSnapshot(session) : null;
    }

    /**
     * 当前活跃（仍会轮询）的会话数 —— 用于「关闭即停」的断言。
     * @returns 计数
     */
    activeSessionCount(): number {
        let count = 0;
        for (const session of this.sessions.values()) {
            if (session.timers.size > 0) {
                count += 1;
            }
        }
        return count;
    }

    /**
     * 未清理的定时器总数 —— 用于「不留残留 timer」的断言。
     * @returns 计数
     */
    pendingTimerCount(): number {
        let count = 0;
        for (const session of this.sessions.values()) {
            count += session.timers.size;
        }
        return count;
    }

    /**
     * 开始一次扫码会话。
     * @param platform 平台
     * @param method 登录方式 id（provider 声明的通道之一；空 = 默认通道）
     * @returns 会话快照（`requesting` 或 `qr_shown`）
     */
    async start(platform: OnlinePlatform, method = ""): Promise<IQrSessionState> {
        const provider = this.providers.get(platform);
        if (!provider) {
            throw new Error(`未注册平台 provider：${platform}`);
        }

        const session: IInternalSession = {
            sessionId: `qr_${crypto.randomUUID()}`,
            platform,
            method: resolveMethod(provider, method),
            status: "requesting",
            updatedAt: this.scheduler.now(),
            generation: 0,
            timers: new Set<unknown>(),
            errorStreak: 0,
        };
        this.sessions.set(session.sessionId, session);
        this.emit(session);

        await this.issueQrCode(session, provider);
        return QrSessionManager.toSnapshot(session);
    }

    /**
     * 刷新二维码：**复用同一个 sessionId**（P0-17 验收 4：过期后不关弹窗）。
     * @param sessionId 会话 id
     * @returns 新快照；会话不存在时返回 null
     */
    async refresh(sessionId: string): Promise<IQrSessionState | null> {
        const session = this.sessions.get(sessionId);
        if (!session) {
            return null;
        }
        const provider = this.providers.get(session.platform);
        if (!provider) {
            return QrSessionManager.toSnapshot(session);
        }

        // 先把上一轮的定时器全部清掉，再重建（避免新旧两条轮询链并存）
        this.cancelTimers(session);
        session.generation += 1;
        session.pollKey = undefined;
        session.qr = undefined;
        session.error = undefined;
        session.account = undefined;
        session.errorStreak = 0;
        session.status = "requesting";
        session.updatedAt = this.scheduler.now();
        this.emit(session);

        await this.issueQrCode(session, provider);
        return QrSessionManager.toSnapshot(session);
    }

    /**
     * 关闭会话：清 timer、丢弃在途结果、清 pollKey。
     *
     * ⚠️ 会话对象**保留**（状态置 `cancelled`），以便 UI 读取终态；
     * 真正释放发生在 `dispose()` 或下次 `refresh()`。
     *
     * @param sessionId 会话 id
     */
    close(sessionId: string): void {
        const session = this.sessions.get(sessionId);
        if (!session) {
            return;
        }
        this.cancelTimers(session);
        session.generation += 1;
        session.pollKey = undefined;
        if (!QrSessionManager.isSuccess(session)) {
            session.status = "cancelled";
        }
        session.updatedAt = this.scheduler.now();
        this.emit(session);
    }

    /** 关闭全部会话（应用退出时调用） */
    closeAll(): void {
        for (const sessionId of Array.from(this.sessions.keys())) {
            this.close(sessionId);
        }
    }

    /** 销毁：清 timer + 清内存态 + 清监听器 */
    dispose(): void {
        for (const session of this.sessions.values()) {
            this.cancelTimers(session);
            session.pollKey = undefined;
        }
        this.sessions.clear();
        this.listeners.clear();
    }

    // -----------------------------------------------------------------------
    // 内部实现
    // -----------------------------------------------------------------------

    /**
     * 出码 + 起轮询。
     * @param session 会话
     * @param provider provider
     */
    private async issueQrCode(session: IInternalSession, provider: IPlatformProvider): Promise<void> {
        const generationAtCall = session.generation;
        try {
            const qr = await provider.createQrCode(session.method);
            if (session.generation !== generationAtCall || QrSessionManager.isCancelled(session)) {
                return; // 出码期间被 close，丢弃结果
            }

            session.pollKey = qr.pollKey;
            session.qr = {
                qrContent: qr.qrContent,
                qrImageUrl: qr.qrImageUrl,
                expiresAt: qr.expiresAt,
                pollIntervalMs: qr.pollIntervalMs,
            };
            session.status = "qr_shown";
            session.updatedAt = this.scheduler.now();
            session.errorStreak = 0;
            this.emit(session);

            // 硬超时：expiresAt + grace 强制终止（防止「二维码不过期但用户没扫」一直轮询）
            this.schedule(
                session,
                Math.max(0, qr.expiresAt + this.hardTimeoutGraceMs - this.scheduler.now()),
                () => this.expire(session, "WJ-6002", "二维码已失效，请刷新"),
            );

            this.schedulePoll(session, provider, qr.pollIntervalMs);
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            session.status = "error";
            session.error = { code: "WJ-6001", message: `二维码获取失败：${message}` };
            session.updatedAt = this.scheduler.now();
            session.pollKey = undefined;
            this.emit(session);
        }
    }

    /**
     * 安排下一次轮询。
     * @param session 会话
     * @param provider provider
     * @param intervalMs 间隔
     */
    private schedulePoll(session: IInternalSession, provider: IPlatformProvider, intervalMs: number): void {
        const delay = Math.max(this.pollIntervalFloorMs, intervalMs);
        this.schedule(session, delay, () => {
            void this.tick(session, provider);
        });
    }

    /**
     * 单次轮询 + 状态迁移。
     * @param session 会话
     * @param provider provider
     */
    private async tick(session: IInternalSession, provider: IPlatformProvider): Promise<void> {
        if (!session.pollKey || QrSessionManager.isCancelled(session)) {
            return;
        }
        const generationAtCall = session.generation;
        const pollKey = session.pollKey;

        let result;
        try {
            result = await provider.pollQrCode(pollKey);
        } catch (err) {
            // 网络抖动：**不终止会话**，只是继续轮询（否则一次抖断就要用户重扫）
            if (session.generation !== generationAtCall || QrSessionManager.isCancelled(session)) {
                return;
            }
            session.errorStreak += 1;
            const message = err instanceof Error ? err.message : String(err);
            this.logger?.warn?.("[platform-auth] 轮询异常，继续重试", message, session.errorStreak);
            if (session.errorStreak >= MAX_ERROR_STREAK) {
                session.status = "error";
                session.error = { code: "WJ-6001", message: `轮询连续失败：${message}` };
                session.updatedAt = this.scheduler.now();
                this.cancelTimers(session);
                this.emit(session);
                return;
            }
            this.schedulePoll(session, provider, this.pollFloorOf(session));
            return;
        }

        // 在途结果必须丢弃：close()/refresh() 已经改变了 generation
        if (session.generation !== generationAtCall || QrSessionManager.isCancelled(session)) {
            return;
        }

        const now = this.scheduler.now();
        const qrView = session.qr;

        switch (result.status) {
            case "waiting": {
                // 码自身过期（未到硬超时）也要及时切 expired
                if (qrView && now >= qrView.expiresAt) {
                    this.expire(session, "WJ-6002", "二维码已失效，请刷新");
                    return;
                }
                this.schedulePoll(session, provider, this.pollFloorOf(session));
                return;
            }
            case "scanned": {
                if (session.status !== "scanning") {
                    session.status = "scanning";
                    session.updatedAt = now;
                    this.emit(session);
                }
                this.schedulePoll(session, provider, this.pollFloorOf(session));
                return;
            }
            case "success": {
                await this.acceptCredential(session, result.raw);
                return;
            }
            case "expired": {
                this.expire(session, "WJ-6002", "二维码已失效，请刷新");
                return;
            }
            case "error":
            default: {
                session.status = "error";
                session.error = {
                    code: result.status === "error" ? result.code : "WJ-6001",
                    message: result.status === "error" ? result.message : "未知的轮询状态",
                };
                session.updatedAt = now;
                session.pollKey = undefined;
                this.cancelTimers(session);
                this.emit(session);
            }
        }
    }

    /**
     * 登录成功：换凭证 → 落盘 → 更新账号。
     * @param session 会话
     * @param raw 明文凭证
     */
    private async acceptCredential(session: IInternalSession, raw: IProviderCredential): Promise<void> {
        const generationAtCall = session.generation;
        session.status = "confirmed";
        session.updatedAt = this.scheduler.now();
        session.pollKey = undefined; // 凭证已拿到，轮询键立刻作废
        this.cancelTimers(session);
        this.emit(session);

        try {
            const account = await this.credentialSink.accept(session.platform, raw);
            if (session.generation !== generationAtCall) {
                return;
            }
            session.account = account;
            session.status = "success";
            session.updatedAt = this.scheduler.now();
            this.emit(session);
        } catch (err) {
            if (session.generation !== generationAtCall) {
                return;
            }
            const message = err instanceof Error ? err.message : String(err);
            session.status = "error";
            session.error = { code: "WJ-6006", message: `凭证保存失败：${message}` };
            session.updatedAt = this.scheduler.now();
            this.emit(session);
        }
    }

    /**
     * 置为过期（**不关弹窗**，允许 refresh）。
     * @param session 会话
     * @param code 错误码
     * @param message 提示
     */
    private expire(session: IInternalSession, code: string, message: string): void {
        this.cancelTimers(session);
        session.pollKey = undefined;
        session.status = "expired";
        session.error = { code, message };
        session.updatedAt = this.scheduler.now();
        this.emit(session);
    }

    /**
     * 取该会话的轮询间隔（从二维码视图读，缺省回落到下限）。
     * @param session 会话
     * @returns 间隔 ms
     */
    private pollFloorOf(session: IInternalSession): number {
        return session.qr?.pollIntervalMs ?? this.pollIntervalFloorMs;
    }

    /**
     * 注册一个定时器并纳入管理。
     * @param session 会话
     * @param delay 延迟
     * @param fn 回调
     */
    private schedule(session: IInternalSession, delay: number, fn: () => void): void {
        const handle = this.scheduler.setTimeout(() => {
            session.timers.delete(handle);
            fn();
        }, delay);
        session.timers.add(handle);
    }

    /**
     * 清空该会话全部定时器。
     * @param session 会话
     */
    private cancelTimers(session: IInternalSession): void {
        for (const handle of session.timers) {
            this.scheduler.clearTimeout(handle);
        }
        session.timers.clear();
    }

    /**
     * 广播状态。
     * @param session 会话
     */
    private emit(session: IInternalSession): void {
        const snapshot = QrSessionManager.toSnapshot(session);
        for (const listener of this.listeners) {
            try {
                listener(snapshot);
            } catch (err) {
                this.logger?.warn?.("[platform-auth] 状态监听器抛错（已忽略）", err);
            }
        }
    }

    /**
     * 是否已取消。
     *
     * 单独成方法而不是内联比较：TS 的控制流分析会在 `await` 之后把
     * `session.status` 收窄成「不会等于 cancelled」，导致比较被报 TS2367。
     * 走 helper 读的是运行时真实值，既绕开误报也把语义写清楚。
     *
     * @param session 会话
     * @returns 是否已取消
     */
    private static isCancelled(session: IInternalSession): boolean {
        return (session.status as QrSessionStatus) === "cancelled";
    }

    /**
     * 是否已登录成功。
     * @param session 会话
     * @returns 是否 success
     */
    private static isSuccess(session: IInternalSession): boolean {
        return (session.status as QrSessionStatus) === "success";
    }

    /**
     * 白名单投影：**显式挑字段**，确保 `pollKey` 永不出现在快照里。
     * @param session 内部会话
     * @returns 安全快照
     */
    private static toSnapshot(session: IInternalSession): IQrSessionState {
        const snapshot: IQrSessionState = {
            sessionId: session.sessionId,
            platform: session.platform,
            status: session.status,
            updatedAt: session.updatedAt,
        };
        if (session.method) {
            snapshot.method = session.method;
        }
        if (session.qr) {
            snapshot.qr = { ...session.qr };
        }
        if (session.account) {
            snapshot.account = { ...session.account };
        }
        if (session.error) {
            snapshot.error = { ...session.error };
        }
        return snapshot;
    }
}
