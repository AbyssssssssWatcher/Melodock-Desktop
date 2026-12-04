/**
 * @file src/main/remote-api/session-cache.ts
 * @description
 * 会话的**同步镜像**（汽水 / 波点两个包的 `sessions` 端口实现）。
 *
 * ## 为什么需要它（而不是直接把 `CredentialService` 递过去）
 *
 * 两个包的 `sessions` 端口是**同步**的：
 * ```ts
 * get(): Session | null;      // 同步
 * set(session): void;         // 同步
 * clear(): void;              // 同步
 * readonly revision: number;  // 同步
 * ```
 * 而唯一真源 `PlatformAuth` 的 `CredentialService` 是**异步**的
 * （`getPayload()` 返回 Promise，因为要解 `safeStorage` 密文、读文件）。
 * 同步接口喂不了异步实现，所以中间必须有一层内存镜像。
 *
 * ## 三条硬约束（两个包都靠它做正确性判断）
 *
 * 1. `get()` **必须同步返回**，且在包的生命周期内稳定 —— 包在请求途中会
 *    `sessions.get()` 多次，返回不同对象会让它以为换了号；
 * 2. `set()` / `clear()` **每次都要把 `revision` 加一**，包括「换成同一个账号」
 *    这种调用。包用 `revision` 检测「请求途中换号」，然后丢弃旧结果 ——
 *    漏加一次，一个上一账号的响应会被当成新账号的数据写进歌单；
 * 3. **不持久化**。落盘、加密、解密全部在 `CredentialService`，这一层只是镜像。
 *
 * ## 数据流
 *
 * ```
 * CredentialService（safeStorage 密文，唯一真源）
 *        │  onAccountsChanged / 启动时的 syncSessions()
 *        ▼
 *   BridgeSessionCache  ──同步 get()──▶  qishui-music-api / bodian-music-api
 * ```
 *
 * 包内部在扫码成功后也会 `set()` 一次（那是**内存**里的中间态）；真正的落盘由
 * provider 把它交回 `CredentialService.accept()` 完成，落盘成功会触发
 * `onAccountsChanged`，再反过来重建镜像 —— 两条路径落到同一个值。
 */

/** 会话端点（与两个包声明的形状一致；`deviceId` 只有汽水要求） */
export interface IBridgeSessionCache<T> {
    /** 设备 id（汽水的包会校验 `sessions.deviceId === deviceId`） */
    readonly deviceId: string;
    /** 单调递增的版本号（每次 set/clear 都 +1） */
    readonly revision: number;
    /** 当前会话（同步） */
    get(): T | null;
    /** 写入会话（同步；revision +1） */
    set(value: T): void;
    /** 清除会话（同步；revision +1） */
    clear(): void;
    /**
     * 用真源的值整体覆盖镜像（幂等：值没变时不改 revision）。
     *
     * @param value 新值（null = 已登出）
     */
    replace(value: T | null): void;
}

/** 构造参数 */
export interface IBridgeSessionCacheOptions<T> {
    /** 设备 id（汽水必传；波点可传空串） */
    deviceId: string;
    /** 初始值（启动恢复时用；缺省 null） */
    initial?: T | null;
    /**
     * 变更回调（可选，**仅用于诊断/日志**）。
     *
     * ⚠️ 不要在这里做持久化：`set()` 是同步的，回调里 await 什么都来不及；
     * 落盘请在 provider 层显式调用 `CredentialService.accept()`。
     *
     * @param value 新值（null = 已清除）
     * @param revision 变更后的版本号
     */
    onChange?: (value: T | null, revision: number) => void;
}

/**
 * 同步会话镜像。
 *
 * @typeParam T 会话结构（`QishuiSession` / `BodianSession` 的结构子集）
 */
export class BridgeSessionCache<T> implements IBridgeSessionCache<T> {
    private current: T | null;

    private currentRevision = 0;

    private readonly deviceIdValue: string;

    private readonly onChange?: (value: T | null, revision: number) => void;

    /**
     * @param options 构造参数
     */
    constructor(options: IBridgeSessionCacheOptions<T>) {
        this.deviceIdValue = options.deviceId;
        this.current = options.initial ?? null;
        this.onChange = options.onChange;
    }

    /**
     * 设备 id（只读）。
     * @returns 设备 id
     */
    get deviceId(): string {
        return this.deviceIdValue;
    }

    /**
     * 当前版本号（只读）。
     * @returns revision
     */
    get revision(): number {
        return this.currentRevision;
    }

    /**
     * 取当前会话（**同步**）。
     * @returns 会话或 null
     */
    get(): T | null {
        return this.current;
    }

    /**
     * 写入会话（**同步**，revision 一定 +1）。
     *
     * 即使新旧值看起来一样也要 +1：包可能在同一秒内重新授权同一账号，
     * 「看起来一样」不代表「不是新的一次」。
     *
     * @param value 会话
     */
    set(value: T): void {
        this.current = value;
        this.currentRevision += 1;
        this.notify();
    }

    /**
     * 清除会话（**同步**，revision 一定 +1）。
     */
    clear(): void {
        this.current = null;
        this.currentRevision += 1;
        this.notify();
    }

    /**
     * 用「真源」的值整体覆盖镜像（供 `syncSessions()` 重建时用）。
     *
     * 与 `set`/`clear` 的差别只有一个：**值没变时不会制造一次 revision 变更**。
     * 这很重要 —— 启动时 `syncSessions()` 会把同一份凭证重放一次，
     * 若无条件 +1，包会以为「账号刚换过」，把在途的请求全部丢弃。
     *
     * @param value 新值（null = 已登出）
     */
    replace(value: T | null): void {
        const same =
            value === this.current ||
            (value !== null &&
                this.current !== null &&
                JSON.stringify(value) === JSON.stringify(this.current));
        if (same) {
            // 值一致：只同步引用，不制造 revision 噪声
            this.current = value;
            return;
        }
        if (value === null) {
            this.clear();
            return;
        }
        this.set(value);
    }

    /** 触发变更回调（回调抛错不影响镜像本身） */
    private notify(): void {
        if (!this.onChange) {
            return;
        }
        try {
            this.onChange(this.current, this.currentRevision);
        } catch {
            // 诊断回调不允许影响桥的正确性
        }
    }
}

/**
 * 构造一个同步镜像（工厂，方便单测与装配点统一写法）。
 *
 * @param options 构造参数
 * @returns 镜像实例
 */
export function createBridgeSessionCache<T>(
    options: IBridgeSessionCacheOptions<T>,
): BridgeSessionCache<T> {
    return new BridgeSessionCache<T>(options);
}
