/**
 * @file src/shared/platform-auth/main/handle-store.ts
 * @description
 * **凭证句柄**的持久化（`userData/credential-handles.json`）。
 *
 * ## 这个文件为什么必须存在（真机踩过的 bug）
 *
 * 句柄（`secretRef` → `userData/secrets/<ref>.bin` 的指针）原本只活在
 * `CredentialService.handles` 这个内存 Map 里。于是重启后：
 *
 * ```
 * accounts.json: wy = loggedIn          ← 落了盘
 * handles:       {}                     ← 内存，重启即空
 * secrets/wy@xxx.bin                    ← 密文好好的
 * ```
 *
 * `validateOnStartup()` 走「有登录态但没有句柄」分支 → 降级 guest →
 * `purgeOrphans()` 认为 `secrets/*.bin` 全是孤儿 → **把好密文删掉**。
 * 结果是「登录一次、重启必掉线，且越重启越救不回来」。
 *
 * ## 与 `secret-store` 的分工（别把两件事混起来）
 *
 * | 文件 | 内容 | 是否敏感 |
 * | --- | --- | --- |
 * | `credential-handles.json` | `platform` / `secretRef` / `updatedAt` / `expiresAt` | 否（只有指针，没有密钥） |
 * | `secrets/<ref>.bin` | `safeStorage` 加密后的 `{cookie: ...}` | **是** |
 * | `accounts.json` | 昵称 / 头像 / 登录态 | 否 |
 *
 * 句柄**可以**进备份（换机恢复后密文解不开 → 启动校验降级 guest，路径干净）；
 * 密文**绝不**进备份。所以两者必须分成两个文件，不能合并。
 *
 * ## 为什么 `loadState()` 是这个接口的一部分
 *
 * 「句柄集合为空」有两种完全不同的原因：
 * 1. 真的没有任何凭证（首次登录前）→ 此时 `secrets/` 里的文件确实是孤儿，可以删；
 * 2. **句柄文件读失败 / 丢了** → 此时文件里的东西一个都不能删（删了就是数据丢失）。
 *
 * 光看「集合为空」区分不出这两者，所以这里把「最近一次 load 的结果」显式暴露出来，
 * 由 `CredentialService.purgeOrphans()` 决定**允不允许删**。宁可留几个孤儿文件，
 * 也绝不能删掉用户仍然有效的密文。
 */

import fs from "node:fs";
import path from "node:path";

import { isValidSecretRef } from "./secret-store";

/** 最近一次 `load()` 的结果 */
export type HandleLoadState =
    /** 文件存在且解析成功（**即使内容是空数组**）→ 可以据此判断孤儿 */
    | "ok"
    /** 文件不存在（首次启动 / 被外部删除）→ **不许**据此清理孤儿 */
    | "missing"
    /** 文件存在但读/解析失败（权限、损坏、半截写入）→ **不许**据此清理孤儿 */
    | "failed";

/**
 * 句柄持久化端口。
 *
 * 抽成端口的原因与 `account-store` 一致：单测可以在临时目录里跑真 IO，
 * 也可以塞一个纯内存实现，不需要 Electron。
 */
export interface IHandlePersistencePort {
    /**
     * 读出全部句柄。**不抛错**（失败时返回空数组并把原因记进 `loadState()`）。
     * @returns 句柄数组
     */
    load(): Promise<IAccount.IPlatformCredential[]>;
    /**
     * 写入/覆盖一个句柄。失败应抛错（由调用方 warn 后继续，不阻断登录）。
     * @param handle 句柄
     */
    save(handle: IAccount.IPlatformCredential): Promise<void>;
    /**
     * 删除某平台的句柄。不存在时静默成功。
     * @param platform 平台
     */
    remove(platform: OnlinePlatform): Promise<void>;
    /**
     * 最近一次 `load()` 的结果 —— `purgeOrphans` 的准入门槛。
     * @returns 载入状态
     */
    loadState(): HandleLoadState;
}

/** 句柄文件版本号（将来加字段时做迁移） */
const HANDLES_FILE_VERSION = 1;

/** 允许落盘的句柄字段白名单（多一个字段就多一次泄漏面） */
const PERSISTED_HANDLE_FIELDS = ["platform", "secretRef", "updatedAt", "expiresAt"] as const;

/** 落盘文件结构 */
interface IHandlesFilePayload {
    version: number;
    handles: IAccount.IPlatformCredential[];
}

/**
 * 把句柄收敛成「可安全落盘」的形状。
 *
 * 即使调用方误传了带 `cookie` 的对象，这里也会丢掉 —— 句柄文件里出现任何明文都是 P0 事故。
 *
 * @param handle 原始句柄
 * @returns 只含白名单字段的副本
 */
export function sanitizeHandleForDisk(
    handle: IAccount.IPlatformCredential,
): IAccount.IPlatformCredential {
    const source = handle as unknown as Record<string, unknown>;
    const clean: Record<string, unknown> = {};
    for (const field of PERSISTED_HANDLE_FIELDS) {
        if (source[field] !== undefined) {
            clean[field] = source[field];
        }
    }
    clean.platform = handle.platform;
    clean.secretRef = handle.secretRef;
    return clean as unknown as IAccount.IPlatformCredential;
}

/**
 * 校验一条句柄是否可用（读文件时用来丢掉脏数据）。
 *
 * `secretRef` 必须过 `isValidSecretRef()`：它会被拼进文件路径，
 * 不校验就等于把「路径穿越」写进了恢复路径。
 *
 * @param value 任意值
 * @returns 是否合法
 */
export function isValidHandle(value: unknown): value is IAccount.IPlatformCredential {
    if (!value || typeof value !== "object") {
        return false;
    }
    const handle = value as Partial<IAccount.IPlatformCredential>;
    return (
        typeof handle.platform === "string" &&
        handle.platform.length > 0 &&
        typeof handle.secretRef === "string" &&
        isValidSecretRef(handle.secretRef) &&
        typeof handle.updatedAt === "number" &&
        Number.isFinite(handle.updatedAt)
    );
}

/** 内存实现（单测 / 不落盘场景） */
export class MemoryHandlePersistence implements IHandlePersistencePort {
    private readonly rows = new Map<OnlinePlatform, IAccount.IPlatformCredential>();

    private state: HandleLoadState = "ok";

    async load(): Promise<IAccount.IPlatformCredential[]> {
        this.state = "ok";
        return Array.from(this.rows.values()).map((row) => ({ ...row }));
    }

    async save(handle: IAccount.IPlatformCredential): Promise<void> {
        this.rows.set(handle.platform, sanitizeHandleForDisk(handle));
    }

    async remove(platform: OnlinePlatform): Promise<void> {
        this.rows.delete(platform);
    }

    loadState(): HandleLoadState {
        return this.state;
    }
}

/** 构造参数 */
export interface IFileHandlePersistenceOptions {
    /** 文件绝对路径；默认 `app.getPath("userData")/credential-handles.json` */
    filePath?: string;
    /** 日志 */
    logger?: { warn(...args: unknown[]): void };
}

/**
 * 尝试拿到 Electron 模块。
 * @returns electron 命名空间或 null（纯 Node 环境下为 null）
 */
function tryRequireElectronForHandles(): typeof import("electron") | null {
    try {
        // 懒加载：单测 / 验收脚本在纯 Node 下跑，静态 import electron 会直接崩
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        return require("electron");
    } catch {
        return null;
    }
}

/**
 * 默认句柄文件路径：`app.getPath("userData")/credential-handles.json`。
 * @returns 绝对路径
 */
export function resolveDefaultHandlesFile(): string {
    const electron = tryRequireElectronForHandles();
    try {
        if (electron?.app) {
            return path.join(electron.app.getPath("userData"), "credential-handles.json");
        }
    } catch {
        // app 未 ready 时会抛错，落到下面的兜底
    }
    return path.join(process.cwd(), "credential-handles.json");
}

/**
 * 文件型句柄持久化。
 *
 * 三条实现约束（与 `FileAccountPersistence` 同源）：
 * 1. **写串行化**：登录 / 登出 / 校验降级都会触发写，并发写会把 JSON 交错；
 * 2. **原子替换**：先写 `.tmp` 再 `rename`，中途崩不会留下半截 JSON；
 * 3. **永不抛错**：`load` 失败回空数组（并把 `loadState` 记为 failed/missing），
 *    `save`/`remove` 失败只告警 —— 最坏结果是「重启后要重新登录」，
 *    绝不能阻断启动，更不能因为读失败就去删用户的密文。
 */
export class FileHandlePersistence implements IHandlePersistencePort {
    private readonly filePath: string;

    private readonly logger?: { warn(...args: unknown[]): void };

    /** 内存权威副本（首次访问时从文件惰性加载） */
    private rows = new Map<OnlinePlatform, IAccount.IPlatformCredential>();

    private loaded = false;

    private state: HandleLoadState = "missing";

    /** 写队列（串行化） */
    private writeQueue: Promise<void> = Promise.resolve();

    /**
     * @param options 文件路径与日志
     */
    constructor(options: IFileHandlePersistenceOptions = {}) {
        this.filePath = options.filePath ?? resolveDefaultHandlesFile();
        this.logger = options.logger;
    }

    /** 当前使用的文件绝对路径（诊断/测试用） */
    file(): string {
        return this.filePath;
    }

    /**
     * 读出全部句柄。**任何失败都回空数组**。
     * @returns 合法句柄数组
     */
    async load(): Promise<IAccount.IPlatformCredential[]> {
        if (!this.loaded) {
            await this.readFromDisk();
        }
        return Array.from(this.rows.values()).map((row) => ({ ...row }));
    }

    /**
     * 写入/覆盖一个句柄并立刻落盘。
     * @param handle 句柄
     */
    async save(handle: IAccount.IPlatformCredential): Promise<void> {
        // 先归一化再校验：`updatedAt` 缺失时补当前时间，然后**用归一化后的对象落盘**。
        // （若校验补丁对象、却落盘原对象，会写出一个「缺 updatedAt」的坏行，
        //   下次 load 时被 isValidHandle 丢掉 → 句柄静默丢失。）
        const normalized: IAccount.IPlatformCredential = {
            ...handle,
            updatedAt: typeof handle.updatedAt === "number" ? handle.updatedAt : Date.now(),
        };
        if (!isValidHandle(normalized)) {
            this.logger?.warn?.("[platform-auth] 句柄格式非法，拒绝落盘", handle?.platform);
            throw new Error("句柄格式非法（secretRef / updatedAt 不合法）");
        }
        if (!this.loaded) {
            await this.readFromDisk();
        }
        this.rows.set(normalized.platform, sanitizeHandleForDisk(normalized));
        await this.flush();
    }

    /**
     * 删除某平台的句柄并立刻落盘。
     * @param platform 平台
     */
    async remove(platform: OnlinePlatform): Promise<void> {
        if (!this.loaded) {
            await this.readFromDisk();
        }
        if (!this.rows.delete(platform)) {
            return; // 本来就没有，不必重写文件
        }
        await this.flush();
    }

    /**
     * @returns 最近一次 load 的结果
     */
    loadState(): HandleLoadState {
        return this.state;
    }

    /**
     * 从磁盘读入内存副本。
     */
    private async readFromDisk(): Promise<void> {
        this.loaded = true;
        try {
            const text = await fs.promises.readFile(this.filePath, "utf8");
            const parsed = JSON.parse(text) as IHandlesFilePayload | IAccount.IPlatformCredential[];
            const list = Array.isArray(parsed) ? parsed : parsed?.handles;
            if (!Array.isArray(list)) {
                this.state = "failed";
                this.logger?.warn?.(
                    "[platform-auth] credential-handles.json 结构不认识，本次启动**跳过**孤儿密文清理",
                );
                return;
            }
            for (const row of list) {
                if (!isValidHandle(row)) {
                    continue;
                }
                this.rows.set(row.platform, sanitizeHandleForDisk(row));
            }
            this.state = "ok";
        } catch (err) {
            const code = (err as { code?: string } | null)?.code;
            if (code === "ENOENT") {
                // 首次启动（或旧版本升级上来）：没有句柄文件，这是正常态
                this.state = "missing";
                return;
            }
            this.state = "failed";
            this.logger?.warn?.(
                "[platform-auth] credential-handles.json 读取失败，本次启动**跳过**孤儿密文清理（保护用户凭证）",
                err,
            );
        }
    }

    /**
     * 把内存副本落盘（串行 + 原子替换）。
     */
    private async flush(): Promise<void> {
        const run = this.writeQueue.then(async () => {
            const payload: IHandlesFilePayload = {
                version: HANDLES_FILE_VERSION,
                handles: Array.from(this.rows.values()).map((row) => ({ ...row })),
            };
            const tempPath = `${this.filePath}.tmp`;
            try {
                await fs.promises.mkdir(path.dirname(this.filePath), { recursive: true });
                await fs.promises.writeFile(tempPath, JSON.stringify(payload, null, 2), {
                    mode: 0o600,
                });
                await fs.promises.rename(tempPath, this.filePath);
                // 写成功即视为「文件内容可信」，后续 purge 允许按它判断孤儿
                if (this.state === "missing") {
                    this.state = "ok";
                }
            } catch (err) {
                this.logger?.warn?.(
                    "[platform-auth] credential-handles.json 写入失败（本次会话登录态仍有效，重启后需重新登录）",
                    err,
                );
            }
        });
        this.writeQueue = run;
        await run;
    }
}
