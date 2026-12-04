/**
 * @file src/shared/platform-auth/main/credential.ts
 * @description
 * `secretRef` 生命周期 + 启动校验 + 孤儿清理（ARCHITECTURE §2.6 / §4.3）。
 *
 * ## 职责边界
 *
 * - `SecretStore`：只管「ref → 密文字节」的加解密与文件 IO；
 * - **`CredentialService`：把「平台账号」与「密文文件」绑定起来** ——
 *   生成 ref、落盘、换明文、启动校验、登出清理、孤儿回收。
 *
 * ## 启动校验为什么必须存在
 *
 * 用户把备份从 A 机恢复到 B 机时，`PlatformAccount`（在 Dexie 里，会进备份）
 * 仍然是 `loggedIn`，但 `userData/secrets/*.bin` 不在备份里（甚至即使带了，
 * DPAPI 密文也解不开）。若不校验，界面会显示「已登录」，而每个请求都 401 ——
 * 用户看到的是「软件坏了」，而不是「需要重新登录」。
 *
 * 校验规则：**任何**读取失败（文件缺失 / 解密失败 / 后端不可用）→ 该平台降级
 * `guest` 并清空昵称头像，**静默不报错**（§2.6 明确要求）。
 */

import {
    createSecretRef,
    type ISecretStore,
} from "./secret-store";
import type { AccountStore } from "./account-store";
import type { IHandlePersistencePort } from "./handle-store";
import type { IPlatformProvider, IProviderCredential, IProviderUserInfo } from "./types";

/** 构造参数 */
export interface ICredentialServiceOptions {
    store: ISecretStore;
    accounts: AccountStore;
    /** 按平台取 provider（用于登录后拉用户信息） */
    getProvider: (platform: OnlinePlatform) => IPlatformProvider | undefined;
    /**
     * 句柄持久化端口（**生产必传**）。
     *
     * 不传 = 句柄只活在内存里 → 重启后「有账号无句柄」→ 降级 guest。
     * 真机踩过：线上不传这个端口时，`purgeOrphans()` 还会把好密文一起删掉
     * （详见 `handle-store.ts` 头部的事故复盘）。
     */
    handlePersistence?: IHandlePersistencePort;
    /**
     * 句柄变更通知（可选，仅用于日志/诊断）。
     *
     * ⚠️ 真正的落盘由 `handlePersistence` 内部**await** 完成，
     * 不要在这里做持久化 —— 这个回调是同步的 `void`，没有顺序保证。
     */
    onHandleChanged?: (platform: OnlinePlatform, handle: IAccount.IPlatformCredential | null) => void;
    logger?: {
        info(...args: unknown[]): void;
        warn(...args: unknown[]): void;
    };
}

/** 密文里实际保存的结构 */
interface ISecretFilePayload {
    /** 明文键值（cookie 串 + token 等） */
    payload: Record<string, string>;
    /** 平台给出的过期时间 */
    expiresAt?: number;
    /** 写入时间 */
    savedAt: number;
}

/**
 * 凭证服务。
 */
export class CredentialService {
    private readonly store: ISecretStore;

    private readonly accounts: AccountStore;

    private readonly getProvider: (platform: OnlinePlatform) => IPlatformProvider | undefined;

    private readonly handlePersistence?: IHandlePersistencePort;

    private readonly onHandleChanged?: (
        platform: OnlinePlatform,
        handle: IAccount.IPlatformCredential | null,
    ) => void;

    private readonly logger?: { info(...args: unknown[]): void; warn(...args: unknown[]): void };

    /** 平台 → 凭证句柄（内存镜像；持久化由 `handlePersistence` 负责） */
    private readonly handles = new Map<OnlinePlatform, IAccount.IPlatformCredential>();

    constructor(options: ICredentialServiceOptions) {
        this.store = options.store;
        this.accounts = options.accounts;
        this.getProvider = options.getProvider;
        this.handlePersistence = options.handlePersistence;
        this.onHandleChanged = options.onHandleChanged;
        this.logger = options.logger;
    }

    /** 当前加密后端名（`dpapi` / `keychain` / `basic_text` / `none`） */
    backend(): string {
        return this.store.backend();
    }

    /** 是否允许持久化登录态（false 时 UI 要提示「重启后需重新登录」） */
    isPersistable(): boolean {
        return this.store.isPersistable();
    }

    /**
     * 取凭证句柄（**不含明文**）。
     * @param platform 平台
     * @returns 句柄或 null
     */
    getHandle(platform: OnlinePlatform): IAccount.IPlatformCredential | null {
        const handle = this.handles.get(platform);
        return handle ? { ...handle } : null;
    }

    /**
     * 取明文凭证。**任何失败一律返回 null，不抛错**（调用方按 guest 处理）。
     * @param platform 平台
     * @returns 明文键值或 null
     */
    async getPayload(platform: OnlinePlatform): Promise<Record<string, string> | null> {
        const handle = this.handles.get(platform);
        if (!handle) {
            return null;
        }
        const plaintext = await this.store.get(handle.secretRef);
        if (!plaintext) {
            return null;
        }
        try {
            const parsed = JSON.parse(plaintext) as ISecretFilePayload;
            if (!parsed || typeof parsed !== "object" || !parsed.payload) {
                return null;
            }
            return parsed.payload;
        } catch (err) {
            this.logger?.warn?.(`[platform-auth] ${platform} 凭证解析失败，按未登录处理`, err);
            return null;
        }
    }

    /**
     * 登录成功：加密落盘 + 拉用户信息 + 更新账号状态。
     *
     * 实现 `ICredentialSink.accept()` 的语义（供 `QrSessionManager` 调用）。
     *
     * @param platform 平台
     * @param raw 明文凭证（仅内存）
     * @returns 更新后的账号
     */
    async accept(platform: OnlinePlatform, raw: IProviderCredential): Promise<IAccount.IPlatformAccount> {
        const now = Date.now();
        const secretRef = createSecretRef(platform);

        const filePayload: ISecretFilePayload = {
            payload: raw.payload,
            expiresAt: raw.expiresAt,
            savedAt: now,
        };
        // 失败会抛错，由 QrSessionManager 转成 `WJ-6006`（凭证保存失败）
        await this.store.put(secretRef, JSON.stringify(filePayload));

        const handle: IAccount.IPlatformCredential = {
            platform,
            secretRef,
            updatedAt: now,
            expiresAt: raw.expiresAt,
        };
        // 换账号时先清旧句柄，避免旧密文变成孤儿（真正删文件在 purge 或 logout）
        const previous = this.handles.get(platform);
        this.handles.set(platform, handle);
        // ⚠️ 顺序要紧：句柄必须先落盘，再 markLoggedIn。
        // 反过来的话，「账号已 loggedIn 但句柄没写成功」这类崩溃窗口会让下次启动
        // 判成「有登录态无句柄」→ 降级 guest（这正是重启掉线 bug 的形态）。
        await this.persistHandle(handle);
        this.onHandleChanged?.(platform, { ...handle });
        if (previous && previous.secretRef !== secretRef) {
            this.logger?.info?.(`[platform-auth] ${platform} 旧凭证句柄被替换，等待孤儿清理`);
        }

        // 拉用户信息：失败**不阻断登录**（凭证已有效，只是拿不到昵称）
        let user: IProviderUserInfo = { nickname: "" };
        const provider = this.getProvider(platform);
        if (provider) {
            try {
                user = await provider.getUserInfo(raw);
            } catch (err) {
                this.logger?.warn?.(`[platform-auth] ${platform} 拉取用户信息失败（登录态仍有效）`, err);
            }
        }

        return this.accounts.markLoggedIn(platform, user, now);
    }

    /**
     * 从持久化层把句柄读回来（**必须在 `validateOnStartup()` 之前调用**）。
     *
     * 只做「合并」，不清空内存里已有的句柄 —— 这样：
     * - 单测可以继续手动 `restoreHandle()` 而不被这里覆盖；
     * - 未来若接第二个句柄来源（如 Dexie），两边可以共存。
     *
     * 读失败不抛错：最坏结果是「重启后要重新登录」，不能阻断启动。
     *
     * @returns 读回的句柄数量
     */
    async hydrateHandles(): Promise<number> {
        if (!this.handlePersistence) {
            return 0;
        }
        try {
            const handles = await this.handlePersistence.load();
            this.restoreHandles(handles);
            if (handles.length > 0) {
                this.logger?.info?.(`[platform-auth] 已恢复 ${handles.length} 个凭证句柄`);
            }
            return handles.length;
        } catch (err) {
            this.logger?.warn?.("[platform-auth] 凭证句柄恢复失败，按无句柄处理", err);
            return 0;
        }
    }

    /**
     * 批量恢复句柄（合并语义，不覆盖已存在的平台）。
     * @param handles 句柄数组
     */
    restoreHandles(handles: IAccount.IPlatformCredential[]): void {
        for (const handle of handles ?? []) {
            this.restoreHandle(handle);
        }
    }

    /**
     * 本轮会话的句柄集合**是否可信**（决定允不允许清理孤儿密文）。
     *
     * 判据：句柄文件**成功读过**（`loadState() === "ok"`，哪怕读出来是空数组）。
     * 文件不存在 / 读失败时集合为空并不代表「没有凭证」，此时清理等于删用户数据。
     *
     * @returns 是否可据此清理孤儿
     */
    canPurgeOrphans(): boolean {
        if (!this.handlePersistence) {
            // 没有配置持久化（纯内存场景）：句柄集合必然为空，
            // 按「不可信」处理，绝不在这种状态下删密文。
            return false;
        }
        return this.handlePersistence.loadState() === "ok";
    }

    /**
     * 启动校验：句柄指向的密文不可用 → 该平台静默降级 guest。
     *
     * @param platforms 需要校验的平台
     * @returns 被降级的平台列表
     */
    async validateOnStartup(platforms: OnlinePlatform[]): Promise<OnlinePlatform[]> {
        const degraded: OnlinePlatform[] = [];
        for (const platform of platforms) {
            const account = this.accounts.getAccount(platform);
            if (account.status === "guest") {
                continue;
            }
            const handle = this.handles.get(platform);
            if (!handle) {
                // 有登录态但没有句柄：跨机恢复备份 / 句柄文件丢失
                await this.accounts.markGuest(platform, "缺少凭证句柄（可能是恢复了其他机器的备份）");
                degraded.push(platform);
                continue;
            }
            const payload = await this.getPayload(platform);
            if (!payload) {
                // 句柄在但密文解不开（换机恢复备份 / 文件被删）：句柄也要一起清掉，
                // 否则下次启动还会重复走这条分支
                await this.accounts.markGuest(platform, `凭证不可用（${this.store.backend()}）`);
                this.handles.delete(platform);
                await this.removePersistedHandle(platform);
                this.onHandleChanged?.(platform, null);
                degraded.push(platform);
            }
        }
        return degraded;
    }

    /**
     * 登出：删密文 + 清句柄 + 降级 guest。
     * @param platform 平台
     * @returns 更新后的账号
     */
    async logout(platform: OnlinePlatform): Promise<IAccount.IPlatformAccount> {
        const handle = this.handles.get(platform);
        if (handle) {
            await this.store.remove(handle.secretRef);
            this.handles.delete(platform);
            await this.removePersistedHandle(platform);
            this.onHandleChanged?.(platform, null);
        }
        return this.accounts.markGuest(platform, "用户登出");
    }

    /**
     * 清理孤儿密文（不在当前句柄集合里的文件）。
     *
     * ⚠️ **保守策略**：只有句柄集合可信时才动手。
     * 「集合为空」有两种原因 —— 真的没有凭证，或者句柄文件读失败/丢失。
     * 后者是真机事故的成因：把用户仍然有效的 `secrets/*.bin` 当成垃圾删掉，
     * 于是「登录一次、重启必掉线，且越来越救不回来」。
     *
     * @returns 被删除的 secretRef 列表
     */
    async purgeOrphans(): Promise<string[]> {
        if (!this.canPurgeOrphans()) {
            this.logger?.warn?.(
                "[platform-auth] 凭证句柄未能确认（文件缺失或读取失败），本次跳过孤儿密文清理",
            );
            return [];
        }
        const known = Array.from(this.handles.values()).map((handle) => handle.secretRef);
        const removed = await this.store.purgeOrphans(known);
        if (removed.length > 0) {
            this.logger?.info?.(`[platform-auth] 已清理 ${removed.length} 个孤儿密文`);
        }
        return removed;
    }

    /**
     * 从外部恢复句柄（单测 / 兼容旧调用点）。
     * @param handle 凭证句柄
     */
    restoreHandle(handle: IAccount.IPlatformCredential): void {
        if (!handle || typeof handle.secretRef !== "string") {
            return;
        }
        this.handles.set(handle.platform, { ...handle });
    }

    // -----------------------------------------------------------------------
    // 内部：句柄持久化（所有失败只 warn，不影响本次会话的登录态）
    // -----------------------------------------------------------------------

    /**
     * 落盘一个句柄。失败**不抛错**：内存态已生效，用户可以正常用本次会话；
     * 只是重启后要重新登录（等价于「不支持安全存储」的降级表现）。
     *
     * @param handle 句柄
     */
    private async persistHandle(handle: IAccount.IPlatformCredential): Promise<void> {
        if (!this.handlePersistence) {
            return;
        }
        try {
            await this.handlePersistence.save(handle);
        } catch (err) {
            this.logger?.warn?.(
                `[platform-auth] ${handle.platform} 凭证句柄落盘失败（本次会话仍有效，重启后需重新登录）`,
                err,
            );
        }
    }

    /**
     * 删除落盘的句柄。失败只 warn。
     * @param platform 平台
     */
    private async removePersistedHandle(platform: OnlinePlatform): Promise<void> {
        if (!this.handlePersistence) {
            return;
        }
        try {
            await this.handlePersistence.remove(platform);
        } catch (err) {
            this.logger?.warn?.(`[platform-auth] ${platform} 凭证句柄清理失败`, err);
        }
    }
}
