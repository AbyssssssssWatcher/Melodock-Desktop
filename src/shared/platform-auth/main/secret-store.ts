/**
 * @file src/shared/platform-auth/main/secret-store.ts
 * @description
 * 凭证加密存储（ARCHITECTURE §4.3；T23 约束 1）。
 *
 * ## 为什么是「文件」而不是「数据库」
 *
 * 备份导出的是 JSON（含 IndexedDB 全表）。若把 `safeStorage` 密文存进 IndexedDB：
 * - 密文会跟着备份文件走（备份白名单管不住它）；
 * - 换机恢复后 DPAPI 解不开（密文绑定「用户 + 机器」），于是出现
 *   「界面显示已登录、但每个请求都 401」的僵尸态，且用户无法自愈（除非手动登出）。
 *
 * 存独立文件 `userData/secrets/<secretRef>.bin` 后：备份白名单天然不含该目录，
 * 换机后 `secretRef` 指向的文件不存在 → 启动校验判定 `guest` → 干净降级。
 *
 * ## 两条平台差异（必须实现，Windows 用户用不到但代码要有）
 *
 * 1. `safeStorage` 只能在 `app.whenReady()` 之后调用（`isEncryptionAvailable()`
 *    在 ready 前会抛错或返回 false）；
 * 2. Linux 无 keyring 时 `getSelectedStorageBackend()` 返回 `basic_text`，
 *    **等同明文**。此时必须降级为「仅本会话有效 + UI 提示」，绝不落盘。
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

/** 加密后端名称（与 ARCHITECTURE §4.3 的取值一致） */
export type SecretBackendName = "dpapi" | "keychain" | "basic_text" | "none";

/**
 * 加解密后端。抽成接口的目的：单测可以在纯 Node 下跑，不需要 Electron 运行时。
 */
export interface ISecretCipher {
    /** 后端名 */
    readonly name: SecretBackendName;
    /** 是否允许落盘（`basic_text` / `none` 时为 false） */
    readonly persistable: boolean;
    /**
     * 加密。
     * @param plaintext 明文（通常是 JSON 字符串）
     * @returns 密文 Buffer
     */
    encrypt(plaintext: string): Buffer;
    /**
     * 解密。
     * @param cipherText 密文
     * @returns 明文；解密失败应抛错，由上层转为 `null`
     */
    decrypt(cipherText: Buffer): string;
}

/** SecretStore 对外接口 */
export interface ISecretStore {
    /** 当前后端名 */
    backend(): SecretBackendName;
    /** 加解密是否可用（不可用时 put/get 全部返回失败态，但**不抛错**） */
    isAvailable(): boolean;
    /** 是否允许持久化（false = 仅本会话内存有效） */
    isPersistable(): boolean;
    /** 密文目录绝对路径 */
    secretsDir(): string;
    /**
     * 写入凭证。
     * @param ref `secretRef`，形如 `wy@a1b2c3d4e5f6`
     * @param plaintext 明文 JSON
     */
    put(ref: string, plaintext: string): Promise<void>;
    /**
     * 读取凭证。**任何失败（文件缺失 / 解密失败 / 后端不可用）一律返回 null，不抛错**。
     * @param ref `secretRef`
     */
    get(ref: string): Promise<string | null>;
    /**
     * 删除凭证。文件不存在时静默成功。
     * @param ref `secretRef`
     */
    remove(ref: string): Promise<void>;
    /** 列出目录下所有 secretRef（不含扩展名） */
    listRefs(): Promise<string[]>;
    /**
     * 清理孤儿密文（不在 `knownRefs` 里的文件）。
     * @param knownRefs 仍然有效的 ref 集合
     * @returns 被删除的 ref 列表
     */
    purgeOrphans(knownRefs: string[]): Promise<string[]>;
}

/** 创建参数 */
export interface ISecretStoreOptions {
    /** 密文目录；默认取 Electron `app.getPath("userData")/secrets` */
    secretsDir?: string;
    /** 加解密后端；默认自动探测 `safeStorage` */
    cipher?: ISecretCipher;
    /** 日志（可选） */
    logger?: { warn(...args: unknown[]): void };
}

/** 密文文件扩展名 */
const SECRET_EXT = ".bin";

/**
 * 生成 `secretRef`：`${platform}@${12 位十六进制}`。
 *
 * 用随机后缀而不是固定 `${platform}`，是为了「换账号时不覆盖旧密文」——
 * 旧密文由 `purgeOrphans()` 统一清理，避免「新登录失败后旧凭证已被毁」。
 *
 * 刻意不用 `nanoid`：它是 ESM-only，在 CommonJS 主进程里需要动态 import，
 * 为一个 12 字符 ID 引入这个复杂度不划算。
 *
 * @param platform 平台标识
 * @returns secretRef
 */
export function createSecretRef(platform: string): string {
    return `${platform}@${crypto.randomBytes(6).toString("hex")}`;
}

/** 校验 ref 合法性，防止路径穿越（`../` 之类） */
export function isValidSecretRef(ref: string): boolean {
    return typeof ref === "string" && /^[a-z0-9]+@[a-f0-9]{12}$/i.test(ref);
}

/**
 * 尝试拿到 Electron 模块。
 * @returns electron 命名空间或 null（纯 Node 环境下为 null）
 */
function tryRequireElectron(): typeof import("electron") | null {
    try {
        // 懒加载 electron：静态 import 会让本模块在纯 Node（单测 / spike 脚本）下直接崩，
        // 而凭证存储只需要在主进程用到。这条 disable 是有意为之，请不要"顺手修掉"。
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        return require("electron");
    } catch {
        return null;
    }
}

/**
 * 基于 Electron `safeStorage` 的后端。
 *
 * ⚠️ 必须在 `app.whenReady()` 之后构造使用，否则 `isEncryptionAvailable()` 不可靠。
 */
export class ElectronSafeStorageCipher implements ISecretCipher {
    private readonly safeStorage: {
        isEncryptionAvailable(): boolean;
        encryptString(plaintext: string): Buffer;
        decryptString(buf: Buffer): string;
        getSelectedStorageBackend?(): string;
    } | null;

    private readonly backendName: SecretBackendName;

    /** 是否允许落盘（`basic_text` / `none` 为 false） */
    private readonly persistableFlag: boolean;

    constructor() {
        const electron = tryRequireElectron();
        this.safeStorage = (electron?.safeStorage as never) ?? null;

        if (!this.safeStorage) {
            this.backendName = "none";
            this.persistableFlag = false;
            return;
        }

        // Linux 无 keyring 时返回 "basic_text"（等同明文）→ 不允许落盘
        const selected = this.safeStorage.getSelectedStorageBackend?.() ?? "";
        const encryptionAvailable = this.safeStorage.isEncryptionAvailable();

        if (!encryptionAvailable || selected === "basic_text") {
            this.backendName = selected === "basic_text" ? "basic_text" : "none";
            this.persistableFlag = false;
            return;
        }

        this.backendName = process.platform === "darwin" ? "keychain" : "dpapi";
        this.persistableFlag = true;
    }

    get name(): SecretBackendName {
        return this.backendName;
    }

    get persistable(): boolean {
        return this.persistableFlag;
    }

    encrypt(plaintext: string): Buffer {
        if (!this.safeStorage) {
            throw new Error("safeStorage 不可用");
        }
        return this.safeStorage.encryptString(plaintext);
    }

    decrypt(cipherText: Buffer): string {
        if (!this.safeStorage) {
            throw new Error("safeStorage 不可用");
        }
        return this.safeStorage.decryptString(cipherText);
    }
}

/**
 * 仅内存后端：`safeStorage` 不可用时的降级方案。
 *
 * 行为：`put` 写进程内 Map，`get` 从 Map 读；**永不落盘**。
 * 后果是重启后需重新扫码 —— 这符合 ARCHITECTURE §4.3 的降级约定，
 * 也不违反任何 P0 验收。
 */
export class MemoryOnlyCipher implements ISecretCipher {
    private readonly store = new Map<string, string>();

    readonly name: SecretBackendName = "none";

    readonly persistable = false;

    /**
     * @param plaintext 明文
     * @returns 伪造的密文（把明文包成 Buffer，仅内存流转）
     */
    encrypt(plaintext: string): Buffer {
        const token = crypto.randomBytes(8).toString("hex");
        this.store.set(token, plaintext);
        return Buffer.from(token, "utf8");
    }

    /**
     * @param cipherText 由 `encrypt` 返回的 token
     * @returns 明文
     */
    decrypt(cipherText: Buffer): string {
        const token = cipherText.toString("utf8");
        const value = this.store.get(token);
        if (value === undefined) {
            throw new Error("内存凭证不存在（可能是重启后）");
        }
        return value;
    }
}

/**
 * 默认密文目录：`app.getPath("userData")/secrets`。
 * @returns 绝对路径；拿不到 Electron 时退回当前目录下的 `secrets`（仅供单测兜底）
 */
export function resolveDefaultSecretsDir(): string {
    const electron = tryRequireElectron();
    try {
        if (electron?.app) {
            return path.join(electron.app.getPath("userData"), "secrets");
        }
    } catch {
        // app 未 ready 时会抛错，落到下面的兜底
    }
    return path.join(process.cwd(), "secrets");
}

/**
 * 文件型 SecretStore 实现。
 */
class FileSecretStore implements ISecretStore {
    private readonly dir: string;

    private readonly cipher: ISecretCipher;

    private readonly logger?: { warn(...args: unknown[]): void };

    /**
     * 不可持久化后端（`basic_text` / `none`）的会话内存态。
     *
     * 为什么需要它：`MemoryOnlyCipher.encrypt()` 每次返回新的随机 token，
     * 无法用 `ref` 反查。所以这里按 `ref` 直接存明文，保证「本次会话内
     * 登录态可用、重启后失效」——这是 ARCHITECTURE §4.3 的降级约定。
     */
    private readonly sessionMemory = new Map<string, string>();

    constructor(options: ISecretStoreOptions) {
        this.cipher = options.cipher ?? new ElectronSafeStorageCipher();
        this.dir = options.secretsDir ?? resolveDefaultSecretsDir();
        this.logger = options.logger;
    }

    backend(): SecretBackendName {
        return this.cipher.name;
    }

    isAvailable(): boolean {
        // 「是否有真加密能力」。MemoryOnlyCipher 的 name 为 "none"，返回 false。
        return this.cipher.name !== "none";
    }

    isPersistable(): boolean {
        return this.cipher.persistable;
    }

    secretsDir(): string {
        return this.dir;
    }

    /**
     * 计算落盘路径，并校验 ref 防止路径穿越。
     * @param ref secretRef
     * @returns 绝对路径
     */
    private filePath(ref: string): string {
        if (!isValidSecretRef(ref)) {
            throw new Error(`非法 secretRef：${ref}`);
        }
        return path.join(this.dir, `${ref}${SECRET_EXT}`);
    }

    async put(ref: string, plaintext: string): Promise<void> {
        if (!this.cipher.persistable) {
            // 不可持久化后端：只进会话内存，绝不落盘（UI 需提示「重启后需重新登录」）
            this.sessionMemory.set(ref, plaintext);
            return;
        }
        const target = this.filePath(ref);
        const cipherText = this.cipher.encrypt(plaintext);
        await fs.promises.mkdir(this.dir, { recursive: true });
        await fs.promises.writeFile(target, cipherText, { mode: 0o600 });
    }

    async get(ref: string): Promise<string | null> {
        if (!isValidSecretRef(ref)) {
            this.logger?.warn?.("[platform-auth] 非法 secretRef，按未登录处理", ref);
            return null;
        }
        if (!this.cipher.persistable) {
            return this.sessionMemory.get(ref) ?? null;
        }
        try {
            const target = this.filePath(ref);
            const cipherText = await fs.promises.readFile(target);
            return this.cipher.decrypt(cipherText);
        } catch {
            // 文件缺失 / 解密失败（换机恢复备份）/ 权限问题 —— 一律 null，不抛错
            return null;
        }
    }

    async remove(ref: string): Promise<void> {
        this.sessionMemory.delete(ref);
        try {
            await fs.promises.unlink(this.filePath(ref));
        } catch {
            // 不存在即视为成功
        }
    }

    async listRefs(): Promise<string[]> {
        try {
            const names = await fs.promises.readdir(this.dir);
            return names
                .filter((name) => name.endsWith(SECRET_EXT))
                .map((name) => name.slice(0, -SECRET_EXT.length));
        } catch {
            return [];
        }
    }

    async purgeOrphans(knownRefs: string[]): Promise<string[]> {
        const known = new Set(knownRefs);
        const existing = await this.listRefs();
        const removed: string[] = [];
        for (const ref of existing) {
            if (known.has(ref)) {
                continue;
            }
            await this.remove(ref);
            removed.push(ref);
        }
        return removed;
    }
}

/**
 * 创建 SecretStore。
 * @param options 可选：目录 / 后端 / 日志
 * @returns SecretStore 实例
 */
export function createSecretStore(options: ISecretStoreOptions = {}): ISecretStore {
    return new FileSecretStore(options);
}
