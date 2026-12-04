/**
 * @file renderer/core/like-sync/order-liked.ts
 * @description
 * 「我喜欢」列表的**顺序**：时间轴排序（一次拼接）+ 拖拽后的顺序应用。
 * 纯函数、零 IO、零 store —— `node:test` 里可以直接跑。
 *
 * ## ⚠️ 这里定义的顺序 ≠ 跨平台兜底优先级（两套东西，禁止互相引用）
 *
 * | | 本文件的 {@link LIKED_TIMELINE_PLATFORM_ORDER} | T05 的 `LIKE_FALLBACK_ORDER` |
 * | --- | --- | --- |
 * | 语义 | 「合并进本地列表时，各平台**按什么先后被一次性拼接**」 | 「这首歌在本平台放不了时，**先去哪个平台找替代音源**」 |
 * | 用途 | 决定列表里条目的展示顺序 | 决定取址链路的重试顺序 |
 * | 取值 | `wy → tx → kg → qishui → bodian`（= `LIKE_SYNC_PLATFORMS`，也是默认串行拉取顺序） | `tx → wy → kg → qishui → bodian`（跨平台匹配的顺序，T05 另建常量） |
 *
 * 两者**首元素就不同**（wy vs tx），因为它们的语义完全无关：
 * 时间轴顺序是「我先收藏了谁」，兜底顺序是「哪家更可能放得出来」。
 * 把两者合成一个常量，会让「改了兜底顺序 → 用户列表顺序莫名变化」这种事故变成可能，
 * 所以本文件**不引用、也不导出**任何兜底顺序常量（用例里有断言锁住这件事）。
 *
 * ## 时间轴顺序的定义（可预测、可复现）
 *
 * 1. **平台之间**：按 {@link LIKED_TIMELINE_PLATFORM_ORDER} 的先后拼接
 *    （该常量即 `LIKE_SYNC_PLATFORMS`，也就是 `runLikedMerge` 默认的串行拉取顺序）；
 *    不在常量里的平台排在最后，并**保持入参相对顺序**。
 * 2. **平台内部**：默认**保留平台返回的原始顺序**（那本身就是平台自己的时间轴：
 *    「我喜欢」接口一律按收藏时间倒序返回）；
 *    如果该平台的每条记录都带收藏时间（`likedAt` 毫秒时间戳），则按**时间倒序**
 *    （最新收藏在前，与本地「我喜欢」前置插入的展示语义一致），时间相同按原始下标。
 *    ⚠️ 只要有**一条**记录没有时间字段，就整家回退到原始顺序 —— 半排序 = 不稳定排序。
 * 3. **确定性**：排序比较器里一律带「入参下标」做兜底 tie-break，不依赖运行时
 *    `Array.prototype.sort` 的稳定性保证；同一份输入调两次，结果逐位置相同。
 *
 * ## 拖拽（用户完全自由排序）
 *
 * 拖拽结果通过 {@link applyLikedDisplayOrder} 套回**完整**列表后再落库：
 * - 只移动条目的位置，**不新增/不删除/不改造**任何条目（引用、id、重复标记全部原样）；
 * - 列表处于搜索过滤状态时，拖拽只重排**可见的那几条**，未显示的歌原地不动
 *   （直接把「过滤后的顺序」覆盖落库会把没显示的歌从歌单里删掉 —— 历史隐患，见下）。
 */

import type { ILikedMergeSongLike } from "./plan-liked-merge";
import { likedEntryKey } from "./plan-liked-merge";
import { LIKE_SYNC_PLATFORMS, type LikeSyncPlatform } from "./index";

/**
 * 「我喜欢」合并时的排序模式（目前只有时间轴一种）。
 *
 * 这不是兜底顺序常量（见文件头表格）；它只用来在结果对象里标注
 * 「这次落库用的是哪种顺序」，便于排查「顺序怎么没按预期」。
 */
export const LIKED_TIMELINE_ORDER_MODE = "timeline" as const;

/**
 * 时间轴拼接时的**默认**平台先后（= 默认的串行拉取顺序）。
 *
 * 取值来自 `LIKE_SYNC_PLATFORMS` 的拷贝而不是引用：白名单管「能不能读写」，
 * 这里管「按什么顺序拼」，两者语义不同，哪天白名单增删也不该悄悄改变列表顺序。
 *
 * ## ⚠️ 已被「平台♥️歌曲管理」弹窗的配置**取代**（仅作默认值保留）
 *
 * 1.2.0 起，合并时的拼接顺序来自弹窗里用户**拖拽定义的平台顺序**
 * （`platform-like-settings.ts` 的 `PLATFORM_LIKE_DEFAULT_ORDER` / `resolvePullPlatformOrder`），
 * 由 `runLikedMerge({ platformOrder })` 显式传入并覆盖本常量。
 *
 * **为什么仍保留本常量**：它是所有 `orderLikedItemsByTimeline(...)` /
 * `sortLikedTimelinePages(...)` 调用的**缺省值** —— 单测、以及「只要合并不要指定顺序」
 * 的调用方仍然依赖它；删掉会让这些调用点的行为变成「不排序」。所以**保留**，
 * 只是语义从「唯一顺序」降级为「未被用户配置覆盖时的默认顺序」。
 *
 * 为什么是 `wy` 打头：它与拉取顺序一致（先拉的先拼接）。
 *
 * ⚠️ **不要**把它和 T05 的 `LIKE_FALLBACK_ORDER`（跨平台兜底找音源的顺序，
 * 以 `tx` 打头）当成同一个常量 —— 两者首元素就不同，语义也毫不相干。
 */
export const LIKED_TIMELINE_PLATFORM_ORDER: readonly LikeSyncPlatform[] = Object.freeze([
    ...LIKE_SYNC_PLATFORMS,
]);

/**
 * 时间轴排序认识的最小条目结构（`IRemoteSong` / `IMusic.IMusicItem` 都天然满足）。
 */
export interface ILikedTimelineEntryLike extends ILikedMergeSongLike {
    /**
     * 平台侧的「收藏时间」（毫秒时间戳）。
     *
     * 目前五个适配器都**没有**统一提供这个字段（`IRemoteSong` 只有 `$raw`，
     * 各自的时间字段散落在平台原始对象里），所以运行时实际走的是
     * 「平台顺序 × 平台内返回顺序」。适配器哪天补上这个字段，排序自动按时间倒序，
     * 不需要改这里；字段名不同就用 {@link ILikedTimelineOptions.readTimestamp}。
     */
    likedAt?: number;
}

/** 一个平台的「我喜欢」页（只关心平台 key 与歌曲顺序） */
export interface ILikedTimelinePageLike<T extends ILikedTimelineEntryLike = ILikedTimelineEntryLike> {
    /** 平台 key（以它为准分组，不信任歌曲自带的 platform） */
    platform?: string;
    /** 歌曲（顺序 = 平台返回的原始时间轴） */
    songs?: readonly (T | null | undefined)[] | null;
}

/** 排序选项 */
export interface ILikedTimelineOptions<T extends ILikedTimelineEntryLike = ILikedTimelineEntryLike> {
    /** 覆盖平台先后（不传 = {@link LIKED_TIMELINE_PLATFORM_ORDER}；测试与特殊入口用） */
    platformOrder?: readonly string[];
    /** 是否允许按 `likedAt` 时间倒序（默认 `true`；`false` = 一律保留平台原始顺序） */
    respectLikedAt?: boolean;
    /** 读收藏时间（默认读 `song.likedAt`；适配器字段名不同时可注入） */
    readTimestamp?: (song: T) => number | undefined;
}

/** 平台 key 归一（只 trim + 小写，与 `plan-liked-merge` 同口径） */
function readPlatform(platform: unknown): string {
    return typeof platform === "string" ? platform.trim().toLowerCase() : "";
}

/**
 * 把入参的平台顺序整理成可比较的数组（去空白 / 小写 / 去重、保序）。
 *
 * @param order 原始顺序（可能为空）
 * @returns 归一后的顺序
 */
function normalizePlatformOrder(order: readonly string[] | null | undefined): string[] {
    const out: string[] = [];
    for (const item of order ?? []) {
        const key = readPlatform(item);
        if (!key || out.includes(key)) {
            continue;
        }
        out.push(key);
    }
    return out;
}

/**
 * 读一条记录的收藏时间（非法值一律当「没有」）。
 *
 * @param song 条目
 * @param reader 读取器
 * @returns 毫秒时间戳；缺失 / 非有限数 → `undefined`
 */
function readLikedAt<T extends ILikedTimelineEntryLike>(
    song: T,
    reader: (song: T) => number | undefined,
): number | undefined {
    const value = reader(song);
    return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * 平台内部的顺序：**要么整家按时间倒序，要么整家保留原始顺序**（不做半排序）。
 *
 * @param songs 平台返回的歌曲
 * @param respectLikedAt 是否允许按时间排序
 * @param reader 时间读取器
 * @returns 新数组（`songs` 的引用集合不变，元素引用不变）
 */
function orderWithinPlatform<T extends ILikedTimelineEntryLike>(
    songs: readonly T[],
    respectLikedAt: boolean,
    reader: (song: T) => number | undefined,
): T[] {
    if (!respectLikedAt || songs.length < 2) {
        return [...songs];
    }
    const times = songs.map((song) => readLikedAt(song, reader));
    if (times.some((time) => time === undefined)) {
        // 有任意一条没有时间 → 整家回退原始顺序（有时间的排前面会是「不稳定排序」）
        return [...songs];
    }
    const indexed = songs.map((song, index) => ({ song, index, time: times[index] as number }));
    indexed.sort((a, b) => b.time - a.time || a.index - b.index);
    return indexed.map((entry) => entry.song);
}

/**
 * 把各平台的「我喜欢」页按**时间轴**排好（平台先后 + 平台内顺序）。
 *
 * 纯函数：不修改入参，返回新的页对象与新数组；元素引用不变。
 *
 * @param pages 各平台结果（顺序 = 拉取顺序，仅作为「未知平台」的 tie-break）
 * @param options 排序选项
 * @returns 排好序的页（只包含入参里真实存在的页）
 */
export function sortLikedTimelinePages<
    T extends ILikedTimelineEntryLike,
    P extends ILikedTimelinePageLike<T>,
>(
    pages: readonly (P | null | undefined)[] | null | undefined,
    options: ILikedTimelineOptions<T> = {},
): P[] {
    const order = normalizePlatformOrder(options.platformOrder ?? LIKED_TIMELINE_PLATFORM_ORDER);
    const respectLikedAt = options.respectLikedAt !== false;
    const reader = options.readTimestamp ?? ((song: T) => song.likedAt);

    /** 平台 rank：认识的按常量顺序，不认识的统一排在最后 */
    const rankOf = (platform: string): number => {
        const index = order.indexOf(platform);
        return index === -1 ? order.length : index;
    };

    const decorated: Array<{ page: P; index: number; rank: number }> = [];
    (pages ?? []).forEach((page, index) => {
        if (!page) {
            return;
        }
        decorated.push({ page, index, rank: rankOf(readPlatform(page.platform)) });
    });

    // 显式带下标 tie-break：不依赖运行时 sort 的稳定性
    decorated.sort((a, b) => a.rank - b.rank || a.index - b.index);

    return decorated.map(({ page }) => {
        const songs = (page.songs ?? []).filter(
            (song): song is T => Boolean(song),
        );
        const ordered = orderWithinPlatform<T>(songs, respectLikedAt, reader);
        if (ordered.length === songs.length && ordered.every((song, i) => song === songs[i])) {
            return page;
        }
        // 只替换 `songs`，页上的其它字段（`available` / `total` …）原样保留
        return { ...page, songs: ordered } as P;
    });
}

/**
 * 把各平台的「我喜欢」**一次性拼接**成最终展示顺序。
 *
 * 与 `runLikedMerge` 的落库顺序同源：平台先后 → 平台内顺序。
 *
 * @param pages 各平台结果
 * @param options 排序选项
 * @returns 拼接后的条目（引用保持不变）
 */
export function orderLikedTimeline<
    T extends ILikedTimelineEntryLike,
    P extends ILikedTimelinePageLike<T>,
>(
    pages: readonly (P | null | undefined)[] | null | undefined,
    options: ILikedTimelineOptions<T> = {},
): T[] {
    const out: T[] = [];
    for (const page of sortLikedTimelinePages<T, P>(pages, options)) {
        for (const song of page.songs ?? []) {
            if (song) {
                out.push(song as T);
            }
        }
    }
    return out;
}

/**
 * 把**一整份列表**（本地已有 + 本次新增）按时间轴顺序重排。
 *
 * ## 为什么需要它（合并之后的「乱」）
 *
 * `runLikedMerge` 只把 `toAdd` 按平台顺序排好，然后 `addMusicToSheet` 把这一块**前插**进
 * 本地列表 —— **已经在本地的条目原地不动**。于是合并后的整表形如
 * `[wy新][tx新][kg新][本地的 wy][本地的 tx][本地的 wy]`：平台块交错，用户看到的就是
 * 「顺序变乱了」（不是排序函数崩了，而是**从头到尾没人对整表排过**）。
 *
 * 本函数补上这一步：把整表按「平台先后 → 平台内保留当前相对顺序」重新拼接，
 * 由调用方在**合并成功后**落库（见 `merge-liked.ts` 的 `writeOrder`）。
 *
 * ## 与拖拽的关系
 *
 * 拖拽是「完全自由排序」，落库的即是用户看到的顺序；本函数**只在合并那一刻**跑一次
 * （产品决策「一次拼接 + 完全自由拖」）。合并之后再拖，不再有任何东西把它排回去。
 *
 * ## 语义（与 {@link orderLikedTimeline} 对齐）
 *
 * - 认识的平台按 {@link LIKED_TIMELINE_PLATFORM_ORDER} 拼接；
 * - **平台内部保持入参的相对顺序**（`likedAt` 在这一层没有意义：条目已经是最终结果，
 *   再按时间排会把用户之前拖出来的顺序打散）；
 * - 不认识的平台排在最后，并保持入参相对顺序；
 * - 元素引用、数量不变（纯重排，绝不丢条目 / 不造新 id）。
 *
 * @param items 整份列表（顺序 = 当前展示顺序）
 * @param options `platformOrder` 覆盖平台先后（不传 = {@link LIKED_TIMELINE_PLATFORM_ORDER}）
 * @returns 新数组（元素引用与入参相同，长度相同）
 */
export function orderLikedItemsByTimeline<T extends ILikedMergeSongLike>(
    items: readonly (T | null | undefined)[] | null | undefined,
    options: { platformOrder?: readonly string[] } = {},
): T[] {
    const order = normalizePlatformOrder(options.platformOrder ?? LIKED_TIMELINE_PLATFORM_ORDER);
    const list = (items ?? []).filter((item): item is T => Boolean(item));

    /** 认识的平台各一个桶（下标 = rank），不认识的统一进末尾桶 */
    const buckets: T[][] = order.map(() => []);
    const unknown: T[] = [];

    for (const item of list) {
        const rank = order.indexOf(readPlatform(item?.platform));
        if (rank === -1) {
            unknown.push(item);
        } else {
            buckets[rank].push(item);
        }
    }

    const out: T[] = [];
    for (const bucket of buckets) {
        for (const item of bucket) {
            out.push(item);
        }
    }
    for (const item of unknown) {
        out.push(item);
    }
    return out;
}

/**
 * 读出列表的「顺序键」序列（`platform:id`，与 `MusicList.getMusicSelectionKey` 同口径）。
 *
 * @param items 条目
 * @returns 键序列（缺字段的条目会得到 `:id` / `platform:` 这种不会撞正常条目的键）
 */
export function readLikedOrderKeys(
    items: readonly ILikedMergeSongLike[] | null | undefined,
): string[] {
    return (items ?? []).filter((item) => Boolean(item)).map((item) => likedEntryKey(item));
}

/**
 * 把「用户拖拽后的顺序」套回完整列表。
 *
 * ## 为什么不能直接把拖拽结果落库
 *
 * `MusicList` 的拖拽回调给出的 `newData` 是**当前展示的那份数组**重排的结果。
 * 而「我喜欢」页有一个搜索过滤（`Body` 的 `filterMusicList`）：过滤状态下拖一行，
 * `newData` 只包含被过滤出来的那些歌 —— 直接整体覆盖落库，未显示的歌就**从歌单里消失了**。
 * 这个函数把「可见子集的新顺序」套回完整列表：可见项按新顺序重排，
 * **隐藏项原地不动**（绝对位置不变），于是：
 *
 * - 拖拽**不可能**丢条目（输出长度恒等于 `current.length`）；
 * - 拖拽**不可能**造出新 id（输出元素全部来自 `current`，引用逐个相同）；
 * - `orderedKeys` 里出现了 `current` 没有的键 → 直接忽略（防「别处传来的脏顺序」）。
 *
 * @param current 完整列表（**不是**过滤后的那份）
 * @param orderedKeys 拖拽后的顺序键（通常来自 `newData.map(getMusicSelectionKey)`）
 * @returns 新数组（元素引用与 `current` 相同，长度相同）
 */
export function applyLikedDisplayOrder<T extends ILikedMergeSongLike>(
    current: readonly (T | null | undefined)[] | null | undefined,
    orderedKeys: readonly string[] | null | undefined,
): T[] {
    const items = (current ?? []).filter((item): item is T => Boolean(item));

    /** 键 → 该键在列表里的下标队列（同一键出现多次时逐个消费，不丢重复条目） */
    const queues = new Map<string, number[]>();
    items.forEach((item, index) => {
        const key = likedEntryKey(item);
        const queue = queues.get(key) ?? [];
        queue.push(index);
        queues.set(key, queue);
    });

    /** 目标顺序对应的「原下标」序列 */
    const wanted: number[] = [];
    const used = new Set<number>();
    for (const key of orderedKeys ?? []) {
        const queue = queues.get(key);
        if (!queue || queue.length === 0) {
            // 列表里没有这个键：忽略（绝不凭空造条目）
            continue;
        }
        const index = queue.shift() as number;
        if (used.has(index)) {
            continue;
        }
        used.add(index);
        wanted.push(index);
    }

    // 所有条目都在目标顺序里 → 就是一次纯重排，直接返回（最常见：未过滤时拖拽）
    if (used.size === items.length) {
        return wanted.map((index) => items[index]);
    }

    /**
     * 有隐藏项（搜索过滤中）：把可见项的新顺序填回它们**原来的位置**，
     * 隐藏项原地不动。这样既实现了「可见的那几行换了位置」，
     * 又保证整体条目集合与位置守恒（不会把不可见的歌挤到列表末尾）。
     */
    const result: T[] = new Array<T>(items.length);
    const visibleSlots = [...used].sort((a, b) => a - b);
    visibleSlots.forEach((slot, offset) => {
        result[slot] = items[wanted[offset]];
    });
    for (let index = 0; index < items.length; index++) {
        if (!used.has(index)) {
            result[index] = items[index];
        }
    }
    return result;
}