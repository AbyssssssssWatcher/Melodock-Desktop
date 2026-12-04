/**
 * @file src/shared/platform-auth/preload.ts
 * @description
 * `platform-auth` 的 preload 桥：把主进程的扫码登录能力挂到
 * `window["@shared/platform-auth"]`，供渲染进程（账号/设置页）调用。
 *
 * ## 两条硬约束
 *
 * 1. **通道名逐字复用** `main/index.ts` 的 `PLATFORM_AUTH_CHANNELS`。
 *    这里不能 import 它 —— 那个文件会连带把 `axios` / `node:fs` 打进 preload bundle。
 *    所以常量内联一份，两边靠「同名字符串 + 注释」保持一致（与 `platform-adapter/preload.ts`
 *    的处理方式一致）。
 * 2. **事件订阅必须能取消**。`ipcRenderer.on` 的监听器不会随组件卸载自动移除，
 *    扫码弹窗开关几次就会累积泄漏（每次状态变更触发 N 份回调，N 次 setState）。
 *    因此每个 `on*` 都返回 `() => ipcRenderer.removeListener(...)`。
 *
 * ## 安全边界
 *
 * 主进程侧的快照类型（`IQrSessionState`）**不含 `pollKey`**（unikey / qrsig）。
 * 这个边界由主进程的白名单投影保证，preload 不做任何二次加工，也不额外透传任何东西。
 */
import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";

/**
 * 通道名（必须与 `main/index.ts` 的 `PLATFORM_AUTH_CHANNELS` **完全一致**）。
 */
const CHANNELS = {
    startQrLogin: "@shared/platform-auth/start-qr-login",
    closeQrLogin: "@shared/platform-auth/close-qr-login",
    refreshQrCode: "@shared/platform-auth/refresh-qr-code",
    getAccounts: "@shared/platform-auth/get-accounts",
    logout: "@shared/platform-auth/logout",
    getCapabilities: "@shared/platform-auth/get-capabilities",
    checkLogin: "@shared/platform-auth/check-login",
    qrStateChanged: "@shared/platform-auth/qr-state-changed",
    accountsChanged: "@shared/platform-auth/accounts-changed",
} as const;

/** 扫码会话状态（与主进程 `QrSessionStatus` 一致，只做类型占位） */
type QrSessionStatusLike =
    | "idle"
    | "requesting"
    | "qr_shown"
    | "scanning"
    | "confirmed"
    | "success"
    | "expired"
    | "cancelled"
    | "error";

/** 二维码视图（**不含 pollKey**） */
interface IQrCodeViewLike {
    qrContent: string;
    qrImageUrl?: string;
    expiresAt: number;
    pollIntervalMs: number;
}

/** 账号展示信息（与 `IAccount.IPlatformAccount` 一致） */
interface IPlatformAccountLike {
    platform: string;
    nickname?: string;
    avatarUrl?: string;
    userId?: string;
    status: "guest" | "loggedIn" | "expired";
    lastLoginAt?: number;
    lastCheckedAt?: number;
    lastError?: string;
}

/** 会话快照（与主进程 `IQrSessionState` 一致） */
interface IQrSessionStateLike {
    sessionId: string;
    platform: string;
    status: QrSessionStatusLike;
    qr?: IQrCodeViewLike;
    account?: IPlatformAccountLike;
    error?: { code: string; message: string };
    updatedAt: number;
}

/**
 * 包一层「订阅 + 取消」：
 * `ipcRenderer.on` 的回调第一个参数是事件对象，业务侧不需要，这里直接丢掉。
 *
 * @param channel 事件通道
 * @param listener 业务回调
 * @returns 取消订阅函数
 */
function subscribe<T>(channel: string, listener: (payload: T) => void): () => void {
    const wrapped = (_event: IpcRendererEvent, payload: T): void => {
        listener(payload);
    };
    ipcRenderer.on(channel, wrapped);
    return () => {
        ipcRenderer.removeListener(channel, wrapped);
    };
}

contextBridge.exposeInMainWorld("@shared/platform-auth", {
    /** 开始扫码登录（出码失败时主进程回 `status: "error"` 的快照，不 reject） */
    startQrLogin: (platform: string, method?: string): Promise<IQrSessionStateLike> =>
        ipcRenderer.invoke(CHANNELS.startQrLogin, platform, method ?? ""),
    /** 关闭会话（关弹窗即调用，主进程立刻停轮询） */
    closeQrLogin: (sessionId: string): Promise<void> =>
        ipcRenderer.invoke(CHANNELS.closeQrLogin, sessionId),
    /** 刷新二维码（复用同一个 sessionId，过期后不关弹窗） */
    refreshQrCode: (sessionId: string): Promise<IQrSessionStateLike | null> =>
        ipcRenderer.invoke(CHANNELS.refreshQrCode, sessionId),
    /** 取全部账号（主进程永不抛错） */
    getAccounts: (): Promise<IPlatformAccountLike[]> => ipcRenderer.invoke(CHANNELS.getAccounts),
    /** 登出（删密文 + 降级 guest） */
    logout: (platform: string): Promise<IPlatformAccountLike> =>
        ipcRenderer.invoke(CHANNELS.logout, platform),
    /** 能力信息（加密后端 / 是否可持久化 / 可登录平台） */
    getCapabilities: (): Promise<unknown> => ipcRenderer.invoke(CHANNELS.getCapabilities),
    /** 主动校验登录态（网络异常时保持原状态） */
    checkLogin: (platform: string): Promise<IPlatformAccountLike> =>
        ipcRenderer.invoke(CHANNELS.checkLogin, platform),
    /** 订阅扫码状态变更，返回取消函数 */
    onQrStateChanged: (cb: (state: IQrSessionStateLike) => void): (() => void) =>
        subscribe(CHANNELS.qrStateChanged, cb),
    /** 订阅账号变更，返回取消函数 */
    onAccountsChanged: (cb: (accounts: IPlatformAccountLike[]) => void): (() => void) =>
        subscribe(CHANNELS.accountsChanged, cb),
});
