/**
 * @file renderer/core/like-sync/liked-source.ts
 * @description
 * 「我喜欢」列表**「平台」列**的取值规则：这首歌的喜欢**来自 / 同步到了哪个平台**。
 *
 * ## 为什么要有这个文件（产品口径）
 *
 * 「我喜欢」里现在有两类条目：
 * 1. 用户在本机自己点♥️收藏的（`platform` = 歌曲自身平台）；
 * 2. 「拉取平台我喜欢」合并进来的（同样带平台，但**平台侧本来就存着这条收藏**）。
 *
 * 用户要求用**平台图标**一眼看出「这条到底同步到了哪家」。三条判定规则：
 *
 * | 情况 | 显示 |
 * | --- | --- |
 * | a) 已同步到某个具体平台（合并来的 / 上次同步成功过） | 那个平台的图标 |
 * | b) 在 MD / F 新点♥️且同步成功 | **目标平台**的图标（跨平台兜底成功时是兜底到的那家） |
 * | c) 没同步到任何平台（未登录 / 开关关闭 / 不支持 / 失败） | **MeloDock 自己**的图标 |
 *
 * ## 三个数据来源的优先级（先命中先返回）
 *
 * 1. **条目自带标记** {@link LIKED_SOURCE_MARKER_KEY}（`$likeSource`）——
 *    合并写入时给新条目打上的「来源平台」。这是**唯一随条目落库**的一份（见下）；
 * 2. **同步记录**（{@link import("./liked-source-record") 小表}）——
 *    `platform:id → 上次同步落地的平台`，由 `syncFavoriteBatchToPlatform` 在每次同步结束后写；
 *    它能覆盖「跨平台兜底落到了别家」这种情况（标记只知道来源平台，不知道兜底结果）；
 * 3. **条目自身的 `platform`**（前两家都没有时的回落，覆盖本功能上线前的老数据）；
 * 4. 都不认识 → {@link LIKE_SOURCE_MD}（MeloDock 图标，规则 c）。
 *
 * ## 标记能不能随条目落库？（结论：能，但只对「新条目」有效）
 *
 * - 曲目本体存在 IndexedDB 的 `musicStore`（`addMusicToSheet` 把整个对象 `bulkPut`），
 *   **字符串键会被结构化克隆保留**；只有 `Symbol` 键会被丢弃（`backend/index.ts:342-349`
 *   的 `timeStamp` 注释就是这条踩坑记录）。所以 `$likeSource` 这个字符串键**会落库**；
 * - ⚠️ 但 `addMusicToSheet` 对**已经存在于 `musicStore` 的同一条目**只做引用计数 +1，
 *   **不会覆盖字段** —— 所以「本来就在别的歌单里」的同一首歌拿不到标记，会回落到第 2/3 条；
 * - 另外 `updateSheetMusicOrder` 只写 `{platform, id}` 的 thin refs，不碰 `musicStore`，
 *   所以拖拽排序不会把标记冲掉。
 *
 * 结论：标记够用，**不需要**为它新造一套持久化；「上次同步落到哪家」那类纯运行期信息
 * 交给 `liked-source-record.ts` 的小表（与 `fallback-mirror` 同款 localStorage 单例）。
 *
 * ## 纯函数、零 IO
 *
 * 本文件不摸 `window` / Dexie / i18n，`node:test` 里可直接跑；
 * 「同步记录」与「认识的平台集合」都由调用方注入（见 {@link ILikedSourceResolveOptions}）。
 */

import { FAVORITE_SHEET_ID } from "@/common/constant";

import { LIKE_SYNC_PLATFORMS, type LikeSyncPlatform } from "./index";

/**
 * 「没有同步到任何平台」的取值。
 *
 * 用一个明确的常量而不是空串 / `undefined`：UI 与用例都要能断言「这条就是 MD」，
 * 而空串在 `if (!platform)` 里和「读不到」无法区分。
 */
export const LIKE_SOURCE_MD = "md" as const;

/** 「平台」列的取值（五家能写「我喜欢」的平台 + {@link LIKE_SOURCE_MD}） */
export type LikedSourceBadge = LikeSyncPlatform | typeof LIKE_SOURCE_MD;

/**
 * 条目上表示「这条喜欢来自 / 同步到哪个平台」的**字符串键**。
 *
 * ⚠️ 必须是字符串键（不能是 Symbol）：IndexedDB 的结构化克隆会**直接丢弃 Symbol 键**，
 * 而 `musicStore` 存的是整个曲目对象（见文件头）。
 */
export const LIKED_SOURCE_MARKER_KEY = "$likeSource";

/**
 * 「平台」列认识的平台顺序。
 *
 * 取 `LIKE_SYNC_PLATFORMS` 的副本：白名单管「能不能写」，这里管「能不能显示」，
 * 两者语义不同 —— 哪天白名单扩了（例如酷狗写能力上线），这里跟着扩就好；
 * 但**不要**把它和 `LIKED_TIMELINE_PLATFORM_ORDER` / `LIKE_FALLBACK_ORDER` 混用，
 * 那两套是「拼接顺序」与「兜底顺序」，跟显示无关。
 */
export const LIKED_SOURCE_PLATFORMS: readonly LikeSyncPlatform[] = Object.freeze([
    ...LIKE_SYNC_PLATFORMS,
]);

/** 「平台」列能读的最小条目结构（`IMusic.IMusicItem` 天然满足） */
export interface ILikedSourceItemLike {
    /** 歌曲自身平台（`wy` / `tx` / `kg` / 本地 / 插件名 …） */
    platform?: string;
    /** 平台内 id */
    id?: string;
    /** 其余字段（`$likeSource` 等标记就挂在这里） */
    [key: string]: unknown;
}

/** {@link resolveLikedSourcePlatform} 的可选参数 */
export interface ILikedSourceResolveOptions {
    /**
     * 读「上次同步落地的平台」。
     *
     * 生产传 `getLikedSourcePlatformRecord`（见 `liked-source-record.ts`）；
     * 不传 = 不查同步记录（只靠标记 + 歌曲自身平台）。
     *
     * @param songKey `platform:id`（{@link likedSourceSongKey}）
     * @returns 平台 key / `md` / 空（无记录）
     */
    readRecord?: (songKey: string) => string | null | undefined;
    /** 认识的平台（默认 {@link LIKED_SOURCE_PLATFORMS}；单测可注入更小的集合） */
    knownPlatforms?: readonly string[];
}

/**
 * 平台 key 归一：trim + 小写。
 *
 * 与 `plan-liked-merge` / `order-liked` 的 `readPlatform` 同口径（只做这两种变换，
 * 不做别名映射 —— `netease` → `wy` 那种转换在图标层已经由 `nativeLogos` 兜住）。
 *
 * @param value 原始值
 * @returns 归一后的 key（非字符串 / 空 → `""`）
 */
function readPlatformKey(value: unknown): string {
    return typeof value === "string" ? value.trim().toLowerCase() : "";
}

/**
 * 把归一后的平台 key 收窄到**认识的集合**里（含 {@link LIKE_SOURCE_MD}）。
 *
 * @param value 原始值（脏数据允许）
 * @param known 认识的平台集合（归一后比较）
 * @returns 认识 → 归一后的 key；否则 `""`
 */
function narrowPlatform(
    value: unknown,
    known: readonly string[],
): string {
    const key = readPlatformKey(value);
    if (!key) {
        return "";
    }
    if (key === LIKE_SOURCE_MD) {
        return LIKE_SOURCE_MD;
    }
    return known.includes(key) ? key : "";
}

/**
 * 归一认识的平台集合（去空、小写、去重、保序）。
 *
 * @param knownPlatforms 调用方给的集合（不传 → {@link LIKED_SOURCE_PLATFORMS}）
 * @returns 归一后的集合
 */
function normalizeKnownPlatforms(knownPlatforms?: readonly string[]): string[] {
    const out: string[] = [];
    for (const platform of knownPlatforms ?? LIKED_SOURCE_PLATFORMS) {
        const key = readPlatformKey(platform);
        if (!key || key === LIKE_SOURCE_MD || out.includes(key)) {
            continue;
        }
        out.push(key);
    }
    return out;
}

/**
 * 「平台」列用来查同步记录的键：`platform:id`。
 *
 * 与 `MusicList.getMusicSelectionKey` / `plan-liked-merge.likedEntryKey` 同口径 ——
 * 三处必须一致，否则「点♥️时记下的那条」和「渲染时查的那条」对不上。
 *
 * @param item 条目
 * @returns 键（缺字段时退化成 `:id` / `platform:`，不会撞正常条目）
 */
export function likedSourceSongKey(
    item: { platform?: string; id?: string } | null | undefined,
): string {
    return `${readPlatformKey(item?.platform)}:${typeof item?.id === "string" ? item.id.trim() : ""}`;
}

/**
 * 把任意值归一成「平台」列认识的取值。
 *
 * @param value 原始值
 * @param knownPlatforms 认识的平台（不传 → {@link LIKED_SOURCE_PLATFORMS}）
 * @returns `wy` / … / `md`；不认识 → `""`
 */
export function normalizeLikedSourcePlatform(
    value: unknown,
    knownPlatforms?: readonly string[],
): string {
    return narrowPlatform(value, normalizeKnownPlatforms(knownPlatforms));
}

/**
 * **「平台」列的取值（唯一入口）**。
 *
 * 判定顺序（先命中先返回，见文件头）：
 * 1. 条目上的 `$likeSource` 标记；
 * 2. 同步记录（`options.readRecord`）；
 * 3. 条目自身的 `platform`（若在认识的集合里）；
 * 4. {@link LIKE_SOURCE_MD}。
 *
 * @param item 条目（`IMusic.IMusicItem` 天然满足）
 * @param options 可选：读同步记录 / 认识的平台集合
 * @returns 一定非空的平台 key（最差是 `md`）
 */
export function resolveLikedSourcePlatform(
    item: ILikedSourceItemLike | null | undefined,
    options: ILikedSourceResolveOptions = {},
): string {
    const known = normalizeKnownPlatforms(options.knownPlatforms);

    const marked = narrowPlatform(item?.[LIKED_SOURCE_MARKER_KEY], known);
    if (marked) {
        return marked;
    }

    if (typeof options.readRecord === "function") {
        let record: string | null | undefined;
        try {
            record = options.readRecord(likedSourceSongKey(item));
        } catch {
            // 记录是「锦上添花」：读挂了就当没有，绝不因此让列表崩掉
            record = null;
        }
        const recorded = narrowPlatform(record, known);
        /**
         * ⚠️ **记录为 `md` 时不能直接返回**。
         *
         * `syncFavoriteBatchToPlatform` 在同步失败（未登录 / 不支持 / 网络失败）时会把
         * `landed ?? md` 记成 `md` —— 那只是「上一次没写进平台」，不代表这条歌**没有来源平台**。
         * 一条从网易云「我喜欢」拉取合并进来的歌，`item.platform` 明明就是 `wy`，
         * 若让这条 `md` 记录压过它，「平台」列就会把它误显示成 MeloDock（用户反馈的
         * 「拉取回来的歌大量被误判成 MD」）。
         *
         * 因此：**只有当记录是「一个具体平台」时才用它**；记录为 `md` 时继续往下走，
         * 用条目自身的平台兜底，最终只有「真正无平台来源」（自身平台也不认识）才归 `md`。
         */
        if (recorded && recorded !== LIKE_SOURCE_MD) {
            return recorded;
        }
    }

    const own = narrowPlatform(item?.platform, known);
    return own || LIKE_SOURCE_MD;
}

/**
 * 给条目打上「这条喜欢来自 / 同步到哪个平台」的标记（浅拷贝，不改入参）。
 *
 * - 平台不认识（本地音乐 / 插件音源 / 脏值）→ **原样返回**（不打标记，届时按规则回落）；
 * - 打的是**新的浅拷贝**：合并进来的条目是适配器产的对象，不该被就地改字段。
 *
 * @param song 条目
 * @param platform 平台 key（不传 → 用 `song.platform`）
 * @returns 带标记的新对象（不需要标记时是入参本身）
 */
export function withLikedSourcePlatform<T extends ILikedSourceItemLike>(
    song: T,
    platform?: string,
): T {
    if (!song) {
        return song;
    }
    const resolved = normalizeLikedSourcePlatform(platform ?? song.platform);
    if (!resolved) {
        return song;
    }
    return { ...song, [LIKED_SOURCE_MARKER_KEY]: resolved } as T;
}

/**
 * 当前列表要不要挂「平台」列（只有「我喜欢」挂）。
 *
 * 判定只看 id：平台歌单 / 专辑 / 榜单 / 最近播放 / feed 的 id 是平台侧数字或短串，
 * 语义上也**不该**给别人的列表标「这条喜欢同步到哪」。
 *
 * @param sheetId 当前歌单 id
 * @param favoriteSheetId 「我喜欢」的 id（默认 {@link FAVORITE_SHEET_ID}）
 * @returns 是否挂载
 */
export function shouldShowLikedSourceColumn(
    sheetId?: string | null,
    favoriteSheetId: string = FAVORITE_SHEET_ID,
): boolean {
    if (typeof sheetId !== "string" || !sheetId) {
        return false;
    }
    return sheetId === favoriteSheetId;
}