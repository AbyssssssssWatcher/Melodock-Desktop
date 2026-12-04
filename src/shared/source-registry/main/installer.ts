/**
 * @file source-registry/main/installer.ts
 * @description
 * 三个导入入口（本地文件 / URL / 原始代码）+ sha256 判重 + 同名版本去重 + 落盘（T06 / W6）。
 *
 * 设计要点：
 * 1. **判重靠源码 sha256，不靠名字**：同内容不同名是重复导入，直接返回已存在的 scriptId；
 * 2. **同名判定靠运行时展示名（trim 后逐字相等）**：同名只保留一个脚本，
 *    版本高者胜；有版本视为高于无版本；同版本不静默覆盖（W6 需求 6）；
 * 3. **先装新、成功后再删旧**：删除旧脚本不可逆，因此必须等新脚本注册成功
 *    （`state !== "error"`）之后才删；新脚本注册失败时清理新文件并保留旧版，
 *    避免「升级失败把能用的旧版弄丢」；
 * 4. **先落盘再注册**：没有同名旧版时，注册失败的脚本（语法错误）也要落盘 ——
 *    否则用户看不到那条 `state="error"` 的记录，也没法「重试 / 卸载」（验收 5）；
 * 5. **导入失败不清空已有状态**：写文件用 `临时文件 + rename`（见 storage），
 *    注册抛错只标记 state，不影响其它脚本。
 */

import type { SourceStorage } from "./storage";
import { SourceStorage as SourceStorageClass } from "./storage";
import { parseScriptMeta } from "./parse-script-meta";
import { isParsableScript } from "./github-update";
import { compareScriptVersions, hasScriptVersion } from "./version-compare";
import {
    collectSourceScriptsFromFolder,
    isSourceScriptFileName,
    readSourceScriptsFromZip,
    runBatchImport,
    summarizeBatch,
    type IBatchImportItem,
    type IBatchImportSummary,
} from "./batch-import";

/** 运行时最小接口（生产传 `LxRuntime`，单测传内存替身） */
export interface IScriptRuntimeLike {
    registerScript(params: {
        scriptId?: string;
        name: string;
        code: string;
        author?: string;
        version?: string;
        path?: string;
    }): Promise<IRuntimeScriptInfoLike>;
    removeScript(scriptId: string): boolean;
    getScriptList(): IRuntimeScriptInfoLike[];
    enableSource?(sourceId: string, enabled: boolean): boolean;
    setSourceOrder?(orderedSourceIds: string[]): void;
    /** P3+P4：接收平台/平台内源路由（即时生效） */
    setSourceRouting?(routing: ISource.ISourceRoutingConfig | null): void;
}

/** 运行时脚本信息（只取本模块要用的字段） */
export interface IRuntimeScriptInfoLike {
    scriptId: string;
    name: string;
    author?: string;
    version?: string;
    state: "ok" | "error" | "disabled";
    errorMessage?: string;
    unknownApiAccess?: string[];
    sources: Array<{
        sourceId: string;
        scriptId: string;
        sourceKey: string;
        displayName: string;
        actions: string[];
        qualities: string[];
        enabled: boolean;
        order: number;
    }>;
}

/** 元数据存储（生产是 AppConfig 的适配器，单测是内存对象） */
export interface IRegistryMetaStore {
    getScriptMeta(): ISource.IScriptMeta;
    setScriptMeta(meta: ISource.IScriptMeta): void;
    getSourceMeta(): ISource.ISourceMeta;
    setSourceMeta(meta: ISource.ISourceMeta): void;
}

/** 同名脚本摘要（结果里回报给 UI / 批量汇总用） */
export interface INamedScriptRef {
    scriptId: string;
    name: string;
    version?: string;
}

/** 导入结果 */
export interface IInstallResult {
    scriptId: string;
    /** 是否命中去重（true = 没有新增文件、没有重复注册） */
    duplicated: boolean;
    /** 注册后的状态（`error` 表示脚本能落盘但跑不起来） */
    state: "ok" | "error" | "disabled";
    /** `state="error"` 时的文案 */
    errorMessage?: string;
    /** 该脚本声明的源 key 列表（便于 UI 提示「已导入 3 个源」） */
    sourceKeys: string[];
    /** W6：本次因「同名且新版本更高」被删除的旧版（空/缺省 = 没有替换） */
    replaced?: INamedScriptRef[];
    /** W6：同名旧版版本更高/相同，本次未安装（携带被保留的那一份） */
    keptNewer?: INamedScriptRef;
    /** W6：新脚本注册失败且存在同名旧版 → 已回滚清理新文件、保留旧版 */
    keptExistingOnError?: boolean;
    /** W6：新旧都已生效，但删除旧版失败（结果里会同时说「新旧并存」） */
    replaceFailed?: boolean;
}

/** 导入器依赖 */
export interface IInstallerDeps {
    storage: SourceStorage;
    runtime: IScriptRuntimeLike;
    meta: IRegistryMetaStore;
    /** 时间戳注入（测试用） */
    now?: () => number;
    /** 网络抓取（URL 导入用；测试注入假实现） */
    fetchText?: (url: string) => Promise<string>;
    /**
     * W6：删除同名旧版脚本。
     *
     * 生产由 `SourceRegistry` 注入 `(id) => this.uninstallScript(id)`，
     * 以便连带清理 `scriptMeta` / `sourceMeta`（脚本文件 + 运行时实例以外的簿记）。
     * 不注入时退回「运行时 + 文件 + meta」的最小清理实现。
     */
    removeScript?: (scriptId: string) => Promise<void>;
    /** 日志（不传则退化为 console.warn；主进程生产注入 registry 的 logger） */
    logger?: {
        warn(message: string, extra?: unknown): void;
    };
}

/** 同名旧版候选（内部结构） */
interface ISameNameCandidate {
    scriptId: string;
    name: string;
    version?: string;
    state: "ok" | "error" | "disabled";
    errorMessage?: string;
    sourceKeys: string[];
    sourceIds: string[];
}

/** 同名版本决策结果 */
type TSameNameDecision = "replace" | "keep-old";

/** scriptId 生成规则：`s-` + 时间戳 + 4 位随机（可读、可排序、不冲突） */
function generateScriptId(now: number): string {
    const random = Math.random().toString(36).slice(2, 6).padEnd(4, "0");
    return `s-${now}-${random}`;
}

/** 从源码里猜一个展示名（`name: "xxx"` / `platform: "xxx"` 都试一遍） */
export function guessScriptName(code: string, fallback: string): string {
    const nameMatch = code.match(/["']?name["']?\s*:\s*["']([^"']{1,60})["']/);
    if (nameMatch) {
        return nameMatch[1].trim();
    }
    const platformMatch = code.match(/["']?platform["']?\s*:\s*["']([^"']{1,60})["']/);
    if (platformMatch) {
        return platformMatch[1].trim();
    }
    return fallback;
}

/** 默认的 URL 抓取实现（跟随应用代理由调用方决定；此处只做最朴素的 GET） */
async function defaultFetchText(url: string): Promise<string> {
    const response = await fetch(url, {
        headers: { "User-Agent": "MeloDock-SourceRegistry/1.0" },
        signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) {
        throw new Error(`下载脚本失败：HTTP ${response.status}`);
    }
    return await response.text();
}

/**
 * 从同名旧版里挑「版本最高」的一份作为代表（都没有可解析版本时取第一份）。
 *
 * @param candidates 同名旧版
 * @returns 代表项
 */
function pickRepresentative(candidates: ISameNameCandidate[]): ISameNameCandidate {
    let best: ISameNameCandidate | undefined;
    for (const candidate of candidates) {
        if (!hasScriptVersion(candidate.version)) {
            continue;
        }
        if (!best || compareScriptVersions(candidate.version, best.version) === 1) {
            best = candidate;
        }
    }
    return best ?? candidates[0];
}

/**
 * 同名旧版里「可解析的最高版本」。
 *
 * @param candidates 同名旧版
 * @returns 最高可解析版本；一个都没有返回 undefined
 */
function highestOldVersion(candidates: ISameNameCandidate[]): string | undefined {
    const representatives = pickRepresentative(candidates);
    if (!hasScriptVersion(representatives.version)) {
        return undefined;
    }
    if (parseComparableVersion(representatives.version)) {
        return representatives.version;
    }
    // 代表项版本不可解析：退而找其余可解析者
    let best: string | undefined;
    for (const candidate of candidates) {
        if (!hasScriptVersion(candidate.version) || !parseComparableVersion(candidate.version)) {
            continue;
        }
        if (!best || compareScriptVersions(candidate.version, best) === 1) {
            best = candidate.version;
        }
    }
    return best;
}

/** 版本是否可解析（用于区分「有版本」与「可比较」） */
function parseComparableVersion(version?: string): boolean {
    return compareScriptVersions(version, version) !== null;
}

/**
 * 同名版本决策（W6 §2.5 表格）。
 *
 * | 旧 | 新 | 结果 |
 * |---|---|---|
 * | 有 | 有，新高 | 替换 |
 * | 有 | 有，新低/相等 | 保留旧 |
 * | 有 | 无 | 保留旧（有版本视为高于无版本） |
 * | 无 | 有 | 替换 |
 * | 无 | 无 | 替换（无 version 用最新导入） |
 *
 * 双方都有版本但任一侧不可解析时，**保留旧版**（无法证明更新，不做不可逆删除）。
 *
 * @param newVersion 新导入脚本的 @version
 * @param candidates 同名旧版
 * @returns 替换 / 保留旧版
 */
function decideSameNameInstall(
    newVersion: string | undefined,
    candidates: ISameNameCandidate[],
): TSameNameDecision {
    if (candidates.length === 0) {
        return "replace";
    }
    const oldHasVersion = candidates.some((candidate) => hasScriptVersion(candidate.version));
    const newHasVersion = hasScriptVersion(newVersion);
    if (oldHasVersion && !newHasVersion) {
        return "keep-old";
    }
    if (!oldHasVersion) {
        // 旧无版本：新有 / 新无都替换（「无 version 用最新导入」）
        return "replace";
    }
    const oldHighest = highestOldVersion(candidates);
    if (!oldHighest) {
        return "keep-old";
    }
    return compareScriptVersions(newVersion, oldHighest) === 1 ? "replace" : "keep-old";
}

/**
 * 安装器：负责「判重 → 落盘 → 注册 → 记元数据」这一条链路。
 *
 * 所有入口最终都收敛到 `installCode()`，保证三个入口的行为完全一致
 * （否则很容易出现「本地导入会判重、URL 导入不判重」这类不一致）。
 */
export class ScriptInstaller {
    private readonly deps: IInstallerDeps;

    constructor(deps: IInstallerDeps) {
        this.deps = deps;
    }

    /** 当前时间 */
    private get now(): number {
        return (this.deps.now ?? Date.now)();
    }

    /**
     * 从本地文件导入。
     *
     * @param filePath 脚本文件绝对路径
     */
    async installFromLocalFile(filePath: string): Promise<IInstallResult> {
        const fs = await import("node:fs/promises");
        const code = await fs.readFile(filePath, "utf8");
        const baseName = filePath.split(/[\\/]/).pop() ?? "script.js";
        return this.installCode(code, {
            origin: "file",
            fallbackName: baseName.replace(/\.js$/i, ""),
        });
    }

    /**
     * 从本地**多个文件**批量导入（多选）。
     *
     * 逐个读文件 → 逐个入库；**单个文件读失败 / 注册失败都不中断后续文件**，
     * 最后返回成功 / 重复 / 失败的汇总。非 `.js` / `.json` 的文件不计失败地跳过并标注原因。
     *
     * @param filePaths 脚本文件绝对路径列表
     */
    async installFromLocalFiles(filePaths: string[]): Promise<IBatchImportSummary> {
        const fs = await import("node:fs/promises");
        const items: IBatchImportItem[] = [];
        for (const filePath of filePaths) {
            const displayName = String(filePath).split(/[\\/]/).pop() ?? String(filePath);
            if (!isSourceScriptFileName(displayName)) {
                items.push({
                    name: displayName,
                    ok: false,
                    duplicated: false,
                    state: "error",
                    errorMessage: "仅支持 .js 或 .json 音源文件",
                });
                continue;
            }
            try {
                const code = await fs.readFile(filePath, "utf8");
                const result = await this.installCode(code, {
                    origin: "file",
                    fallbackName: displayName.replace(/\.(js|json)$/i, ""),
                });
                items.push({
                    name: displayName,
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
                    name: displayName,
                    ok: false,
                    duplicated: false,
                    state: "error",
                    errorMessage: error instanceof Error ? error.message : String(error),
                });
            }
        }
        return summarizeBatch(items);
    }

    /**
     * 从 zip 压缩包导入：解出其中的音源文件（只 `.js` / `.json`、防 zip slip）后批量导入。
     *
     * 解压只读进内存、不落任意磁盘路径；zip 条目的各类跳过 / 拒绝统计随结果带出（`extract`）。
     *
     * @param zipPath zip 文件绝对路径
     */
    async installFromZipFile(zipPath: string): Promise<IBatchImportSummary> {
        const extract = await readSourceScriptsFromZip(zipPath);
        const summary = await runBatchImport(extract.files, (file) =>
            this.installCode(file.content, {
                origin: "file",
                fallbackName: file.name.replace(/\.(js|json)$/i, ""),
            }),
        );
        return {
            ...summary,
            extract: {
                rejectedUnsafe: extract.rejectedUnsafe,
                skippedByExtension: extract.skippedByExtension,
                rejectedOversize: extract.rejectedOversize,
                directories: extract.directories,
            },
        };
    }

    /**
     * 从本地**文件夹**导入：递归找出 `.js` / `.json`，逐个入库。
     *
     * 复用 {@link installFromLocalFiles} 的逐条链路：单个文件读失败 / 注册失败
     * 都不中断后续文件，最后返回成功 / 重复 / 失败的汇总。
     * 扫描统计（访问了多少文件、跳过了多少非音源、是否截断）随结果带出。
     *
     * @param folderPath 文件夹绝对路径
     */
    async installFromFolder(folderPath: string): Promise<IBatchImportSummary> {
        const scan = await collectSourceScriptsFromFolder(folderPath);
        const summary = await this.installFromLocalFiles(scan.files);
        return {
            ...summary,
            folder: {
                root: scan.root,
                scanned: scan.scanned,
                skippedNonSource: scan.skippedNonSource,
                truncated: scan.truncated,
                depthLimited: scan.depthLimited,
                unreadableDirs: scan.unreadableDirs,
            },
        };
    }

    /**
     * 从 URL 导入。
     *
     * @param url 脚本地址
     */
    async installFromUrl(url: string): Promise<IInstallResult> {
        const trimmed = String(url ?? "").trim();
        if (!/^https?:\/\//i.test(trimmed)) {
            throw new Error("只支持 http/https 链接");
        }
        const fetchText = this.deps.fetchText ?? defaultFetchText;
        const code = await fetchText(trimmed);
        const baseName = trimmed.split("/").pop() ?? "script.js";
        return this.installCode(code, {
            origin: "url",
            originUrl: trimmed,
            fallbackName: decodeURIComponent(baseName).replace(/\.js$/i, ""),
        });
    }

    /**
     * 从原始代码导入。
     *
     * @param code 源码
     * @param origin 来源标记
     * @param originPath URL 或文件名（仅记录）
     */
    async installFromRawCode(
        code: string,
        origin: ISource.ScriptOrigin = "raw",
        originPath?: string,
    ): Promise<IInstallResult> {
        return this.installCode(code, {
            origin,
            originUrl: origin === "url" ? originPath : undefined,
            fallbackName: originPath ? originPath.split(/[\\/]/).pop() ?? "script" : "script",
        });
    }

    /**
     * 用新源码**原地覆盖**一个已存在的脚本（P7 一键更新用）。
     *
     * 与 {@link installCode} 的关键差异：
     * - **不生成新 scriptId**，直接复用原 `scriptId` —— 这样脚本的 `order`、
     *   `installedAt`、源的启停偏好（`sourceMeta` 按 sourceId 记录）全部天然保留；
     * - **先校验再写盘**：新源码不可解析时直接抛错，原文件一个字节都不动（需求 ④）；
     * - 写盘仍用 `${file}.tmp` + rename（原子替换），写一半崩溃不会留下半个脚本；
     * - 重新注册失败时**回滚**到旧源码并重新注册旧实例，保证「更新失败不破坏原脚本」。
     *
     * 元信息保留策略：`order` / `installedAt` / `origin` / `originUrl` 保持原值，
     * `author` / `description` / `updateUrl` 优先取新脚本里的，取不到则沿用旧值，
     * `hash` / `version` / `updatedAt` 更新为新值。
     *
     * @param scriptId 要覆盖的脚本 id
     * @param code 新脚本源码
     */
    async updateFromCode(scriptId: string, code: string): Promise<IInstallResult> {
        SourceStorageClass.assertValidScriptId(scriptId);
        const source = String(code ?? "");
        if (!source.trim()) {
            throw new Error("脚本内容为空");
        }
        const existing = this.deps.runtime.getScriptList().find((item) => item.scriptId === scriptId);
        if (!existing) {
            throw new Error(`脚本不存在：${scriptId}`);
        }
        // 先校验再动盘：下载到的内容不可解析就不覆盖（需求 ④「下载失败不破坏原脚本」）
        if (!isParsableScript(source)) {
            throw new Error("下载到的脚本无法解析，已放弃覆盖");
        }

        const previousCode = await this.deps.storage.readScript(scriptId);
        const hash = SourceStorageClass.computeHash(source);
        const jsdoc = parseScriptMeta(source);

        // 原子写入（内部临时文件 + rename）
        const filePath = await this.deps.storage.writeScript(scriptId, source);

        // 重新注册：先移出旧实例，再以同一 scriptId 注册新代码
        this.deps.runtime.removeScript(scriptId);
        let info: IRuntimeScriptInfoLike;
        try {
            info = await this.deps.runtime.registerScript({
                scriptId,
                name: jsdoc.name ?? existing.name,
                author: jsdoc.author ?? existing.author,
                version: jsdoc.version ?? existing.version,
                code: source,
                path: filePath,
            });
        } catch (error) {
            // 回滚：恢复旧源码并重新注册旧实例，避免「更新后脚本消失 / 变砖」
            if (previousCode !== null) {
                try {
                    await this.deps.storage.writeScript(scriptId, previousCode);
                    await this.deps.runtime.registerScript({
                        scriptId,
                        name: existing.name,
                        author: existing.author,
                        version: existing.version,
                        code: previousCode,
                        path: filePath,
                    });
                } catch {
                    // 回滚自身的失败不再向上抛，保留原始错误语义
                }
            }
            throw new Error(
                `脚本注册失败：${error instanceof Error ? error.message : String(error)}`,
            );
        }

        // 记元数据：保留原 order / installedAt / origin，更新 hash / version / updatedAt
        const scriptMeta = { ...this.deps.meta.getScriptMeta() };
        const previous: Partial<ISource.IScriptMetaEntry> = scriptMeta[scriptId] ?? {};
        const timestamp = this.now;
        scriptMeta[scriptId] = {
            ...previous,
            author: jsdoc.author ?? previous.author,
            version: jsdoc.version ?? previous.version,
            description: jsdoc.description ?? previous.description,
            updateUrl: jsdoc.updateUrl ?? previous.updateUrl,
            hash,
            order: previous.order ?? Object.keys(scriptMeta).length,
            installedAt: previous.installedAt ?? timestamp,
            updatedAt: timestamp,
        };
        this.deps.meta.setScriptMeta(scriptMeta);

        return {
            scriptId,
            duplicated: false,
            state: info.state,
            errorMessage: info.errorMessage,
            sourceKeys: info.sources.map((item) => item.sourceKey),
        };
    }

    /**
     * 统一导入实现。
     *
     * 顺序严格按 W6 §2.5：
     * 非空校验 → 解析 JSDoc（提前）→ sha256 判重 → 同名检测 → 版本决策 →
     * 落盘 + 注册 → （成功后）删除同名旧版 → 写新脚本 meta → 返回结果。
     *
     * @param code 源码
     * @param options 来源信息
     */
    async installCode(
        code: string,
        options: { origin: ISource.ScriptOrigin; originUrl?: string; fallbackName: string },
    ): Promise<IInstallResult> {
        const source = String(code ?? "");
        if (!source.trim()) {
            throw new Error("脚本内容为空");
        }

        // —— 1) 提前解析元信息（原实现是写盘后才解析，同名判定需要它） ——
        const jsdoc = parseScriptMeta(source);
        const importedName = (jsdoc.name ?? guessScriptName(source, options.fallbackName)).trim();
        const hash = SourceStorageClass.computeHash(source);

        // —— 2) 判重：同源码直接返回已有 scriptId（同名逻辑不参与） ——
        const duplicatedId = await this.findDuplicatedScriptId(hash);
        if (duplicatedId) {
            const info = this.deps.runtime.getScriptList().find((item) => item.scriptId === duplicatedId);
            return {
                scriptId: duplicatedId,
                duplicated: true,
                state: info?.state ?? "ok",
                errorMessage: info?.errorMessage,
                sourceKeys: (info?.sources ?? []).map((item) => item.sourceKey),
            };
        }

        // —— 3) 同名检测 + 版本决策 ——
        const sameName = await this.collectSameNameScripts(importedName);
        let replaceTargets: ISameNameCandidate[] = [];
        if (sameName.length > 0) {
            const decision = decideSameNameInstall(jsdoc.version, sameName);
            if (decision === "keep-old") {
                // 同名同版本也走这里：不静默覆盖，用户手里的旧版继续可用
                const kept = pickRepresentative(sameName);
                return {
                    scriptId: kept.scriptId,
                    duplicated: false,
                    state: kept.state,
                    errorMessage: kept.errorMessage,
                    sourceKeys: [...kept.sourceKeys],
                    keptNewer: {
                        scriptId: kept.scriptId,
                        name: kept.name,
                        version: kept.version,
                    },
                };
            }
            replaceTargets = sameName;
        }

        // —— 4) 落盘（先落盘：无同名旧版时，语法错误的脚本也要能出现在列表里被卸载/重试） ——
        const scriptId = generateScriptId(this.now);
        const filePath = await this.deps.storage.writeScript(scriptId, source);

        // —— 5) 注册进运行时（失败不抛，标记 state） ——
        // 名字/作者/版本从脚本头部 JSDoc 解析：`inited` 事件不带这些字段，
        // 只靠运行时自报的话列表里会显示成一串内部 id。
        let info: IRuntimeScriptInfoLike;
        try {
            info = await this.deps.runtime.registerScript({
                scriptId,
                name: jsdoc.name ?? importedName,
                author: jsdoc.author,
                version: jsdoc.version,
                code: source,
                path: filePath,
            });
        } catch (error) {
            info = {
                scriptId,
                name: options.fallbackName,
                state: "error",
                errorMessage: error instanceof Error ? error.message : String(error),
                sources: [],
            };
        }

        // —— 6) 注册失败 + 存在同名旧版 → 回滚新文件，保留旧版（绝不「升级变砖」） ——
        if (info.state === "error" && replaceTargets.length > 0) {
            try {
                // 运行时里可能已经留下了半成品实例（state=error 也会被注册），先摘掉
                this.deps.runtime.removeScript(scriptId);
                await this.deps.storage.removeScript(scriptId);
            } catch {
                // 回滚自身的失败不改变语义：旧版仍在，只是可能残留一个错误脚本文件
            }
            return {
                scriptId,
                duplicated: false,
                state: "error",
                errorMessage: info.errorMessage,
                sourceKeys: [],
                keptExistingOnError: true,
            };
        }

        // —— 7) 新脚本已生效 → 删除所有同名旧版（失败不阻断，只标记 replaceFailed） ——
        const replaced: INamedScriptRef[] = [];
        let replaceFailed = false;
        for (const target of replaceTargets) {
            try {
                await this.removeInstalledScript(target);
                replaced.push({
                    scriptId: target.scriptId,
                    name: target.name,
                    version: target.version,
                });
            } catch (error) {
                replaceFailed = true;
                const message = `同名旧版删除失败，新旧脚本将并存：${target.scriptId} ${
                    error instanceof Error ? error.message : String(error)
                }`;
                if (this.deps.logger) {
                    this.deps.logger.warn(message, { scriptId: target.scriptId });
                } else {
                    console.warn(`[source-registry] ${message}`);
                }
            }
        }

        // —— 8) 记元数据（hash 是判重的唯一依据；删旧后再读一次，避免把旧条目写回来） ——
        const scriptMeta = { ...this.deps.meta.getScriptMeta() };
        const existing = scriptMeta[scriptId];
        const timestamp = this.now;
        scriptMeta[scriptId] = {
            ...(existing ?? {}),
            author: jsdoc.author ?? existing?.author,
            version: jsdoc.version ?? existing?.version,
            description: jsdoc.description ?? existing?.description,
            updateUrl: jsdoc.updateUrl ?? existing?.updateUrl,
            hash,
            order: existing?.order ?? Object.keys(scriptMeta).length,
            origin: options.origin,
            originUrl: options.originUrl,
            installedAt: existing?.installedAt ?? timestamp,
            updatedAt: timestamp,
        };
        this.deps.meta.setScriptMeta(scriptMeta);

        const result: IInstallResult = {
            scriptId,
            duplicated: false,
            state: info.state,
            errorMessage: info.errorMessage,
            sourceKeys: info.sources.map((item) => item.sourceKey),
        };
        if (replaced.length > 0) {
            result.replaced = replaced;
        }
        if (replaceFailed) {
            result.replaceFailed = true;
        }
        return result;
    }

    /**
     * 收集「同名」旧脚本（运行时展示名 trim 后逐字相等）。
     *
     * 版本解析顺序（对齐 W6 §2.5）：脚本源码 `@version` → `scriptMeta.version` →
     * 运行时自报 `version`。读源码是为了兼容「meta 丢失/手改过」的历史数据。
     *
     * @param name 新脚本的展示名（调用方已 trim）
     * @returns 同名候选（可能多个）
     */
    private async collectSameNameScripts(name: string): Promise<ISameNameCandidate[]> {
        const normalized = String(name ?? "").trim();
        if (!normalized) {
            // 没有名字就无法判定同名，宁可并存也不误删
            return [];
        }
        const scriptMeta = this.deps.meta.getScriptMeta();
        const candidates: ISameNameCandidate[] = [];
        for (const info of this.deps.runtime.getScriptList()) {
            if (typeof info.name !== "string" || info.name.trim() !== normalized) {
                continue;
            }
            let fileVersion: string | undefined;
            try {
                const oldCode = await this.deps.storage.readScript(info.scriptId);
                if (oldCode !== null) {
                    fileVersion = parseScriptMeta(oldCode).version;
                }
            } catch {
                // 读旧文件失败不阻断导入，退回 meta / 运行时版本
            }
            candidates.push({
                scriptId: info.scriptId,
                name: info.name,
                version: fileVersion ?? scriptMeta[info.scriptId]?.version ?? info.version,
                state: info.state,
                errorMessage: info.errorMessage,
                sourceKeys: info.sources.map((item) => item.sourceKey),
                sourceIds: info.sources.map((item) => item.sourceId),
            });
        }
        return candidates;
    }

    /**
     * 删除一个已存在的脚本（同名替换用）。
     *
     * 优先走注入的 `removeScript`（生产 = `SourceRegistry.uninstallScript`，会连带清理
     * `sourceMeta`）；未注入时退回最小实现，保证单测/直接构造可用。
     *
     * @param target 旧脚本事先取到的信息
     */
    private async removeInstalledScript(target: ISameNameCandidate): Promise<void> {
        if (this.deps.removeScript) {
            await this.deps.removeScript(target.scriptId);
            return;
        }
        this.deps.runtime.removeScript(target.scriptId);
        await this.deps.storage.removeScript(target.scriptId);

        const scriptMeta = { ...this.deps.meta.getScriptMeta() };
        delete scriptMeta[target.scriptId];
        this.deps.meta.setScriptMeta(scriptMeta);

        if (target.sourceIds.length > 0) {
            const sourceMeta = { ...this.deps.meta.getSourceMeta() };
            for (const sourceId of target.sourceIds) {
                delete sourceMeta[sourceId];
            }
            this.deps.meta.setSourceMeta(sourceMeta);
        }
    }

    /**
     * 按 hash 查重（脚本文件 + 元数据双查）。
     *
     * 双查的理由：`scriptMeta` 可能因为用户手删 config.json 而丢失，
     * 但脚本文件还在 —— 这种时候仍应判为重复，否则会写入重名文件。
     *
     * @param hash 源码 hash
     * @returns 命中的 scriptId；无命中返回 null
     */
    private async findDuplicatedScriptId(hash: string): Promise<string | null> {
        const scriptMeta = this.deps.meta.getScriptMeta();
        for (const [scriptId, entry] of Object.entries(scriptMeta)) {
            if (entry?.hash === hash) {
                // 元数据里有，但文件被删了 → 不算重复（让用户能重新导入）
                const content = await this.deps.storage.readScript(scriptId);
                if (content !== null) {
                    return scriptId;
                }
            }
        }
        return this.deps.storage.findByHashValue(hash);
    }
}
