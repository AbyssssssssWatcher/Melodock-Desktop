/**
 * @file renderer/core/music-sheet/importer-decide.ts
 * @description
 * 导入链路的**纯决策函数**（T37）：不读库、不发请求、不 import 任何 `backend/*`。
 *
 * 拆出来的理由：
 * - `computeBoundary` 的三个数字必须能对上（`declaredTotal = songCount + truncated`），
 *   这是「导入少了歌」类投诉的唯一解释来源，必须能拿 fixture 离线断言；
 * - `findDuplicatedSheet` 是「重复导入不许建第二条」的判定核心，纯函数最好测；
 * - `decideLanding` 只做「用户选了什么 → 该写什么」，把落点三选一的规则集中一处，
 *   T38 的界面只负责传 `ImportLanding`。
 *
 * 真正的写库在 `importer.ts` 的 `commitImport`（且只能经注入的 backend 端口）。
 */

/** 订阅歌单写入入参（与 backend 的 `IUpsertSubscribedSheetInput` 结构兼容） */
export interface ISubscribedSheetWrite {
    /** 订阅源链接原文 */
    sourceUrl: string;
    /** 源平台 */
    sourcePlatform: string;
    /** 远端歌单 id */
    sourceListId: string;
    /** 歌单名 */
    title: string;
    /** 封面 */
    cover?: string;
    /** 描述 */
    description?: string;
    /** 平台声明总数（仅展示） */
    songCount?: number;
    /** 歌曲列表 */
    musicList: IMusic.IMusicItem[];
}

/** 快照（本地歌单）写入入参 */
export interface ILocalSheetWrite {
    /** 歌单名 */
    title: string;
    /** 封面 */
    cover?: string;
    /** 描述 */
    description?: string;
    /** 歌曲列表（**深拷贝**，与原预览解耦） */
    musicList: IMusic.IMusicItem[];
}

/** `decideLanding` 的结果：要执行哪个写入 */
export type IImportDecision =
    | { landing: "subscribed"; write: ISubscribedSheetWrite }
    | { landing: "snapshot"; write: ILocalSheetWrite }
    | { landing: "readonly"; write: null };

/**
 * 深拷贝一首歌。
 *
 * 只做「一层 + `$raw` 一层」：歌曲对象是扁平的，深到 `$raw` 足够；
 * 用 `structuredClone` 会因 `$raw` 里可能有不可克隆对象（如 Symbol 属性）而抛错。
 *
 * @param song 歌曲
 * @returns 副本
 */
function cloneSong(song: IMusic.IMusicItem): IMusic.IMusicItem {
    const copy: IMusic.IMusicItem = { ...song };
    const raw = (song as unknown as { $raw?: unknown }).$raw;
    if (raw && typeof raw === "object") {
        (copy as unknown as { $raw?: unknown }).$raw = { ...(raw as Record<string, unknown>) };
    }
    return copy;
}

/**
 * 计算导入边界（T37 验收 1 / 5）。
 *
 * `truncated = max(0, declaredTotal - songCount)`；跳过项从 `raw.skipped` 读。
 *
 * ⚠️ `declaredTotal` 必须由调用方传**权威字段**：kg 用 `special/song.data.total`（187），
 * 不是 `special/info.songcount`（191）—— 用错会显示「187 首 / 共 191 首」自相矛盾。
 *
 * ⚠️ `declaredTotal` 还必须是**歌曲口径**：汽水的 `count_tracks` 统计的是 media 条数
 * （含 `type:"video"`），适配器已扣掉跳过项再报（见 `adapters/qishui.summarizeMedia`）。
 * 万一某个平台没扣干净（`truncated` 全部能被跳过项解释），文案必须说「视频/非歌曲」
 * 而不是「超出平台返回上限」—— 后者会让用户以为平台只肯给这么多歌。
 *
 * @param sheet 平台返回的歌单（`declaredTotal` / `songCount`）
 * @param raw 适配器附加的原始对象（可含 `skipped: { video, nonTrack }`）
 * @returns 边界信息（含面向用户的文案字段）
 */
export function computeBoundary(
    sheet: { declaredTotal?: number; songCount?: number },
    raw?: unknown,
): ISheet.IImportBoundary {
    const toCount = (value: unknown): number => {
        const num = Number(value);
        return Number.isFinite(num) && num > 0 ? Math.floor(num) : 0;
    };

    const declaredTotal = toCount(sheet?.declaredTotal);
    const songCount = toCount(sheet?.songCount);
    const truncated = Math.max(0, declaredTotal - songCount);

    const skipped = (raw as { skipped?: { video?: unknown; nonTrack?: unknown } } | undefined)?.skipped;
    const video = toCount(skipped?.video);
    const nonTrack = toCount(skipped?.nonTrack);
    const skippedTotal = video + nonTrack;

    const boundary: ISheet.IImportBoundary = {
        declaredTotal,
        songCount,
        truncated,
        skippedNonTrack: { video, nonTrack },
    };
    if (truncated > 0) {
        // 差额能被跳过项完整解释 → 唱片的「少」来自视频/非歌曲，不是平台上限
        boundary.truncatedText =
            skippedTotal > 0 && truncated <= skippedTotal
                ? `另有 ${truncated} 条为视频/非歌曲条目，未计入歌曲`
                : `另有 ${truncated} 首超出平台返回上限未导入`;
    }
    if (video > 0 || nonTrack > 0) {
        boundary.skippedText = `跳过 ${nonTrack} 条非歌曲、${video} 个视频`;
    }
    return boundary;
}

/**
 * 找同源订阅歌单（T37 验收 4：同一 `(platform, listId)` 只允许 1 条）。
 *
 * @param platform 源平台
 * @param listId 远端歌单 id
 * @param sheets 现有歌单（由调用方传入，**不做库查询**，便于单测）
 * @returns 命中的订阅歌单；没有返回 null
 */
export function findDuplicatedSheet(
    platform: string,
    listId: string,
    sheets: readonly IMusic.IDBMusicSheetItem[],
): IMusic.IDBMusicSheetItem | null {
    if (!platform || !listId) {
        return null;
    }
    return (
        sheets.find(
            (sheet) =>
                sheet.type === "subscribed" &&
                sheet.sourcePlatform === platform &&
                sheet.sourceListId === listId,
        ) ?? null
    );
}

/**
 * 落点决策（纯函数）：用户选了哪个落点 → 该写什么。
 *
 * - `subscribed`：带 `sourceUrl/sourcePlatform/sourceListId`，供后续同步
 * - `snapshot`：**深拷贝**歌曲、不带 `sourceListId`（快照后与远端无关）
 * - `readonly`：不写
 *
 * @param preview 导入预览
 * @param userChoice 用户选择的落点
 * @returns 决策（含写库入参或 null）
 */
export function decideLanding(
    preview: ISheet.IImportPreview,
    userChoice: ImportLanding,
): IImportDecision {
    if (userChoice === "readonly") {
        return { landing: "readonly", write: null };
    }

    if (userChoice === "subscribed") {
        return {
            landing: "subscribed",
            write: {
                sourceUrl: preview.sourceUrl ?? "",
                sourcePlatform: preview.platform,
                sourceListId: preview.listId ?? "",
                title: preview.title,
                cover: preview.cover,
                description: preview.description,
                songCount: preview.boundary.declaredTotal,
                musicList: preview.songs,
            },
        };
    }

    return {
        landing: "snapshot",
        write: {
            title: preview.title,
            cover: preview.cover,
            description: preview.description,
            // 深拷贝：快照之后用户改预览里的对象不能反向影响已落库的歌单
            musicList: preview.songs.map(cloneSong),
        },
    };
}
