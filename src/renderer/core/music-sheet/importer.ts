/**
 * @file renderer/core/music-sheet/importer.ts
 * @description
 * 导入服务层（T37）：把「粘一条链接」变成「可预览的纯数据 → 一次性落库」。
 *
 * ## 两个函数，职责严格分开
 * - `importSheetFromText(text, opts)`：**全程只读，绝不写库**。产出 `IImportPreview` 纯数据，
 *   让 UI 可以反复预览、反复切换落点而不会产生十条重复歌单。
 * - `commitImport(preview, landing)`：**唯一写库入口**，按落点三选一执行。
 *
 * ## 为什么依赖注入
 * 本文件不许 import `music-sheet/backend/*`（那会连带 Dexie，Node 里加载即炸），
 * 所以写库能力经 `IImporterBackend` 端口注入；生产装配在 `importer-singleton.ts`。
 * 单测传内存替身，`npx tsx --test` 全程离线。
 *
 * ## 三条硬约束
 * 1. `IMPORT_ONLY` / `UNKNOWN` **前置短路**，绝不调用 `parseSheetLike`
 *    （`IMPORT_ONLY` 现在只剩咪咕 / 华为 / Apple 三家，它们连适配器都没有，
 *    提前拦掉可以保证「一次请求都不发」）；
 * 2. `declaredTotal` 一律用适配器给的权威字段（kg 是 `special/song.data.total`，不是 `info.songcount`）；
 * 3. 失败分支**只调 `updateSyncState`**，绝不调 `replaceSheetMusicList`
 *    （T13 在代码层保证「失败不许清空内容」，上层不许绕过去）。
 */
import { extractUrls, parseSheetLink } from "@shared/platform-adapter/main/url-parser";
import type { IParseSheetResult } from "@shared/platform-adapter/main/types";
import { makeWjError } from "@shared/utils/error";
import {
    computeBoundary,
    decideLanding,
    findDuplicatedSheet,
    type ILocalSheetWrite,
    type ISubscribedSheetWrite,
} from "./importer-decide";
/**
 * 拼标准歌单链接的实现在 `./sheet-url`（与网络歌单页的「订阅」共用）。
 *
 * 为什么不再在本文件里留一份：同一段「平台 → 链接形态」的映射一旦有第二份，
 * 就会重演「非 wy 一律按 QQ 音乐拼」那个故障（kg / kw / qishui 全被拼错，
 * 每次同步都去拉另一张歌单并把内容盖掉）。
 */
import { buildSheetUrl } from "./sheet-url";

/** 同步状态补丁（与 backend 的 `ISheetSyncStatePatch` 结构兼容，但**不 import backend**） */
export interface IImportSyncStatePatch {
    /** 展示态 */
    status?: "idle" | "ok" | "failed";
    /** 面向用户的失败原因 */
    error?: string;
    /** 诊断类型 */
    errorKind?: string;
    /** 动作时间 */
    syncedAt?: number;
}

/**
 * 导入服务需要的写库能力（端口）。
 *
 * 生产实现见 `importer-singleton.ts`；单测用内存替身，因此不依赖 Dexie / Electron。
 */
export interface IImporterBackend {
    /** 现有订阅歌单（只读，用于重复导入判定） */
    listSubscribedSheets(): readonly IMusic.IDBMusicSheetItem[];
    /** 创建/更新订阅歌单（按 platform+listId 去重） */
    upsertSubscribedSheet(input: ISubscribedSheetWrite): Promise<{ sheetId: string; created: boolean }>;
    /** 创建普通本地歌单（快照落点） */
    createLocalSheet(input: ILocalSheetWrite): Promise<{ sheetId: string }>;
    /** 只更新同步状态（**绝不碰内容**） */
    updateSyncState(sheetId: string, patch: IImportSyncStatePatch): Promise<boolean>;
}

/** 导入依赖 */
export interface IImporterDeps {
    /** 短链展开（通常是 `platform-adapter/main/short-link.resolveUrlLike`） */
    resolveUrlLike: (text: string) => Promise<string>;
    /** 走适配器解析（通常是 `platform-adapter/main/registry.parseSheetLike`） */
    parseSheetLike: (urlLike: string) => Promise<IParseSheetResult>;
    /** 写库端口 */
    backend: IImporterBackend;
    /** 当前时间（单测注入） */
    now?: () => number;
}

/** `importSheetFromText` 的选项 */
export interface IImportOptions {
    /** 用户已选定平台时传入（`BARE_ID` 态要用） */
    forcedPlatform?: string;
}

/** `commitImport` 的结果 */
export interface IImportResult {
    /** 是否成功（`readonly` 与 `duplicated` 也算成功） */
    ok: boolean;
    /** 实际使用的落点 */
    landing: ImportLanding;
    /** 落点歌单 id（`readonly` / 失败且无既有歌单时无） */
    sheetId?: string;
    /** 是否命中「已订阅同一歌单」 */
    duplicated: boolean;
    /** 本次是否真的写了库 */
    written: boolean;
    /** 失败信息 */
    error?: { code: string; message: string };
}

/** 导入服务 */
export interface IImporter {
    /**
     * 解析一条链接为**纯数据预览**（不写库）。
     *
     * @param text 链接或分享文本
     * @param options 选项（`forcedPlatform`）
     * @returns 导入预览
     * @throws {IWjError} `WJ-2001`（无法识别）/ `WJ-2004`（平台不支持这么拿）/ `WJ-2005`（短链展开失败）/ `WJ-2002`（接口失败）
     */
    importSheetFromText(text: string, options?: IImportOptions): Promise<ISheet.IImportPreview>;
    /**
     * 执行落库（**唯一写库入口**）。
     *
     * @param preview `importSheetFromText` 的产物
     * @param landing 落点
     * @returns 落库结果
     */
    commitImport(preview: ISheet.IImportPreview, landing: ImportLanding): Promise<IImportResult>;
}

/**
 * 构造导入服务。
 *
 * @param deps 依赖
 * @returns 服务实例
 */
export function createImporter(deps: IImporterDeps): IImporter {
    const now = deps.now ?? ((): number => Date.now());

    /** 只更新同步状态，且**自身失败不抛**（失败路径不能因为写状态再崩一次） */
    async function safeUpdateSyncState(sheetId: string, patch: IImportSyncStatePatch): Promise<void> {
        try {
            await deps.backend.updateSyncState(sheetId, patch);
        } catch {
            // 同步状态写失败不影响主流程结论：内容没被清空就满足硬约束
        }
    }

    async function importSheetFromText(
        text: string,
        options: IImportOptions = {},
    ): Promise<ISheet.IImportPreview> {
        const raw = String(text ?? "").trim();
        if (!raw) {
            throw makeWjError("WJ-2001", "请粘贴歌单链接或分享文本", "输入为空");
        }

        // ---- ① 短链展开（唯一可能发网络的一步；注入，单测可替换）----
        // 先展开再判态：酷狗空壳页要在这里抛 WJ-2004（不是 WJ-2001），不能提前把 UNKNOWN 报掉。
        const resolvedText = await deps.resolveUrlLike(raw);

        // ---- ② 五态识别（纯函数，零请求）----
        const preParsed = parseSheetLink(resolvedText, { forcedPlatform: options.forcedPlatform });

        // ---- ③ IMPORT_ONLY / UNKNOWN 前置短路：绝不进入 parseSheetLike ----
        if (preParsed.state === "IMPORT_ONLY") {
            throw makeWjError(
                "WJ-2004",
                // 具体是哪个平台由识别层给（`reason` 里已带平台名与原因），
                // 不在这里写死「某一家」——汽水早已不是 IMPORT_ONLY。
                preParsed.reason ?? "该平台的歌单只支持在 App 内查看，无法在线解析",
                preParsed.reason,
            );
        }
        if (preParsed.state === "UNKNOWN") {
            throw makeWjError(
                "WJ-2001",
                "无法识别的歌单链接，请粘贴网易云 / QQ 音乐 / 酷狗 / 酷我 / 汽水的完整歌单链接",
                preParsed.reason,
            );
        }

        // ---- ④ 决定用于解析的链接（BARE_ID 合成标准链接）----
        let sourceUrl: string | null = null;
        if (preParsed.state === "BARE_ID") {
            sourceUrl = buildSheetUrl(preParsed.platform, preParsed.sheetId ?? "");
        }
        if (!sourceUrl) {
            sourceUrl = extractUrls(resolvedText)[0] ?? preParsed.rawUrl ?? null;
        }
        if (!sourceUrl) {
            throw makeWjError("WJ-2001", "没有在文本里找到可用的歌单链接", raw);
        }

        // ---- ⑤ 真正解析（适配器；可能发请求）----
        const parsed = await deps.parseSheetLike(sourceUrl);
        if (parsed.kind !== "sheet") {
            throw makeWjError("WJ-2001", "这是单曲链接，不是歌单链接，暂时只能导入整张歌单", sourceUrl);
        }

        const sheet = parsed.sheet;
        // `declaredTotal` 用适配器给的权威字段（kg 是 special/song.data.total）
        const boundary = computeBoundary(
            { declaredTotal: sheet.declaredTotal, songCount: sheet.songCount },
            sheet.$raw,
        );

        // ---- ⑥ 落库用的源链接归一 ----
        // 汽水分享出来的基本都是短链（`qishui.douyin.com/s/xxx`），而订阅同步将来要靠
        // 这个 URL 复活，短链随时可能失效 / 需要再跟一跳。既然适配器已经把 id 解析出来了，
        // 就把 `sourceUrl` 换成 canonical 长链（**只改 qishui，其它平台原样**）。
        if (preParsed.platform === "qishui" && preParsed.state === "SHORT_LINK") {
            sourceUrl = buildSheetUrl("qishui", sheet.id) ?? sourceUrl;
        }

        const duplicatedSheet = findDuplicatedSheet(
            sheet.platform,
            sheet.id,
            deps.backend.listSubscribedSheets(),
        );

        return {
            state: preParsed.state,
            platform: sheet.platform,
            listId: sheet.id,
            sourceUrl,
            title: sheet.title,
            cover: sheet.artwork,
            description: sheet.description,
            songs: sheet.songs as unknown as IMusic.IMusicItem[],
            boundary,
            duplicated: Boolean(duplicatedSheet),
            sheetId: duplicatedSheet?.id,
        };
    }

    async function commitImport(
        preview: ISheet.IImportPreview,
        landing: ImportLanding,
    ): Promise<IImportResult> {
        // 已订阅同一歌单：**不新建**，直接把既有落点回给 UI
        if (preview.duplicated && preview.sheetId) {
            return {
                ok: true,
                landing,
                sheetId: preview.sheetId,
                duplicated: true,
                written: false,
            };
        }

        const decision = decideLanding(preview, landing);
        if (!decision.write) {
            return { ok: true, landing: "readonly", duplicated: false, written: false };
        }

        try {
            if (decision.landing === "subscribed") {
                const result = await deps.backend.upsertSubscribedSheet(decision.write);
                return {
                    ok: true,
                    landing: "subscribed",
                    sheetId: result.sheetId,
                    duplicated: false,
                    written: true,
                };
            }
            const result = await deps.backend.createLocalSheet(decision.write);
            return {
                ok: true,
                landing: "snapshot",
                sheetId: result.sheetId,
                duplicated: false,
                written: true,
            };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            // 失败分支：**只**更新同步状态（若已有既有歌单），绝不清空内容
            if (preview.sheetId) {
                await safeUpdateSyncState(preview.sheetId, {
                    status: "failed",
                    error: message,
                    errorKind: "parseFailed",
                    syncedAt: now(),
                });
            }
            return {
                ok: false,
                landing,
                sheetId: preview.sheetId,
                duplicated: false,
                written: false,
                error: { code: "WJ-2002", message: `导入失败：${message}` },
            };
        }
    }

    return { importSheetFromText, commitImport };
}
