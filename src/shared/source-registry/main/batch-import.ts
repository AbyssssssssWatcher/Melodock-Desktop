/**
 * @file source-registry/main/batch-import.ts
 * @description
 * 音源脚本的**批量导入**与**zip 压缩包导入**支持。
 *
 * 背景：原先「从文件导入」只能一次选一个 `.js` 文件。这里补两条能力：
 * 1. 一次多选多个 `.js` / `.json` 音源文件 —— 逐个入库、单个失败不中断，最后汇总；
 * 2. 直接选 `.zip` 压缩包 —— 只解出其中的 `.js` / `.json` 音源文件再批量导入。
 *
 * 安全约束（zip slip）：
 * - 解压时**逐条校验** entry 路径：拒绝绝对路径、盘符、`..` 段、NUL；
 * - 只接受 `.js` / `.json` 扩展名，其它条目一律跳过；
 * - **绝不把压缩包内容写到磁盘的任意路径** —— 只读进内存，后续落盘完全复用
 *   `ScriptInstaller.installCode()` 的「写进固定 `wujie-sources/<scriptId>.js`」逻辑，
 *   因此即使有漏网的路径也不会覆盖任何用户文件；
 * - 不执行任何内容（只当纯文本读取），并有单条 / 总量大小上限防 zip 炸弹。
 *
 * 本文件会动态 import `unzipper`（仓库既有依赖，安装器 / 可视化包已在用），
 * 不引入任何新依赖。非 zip 场景不会加载它。
 */

import { createReadStream } from "node:fs";
import fsp from "node:fs/promises";
import path, { sep } from "node:path";
import type { Entry } from "unzipper";
import type { IInstallResult } from "./installer";

/** 单个音源文件解压后允许的最大字节数（16 MB，足够容纳超长脚本） */
export const MAX_SOURCE_ENTRY_BYTES = 16 * 1024 * 1024;

/** 一次 zip 导入允许解出的音源文件总字节数（128 MB，防 zip 炸弹） */
export const MAX_SOURCE_TOTAL_BYTES = 128 * 1024 * 1024;

/** 可导入的音源文件扩展名（小写） */
export const SOURCE_FILE_EXTENSIONS: readonly string[] = [".js", ".json"];

/** 一次文件夹导入最多收集的脚本数（防止误选到超大目录把进程卡死） */
export const MAX_FOLDER_FILES = 2000;

/** 文件夹递归的最大深度（从所选目录算第 0 层） */
export const MAX_FOLDER_DEPTH = 8;

/** 文件夹扫描统计 */
export interface IFolderScanSummary {
    /** 所选根目录绝对路径 */
    root: string;
    /** 命中并准备导入的脚本绝对路径（有序） */
    files: string[];
    /** 实际访问过的文件总数（含被跳过的非音源） */
    scanned: number;
    /** 因扩展名不是 .js/.json 被跳过的文件数 */
    skippedNonSource: number;
    /** 是否因为超过 {@link MAX_FOLDER_FILES} 截断 */
    truncated: boolean;
    /** 是否因为超过 {@link MAX_FOLDER_DEPTH} 停止递归 */
    depthLimited: boolean;
    /** 读不了的子目录（最多保留前若干条） */
    unreadableDirs: string[];
}

/**
 * 一个待导入的音源候选文件（已读成文本，等待入库）。
 */
export interface ISourceScriptCandidate {
    /** 展示名（压缩包内是 entry 文件名，多选时是磁盘文件名） */
    name: string;
    /** 脚本源码文本 */
    content: string;
    /** 来源：普通文件 / 压缩包内 */
    source: "file" | "zip";
}

/** 压缩包解压阶段的统计（供 UI 说明「跳过了什么」） */
export interface IExtractSummary {
    /** 因路径不安全（zip slip）被拒的 entry（最多保留前若干条原始路径） */
    rejectedUnsafe: string[];
    /** 因扩展名不在白名单（非 .js/.json）被跳过的 entry 数 */
    skippedByExtension: number;
    /** 因超出体积上限被拒的 entry */
    rejectedOversize: string[];
    /** 目录 entry 数（不计入导入） */
    directories: number;
}

/** zip 解压结果 */
export interface IExtractSourceZipResult extends IExtractSummary {
    /** 通过校验、可直接导入的音源文件 */
    files: ISourceScriptCandidate[];
}

/** 单个文件的导入结果 */
export interface IBatchImportItem {
    /** 展示名 */
    name: string;
    /** 是否成功入库（`state !== "error"` 且未抛异常） */
    ok: boolean;
    /** 是否命中去重（已在库中） */
    duplicated: boolean;
    /** 注册后的状态 */
    state: "ok" | "error" | "disabled";
    /** 失败原因（`ok=false` 时有值） */
    errorMessage?: string;
    /** W6：本次因同名被替换掉的旧版数量（>0 时标记） */
    replaced?: number;
    /** W6：同名旧版版本更高/相同，本次跳过安装 */
    keptNewer?: boolean;
}

/** 批量导入汇总 */
export interface IBatchImportSummary {
    /** 参与导入的音源文件总数（不含被跳过的非音源文件） */
    total: number;
    /** 新入库成功的数量 */
    succeeded: number;
    /** 命中去重（已存在）的数量 */
    duplicated: number;
    /** 失败数量（抛异常或 `state="error"`） */
    failed: number;
    /** W6：被同名新版替换掉的旧版总数（可能大于「成功数」，因为一条可替换多个同名旧版） */
    replaced: number;
    /** W6：因同名旧版更高/相同而跳过的数量 */
    keptNewer: number;
    /** 逐条明细 */
    items: IBatchImportItem[];
    /** zip 导入时附带的解压统计（普通多选导入时为 undefined） */
    extract?: IExtractSummary;
    /** 文件夹导入时附带的扫描统计（其它入口为 undefined） */
    folder?: Omit<IFolderScanSummary, "files">;
}

/**
 * 解压 entry 路径是否安全（zip slip 防护）。
 *
 * 拒绝：空路径、绝对路径（`/x`、`C:\x`）、含 `..` 段、含 NUL。
 *
 * @param entryPath zip 内的原始路径
 * @returns 安全返回 true
 */
export function isSafeEntryPath(entryPath: string): boolean {
    if (typeof entryPath !== "string" || entryPath.length === 0) {
        return false;
    }
    const unified = entryPath.replace(/\\/g, "/");
    if (unified.includes("\0")) {
        return false;
    }
    if (unified.startsWith("/")) {
        return false;
    }
    if (/^[A-Za-z]:/.test(unified)) {
        return false;
    }
    const segments = unified.split("/").filter((segment) => segment.length > 0 && segment !== ".");
    if (segments.length === 0) {
        return false;
    }
    return segments.every((segment) => segment !== "..");
}

/**
 * 把 entry 路径拆成安全分段（调用前必须先过 {@link isSafeEntryPath}）。
 *
 * @param entryPath zip 内的原始路径
 * @returns 分段数组
 */
export function entrySegments(entryPath: string): string[] {
    return entryPath
        .replace(/\\/g, "/")
        .split("/")
        .filter((segment) => segment.length > 0 && segment !== ".");
}

/**
 * 解析后的路径是否仍在 `root` 内（与可视化包解压的目录穿越保护等价）。
 *
 * @param root 根目录
 * @param resolved 解析后的绝对路径
 * @returns 在内部返回 true
 */
export function isInsideRoot(root: string, resolved: string): boolean {
    if (resolved === root) {
        return true;
    }
    const prefix = root.endsWith(sep) ? root : root + sep;
    return resolved.startsWith(prefix);
}

/** 取路径的最后一段（文件名） */
function baseNameOf(filePath: string): string {
    const unified = String(filePath ?? "").replace(/\\/g, "/");
    return unified.split("/").pop() || "script.js";
}

/**
 * 文件名是否是可导入的音源脚本（`.js` / `.json`）。
 *
 * @param name 文件名或路径
 * @returns 是返回 true
 */
export function isSourceScriptFileName(name: string): boolean {
    const lower = String(name ?? "").toLowerCase();
    if (lower.endsWith("/")) {
        return false;
    }
    return SOURCE_FILE_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

/**
 * 把逐条结果汇总成成功 / 重复 / 失败的数量（W6 追加替换 / 保留旧版计数）。
 *
 * 计数优先级（对齐 W6 §2.5）：`keptNewer` → `duplicated` → `succeeded`。
 * 「保留旧版」既不算成功导入，也不算重复导入 —— 它是「本次未安装」的独立结果。
 * `replaced` 是附加信息（一条导入可能替换多个同名旧版），对应的条目仍计入 `succeeded`。
 *
 * @param items 逐条结果
 * @returns 汇总
 */
export function summarizeBatch(items: IBatchImportItem[]): IBatchImportSummary {
    let succeeded = 0;
    let duplicated = 0;
    let failed = 0;
    let replaced = 0;
    let keptNewer = 0;
    for (const item of items) {
        if (!item.ok) {
            failed += 1;
        } else if (item.keptNewer) {
            keptNewer += 1;
        } else if (item.duplicated) {
            duplicated += 1;
        } else {
            succeeded += 1;
        }
        replaced += item.replaced ?? 0;
    }
    return { total: items.length, succeeded, duplicated, failed, replaced, keptNewer, items };
}

/**
 * 递归扫描一个文件夹，收集其中的音源脚本（只 `.js` / `.json`）。
 *
 * 安全 / 健壮性约束（与 zip 导入同一套思路）：
 * - **不跟随符号链接**：避免目录环导致无限递归；
 * - 深度上限 {@link MAX_FOLDER_DEPTH}、文件数上限 {@link MAX_FOLDER_FILES}；
 * - 单个子目录读失败（权限 / 文件被删）只记录并继续，**不中断**整体扫描；
 * - 结果按相对路径字典序排序，保证同样的目录每次导入顺序一致。
 *
 * 只返回路径不读内容：真正的读取 / 入库在 {@link ScriptInstaller.installFromLocalFiles}
 * 里逐个进行，单个脚本失败不会影响后续文件。
 *
 * @param root 所选目录绝对路径
 * @param options 上限覆盖（测试用）
 * @returns 扫描结果与统计
 * @throws 根目录本身不可读
 */
export async function collectSourceScriptsFromFolder(
    root: string,
    options: { maxFiles?: number; maxDepth?: number } = {},
): Promise<IFolderScanSummary> {
    const maxFiles = options.maxFiles ?? MAX_FOLDER_FILES;
    const maxDepth = options.maxDepth ?? MAX_FOLDER_DEPTH;
    const summary: IFolderScanSummary = {
        root,
        files: [],
        scanned: 0,
        skippedNonSource: 0,
        truncated: false,
        depthLimited: false,
        unreadableDirs: [],
    };
    // 先确认根目录可读：用户选错盘符 / 没权限时要明确报错，而不是返回 0 个文件
    const rootStat = await fsp.stat(root);
    if (!rootStat.isDirectory()) {
        throw new Error("所选路径不是文件夹");
    }

    /** (目录, 相对路径, 深度) */
    const queue: Array<{ dir: string; rel: string; depth: number }> = [
        { dir: root, rel: "", depth: 0 },
    ];

    while (queue.length > 0) {
        if (summary.files.length >= maxFiles) {
            summary.truncated = true;
            break;
        }
        const current = queue.shift()!;
        let entries: Array<import("node:fs").Dirent>;
        try {
            entries = await fsp.readdir(current.dir, { withFileTypes: true });
        } catch {
            if (current.depth === 0) {
                throw new Error("所选文件夹无法读取");
            }
            if (summary.unreadableDirs.length < 20) {
                summary.unreadableDirs.push(current.rel || current.dir);
            }
            continue;
        }
        // 排序保证跨平台 / 多次扫描结果一致
        entries.sort((left, right) => left.name.localeCompare(right.name));

        for (const entry of entries) {
            if (entry.isSymbolicLink()) {
                // 符号链接可能是目录环，也可能是任意外部位置，一律跳过
                continue;
            }
            const rel = current.rel ? `${current.rel}/${entry.name}` : entry.name;
            if (entry.isDirectory()) {
                if (current.depth + 1 > maxDepth) {
                    summary.depthLimited = true;
                    continue;
                }
                queue.push({
                    dir: path.join(current.dir, entry.name),
                    rel,
                    depth: current.depth + 1,
                });
                continue;
            }
            if (!entry.isFile()) {
                continue;
            }
            summary.scanned += 1;
            if (!isSourceScriptFileName(entry.name)) {
                summary.skippedNonSource += 1;
                continue;
            }
            if (summary.files.length >= maxFiles) {
                summary.truncated = true;
                break;
            }
            summary.files.push(path.join(current.dir, entry.name));
        }
    }

    return summary;
}

/**
 * 读取 zip 压缩包，解出其中的音源脚本（只读进内存，不落盘）。
 *
 * 逐条校验：不安全路径拒绝、非 `.js`/`.json` 跳过、超体积拒绝；单个条目的问题
 * **不中断**整体解压。
 *
 * @param zipPath zip 文件绝对路径
 * @param options 体积上限覆盖（测试用）
 * @returns 解出的音源文件 + 各类跳过 / 拒绝统计
 * @throws 压缩包无法读取 / 解析失败
 */
export async function readSourceScriptsFromZip(
    zipPath: string,
    options: { maxEntryBytes?: number; maxTotalBytes?: number } = {},
): Promise<IExtractSourceZipResult> {
    const maxEntryBytes = options.maxEntryBytes ?? MAX_SOURCE_ENTRY_BYTES;
    const maxTotalBytes = options.maxTotalBytes ?? MAX_SOURCE_TOTAL_BYTES;

    // 动态 import：只有真正解 zip 时才加载 unzipper（仓库既有依赖）
    // 用显式 any 承接 unzipper 的解析流对象（其类型定义在跨版本上有差异，没必要此处死磕）
    const unzipperModule = (await import("unzipper")) as any;
    const unzipper = unzipperModule.default ?? unzipperModule;
    const parse: any = unzipper.Parse();
    const readStream = createReadStream(zipPath);

    const result: IExtractSourceZipResult = {
        files: [],
        rejectedUnsafe: [],
        skippedByExtension: 0,
        rejectedOversize: [],
        directories: 0,
    };
    let totalBytes = 0;

    await new Promise<void>((resolve, reject) => {
        let settled = false;
        const fail = (error: unknown): void => {
            if (settled) {
                return;
            }
            settled = true;
            readStream.destroy();
            parse.destroy();
            reject(error instanceof Error ? error : new Error("extract_failed"));
        };

        readStream.on("error", fail);
        parse.on("error", fail);
        // unzipper 解析结束后触发 close：此时所有 entry 已同步读完（我们按内存同步收集）
        parse.on("close", () => {
            if (!settled) {
                settled = true;
                resolve();
            }
        });

        parse.on("entry", (entry: Entry) => {
            if (settled) {
                entry.autodrain();
                return;
            }
            const entryPath = String(entry.path ?? "");

            // 目录：只计数
            if (entry.type === "Directory" || entryPath.endsWith("/")) {
                result.directories += 1;
                entry.autodrain();
                return;
            }

            // zip slip：路径不安全直接拒绝（不读内容）
            if (!isSafeEntryPath(entryPath)) {
                result.rejectedUnsafe.push(entryPath.slice(0, 200));
                entry.autodrain();
                return;
            }

            // 只解 .js / .json
            if (!isSourceScriptFileName(entryPath)) {
                result.skippedByExtension += 1;
                entry.autodrain();
                return;
            }

            // 中央目录里声明的原始大小就超限 → 提前止损
            const declaredSize = Number(
                (entry.vars as unknown as { uncompressedSize?: number })?.uncompressedSize ?? 0,
            );
            if (Number.isFinite(declaredSize) && declaredSize > maxEntryBytes) {
                result.rejectedOversize.push(entryPath.slice(0, 200));
                entry.autodrain();
                return;
            }

            // 读进内存（同步累加），超过单条 / 总量上限则丢弃
            const chunks: Buffer[] = [];
            let entryBytes = 0;
            let aborted = false;
            entry.on("data", (chunk: Buffer) => {
                if (aborted) {
                    return;
                }
                entryBytes += chunk.length;
                if (entryBytes > maxEntryBytes || totalBytes + entryBytes > maxTotalBytes) {
                    aborted = true;
                    result.rejectedOversize.push(entryPath.slice(0, 200));
                    return;
                }
                chunks.push(chunk);
            });
            entry.on("error", () => {
                aborted = true;
            });
            entry.on("end", () => {
                if (aborted) {
                    return;
                }
                totalBytes += entryBytes;
                result.files.push({
                    name: baseNameOf(entryPath),
                    content: Buffer.concat(chunks).toString("utf8"),
                    source: "zip",
                });
            });
        });

        readStream.pipe(parse);
    });

    return result;
}

/**
 * 逐个导入候选音源文件；**单个失败不中断**，最后汇总。
 *
 * @param files 候选音源文件
 * @param install 单个文件的入库函数（生产传 `installCode`）
 * @returns 汇总结果
 */
export async function runBatchImport(
    files: ISourceScriptCandidate[],
    install: (file: ISourceScriptCandidate) => Promise<IInstallResult>,
): Promise<IBatchImportSummary> {
    const items: IBatchImportItem[] = [];
    for (const file of files) {
        try {
            const result = await install(file);
            items.push({
                name: file.name,
                ok: result.state !== "error",
                duplicated: result.duplicated,
                state: result.state,
                errorMessage: result.errorMessage,
                ...(result.keptNewer ? { keptNewer: true } : {}),
                ...(result.replaced && result.replaced.length > 0
                    ? { replaced: result.replaced.length }
                    : {}),
            });
        } catch (error) {
            items.push({
                name: file.name,
                ok: false,
                duplicated: false,
                state: "error",
                errorMessage: error instanceof Error ? error.message : String(error),
            });
        }
    }
    return summarizeBatch(items);
}
