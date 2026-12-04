/**
 * @file src/shared/platform-auth/main/account-store.ts
 * @description
 * `PlatformAccount` 的内存权威状态 + 三态迁移（ARCHITECTURE §4.4 数据层）。
 *
 * ## 核心设计：把「未登录」当成正常态，而不是异常
 *
 * - `getAccount()` **永不抛错**，未初始化时返回合成的 `{ status: "guest" }` 对象。
 *   这样所有调用方（推荐卡、设置页、歌单解析）都不需要 try/catch，也不会因为
 *   「还没登录」而进入 ErrorBoundary 或弹全局 Modal。
 * - 三态迁移只允许这几种：`guest → loggedIn`（登录成功）、
 *   `loggedIn → expired`（校验失败）、`* → guest`（凭证不可用/登出）。
 *
 * ## 为什么持久化是「端口」而不是直接写 Dexie
 *
 * `PlatformAccount` 落在 renderer 侧的 Dexie（IndexedDB），而本模块在主进程。
 * 主进程无法直接访问 Dexie，所以这里只定义端口，由调用方注入实现。
 *
 * 当前有两个实现：
 * - `MemoryAccountPersistence`：单测 / 骨架默认（重启丢失）；
 * - `FileAccountPersistence`：**生产用**，写 `userData/accounts.json`。
 *   只存展示字段（昵称/头像/登录态），**绝不存凭证** —— 凭证走 `secret-store` 加密落盘。
 */

import fs from "node:fs";
import path from "node:path";
import type { IProviderUserInfo } from "./types";

/**
 * 账号持久化端口（由 renderer 侧用 Dexie 实现）。
 */
export interface IAccountPersistencePort {
    /**
     * 读出全部账号。
     * @returns 账号数组（失败时返回空数组，不抛）
     */
    load(): Promise<IAccount.IPlatformAccount[]>;
    /**
     * 写入/覆盖一个账号。
     * @param account 账号
     */
    save(account: IAccount.IPlatformAccount): Promise<void>;
}

/** 内存实现（骨架默认 / 单测用） */
export class MemoryAccountPersistence implements IAccountPersistencePort {
    private readonly rows = new Map<OnlinePlatform, IAccount.IPlatformAccount>();

    async load(): Promise<IAccount.IPlatformAccount[]> {
        return Array.from(this.rows.values()).map((row) => ({ ...row }));
    }

    async save(account: IAccount.IPlatformAccount): Promise<void> {
        this.rows.set(account.platform, { ...account });
    }
}

/** 持久化文件的当前版本号（将来加字段时用它做迁移） */
const ACCOUNTS_FILE_VERSION = 1;

/** 允许落盘的账号字段白名单（**白名单而不是黑名单**：多带一个字段就等于多一次泄漏面） */
const PERSISTED_ACCOUNT_FIELDS = [
    "platform",
    "nickname",
    "avatarUrl",
    "userId",
    "status",
    "lastLoginAt",
    "lastCheckedAt",
    "lastError",
] as const;

/** 合法登录态集合（读文件时用来丢掉脏数据） */
const VALID_STATUS = new Set(["guest", "loggedIn", "expired"]);

/** 落盘文件结构 */
interface IAccountsFilePayload {
    version: number;
    accounts: IAccount.IPlatformAccount[];
}

/** 构造参数 */
export interface IFileAccountPersistenceOptions {
    /** 文件绝对路径；默认 `app.getPath("userData")/accounts.json` */
    filePath?: string;
    /** 日志 */
    logger?: { warn(...args: unknown[]): void };
}

/**
 * 尝试拿到 Electron 模块。
 * @returns electron 命名空间或 null（纯 Node 环境下为 null）
 */
function tryRequireElectronForAccounts(): typeof import("electron") | null {
    try {
        // 懒加载：单测 / 脚本在纯 Node 下跑，静态 import electron 会直接崩。
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        return require("electron");
    } catch {
        return null;
    }
}

/**
 * 默认账号文件路径：`app.getPath("userData")/accounts.json`。
 *
 * 放 userData 根目录（而不是 secrets/ 子目录）的两个理由：
 * 1. 与 `secrets/` 分离 —— 备份白名单包含 accounts.json（展示信息可恢复），
 *    但**绝不**包含 `secrets/`（密文绑定机器，换机必然解不开）；
 * 2. 文件里**只有展示字段**（昵称/头像/登录态），没有任何凭证，
 *    所以进备份是安全的。
 *
 * @returns 绝对路径
 */
export function resolveDefaultAccountsFile(): string {
    const electron = tryRequireElectronForAccounts();
    try {
        if (electron?.app) {
            return path.join(electron.app.getPath("userData"), "accounts.json");
        }
    } catch {
        // app 未 ready 时会抛错，落到下面的兜底
    }
    return path.join(process.cwd(), "accounts.json");
}

/**
 * 把账号对象收敛成「可安全落盘」的形状。
 *
 * 即使调用方误传了带 `cookie` / `secretRef` 的对象，这里也会把它们丢掉 ——
 * 凭证只允许进 `secret-store`，落盘文件里出现任何明文都是 P0 事故。
 *
 * @param account 原始账号
 * @returns 只含白名单字段的副本
 */
export function sanitizeAccountForDisk(
    account: IAccount.IPlatformAccount,
): IAccount.IPlatformAccount {
    const source = account as unknown as Record<string, unknown>;
    const clean: Record<string, unknown> = {};
    for (const field of PERSISTED_ACCOUNT_FIELDS) {
        if (source[field] !== undefined) {
            clean[field] = source[field];
        }
    }
    clean.platform = account.platform;
    clean.status = VALID_STATUS.has(String(account.status)) ? account.status : "guest";
    return clean as unknown as IAccount.IPlatformAccount;
}

/**
 * 文件型账号持久化（`userData/accounts.json`）。
 *
 * ## 为什么需要它
 *
 * `MemoryAccountPersistence` 让「重启后登录态归零」—— 用户每次开应用都要重新扫码，
 * 而密文明明还在 `secrets/` 里躺着。文件持久化把「展示信息」补上，
 * 启动时 `CredentialService.validateOnStartup()` 再校验密文是否真的可用，
 * 两条链路合起来才是完整的「重启后仍是登录态」。
 *
 * ## 三条实现约束
 *
 * 1. **写串行化**：`commit()` 是每个平台各写一次的，并发 append 会把 JSON 写坏；
 *    这里用 Promise 链把写操作排成一条队（内存里另存一份权威副本，避免读-改-写竞态）。
 * 2. **原子替换**：先写 `.tmp` 再 `rename`，中途崩不会留下半个 JSON。
 * 3. **永不抛错**：`load` 失败回空数组、`save` 失败只告警 ——
 *    持久化失败最坏也只是「重启后要重新登录」，绝不能阻断启动（反向验收 8）。
 */
export class FileAccountPersistence implements IAccountPersistencePort {
    private readonly filePath: string;

    private readonly logger?: { warn(...args: unknown[]): void };

    /** 内存权威副本（首次访问时从文件惰性加载） */
    private rows = new Map<OnlinePlatform, IAccount.IPlatformAccount>();

    private loaded = false;

    /** 写队列（串行化，见类注释约束 1） */
    private writeQueue: Promise<void> = Promise.resolve();

    /**
     * @param options 文件路径与日志
     */
    constructor(options: IFileAccountPersistenceOptions = {}) {
        this.filePath = options.filePath ?? resolveDefaultAccountsFile();
        this.logger = options.logger;
    }

    /** 当前使用的文件绝对路径（诊断/测试用） */
    file(): string {
        return this.filePath;
    }

    /**
     * 读出全部账号。**任何失败都回空数组，不抛错**。
     * @returns 账号数组
     */
    async load(): Promise<IAccount.IPlatformAccount[]> {
        if (!this.loaded) {
            await this.readFromDisk();
        }
        return Array.from(this.rows.values()).map((row) => ({ ...row }));
    }

    /**
     * 写入/覆盖一个账号，并立刻落盘。
     * @param account 账号
     */
    async save(account: IAccount.IPlatformAccount): Promise<void> {
        if (!account || typeof account.platform !== "string") {
            return;
        }
        if (!this.loaded) {
            await this.readFromDisk();
        }
        this.rows.set(account.platform, sanitizeAccountForDisk(account));
        await this.flush();
    }

    /**
     * 从磁盘读入内存副本。解析失败视为「没有历史账号」。
     */
    private async readFromDisk(): Promise<void> {
        this.loaded = true;
        try {
            const text = await fs.promises.readFile(this.filePath, "utf8");
            const parsed = JSON.parse(text) as IAccountsFilePayload | IAccount.IPlatformAccount[];
            const list = Array.isArray(parsed) ? parsed : parsed?.accounts;
            if (!Array.isArray(list)) {
                return;
            }
            for (const row of list) {
                if (!row || typeof row.platform !== "string") {
                    continue;
                }
                this.rows.set(row.platform, sanitizeAccountForDisk(row));
            }
        } catch (err) {
            const code = (err as { code?: string } | null)?.code;
            if (code !== "ENOENT") {
                // 文件存在但读不出来（权限 / JSON 损坏）：按全新用户处理，但要留下线索
                this.logger?.warn?.(
                    "[platform-auth] accounts.json 读取失败，按全新账号状态处理",
                    err,
                );
            }
        }
    }

    /**
     * 把内存副本落盘（串行 + 原子替换）。
     */
    private async flush(): Promise<void> {
        // 快照在入队时取：排队期间的后续写入会自然覆盖这一次的结果
        const run = this.writeQueue.then(async () => {
            const payload: IAccountsFilePayload = {
                version: ACCOUNTS_FILE_VERSION,
                accounts: Array.from(this.rows.values()).map((row) => ({ ...row })),
            };
            const tempPath = `${this.filePath}.tmp`;
            try {
                await fs.promises.mkdir(path.dirname(this.filePath), { recursive: true });
                await fs.promises.writeFile(tempPath, JSON.stringify(payload, null, 2), {
                    mode: 0o600,
                });
                await fs.promises.rename(tempPath, this.filePath);
            } catch (err) {
                this.logger?.warn?.(
                    "[platform-auth] accounts.json 写入失败（内存态仍生效，重启后需重新登录）",
                    err,
                );
            }
        });
        this.writeQueue = run;
        await run;
    }
}


/** 构造参数 */
export interface IAccountStoreOptions {
    /** 持久化端口；不传则只在内存（重启丢失，可接受降级） */
    persistence?: IAccountPersistencePort;
    /** 需要对外暴露的平台顺序（默认 wy / tx；qishui 不出现在任何 UI） */
    platforms?: OnlinePlatform[];
    /** 日志 */
    logger?: { warn(...args: unknown[]): void };
}

/** 账号变更监听 */
export type AccountChangeListener = (accounts: IAccount.IPlatformAccount[]) => void;

/**
 * 账号状态存储。
 */
export class AccountStore {
    private readonly state = new Map<OnlinePlatform, IAccount.IPlatformAccount>();

    private readonly persistence?: IAccountPersistencePort;

    private readonly platforms: OnlinePlatform[];

    private readonly logger?: { warn(...args: unknown[]): void };

    private readonly listeners = new Set<AccountChangeListener>();

    constructor(options: IAccountStoreOptions = {}) {
        this.persistence = options.persistence;
        this.platforms = options.platforms ?? ["wy", "tx"];
        this.logger = options.logger;
    }

    /**
     * 订阅账号变更。
     * @param listener 监听器
     * @returns 取消订阅
     */
    onChange(listener: AccountChangeListener): () => void {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    }

    /**
     * 从持久化层恢复。**失败不抛错**（换机恢复备份时 `load` 可能整体失败）。
     */
    async hydrate(): Promise<void> {
        if (!this.persistence) {
            return;
        }
        try {
            const rows = await this.persistence.load();
            for (const row of rows) {
                if (!row || typeof row.platform !== "string") {
                    continue;
                }
                this.state.set(row.platform, { ...row });
            }
        } catch (err) {
            this.logger?.warn?.("[platform-auth] 账号状态恢复失败，按全新状态处理", err);
        }
    }

    /**
     * 取单个账号。**永不抛错**，未登录/未初始化时返回合成 guest。
     * @param platform 平台
     * @returns 账号（一定是完整对象）
     */
    getAccount(platform: OnlinePlatform): IAccount.IPlatformAccount {
        const existing = this.state.get(platform);
        if (existing) {
            return { ...existing };
        }
        return { platform, status: "guest" };
    }

    /**
     * 取全部账号（按 `platforms` 顺序，缺的补 guest）。
     * @returns 账号数组
     */
    listAccounts(): IAccount.IPlatformAccount[] {
        return this.platforms.map((platform) => this.getAccount(platform));
    }

    /**
     * 是否已登录（`loggedIn` 才算；`expired` 不算）。
     * @param platform 平台
     * @returns 是否已登录
     */
    isLoggedIn(platform: OnlinePlatform): boolean {
        return this.getAccount(platform).status === "loggedIn";
    }

    /**
     * 登录成功：置 `loggedIn` 并写入展示信息。
     * @param platform 平台
     * @param user 平台用户信息
     * @param now 登录时间（默认当前时间，注入便于测试）
     * @returns 更新后的账号
     */
    async markLoggedIn(
        platform: OnlinePlatform,
        user: IProviderUserInfo,
        now: number = Date.now(),
    ): Promise<IAccount.IPlatformAccount> {
        const account: IAccount.IPlatformAccount = {
            platform,
            status: "loggedIn",
            nickname: user.nickname,
            avatarUrl: user.avatarUrl,
            userId: user.userId,
            lastLoginAt: now,
            lastCheckedAt: now,
        };
        delete account.lastError;
        await this.commit(account);
        return { ...account };
    }

    /**
     * 登录态失效：**只动该平台**，`status="expired"` + `lastError`。
     *
     * 明确不做三件事（P0-18 验收 4）：
     * 1. 不碰另一个平台；
     * 2. **不清凭证**（用户可能只是网络切换导致误判，清了就要重扫码）；
     * 3. 不抛错、不触发全局错误。
     *
     * @param platform 平台
     * @param rawError 平台原始错误（会转成中文提示）
     * @param now 校验时间
     * @returns 更新后的账号
     */
    async markExpired(
        platform: OnlinePlatform,
        rawError?: string,
        now: number = Date.now(),
    ): Promise<IAccount.IPlatformAccount> {
        const current = this.getAccount(platform);
        const account: IAccount.IPlatformAccount = {
            ...current,
            platform,
            status: "expired",
            lastCheckedAt: now,
            lastError: rawError ? `登录态已失效（${rawError}）` : "登录态已失效，请重新扫码",
        };
        await this.commit(account);
        return { ...account };
    }

    /**
     * 强制降级为 guest 并清空展示信息。
     *
     * 使用场景：启动校验发现 `secretRef` 指向的密文不存在/解不开（换机恢复备份），
     * 或用户主动登出。**静默执行，不报错**。
     *
     * @param platform 平台
     * @param reason 记录用原因（不展示给用户）
     * @param now 时间
     * @returns 更新后的账号
     */
    async markGuest(platform: OnlinePlatform, reason?: string, now: number = Date.now()): Promise<IAccount.IPlatformAccount> {
        const account: IAccount.IPlatformAccount = {
            platform,
            status: "guest",
            lastCheckedAt: now,
        };
        if (reason) {
            this.logger?.warn?.(`[platform-auth] ${platform} 降级为 guest：${reason}`);
        }
        await this.commit(account);
        return { ...account };
    }

    /**
     * 写入并广播。
     *
     * 持久化失败**不抛错**：内存态仍生效，用户可以正常用本次会话；
     * 只是重启后要重新登录（等价于「不支持安全存储」的降级表现）。
     *
     * @param account 账号
     */
    private async commit(account: IAccount.IPlatformAccount): Promise<void> {
        this.state.set(account.platform, { ...account });
        if (this.persistence) {
            try {
                await this.persistence.save({ ...account });
            } catch (err) {
                this.logger?.warn?.("[platform-auth] 账号状态持久化失败（内存态仍生效）", err);
            }
        }
        this.emit();
    }

    /** 广播全量账号 */
    private emit(): void {
        const snapshot = this.listAccounts();
        for (const listener of this.listeners) {
            try {
                listener(snapshot);
            } catch (err) {
                this.logger?.warn?.("[platform-auth] 账号监听器抛错（已忽略）", err);
            }
        }
    }
}
