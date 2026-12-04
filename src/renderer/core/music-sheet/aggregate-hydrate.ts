/**
 * @file renderer/core/music-sheet/aggregate-hydrate.ts
 * @description
 * 聚合歌单的**曲目水合编排**（纯函数 + 依赖注入，零 DB / 零 React）。
 *
 * ## 为什么需要这一层
 * 库里 `IDBMusicSheetItem.musicList` 只存 thin refs（`{platform, id, $$sortIndex}`），
 * 完整元信息（歌名 / 歌手 / 专辑 / 时长）在 `musicStore` 表。聚合去重要按
 * 「歌名 + 歌手 + 专辑」判同一首歌，**必须先把 thin refs 水合成完整 `IMusicItem`**。
 *
 * 直接拿 `useAllSheets()[].musicList` 去去重 = 每条都空身份 = 一条都合并不掉
 * （用户报的「三个歌单 777 首，聚合后还是 777 首」）。
 *
 * ## 为什么拆到这里
 * `backend/index.ts` import 了 `default-sheet` → `@/shared/i18n/renderer` → 依赖 `window`，
 * 在 Node 里加载不了（同 `write-service.ts` 被拆出来的理由）。本文件不碰 DB，
 * 只负责「按歌单 id 分组、逐张加载、单张失败不拖累其它张」，
 * 因此可以在单测里注入假 loader 覆盖那些**真实 Dexie 测不到**的接缝。
 */

/**
 * 单张歌单的加载器。
 *
 * 生产实现是 `backend.getSheetItemDetail`（内部 800 一批 `bulkGet` `musicStore`）；
 * 单测里注入假实现。
 */
export type SheetSongsLoader = (sheetId: string) => Promise<readonly IMusic.IMusicItem[]>;

/** 单张歌单的水合结果 */
export interface ISheetSongsGroup {
    /** 歌单 id */
    sheetId: string;
    /** 完整曲目（保持歌单内顺序）；失败时为空数组 */
    songs: IMusic.IMusicItem[];
    /**
     * 其中带**非空 `title`** 的条数。
     *
     * 这是「水合成功」的判据：`hydratedCount === songs.length` 才说明拿到的是完整行，
     * 而不是又从别处漏进来的 thin refs。二者不等通常意味着 `musicStore` 里有残行。
     */
    hydratedCount: number;
    /**
     * 其中**缺专辑名**的条数（诊断用，不参与任何合并决策）。
     *
     * 缺专辑不会让曲目变成「空身份」（键会退化成 `名|歌手||时长秒`），所以
     * `mergeAggregateMusicList.hydrated` **抓不到这种情况**。但它会让跨平台同曲
     * 更难合并：实测同一批 777 首，专辑全在时合并 195 条，专辑全丢时只合并 112 条。
     * 留这个计数是为了让「合并数莫名偏多」有据可查（例如 `musicStore` 里是旧版本写入的行）。
     */
    albumMissingCount: number;
    /** 该张失败的原因（失败不拖累其它张）；成功时为 `undefined` */
    error?: string;
}

/**
 * 歌单 id 归一：`trim` → 丢掉空串 → 去重（保留**首次出现**的顺序）。
 *
 * 去重是必需的：编辑聚合歌单时同一个订阅歌单可能被重复引用的历史数据里有。
 *
 * @param sheetIds 原始 id 列表（可能含空串 / 重复 / 非字符串运行时脏值）
 * @returns 归一后的 id 列表
 *
 * @example
 * normalizeSheetIds(["a", " a ", "", "b", "a"]) → ["a", "b"]
 */
export function normalizeSheetIds(sheetIds: readonly string[]): string[] {
    const seen = new Set<string>();
    const result: string[] = [];
    for (const raw of sheetIds ?? []) {
        if (typeof raw !== "string") {
            continue;
        }
        const sheetId = raw.trim();
        if (!sheetId || seen.has(sheetId)) {
            continue;
        }
        seen.add(sheetId);
        result.push(sheetId);
    }
    return result;
}

/**
 * 单条曲目是否算「水合成功」：有非空 `title`。
 *
 * 只判 `title` 而不判 `artist`：本地/插件曲目可能确实没有歌手信息，
 * 但聚合去重至少要有歌名才有意义（`getSongIdentity` 也是歌名与歌手都空才算空身份）。
 *
 * @param song 曲目
 */
export function isHydratedSong(song: IMusic.IMusicItem | null | undefined): boolean {
    if (!song || typeof song !== "object") {
        return false;
    }
    return typeof song.title === "string" && song.title.trim().length > 0;
}

/**
 * 单条曲目是否算「缺专辑」（诊断用）：`album` 不存在或纯空白。
 *
 * @param song 曲目
 */
export function isAlbumMissing(song: IMusic.IMusicItem | null | undefined): boolean {
    if (!song || typeof song !== "object") {
        return true;
    }
    return typeof song.album !== "string" || song.album.trim().length === 0;
}

/**
 * 「歌单不存在 / 已被删除」的错误消息前缀。
 *
 * 存在的意义：`getSheetItemDetail` 对不存在的 id 返回 `null`，而「一张空歌单」也返回空
 * `musicList`。两者**语义完全不同**：
 * - 空歌单 → 正常，不贡献曲目，但不算失败；
 * - 歌单被删 → 聚合静默少掉一整张，必须让用户知道（否则他会以为聚合逻辑算错了）。
 *
 * 所以 `backend.getSheetSongsForMerge` 的 loader 对 `null` **抛错**，
 * 由 `collectSheetSongs` 统一记成该组的 `error`。
 */
export const MISSING_SHEET_MESSAGE = "歌单不存在或已被删除";

/**
 * 按歌单 id 逐张加载完整曲目。
 *
 * 行为约定：
 * - `sheetIds` 先经 `normalizeSheetIds`（去重 / 去空 / 保序）；
 * - **单张失败不拖累其它张**：该张返回空 `songs` + `error`，其余照常；
 * - 空歌单返回空 `songs`（不是 `error`）；加载器若发现歌单已不存在，请**抛错**
 *   （见 `MISSING_SHEET_MESSAGE`），别用空数组冒充「空歌单」；
 * - 加载器返回的 `undefined` / `null` 条目会被剔除（`bulkGet` 对已回收行会返回 `undefined`）。
 *
 * @param sheetIds 歌单 id 列表（顺序即结果顺序）
 * @param loadSongs 单张加载器
 * @param onError 单张失败回调（用于打日志，不改变返回结构）
 * @returns 每张歌单的水合结果
 *
 * @example
 * // 生产路径（backend 内）：
 * const groups = await collectSheetSongs(ids, async (id) => {
 *     const detail = await getSheetItemDetail(id);
 *     return detail?.musicList ?? [];
 * });
 */
export async function collectSheetSongs(
    sheetIds: readonly string[],
    loadSongs: SheetSongsLoader,
    onError?: (sheetId: string, error: Error) => void,
): Promise<ISheetSongsGroup[]> {
    const normalized = normalizeSheetIds(sheetIds);
    const groups: ISheetSongsGroup[] = [];

    for (const sheetId of normalized) {
        try {
            const loaded = await loadSongs(sheetId);
            const songs: IMusic.IMusicItem[] = [];
            let hydratedCount = 0;
            let albumMissingCount = 0;
            for (const song of loaded ?? []) {
                if (!song || typeof song !== "object") {
                    continue;
                }
                songs.push(song as IMusic.IMusicItem);
                if (isHydratedSong(song as IMusic.IMusicItem)) {
                    hydratedCount++;
                }
                if (isAlbumMissing(song as IMusic.IMusicItem)) {
                    albumMissingCount++;
                }
            }
            groups.push({ sheetId, songs, hydratedCount, albumMissingCount });
        } catch (error) {
            const normalizedError =
                error instanceof Error ? error : new Error(String(error));
            onError?.(sheetId, normalizedError);
            groups.push({
                sheetId,
                songs: [],
                hydratedCount: 0,
                albumMissingCount: 0,
                error: normalizedError.message || "加载失败",
            });
        }
    }

    return groups;
}

/**
 * 把分组结果拼接成一份曲目列表（保持各张歌单的顺序）。
 *
 * @param groups `collectSheetSongs` 的结果
 * @returns 拼接后的曲目（失败/空歌单不贡献条目）
 */
export function flattenSheetSongs(
    groups: readonly ISheetSongsGroup[],
): IMusic.IMusicItem[] {
    const songs: IMusic.IMusicItem[] = [];
    for (const group of groups ?? []) {
        if (!group?.songs?.length) {
            continue;
        }
        songs.push(...group.songs);
    }
    return songs;
}

/** 一张「没能贡献曲目」的歌单 */
export interface ISheetSongsIssue {
    sheetId: string;
    /** 失败原因（`MISSING_SHEET_MESSAGE` 表示歌单已被删除） */
    error: string;
}

/**
 * 汇总加载失败的歌单，供 UI 提示用户「聚合结果里少了哪些来源」。
 *
 * 为什么要单独做这一步：聚合是**静默**少数据的 —— 少一张歌单，用户只会看到
 * 数量比预期小，无从判断是「去重算多了」还是「来源没了」。
 * 空歌单不算 issue（它本来就没有曲目可贡献）。
 *
 * @param groups `collectSheetSongs` 的结果
 * @returns 失败分组（顺序与入参一致）；全部成功时为空数组
 *
 * @example
 * const issues = collectSheetSongsIssues(groups);
 * if (issues.length) {
 *     toast.warn(`有 ${issues.length} 个来源歌单已不可用，聚合结果未包含它们的曲目`);
 * }
 */
export function collectSheetSongsIssues(
    groups: readonly ISheetSongsGroup[],
): ISheetSongsIssue[] {
    const issues: ISheetSongsIssue[] = [];
    for (const group of groups ?? []) {
        if (!group) {
            continue;
        }
        if (typeof group.error === "string" && group.error.length > 0) {
            issues.push({ sheetId: group.sheetId, error: group.error });
        }
    }
    return issues;
}
