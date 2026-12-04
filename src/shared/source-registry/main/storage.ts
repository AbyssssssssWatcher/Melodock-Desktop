/**
 * @file source-registry/main/storage.ts
 * @description
 * 脚本落盘与元数据读写（T06）。
 *
 * 存储结构（已定）：
 * ```
 * userData/wujie-sources/<scriptId>.js        脚本源码（文件系统）
 * config.json -> private.scriptMeta           脚本元数据（hash / order / origin）
 * config.json -> private.sourceMeta           源级偏好（enabled / order）
 * ```
 * **不用 Dexie 存源码**：几 MB 文本放 IndexedDB 不划算，且用户可能想手动查看/编辑文件。
 *
 * 本文件**不 import electron**（目录由调用方注入），因此可以在 Node 里直接单测。
 */

import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

/** 脚本目录名（相对 `userData`） */
export const SOURCE_DIR_NAME = "wujie-sources";

/** 脚本文件扩展名 */
export const SOURCE_FILE_EXT = ".js";

/** 磁盘上的一个脚本文件 */
export interface IScriptFileEntry {
    scriptId: string;
    filePath: string;
}

/**
 * 脚本文件存储。
 *
 * 所有方法都对**路径穿越**做了防护：`scriptId` 非法（含 `/` `\` `..`）时直接抛错，
 * 避免 `uninstallScript("../../config")` 这类输入删掉用户配置。
 */
export class SourceStorage {
    private readonly dir: string;
    private dirReady = false;

    /**
     * @param dir 脚本目录的绝对路径（生产传 `path.join(app.getPath("userData"), "wujie-sources")`）
     */
    constructor(dir: string) {
        if (!dir || typeof dir !== "string") {
            throw new Error("SourceStorage 需要一个有效的目录路径");
        }
        this.dir = path.resolve(dir);
    }

    /** 脚本目录绝对路径 */
    get directory(): string {
        return this.dir;
    }

    /**
     * 校验 scriptId 合法性（只允许字母数字、`-`、`_`、`.`，且不能以 `.` 开头）。
     *
     * @param scriptId 脚本 id
     */
    static assertValidScriptId(scriptId: string): void {
        if (!scriptId || typeof scriptId !== "string") {
            throw new Error("scriptId 不能为空");
        }
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(scriptId) || scriptId.includes("..")) {
            throw new Error(`scriptId 非法：${scriptId}`);
        }
    }

    /** 计算源码 sha256（判重依据） */
    static computeHash(code: string): string {
        return createHash("sha256").update(String(code ?? ""), "utf8").digest("hex");
    }

    /** 确保目录存在（幂等） */
    async ensureDir(): Promise<void> {
        if (this.dirReady) {
            return;
        }
        await fs.mkdir(this.dir, { recursive: true });
        this.dirReady = true;
    }

    /** 某个 scriptId 的脚本文件路径 */
    getScriptPath(scriptId: string): string {
        SourceStorage.assertValidScriptId(scriptId);
        return path.join(this.dir, `${scriptId}${SOURCE_FILE_EXT}`);
    }

    /**
     * 扫描目录里的全部脚本文件（不读内容，供 `setup()` 批量加载）。
     *
     * @returns 脚本文件列表（目录不存在时返回空数组，不抛错）
     */
    async listScriptFiles(): Promise<IScriptFileEntry[]> {
        try {
            const entries = await fs.readdir(this.dir, { withFileTypes: true });
            return entries
                .filter((entry) => entry.isFile() && entry.name.endsWith(SOURCE_FILE_EXT))
                .map((entry) => ({
                    scriptId: entry.name.slice(0, -SOURCE_FILE_EXT.length),
                    filePath: path.join(this.dir, entry.name),
                }))
                .filter((entry) => {
                    try {
                        SourceStorage.assertValidScriptId(entry.scriptId);
                        return true;
                    } catch {
                        return false;
                    }
                });
        } catch {
            return [];
        }
    }

    /**
     * 读取脚本源码。
     *
     * @param scriptId 脚本 id
     * @returns 源码；文件不存在时返回 null（不抛错）
     */
    async readScript(scriptId: string): Promise<string | null> {
        try {
            return await fs.readFile(this.getScriptPath(scriptId), "utf8");
        } catch {
            return null;
        }
    }

    /**
     * 写入脚本源码（覆盖写）。
     *
     * @param scriptId 脚本 id
     * @param code 源码
     * @returns 写入后的文件绝对路径
     */
    async writeScript(scriptId: string, code: string): Promise<string> {
        await this.ensureDir();
        const filePath = this.getScriptPath(scriptId);
        // 先写临时文件再改名：避免写一半崩溃留下半个脚本（下次启动会当成语法错误）
        const tmpPath = `${filePath}.tmp`;
        await fs.writeFile(tmpPath, code, "utf8");
        await fs.rename(tmpPath, filePath);
        return filePath;
    }

    /**
     * 删除脚本文件。
     *
     * @param scriptId 脚本 id
     * @returns 是否真的删除了
     */
    async removeScript(scriptId: string): Promise<boolean> {
        try {
            await fs.unlink(this.getScriptPath(scriptId));
            return true;
        } catch {
            return false;
        }
    }

    /**
     * 按源码 hash 反查已有 scriptId（判重兜底：`scriptMeta` 丢失时仍能判重）。
     *
     * 逐个读文件算 hash；脚本数量级在十位以内，成本可忽略。
     *
     * @param hash 源码 sha256
     * @returns 命中的 scriptId；无命中返回 null
     */
    async findByHashValue(hash: string): Promise<string | null> {
        if (!hash) {
            return null;
        }
        const files = await this.listScriptFiles();
        for (const file of files) {
            const content = await this.readScript(file.scriptId);
            if (content !== null && SourceStorage.computeHash(content) === hash) {
                return file.scriptId;
            }
        }
        return null;
    }
}
