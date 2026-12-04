/**
 * @file renderer/core/recommend/pipeline.ts
 * @description
 * 刷歌的编排层（**纯编排，零 Dexie / 零 IPC**）：画像 → 候选 → 排序 → 一批。
 *
 * ## 为什么单独一层
 *
 * `index.ts` 要 import Dexie 与 `PlatformAdapter`（渲染进程 / IPC），
 * 于是它在 Node 里跑不起来，单测也就没法覆盖「冷启动怎么走」「过滤漏没漏」。
 * 把编排拆到这里、依赖全部走端口后，`npm test` 可以用内存依赖把整条链路跑一遍 ——
 * 探针与单测验证的就是线上那份逻辑。
 *
 * ## 冷启动
 *
 * `profile.totalPlays === 0`（新用户 / 刚清库）时不硬推：用「我喜欢」当种子。
 * 用户原话「我当前收藏的歌单、导入的歌曲只能作为参考」—— 所以在**有**播放历史时
 * 收藏**不参与**推荐；只有完全没有画像时才拿它兜底，避免刷歌页一片空白。
 *
 * ## 熟悉歌曲配比（三档刷歌模式）
 *
 * 「熟悉 / 均衡 / 探索」三档的**唯一**区别是「一批里掺几首用户已经收藏过的歌」。
 * 池子（我喜欢 + 收藏歌单 + 订阅歌单）由渲染层查库拼好传进来（`familiarPool`），
 * 本层保持零 Dexie、零 IPC；配比本身是纯函数 `isFamiliarSlot`（有单测钉住位置）。
 * 不传 `familiarRatio` 或池子为空时，行为与没有这个特性时**完全一致**。
 *
 * ## 配比的「全局序号」
 *
 * 配比是「每 30 首里 N 首」，而补歌是一小批一小批拉的（见 `INextBatchOptions.familiarOffset`）。
 * 每一批都从 0 起算的话，30 首的尺度会被切成很多独立小窗，实际掺进去的比例
 * 永远低于档位说明。所以调用方把「本会话已生成多少首」传进来，配比按全局序号算。
 */

import { splitArtists } from "@shared/platform-adapter/main/normalize";
import { expandCandidates } from "./candidates";
import { REC } from "./consts";
import { songKey, songKeyOf } from "./keys";
import { artistWeightOf, buildUserProfile } from "./profile";
import type { IUserProfile } from "./profile";
import { rankSongs } from "./rank";
import type { IRecommendDeps } from "./ports";

/** 一批刷歌候选（**给 UI 的唯一数据结构**） */
export interface IRecommendBatch {
    /** 本批歌曲（已按加权随机 + 连出约束排好序） */
    songs: IMusic.IMusicItem[];
    /** 这批用了哪些歌手（调试/展示用） */
    artists: string[];
    /**
     * 是否走了冷启动（画像为空 → 用「我喜欢」兜底）。
     *
     * UI 可以据此显示一句「先听听你收藏的，听几首我就知道你喜欢什么了」。
     */
    coldStart: boolean;
    /**
     * 候选池不够、最后用「我喜欢」补了位。
     *
     * 与 `coldStart` 不同：这是**有画像**但扩展回来的候选不足（网络失败 / 冷门歌手）。
     */
    fellBackToFavorites: boolean;
    /** 本次使用的画像（UI 想展示「依据你的口味」时直接读，不必再算一遍） */
    profile: IUserProfile;
    /**
     * 本批实际掺进多少首熟悉歌曲（0 = 没掺 / 池子为空）。
     *
     * 冷启动分支下整批本来就是「我喜欢」兜底，所以它等于 `songs.length`。
     */
    familiarCount: number;
}

/**
 * 熟悉歌曲配比：每 `den` 首里掺 `num` 首。
 *
 * 存分子分母而不是 0.333 这样的小数：`1/3` 在浮点里是 0.3333…，
 * 用它去算「第几首该是熟悉的」会攒误差（30 首本应 10 首，算出来可能是 9 或 11）。
 */
export interface IFamiliarRatio {
    /** 分子：每 den 首里掺几首熟悉歌曲 */
    num: number;
    /** 分母 */
    den: number;
}

/**
 * 第 `index` 首（0-based）该不该是「熟悉歌曲」。
 *
 * 用**差分**（前 index+1 首的累计应有数 - 前 index 首的累计应有数）判断，
 * 而不是维护一个「攒到 1 就掺一首」的累加器：累加器遇到浮点/取整就会攒误差，
 * 30 首本该 10 首，实际可能出 9 首或 11 首。
 *
 * 副作用（有意为之）：这样得到的是**均匀铺开**的节拍而不是「前 num 首连在一起」，
 * 用户听感上是「隔几首来一首耳熟的」，不是「先熟后生」。
 *
 * @param index 0-based 位置
 * @param ratio 配比
 * @returns 该位置该放熟悉歌曲返回 `true`
 */
export function isFamiliarSlot(index: number, ratio: IFamiliarRatio): boolean {
    const num = Math.floor(ratio?.num ?? 0);
    const den = Math.floor(ratio?.den ?? 0);
    // 配比非法（0 首 / 分母为 0 / 脏值）一律当作「不掺」：
    // 除零得到 NaN 会让整批判断统统变成 false，行为不可预期，不如显式挡掉。
    if (!(num > 0) || !(den > 0)) {
        return false;
    }
    // 负下标没有语义（调用方永远从 0 开始），夹到 0 避免算出怪结果
    const safeIndex = index > 0 ? Math.floor(index) : 0;
    return (
        Math.floor(((safeIndex + 1) * num) / den) > Math.floor((safeIndex * num) / den)
    );
}

/** `runNextBatch` 的选项 */
export interface INextBatchOptions {
    /**
     * 需要排除的歌曲键（`platform|musicId`，调用方传当前队列）。
     *
     * 键格式必须用 `keys.songKey()` 生成 —— 用 `platform:id` 传进来会一条都排不掉。
     */
    exclude?: ReadonlySet<string>;
    /** 直接注入画像（省一次算；探针/缓存用） */
    profile?: IUserProfile;
    /**
     * 熟悉歌曲池（用户「我喜欢」+ 收藏歌单 + 订阅歌单里的歌），
     * 由调用方在渲染层查库拼好传进来（`core` 不碰歌单表）。
     */
    familiarPool?: readonly IMusic.IMusicItem[];
    /** 熟悉歌曲配比；缺省或池子为空 = 不掺，行为与现在完全一致 */
    familiarRatio?: IFamiliarRatio;
    /**
     * 配比的起始序号（0-based）：本批第 0 首在**整个刷歌序列**里的位置。
     *
     * 每批 5 首补歌时，五首一批的批次如果各自从 0 起算，「每 30 首 20 首熟悉」
     * 会被切成六个独立小窗，实际比例严重偏低（5 首里只掺 3 首 = 60%）。
     * 调用方把「本会话已经生成过多少首」传进来，配比才能在 30 首的尺度上成立。
     *
     * 缺省 0 = 每批独立起算（旧行为，单批调用方不受影响）。
     */
    familiarOffset?: number;
    /**
     * 直接指定的候选歌曲（本地「刷歌候选池」）。
     *
     * 给了就用它**替换平台扩展**：顺序就是调用方排好的顺序（按标签权重），
     * 不再过 `rankSongs` —— 那一步会按歌手权重重新加权 + 随机出队，
     * 正好会把这层排序打散。
     *
     * 只做黑名单过滤与批内去重；数量不足时由熟悉歌 / 收藏兜底补齐。
     * 缺省或过滤后为空 = 回落到原来的「歌手/专辑扩展」路径。
     */
    candidateSongs?: readonly IMusic.IMusicItem[];
}

/**
 * 把「我喜欢」变成一批（冷启动 / 兜底共用）。
 *
 * @param deps 依赖
 * @param size 条数
 * @param blocked 需要排除的键
 * @returns 歌曲（可能为空）
 */
async function batchFromFavorites(
    deps: IRecommendDeps,
    size: number,
    blocked: ReadonlySet<string>,
): Promise<IMusic.IMusicItem[]> {
    // 多取几首：收藏里可能有已 dislike 的、或调用方要排除的
    const favorites = await deps.favorites.loadFavorites(size * 2);
    const usable = (favorites ?? []).filter((song) => {
        if (!song?.platform || !song?.id) {
            return false;
        }
        return !blocked.has(songKey(song.platform, String(song.id)));
    });
    const random = deps.random ?? Math.random;
    // 冷启动没有画像权重 → 全员等权（`artistWeightOf` 恒返回 1，即均匀随机）
    return rankSongs(usable, {
        size,
        artistWeightOf: () => 1,
        random,
    });
}

/**
 * 熟悉歌曲池的过滤：丢掉脏数据、黑名单里的、以及池内重复。
 *
 * 这里的口径和候选层（`candidates.ts`）**有意不同**：候选层要求
 * `isSheetPlatform(platform)`（要能走内置适配器去网络扩展），而池子是用户自己
 * 收藏的歌 —— 本地文件 / 插件源的歌也能直接进播放队列，不该被刷掉。
 *
 * @param pool 调用方拼好的池子
 * @param blocked 黑名单键（`exclude` + dislike 合并后的集合）
 * @returns 可用的池子（顺序不变）
 */
function filterFamiliarPool(
    pool: readonly IMusic.IMusicItem[] | undefined,
    blocked: ReadonlySet<string>,
): IMusic.IMusicItem[] {
    const seen = new Set<string>();
    const usable: IMusic.IMusicItem[] = [];
    for (const song of pool ?? []) {
        if (!song?.platform || !song?.id) {
            continue;
        }
        const key = songKeyOf(song);
        // 池子来自「我喜欢」/ 收藏歌单 / 订阅歌单，**必然**和当前队列、dislike 有交集：
        // 不过这一道，用户点过不喜欢的歌会以「熟悉」的身份堂堂正正地重新混回来。
        if (blocked.has(key) || seen.has(key)) {
            continue;
        }
        seen.add(key);
        usable.push(song);
    }
    return usable;
}

/**
 * 过滤调用方直接给的候选（本地刷歌池）。
 *
 * 与 `filterFamiliarPool` 的区别：这里的顺序**有意义**（调用方按标签权重排过），
 * 所以只过滤、不重排。黑名单包含 dislike 与 `exclude`（当前队列 / 最近听过的）。
 *
 * @param songs 调用方给的候选
 * @param blocked 黑名单键
 * @returns 可用候选（保持原顺序、批内去重）
 */
function normalizeCandidateSongs(
    songs: readonly IMusic.IMusicItem[] | undefined,
    blocked: ReadonlySet<string>,
): IMusic.IMusicItem[] {
    const seen = new Set<string>();
    const usable: IMusic.IMusicItem[] = [];
    for (const song of songs ?? []) {
        if (!song?.platform || !song?.id) {
            continue;
        }
        const key = songKeyOf(song);
        if (blocked.has(key) || seen.has(key)) {
            continue;
        }
        seen.add(key);
        usable.push(song);
    }
    return usable;
}

/**
 * Fisher-Yates 原地打散（用注入的随机源，单测能复现）。
 *
 * @param items 待打散的数组（原地修改并返回）
 * @param random 随机源（`[0, 1)`）
 * @returns 打散后的同一个数组
 */
function shuffleInPlace<T>(items: T[], random: () => number): T[] {
    for (let index = items.length - 1; index > 0; index -= 1) {
        const raw = Math.floor(random() * (index + 1));
        // 注入的随机源可能返回 1（越界）或 NaN（脏值），夹一下：
        // 换成 undefined 换来的是队列里凭空多出一首空歌，比「这一轮不换」糟得多。
        const target = raw >= 0 && raw <= index ? raw : 0;
        const swapped = items[index];
        items[index] = items[target];
        items[target] = swapped;
    }
    return items;
}

/**
 * 按配比把熟悉歌曲掺进推荐批次。
 *
 * 填充规则（逐位决定，两边互相兜底）：
 * - 该位是「熟悉位」→ 先从池子取，池子空了就取推荐歌；
 * - 该位是「新歌位」→ 先取推荐歌，推荐用完了就退到池子；
 * - 两边都空 → 后面的位也没有意义了，直接收尾（**不用别的东西硬凑重复歌曲**）。
 *
 * 因此最终长度可能略小于 `size`，而且某一边提前取空时另一边的占比会自然升高 ——
 * 这是刻意的：少了「熟悉」就多推新歌，总比整批短一截或者塞重复歌曲好。
 *
 * @param recommendSongs 原有逻辑生成的推荐批次
 * @param familiarPool 已过滤的熟悉歌曲池
 * @param ratio 配比
 * @param size 目标条数
 * @param offset 配比的起始序号（本批第 0 首在整个刷歌序列里的位置，见 `INextBatchOptions.familiarOffset`）
 * @param random 随机源
 * @returns 掺好的批次 + 实际掺进多少首熟悉歌曲
 */
function mixFamiliarSongs(
    recommendSongs: readonly IMusic.IMusicItem[],
    familiarPool: IMusic.IMusicItem[],
    ratio: IFamiliarRatio,
    size: number,
    offset: number,
    random: () => number,
): { songs: IMusic.IMusicItem[]; familiarCount: number } {
    /**
     * 偏移归一化：负数没有语义（序列不会往回走），`NaN` / `Infinity` 会让
     * `isFamiliarSlot` 一路退化到 0 —— 与其让脏值悄悄改变配比，不如显式夹掉。
     */
    const safeOffset = Number.isFinite(offset) ? Math.max(0, Math.floor(offset)) : 0;
    const pool = shuffleInPlace([...familiarPool], random);
    const songs: IMusic.IMusicItem[] = [];
    // 同一批里绝不出重复：池子和推荐批次可能命中同一首歌（用户收藏了也在推）
    const used = new Set<string>();
    const recommendSide = { cursor: 0 };
    const familiarSide = { cursor: 0 };
    let familiarCount = 0;

    /**
     * 从某一侧取下一首没被用过的歌。
     *
     * @param source 该侧的队列
     * @param side 该侧的光标（取过后前进，取不到也不回退，避免死循环）
     * @returns 歌曲；取空返回 `null`
     */
    const takeFrom = (
        source: readonly IMusic.IMusicItem[],
        side: { cursor: number },
    ): IMusic.IMusicItem | null => {
        while (side.cursor < source.length) {
            const song = source[side.cursor];
            side.cursor += 1;
            if (!song?.platform || !song?.id) {
                continue;
            }
            const key = songKeyOf(song);
            if (used.has(key)) {
                continue;
            }
            used.add(key);
            return song;
        }
        return null;
    };

    for (let index = 0; index < size; index += 1) {
        const preferFamiliar = isFamiliarSlot(safeOffset + index, ratio);

        if (preferFamiliar) {
            const familiar = takeFrom(pool, familiarSide);
            if (familiar) {
                songs.push(familiar);
                familiarCount += 1;
                continue;
            }
            // 池子取空：这一位退回推荐歌，**不算**熟悉歌曲
            const recommend = takeFrom(recommendSongs, recommendSide);
            if (recommend) {
                songs.push(recommend);
                continue;
            }
            break;
        }

        const recommend = takeFrom(recommendSongs, recommendSide);
        if (recommend) {
            songs.push(recommend);
            continue;
        }
        // 推荐批次提前取空（候选不够 / 冷门歌手）：退到池子，如实计入 familiarCount
        const familiar = takeFrom(pool, familiarSide);
        if (familiar) {
            songs.push(familiar);
            familiarCount += 1;
            continue;
        }
        break;
    }

    return { songs, familiarCount };
}

/**
 * 取下一批刷歌候选（编排实现）。
 *
 * @param deps 依赖
 * @param size 条数（默认 30）
 * @param options 排除集合 / 注入画像 / 熟悉歌曲配比
 * @returns 一批
 */
export async function runNextBatch(
    deps: IRecommendDeps,
    size: number = REC.DEFAULT_BATCH_SIZE,
    options: INextBatchOptions = {},
): Promise<IRecommendBatch> {
    const batchSize = Math.max(1, Math.floor(size) || REC.DEFAULT_BATCH_SIZE);
    const random = deps.random ?? Math.random;

    // 排除集合：dislike 与调用方排除合并（常听歌在 candidate 层排除）
    const profile = options.profile ?? (await buildUserProfile({}, deps));

    const blocked = new Set<string>(options.exclude ?? []);
    for (const key of profile.dislikedSongs) {
        blocked.add(key);
    }

    // ── 冷启动：没有任何播放历史 ──
    if (profile.totalPlays === 0) {
        const songs = await batchFromFavorites(deps, batchSize, blocked);
        return {
            songs,
            artists: collectArtists(songs),
            coldStart: true,
            fellBackToFavorites: songs.length > 0,
            profile,
            // 冷启动整批就是「我喜欢」，用户全都熟悉 —— 如实上报，不假装是探索
            familiarCount: songs.length,
        };
    }

    // ── 常规：优先用调用方给的本地候选池；没有才走平台扩展 ──
    const pooled = normalizeCandidateSongs(options.candidateSongs, blocked);
    let recommendSongs: IMusic.IMusicItem[];
    if (pooled.length > 0) {
        /**
         * 池子已经按「标签权重」排好序，**不能再过 `rankSongs`**：
         * 那一步会按歌手权重重排并随机出队，池子的排序就没有意义了。
         * 只截到 batchSize —— 多取的部分本来也用不上（掺配只消耗 ≤ batchSize）。
         */
        recommendSongs = pooled.slice(0, batchSize);
    } else {
        const candidates = await expandCandidates(
            profile,
            batchSize * REC.CANDIDATE_OVERSCAN,
            deps,
            blocked,
        );
        recommendSongs = rankSongs(candidates, {
            size: batchSize,
            artistWeightOf: (name) => artistWeightOf(profile, name),
            random,
        });
    }

    const familiarPool = filterFamiliarPool(options.familiarPool, blocked);

    // ── 掺熟悉歌曲：档位（熟悉 / 均衡 / 探索）唯一的区别 ──
    if (options.familiarRatio && familiarPool.length > 0) {
        const mixed = mixFamiliarSongs(
            recommendSongs,
            familiarPool,
            options.familiarRatio,
            batchSize,
            options.familiarOffset ?? 0,
            random,
        );
        return {
            songs: mixed.songs,
            artists: collectArtists(mixed.songs),
            coldStart: false,
            // 掺配时不走「我喜欢兜底补位」：池子本身就来自「我喜欢 + 收藏/订阅歌单」，
            // 补位再抽一边既会重复劳动，也会让凑数的歌被当成「新发现」摆出来。
            fellBackToFavorites: false,
            profile,
            familiarCount: mixed.familiarCount,
        };
    }

    let songs = recommendSongs;
    let fellBackToFavorites = false;
    if (songs.length < batchSize) {
        // 候选不足（网络失败 / 歌手太冷门）：用收藏补齐，但**不重复**已有的
        const usedKeys = new Set(songs.map((song) => songKeyOf(song)));
        for (const key of usedKeys) {
            blocked.add(key);
        }
        const extra = await batchFromFavorites(deps, batchSize - songs.length, blocked);
        if (extra.length > 0) {
            fellBackToFavorites = true;
            songs = songs.concat(extra);
        }
    }

    return {
        songs,
        artists: collectArtists(songs),
        coldStart: false,
        fellBackToFavorites,
        profile,
        // 没开配比（或缺池子）= 一首熟悉歌曲都没「专门掺」，行为与旧版完全一致
        familiarCount: 0,
    };
}

/**
 * 一批歌曲涉及哪些歌手（按 `splitArtists` 拆分去重，保持首次出现顺序）。
 *
 * @param songs 歌曲
 * @returns 歌手名
 */
function collectArtists(songs: readonly IMusic.IMusicItem[]): string[] {
    const seen = new Set<string>();
    const names: string[] = [];
    for (const song of songs) {
        for (const name of splitArtists(song?.artist ?? "")) {
            if (seen.has(name)) {
                continue;
            }
            seen.add(name);
            names.push(name);
        }
    }
    return names;
}
