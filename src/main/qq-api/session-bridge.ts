/**
 * @file main/qq-api/session-bridge.ts
 * @description
 * **把 MeloDock 的 QQ 音乐登录态同步给 qq-api 子进程**（P4-a）。
 *
 * ## 为什么是「同步」而不是「再登录一次」
 *
 * qq-api 只是数据面，登录入口必须只有一个（MD 的扫码窗）。用户已经在 MD 登录 QQ 音乐
 * 之后，主进程把那份凭证（`musicKey` / `musicId` / `loginType`）交给子进程建一条
 * **服务端会话**，之后所有请求带 `x-qq-session: <token>` 即可读账号数据。
 *
 * ## 凭证从哪来（全程主进程，渲染层不参与）
 *
 * `PlatformAuth.getCredentialPayload("tx")` —— 它内部是 `CredentialService`，
 * 用 `safeStorage`（Windows 走 DPAPI）解密文件，返回明文键值。
 * 这里只取三个字段：
 *
 * | MD payload | qq-api credential | 说明 |
 * | --- | --- | --- |
 * | `musicId` | `musicid` | 19 位账号 id |
 * | `musicKey` | `musickey` | `qm_keyst` / `qqmusic_key` |
 * | `loginType` | `loginType` | `"1"` QQ / `"2"` 微信 → 数字 |
 *
 * ## 什么时候同步
 *
 * - 启动时（`bindTxSessionToPlatformAuth`）一次；
 * - 账号变更事件（登录 / 登出 / 换号）；
 * - 某次请求被判 401 时（`client.ts` 兜底，`force=true` 重新注入一把）。
 *
 * 登出必须**立刻**清掉子进程会话，否则会出现「MD 登出但 F 还能读数据」。
 *
 * ## 隐私
 *
 * musickey 与 cookie **不进日志**：日志里只有 `hasKey` / 长度 / loginType。
 */

import qqApiManager, { type IQqSessionCredential } from "./manager";

/** 一个平台的账号状态（只需要判断是不是已登录） */
export interface ITxAccountLike {
    platform?: string;
    status?: string;
}

/** 凭证来源（由 `platform-auth-setup` 注入，单测可替身） */
export interface ITxCredentialSource {
    /** 当前 tx 账号状态（`loggedIn` / `guest` / …） */
    getStatus: () => string;
    /** 明文凭证 payload（`musicId` / `musicKey` / `loginType` / `cookie` …） */
    getPayload: () => Promise<Record<string, string> | null>;
}

/**
 * 本模块依赖的 manager 能力（结构化类型，单测可替身）。
 *
 * 只声明用到的三个方法，避免把整个 `QqApiManager` 拖进单测（那会去 spawn 子进程）。
 */
export interface IQqSessionTarget {
    hasSession(): boolean;
    importSession(credential: IQqSessionCredential): Promise<{ ok: boolean; error?: string }>;
    clearSession(): Promise<{ ok: boolean; error?: string }>;
}

/** 已注入凭证的指纹（**只有长度**，不含任何秘密），用来避免重复注入 */
let lastFingerprint = "";

/** 当前凭证来源 */
let source: ITxCredentialSource | null = null;

/** 串行化同步：并发请求同时触发 401 时只注入一次 */
let pendingSync: Promise<boolean> | null = null;

/**
 * 注册凭证来源。
 *
 * @param next 来源；null 表示「没有平台登录模块」（单测 / 极简启动）
 */
export function setTxCredentialSource(next: ITxCredentialSource | null): void {
    source = next;
    lastFingerprint = "";
}

/**
 * 把 MD tx 的 payload 映射成 qq-api 的 credential。
 *
 * @param payload 明文 payload
 * @returns credential；缺关键字段时 null
 */
export function toQqSessionCredential(payload: Record<string, string> | null | undefined): IQqSessionCredential | null {
    if (!payload) {
        return null;
    }
    const musicId = String(payload.musicId ?? "").trim();
    const musicKey = String(payload.musicKey ?? "").trim();
    if (!musicId || !musicKey) {
        return null;
    }
    const loginType = Number.parseInt(String(payload.loginType ?? "1"), 10);
    return {
        musicid: musicId,
        musickey: musicKey,
        loginType: Number.isFinite(loginType) && loginType > 0 ? loginType : 1,
    };
}

/**
 * 同步一次登录态。
 *
 * @param options.force 忽略指纹缓存，强制重新注入（子进程重启 / 401 兜底时用）
 * @returns 是否处于「已注入」状态
 */
export function syncTxSession(options: { force?: boolean; target?: IQqSessionTarget } = {}): Promise<boolean> {
    if (pendingSync) {
        return pendingSync;
    }
    pendingSync = runSync(Boolean(options.force), options.target ?? qqApiManager).finally(() => {
        pendingSync = null;
    });
    return pendingSync;
}

/**
 * 实际同步逻辑。
 *
 * @param force 是否强制重新注入
 * @param target manager（生产用单例，单测注入假目标）
 * @returns 是否已注入
 */
async function runSync(force: boolean, target: IQqSessionTarget): Promise<boolean> {
    const current = source;
    if (!current) {
        return target.hasSession();
    }

    // 1) 没登录（或已登出）：清掉子进程会话，宁可 401 也不能继续读别人的数据
    if (current.getStatus() !== "loggedIn") {
        if (target.hasSession()) {
            await target.clearSession();
        }
        lastFingerprint = "";
        return false;
    }

    // 2) 已登录：读明文 → 映射 → 注入
    let payload: Record<string, string> | null = null;
    try {
        payload = await current.getPayload();
    } catch {
        payload = null;
    }
    const credential = toQqSessionCredential(payload);
    if (!credential) {
        // 登录态存在但读不到凭证（DPAPI 解不开 / 备份跨机）：按未登录处理
        if (target.hasSession()) {
            await target.clearSession();
        }
        lastFingerprint = "";
        return false;
    }

    // 3) 指纹没变且会话还在：什么都不做（避免每次请求都写一遍会话文件）
    const fingerprint = `${credential.musicid}:${credential.musickey.length}:${credential.loginType}`;
    if (!force && fingerprint === lastFingerprint && target.hasSession()) {
        return true;
    }

    const result = await target.importSession(credential);
    if (!result.ok) {
        lastFingerprint = "";
        return false;
    }
    lastFingerprint = fingerprint;
    return true;
}

/**
 * 绑定到 `PlatformAuth`（主进程装配阶段调用一次）。
 *
 * @param auth 平台登录门面（只用到账号状态 + 凭证读取 + 变更订阅）
 * @returns 取消订阅
 */
export function bindTxSessionToPlatformAuth(
    auth: {
        getAccounts: () => ITxAccountLike[];
        getCredentialPayload: (platform: "tx") => Promise<Record<string, string> | null>;
        onAccountsChanged: (listener: (accounts: ITxAccountLike[]) => void) => () => void;
    },
    target: IQqSessionTarget = qqApiManager,
): () => void {
    const statusOf = (accounts: ITxAccountLike[]): string =>
        accounts.find((account) => account.platform === "tx")?.status ?? "guest";

    let latestStatus = statusOf(auth.getAccounts());
    setTxCredentialSource({
        getStatus: () => latestStatus,
        getPayload: () => auth.getCredentialPayload("tx"),
    });

    // 启动时先同步一次：用户上次已经登录过，首屏 provider 请求就该是登录态
    void syncTxSession({ force: true, target });

    const off = auth.onAccountsChanged((accounts) => {
        latestStatus = statusOf(accounts);
        // 登录 / 登出 / 换号都重新同步一次（登出会清掉子进程会话）
        void syncTxSession({ force: true, target });
    });

    return () => {
        off();
        setTxCredentialSource(null);
    };
}