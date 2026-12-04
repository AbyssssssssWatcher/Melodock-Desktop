/**
 * @file renderer/core/home-feed/daily-all.ts
 * @description
 * 首页「每日推荐」的**全量合并**取数（用户裁决 2026-11-11）。
 *
 * ## 用户原话
 * > 首页的每日推荐不限制总共 30 首了，用户登录了几个平台就显示几个平台的每日推荐的
 * > 全部歌曲（要去重），再加上本地计算维护的歌单推荐（首次使用没有任何本地歌曲可以
 * > 做本地歌单推荐时，就拉平台的热歌做推荐，要去重）
 *
 * ## 与另外两个模块的关系
 *
 * | 模块 | 语义 | 首页还在用吗 |
 * | --- | --- | --- |
 * | `loadFeed("daily")` | 平台给**所有人**的公共日推 | 仅作本模块的兜底 |
 * | `loadAccountDaily` | 账号日推 **+ 按 30 首配额切分** | 不再使用（被本模块取代） |
 * | **`loadDailyAll`（本模块）** | 账号日推 **全量** + 跨平台去重 + 本地池补充 | 首页卡片与 feed 页共用 |
 *
 * ## 空状态（没登录任何账号）走另一条路
 *
 * 「一次都没登录 / 没导入歌单 / 没听过歌」的用户也要有每日推荐，但这时候没有
 * 「我的平台」可言，只能取平台侧的**匿名可用**内容（用户原话：「就从网易云和 qq
 * 获取每日推荐」）：
 *
 * - 网易云 → 公共日推 `daily`（匿名可用，实测约 30 首）；
 * - QQ → 热歌榜 `hot`。QQ **没有**匿名可用的每日推荐接口，见 `tx.ts` 的
 *   `getFeed`（`kind === "daily"` 直接返回 `[]` 是刻意的，登录后的账号日推走
 *   「我喜欢」，匿名侧不存在对应数据），拿热歌代表「QQ 侧的新鲜内容」。
 *
 * 这条分支与「登录了但日推接口全失败」**必须分开**：后者是接口抽风，该保持原样
 * 退到公共日推；前者是本来就没有账号个性化，才需要换成「网易云 + QQ」这套组合。
 *
 * 旧实现的两处不一致，正是本模块要修的：
 * 1. 首页卡片调 `loadAccountDaily(30)` 按配额切成 30 首，feed 页却调 `loadFeed("daily")`
 *    拿公共日推 —— **同一个「每日推荐」点进去看到的是另一批歌**；
 * 2. 30 首是「配额」不是「数据的自然长度」，登录两个平台时每家只剩 15 首。
 *
 * ## 排序与去重口径
 *
 * - 各平台结果**原样拼接**（wy 的全部 → tx 的全部），不交织：
 *   用户要的是「我的每个平台的日推」，交织会把同一家的歌打散得看不出结构；
 * - 去重走 `dedupeBySongIdentity`（**跨平台同曲合并**，键 = 歌名|歌手|专辑，专辑缺失用时长兜底）。
 *   ⚠️ 不能沿用 `merge.ts` 的 `dedupeByNormKey`：那套键带 `platform`，跨平台的同一首歌会
 *   留下两条 —— 用户明确要求「要去重」。
 * - 代表项优先保留**登录平台里靠前**的那一条（`preferPlatforms`），条数不变。
 *
 * ## 「本地计算维护的歌单推荐」按什么口径实现
 *
 * 就是刷歌用的**候选池**（`@renderer/core/shuffle-pool` 的 `pickPoolSongs`）：
 * 它由「收藏 + 播放历史」作种子、按标签权重打分挑出「没听过、没收藏」的歌，
 * 正是「本地计算维护」的那份推荐。追加在平台日推**尾部**，最多 30 首。
 *
 * 池子为空时不能无脑补热歌：首次同步可能还在跑（池子空但用户有本地资料），
 * 这时候该让位、等池子铺开，否则会混进一堆热歌。只有「池子空 **且** 用户确实
 * 没有任何本地资料」（`hasLocalLibrary` 为 false，即真正的首次使用）才拉平台热歌顶替。
 *
 * ## 60 秒模块级缓存
 *
 * 首页卡片与 feed 页会在几秒内先后调用同一个函数，不缓存就是**两轮平台请求**
 * （每轮 = 每个平台一次日推接口，tx 一次能取 100 首，很容易触发风控）。
 * `clearDailyAllCache()` 给首页「换一批」用。
 */

import {
    dedupeBySongIdentity,
    getSongIdentity,
} from "@renderer/core/music-sheet/aggregate-dedupe";
import { songKeyOf } from "@renderer/core/recommend/keys";
import { collectResultPlatforms, type FeedKind, type IFeedResult } from "./merge";
import type { FeedPlatform } from "./platforms";
import type { IAccountDailyResult } from "./account-daily";

/**
 * 每个已登录平台最多取多少首（产品规则：平台「每日 30 首」）。
 *
 * 即使平台给得更多（旧版 QQ 读「我喜欢」能翻到 164 首）也只留 30 首 ——
 * 用户明确「每个平台最多各 30 首」。
 *
 * ⚠️ 这是**产出**上限，不是**请求**上限：请求走 {@link PLATFORM_DAILY_FETCH_LIMIT}。
 */
const PLATFORM_DAILY_LIMIT = 30;

/**
 * 向平台**请求**的条数（故意大于每平台上限）。
 *
 * 为什么必须多取：每个平台的原始列表在被截到 30 首**之前**还要过两道筛
 * （剔除本地收藏、跨平台同曲去重）。只要请求量正好等于 30，被筛掉一首就
 * 直接少一首 —— 实测（2026-11-19）网易云账号日推给 **31 首**、片内身份零重复、
 * 与酷狗日推 30 首也零碰撞，说明卡成 29 首不是去重，而是前 30 首里有 1 首在
 * 「我喜欢」里被剔掉了、且没有第 31 首可补位。
 *
 * 40 的取法：留 10 首余量（够补掉几次收藏/跨平台命中），又不至于把平台的
 * 风控额度用得太狠（`feed.ts` 的硬顶是 100）。
 */
const PLATFORM_DAILY_FETCH_LIMIT = 40;

/** 登录账号后，本地候选池补充的条数（规则 6） */
const LOCAL_POOL_SIZE_LOGGED_IN = 10;

/** 未登录时只用本地推荐池，最多 30 首（规则 3） */
const LOCAL_POOL_SIZE_GUEST = 30;

/** 首次使用（无账号 + 无本地池）时，每个平台热榜取前多少首（规则 4） */
const HOT_FALLBACK_PER_PLATFORM = 10;

/** 日推总上限：3 平台 × 30 + 本地 10 = 100（规则 7） */
const DAILY_TOTAL_LIMIT = 100;

/** 公共 feed 兜底时的请求条数（`loadFeed` 的上限同样是 100） */
const PUBLIC_FEED_LIMIT = 100;

/**
 * 空状态 / 首次使用覆盖的平台，**顺序即结果顺序**。
 *
 * 「当前支持几个平台就拉几个平台」—— 有 feed 能力的三家都拉，
 * 每家的热榜各取前 10 首。
 */
const SUPPORTED_PLATFORMS = ["wy", "tx", "kg"] as const;

/** 缓存有效期：60 秒（卡片与 feed 页先后调用会命中同一次结果） */
export const DAILY_ALL_CACHE_TTL = 60 * 1000;

/** 每日推荐全量结果 */
export interface IDailyAllResult extends IAccountDailyResult {
    /** 追加的本地池歌曲数（0 = 没补 / 池子空） */
    localCount: number;
    /** 本地兜底用了热歌 */
    usedHotFallback: boolean;
}

/** 本地资料计数（`hasLocalLibrary` 的输入） */
export interface ILocalLibraryStats {
    /** 收藏歌单里的曲目数 */
    favoriteCount: number;
    /** 播放事件条数 */
    playEventCount: number;
    /** 本地音乐条数 */
    localMusicCount: number;
}

/**
 * 用户是否有**任何**本地资料（纯函数，单测覆盖）。
 *
 * 用途：区分「首次使用」和「池子还没同步完」。
 * 两者在 `pickPoolSongs` 眼里都返回空数组，但处理方式完全相反 ——
 * 首次使用补热歌，池子没铺开就等它（补热歌会污染第二天的推荐）。
 *
 * @param input 三项本地资料计数
 * @returns 任一 > 0 即 `true`
 *
 * @example
 * hasLocalLibrary({ favoriteCount: 0, playEventCount: 0, localMusicCount: 0 }) === false;
 * hasLocalLibrary({ favoriteCount: 0, playEventCount: 1, localMusicCount: 0 }) === true;
 */
export function hasLocalLibrary(input: ILocalLibraryStats): boolean {
    const favoriteCount = numberOrZero(input?.favoriteCount);
    const playEventCount = numberOrZero(input?.playEventCount);
    const localMusicCount = numberOrZero(input?.localMusicCount);
    return favoriteCount > 0 || playEventCount > 0 || localMusicCount > 0;
}

/**
 * 非负数字收敛（`undefined` / `NaN` / 负数一律 0）。
 *
 * @param value 原始值
 */
function numberOrZero(value: unknown): number {
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * 只保留指定平台的歌曲（纯函数，单测覆盖）。
 *
 * 为什么需要它：`loadFeed` / `deps.fetchFeed` 内部是**全家桶**（`wy` / `tx` / `kg`），
 * 它不接受平台参数，拿 `hot` 就是三家合并后的结果。空状态用户明确只要
 * 「网易云 + QQ」，不过滤就会把酷狗的歌混进来（而且酷狗热歌量大，会挤掉 QQ 的名额）。
 *
 * 依据：`IFeedResult.songs` 里每首歌的 `platform` 是各适配器 `mapSong` 时写死的
 * 平台 key（`collectResultPlatforms` 也是靠它统计副标题平台），可以放心当过滤依据。
 *
 * @param songs 原始歌曲列表（允许 `undefined` / 脏数据）
 * @param platforms 允许保留的平台 key
 * @returns 过滤后的新数组（保持原顺序）
 *
 * @example
 * filterByPlatforms([wySong, txSong, kgSong], ["wy", "tx"]).length === 2;
 */
export function filterByPlatforms(
    songs: readonly IMusic.IMusicItem[] | undefined | null,
    platforms: readonly string[],
): IMusic.IMusicItem[] {
    const allowed = new Set(platforms ?? []);
    if (allowed.size === 0) {
        return [];
    }
    const result: IMusic.IMusicItem[] = [];
    for (const song of songs ?? []) {
        if (song && typeof song.platform === "string" && allowed.has(song.platform)) {
            result.push(song);
        }
    }
    return result;
}

/**
 * 把候选歌**去重后**追加到 `target` 尾部（就地修改）。
 *
 * 去重键是 `getSongIdentity`（跨平台同曲同键）；身份为空的条目不参与合并。
 *
 * @param target 目标列表（会被就地修改）
 * @param candidates 候选歌曲（顺序即优先级）
 * @param limit 最多追加几首
 * @returns 实际追加条数
 */
export function appendDeduped(
    target: IMusic.IMusicItem[],
    candidates: readonly IMusic.IMusicItem[],
    limit: number,
): number {
    const max = numberOrZero(limit);
    if (max === 0) {
        return 0;
    }

    const seen = new Set<string>();
    for (const song of target) {
        const identity = getSongIdentity(song);
        if (identity) {
            seen.add(identity);
        }
    }

    let added = 0;
    for (const song of candidates ?? []) {
        if (added >= max) {
            break;
        }
        if (!song) {
            continue;
        }
        const identity = getSongIdentity(song);
        if (identity) {
            if (seen.has(identity)) {
                continue;
            }
            seen.add(identity);
        }
        target.push(song);
        added += 1;
    }

    return added;
}

/**
 * 过滤掉「已在本地收藏里」的歌曲（按跨平台身份匹配）。
 *
 * 用户规则 1：日推要去掉收藏；平台日推与本地收藏重复的也要去掉。
 * 用 `getSongIdentity` 而不是 `platform + id`：平台日推的 id 与本地收藏可能是
 * 不同平台的两条同一首歌，按身份才能拦住。
 *
 * 空身份条目原样保留（没有身份就无从判断「是不是收藏」）。
 *
 * @param songs 歌曲列表
 * @param identities 收藏身份集合
 * @returns 过滤后的新数组（保持原顺序）
 */
export function filterOutIdentities(
    songs: readonly IMusic.IMusicItem[] | undefined | null,
    identities: ReadonlySet<string>,
): IMusic.IMusicItem[] {
    if (!identities || identities.size === 0) {
        return [...(songs ?? [])].filter(Boolean);
    }
    const result: IMusic.IMusicItem[] = [];
    for (const song of songs ?? []) {
        if (!song) {
            continue;
        }
        const identity = getSongIdentity(song);
        if (identity && identities.has(identity)) {
            continue;
        }
        result.push(song);
    }
    return result;
}

/**
 * 读「我喜欢」歌单里所有歌曲的跨平台身份键（生产实现）。
 *
 * 收藏歌单只存 `{platform, id}` 引用，必须回 `musicStore` 取详情才能算出
 * 歌名|歌手|专辑。任何一步失败都返回空集合（日推最多是没过滤干净，
 * 不会因为读库失败整张卡空掉）。
 *
 * @returns 身份集合
 */
async function readFavoriteIdentities(): Promise<Set<string>> {
    try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { default: musicSheetDB } = require("@renderer/core/db/music-sheet-db") as {
            default: typeof import("@renderer/core/db/music-sheet-db").default;
        };
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { DEFAULT_FAVORITE_SHEET_ID } = require("@renderer/core/db/migrations/v3") as {
            DEFAULT_FAVORITE_SHEET_ID: string;
        };

        const sheet = await musicSheetDB.sheets.get(DEFAULT_FAVORITE_SHEET_ID);
        const list = Array.isArray(sheet?.musicList) ? sheet.musicList : [];
        const refs: Array<[string, string]> = [];
        for (const item of list) {
            if (item?.platform && item?.id) {
                refs.push([item.platform, item.id]);
            }
        }
        if (refs.length === 0) {
            return new Set();
        }

        const rows = await musicSheetDB.musicStore.bulkGet(refs);
        const identities = new Set<string>();
        for (const row of rows ?? []) {
            if (!row) {
                continue;
            }
            const identity = getSongIdentity(row);
            if (identity) {
                identities.add(identity);
            }
        }
        return identities;
    } catch (error) {
        console.warn("[home-feed] 读取收藏身份失败（本次不做收藏过滤）", error);
        return new Set();
    }
}

/**
 * 每个平台最多保留 `limit` 首（保持原顺序）。
 *
 * @param songs 歌曲列表
 * @param limit 单平台上限
 * @returns 截断后的新数组
 */
export function capPerPlatform(
    songs: readonly IMusic.IMusicItem[],
    limit: number,
): IMusic.IMusicItem[] {
    const max = Math.max(0, Math.floor(limit) || 0);
    const used = new Map<string, number>();
    const result: IMusic.IMusicItem[] = [];
    for (const song of songs ?? []) {
        if (!song) {
            continue;
        }
        const platform = typeof song.platform === "string" ? song.platform : "";
        const count = used.get(platform) ?? 0;
        if (count >= max) {
            continue;
        }
        used.set(platform, count + 1);
        result.push(song);
    }
    return result;
}

/**
 * 读本地资料计数（生产实现）。
 *
 * 三个来源分别 try/catch：任何一项读失败都不能让「首次使用判定」整个崩掉，
 * 退化成「这一项是 0」即可（最坏情况是多补一次热歌，比首页报错轻得多）。
 *
 * @returns 三项计数（失败项为 0）
 */
async function readLocalLibraryStats(): Promise<ILocalLibraryStats> {
    const stats: ILocalLibraryStats = {
        favoriteCount: 0,
        playEventCount: 0,
        localMusicCount: 0,
    };

    try {
        // 惰性 require：`music-sheet-db` 在模块加载期就 `new Dexie(...)`，
        // 顶层静态 import 会让 node:test 进程直接炸在 `indexedDB is not defined`。
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { default: musicSheetDB } = require("@renderer/core/db/music-sheet-db") as {
            default: typeof import("@renderer/core/db/music-sheet-db").default;
        };
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { DEFAULT_FAVORITE_SHEET_ID } = require("@renderer/core/db/migrations/v3") as {
            DEFAULT_FAVORITE_SHEET_ID: string;
        };

        const sheet = await musicSheetDB.sheets.get(DEFAULT_FAVORITE_SHEET_ID);
        stats.favoriteCount = Array.isArray(sheet?.musicList) ? sheet.musicList.length : 0;
        stats.playEventCount = await musicSheetDB.playEvents.count();
    } catch (error) {
        console.warn("[home-feed] 读取本地资料计数失败（按 0 处理）", error);
    }

    try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { default: localMusicListStore } = require("@renderer/core/local-music/store") as {
            default: typeof import("@renderer/core/local-music/store").default;
        };
        const list = localMusicListStore.getValue();
        stats.localMusicCount = Array.isArray(list) ? list.length : 0;
    } catch (error) {
        console.warn("[home-feed] 读取本地音乐计数失败（按 0 处理）", error);
    }

    return stats;
}

/**
 * qq-api 的 `MeloSong` → 统一歌曲条目。
 *
 * 字段口径与 `account-feed/index.ts` 的 `qqSongToRemote` **逐字一致**：
 * `id` 用 **songmid**（QQ 的播放链路只认它），`duration` 是秒。
 *
 * @param song qq-api 归一的歌曲
 * @returns 统一歌曲条目（缺 id / 歌名的返回 `null`）
 */
export function mapQqApiDailySong(song: QqApi.IMeloSong | null | undefined): IMusic.IMusicItem | null {
    if (!song || !song.id || !song.name) {
        return null;
    }
    return {
        platform: "tx",
        id: song.id,
        title: song.name,
        artist: song.singer ?? "",
        album: song.album,
        duration: typeof song.duration === "number" ? song.duration : 0,
        artwork: song.cover,
    } as IMusic.IMusicItem;
}

/**
 * 从内置 qq-api 取 QQ 的**真·账号日推**（`/user/daily-songs`）。
 *
 * ## 为什么不走 `PlatformAdapter.getAccountDailyRecommend("tx")`
 *
 * 真机实测（2026-11-19，本账号）：platform-adapter 优先请求 musicu
 * `music.recommend.RecommendFeed / get_recommend_feed`，返回 `req.code:0` 但
 * **一张歌曲卡都没有**（`v_shelf[].v_niche[].v_card[]` 全是 `200/400/500/700/900`
 * 的歌单/视频卡，没有 `v_song`）→ 它退化成「读我喜欢」。而那 30 首本来就是收藏，
 * 到了本模块会被「剔除本地收藏」整份清掉 —— QQ 就是这么从日推里消失的。
 *
 * qq-api 的 `/user/daily-songs` 才是平台给这个账号的日推，天然不在收藏里。
 * 它失败（未登录 / 422 / 空）时返回空数组，由调用方回落 adapter。
 *
 * @param limit 条数上限
 * @returns 歌曲列表（失败 / 未登录时为 `[]`，**不抛错**）
 */
async function readQqApiDaily(limit: number): Promise<IMusic.IMusicItem[]> {
    const max = Math.max(1, Math.floor(limit) || 0);
    try {
        if (typeof window === "undefined") {
            return [];
        }
        const page = await window["@main/qq-api"]?.getDaily?.();
        if (!page || page.needLogin || page.error || !Array.isArray(page.items)) {
            return [];
        }
        const songs: IMusic.IMusicItem[] = [];
        for (const item of page.items) {
            const mapped = mapQqApiDailySong(item as QqApi.IMeloSong);
            if (!mapped) {
                continue;
            }
            songs.push(mapped);
            if (songs.length >= max) {
                break;
            }
        }
        return songs;
    } catch (error) {
        console.warn("[home-feed] qq-api 日推读取失败（回落 platform-adapter）", error);
        return [];
    }
}

/**
 * 每日推荐全量取数的运行时依赖。
 *
 * 全部可注入，单测不连 Dexie / 不连网络。
 */
export interface IDailyAllDeps {
    /** 已登录平台的 key（顺序即去重时的代表项优先级） */
    getAccounts: () => Promise<string[]>;
    /** 单平台账号日推（失败应 reject，调用方降级成空） */
    fetchDaily: (platform: string, limit: number) => Promise<IMusic.IMusicItem[]>;
    /**
     * 公共 feed。
     *
     * 传 `platforms` 时只请求这几家（首次使用要「各平台热榜各取 10」，
     * 不按平台取的话热榜会被某一家挤占）。
     */
    fetchFeed: (
        kind: FeedKind,
        size: number,
        platforms?: readonly FeedPlatform[],
    ) => Promise<IMusic.IMusicItem[]>;
    /** 本地候选池出池 */
    pickPool: (limit: number, exclude: ReadonlySet<string>) => Promise<IMusic.IMusicItem[]>;
    /** 用户是否有任何本地资料 */
    hasLocal: () => Promise<boolean>;
    /** 本地收藏（「我喜欢」）的跨平台身份集合，用于把日推里的已收藏歌曲剔除 */
    getFavoriteIdentities: () => Promise<ReadonlySet<string>>;
    /** 当前时间戳（便于测缓存 TTL） */
    now?: () => number;
}

/** 生产环境的依赖实现（所有重依赖都在函数体内惰性加载） */
const defaultDeps: IDailyAllDeps = {
    getAccounts: async () => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { default: PlatformAuth } = require("@shared/platform-auth/renderer") as {
            default: typeof import("@shared/platform-auth/renderer").default;
        };
        const accounts = await PlatformAuth.getAccounts();
        const platforms: string[] = [];
        for (const account of accounts ?? []) {
            // 只认「真的登录着」的账号：`status` 有 loggedIn / expired / none 三态
            if (account?.status !== "loggedIn") {
                continue;
            }
            const platform = account?.platform;
            // ⚠️ 这里**不做平台白名单**：没实现 `getAccountDailyRecommend` 的平台
            // （如 kg / kw）调用只会返回空数组，漏掉它反而会漏掉将来接入的平台。
            if (typeof platform === "string" && platform && !platforms.includes(platform)) {
                platforms.push(platform);
            }
        }
        return platforms;
    },
    fetchDaily: async (platform, limit) => {
        /**
         * QQ 的账号日推**优先走内置 qq-api**（`/user/daily-songs`），
         * 失败才回落 platform-adapter —— 原因见 {@link readQqApiDaily}：
         * adapter 的 `RecommendFeed` 对本账号只回歌单/视频卡，它退化的
         * 「读我喜欢」又会被下游的「剔除收藏」整份清掉。
         */
        if (platform === "tx") {
            const daily = await readQqApiDaily(limit);
            if (daily.length) {
                return daily;
            }
        }
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { default: PlatformAdapter } = require("@shared/platform-adapter/renderer") as {
            default: typeof import("@shared/platform-adapter/renderer").default;
        };
        /**
         * `renderer.ts` 把参数类型收窄成了 `SheetPlatform`，但账号平台是**开放字符串**
         * （插件源 / 将来接入的平台）。运行时桥对不认识的平台返回空数组，
         * 所以这里按签名收窄一下即可，不做白名单过滤 —— 过滤才会漏掉新平台。
         */
        const songs = await PlatformAdapter.getAccountDailyRecommend(
            platform as Parameters<typeof PlatformAdapter.getAccountDailyRecommend>[0],
            limit,
        );
        return (songs ?? []) as IMusic.IMusicItem[];
    },
    fetchFeed: async (kind, size, platforms) => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { loadFeed } = require("./index") as typeof import("./index");
        const options = platforms?.length ? { platforms: [...platforms] } : undefined;
        const result = await loadFeed(kind, size, options);
        return result?.songs ?? [];
    },
    pickPool: async (limit, exclude) => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { pickPoolSongs } = require("@renderer/core/shuffle-pool") as typeof import("@renderer/core/shuffle-pool");
        return pickPoolSongs(limit, exclude);
    },
    hasLocal: async () => hasLocalLibrary(await readLocalLibraryStats()),
    getFavoriteIdentities: readFavoriteIdentities,
};

/** 缓存条目 */
interface IDailyAllCacheEntry {
    /** 写入时间戳（ms） */
    at: number;
    /** 缓存结果 */
    result: IDailyAllResult;
}

/** 模块级缓存（单条：key 只有「当前账号集合」这一种口径，没必要做 map） */
let cache: IDailyAllCacheEntry | null = null;

/**
 * 清空缓存（首页「换一批」调用）。
 *
 * 注意：只清已完成的结果，正在飞的请求完成后会照常写回。
 */
export function clearDailyAllCache(): void {
    cache = null;
}

/**
 * 当前缓存的结果（调试 / 验收观察用）。
 *
 * @returns 缓存结果；无缓存返回 `null`
 */
export function peekDailyAllCache(): IDailyAllResult | null {
    return cache?.result ?? null;
}

/**
 * 并发取各平台的账号日推（失败当空）。
 *
 * 每个平台**先多要一些**（{@link PLATFORM_DAILY_FETCH_LIMIT}），再剔除本地收藏、
 * 最后才截到 30 首（规则 1 / 5）。顺序不能反，请求量也不能正好等于 30：
 * 网易云的账号日推固定给 31 首、其中 1 首可能已在「我喜欢」里，只要请求 30 首
 * 就没有备选补位，结果就是「每日推荐只有 29 首」。
 *
 * 整份被打空时的保底：某平台这一批**全部**是已收藏（QQ 的 adapter 兜底读的就是
 * 「我喜欢」）时保留原批次 —— 全剔掉等于该平台从日推里彻底消失，比混进几首
 * 已收藏更糟（用户明确要求「三平台都要进日推」）。
 *
 * @param deps 依赖
 * @param platforms 已登录平台
 * @param favoriteIdentities 本地收藏的跨平台身份
 * @returns 按 `platforms` 顺序拼接的歌曲（每平台 ≤ 30，未做跨平台去重）
 */
async function fetchAccountDaily(
    deps: IDailyAllDeps,
    platforms: readonly string[],
    favoriteIdentities: ReadonlySet<string>,
): Promise<IMusic.IMusicItem[]> {
    const settled = await Promise.allSettled(
        platforms.map((platform) => deps.fetchDaily(platform, PLATFORM_DAILY_FETCH_LIMIT)),
    );

    const songs: IMusic.IMusicItem[] = [];
    settled.forEach((item, index) => {
        if (item.status !== "fulfilled") {
            console.warn(
                `[home-feed] ${platforms[index]}/daily 账号日推失败`,
                item.reason,
            );
            return;
        }
        const platform = platforms[index];
        // 适配器理论上只回自己的歌；再筛一次是防脏数据把别的平台混进来
        const raw = filterByPlatforms(item.value, [platform]);
        const kept = filterOutIdentities(raw, favoriteIdentities);
        let own = kept;
        if (kept.length === 0 && raw.length > 0) {
            console.warn(
                `[home-feed] ${platform}/daily 整份都是已收藏，保留原批次（否则该平台会从日推消失）`,
            );
            own = raw;
        }
        for (const song of capPerPlatform(own, PLATFORM_DAILY_LIMIT)) {
            songs.push(song);
        }
    });
    return songs;
}

/**
 * 首次使用（无账号 + 无本地池）的兜底：各平台热榜**各取前 10 首**（规则 4）。
 *
 * 「当前支持几个平台就拉几个平台」：`SUPPORTED_PLATFORMS` 里三家都发请求，
 * 任一家失败只丢它自己那份。请求时显式传平台，避免全家桶热榜被某一家挤占。
 *
 * @param deps 依赖
 * @returns 去重后的热榜歌曲（wy → tx → kg 顺序）
 */
async function fetchHotFallback(deps: IDailyAllDeps): Promise<IMusic.IMusicItem[]> {
    const settled = await Promise.allSettled(
        SUPPORTED_PLATFORMS.map((platform) =>
            deps.fetchFeed("hot", HOT_FALLBACK_PER_PLATFORM, [platform]),
        ),
    );

    const songs: IMusic.IMusicItem[] = [];
    settled.forEach((item, index) => {
        const platform = SUPPORTED_PLATFORMS[index];
        if (item.status !== "fulfilled") {
            console.warn(`[home-feed] 首次使用热榜兜底：${platform}/hot 失败`, item.reason);
            return;
        }
        const own = filterByPlatforms(item.value, [platform]).slice(0, HOT_FALLBACK_PER_PLATFORM);
        songs.push(...own);
    });

    return dedupeBySongIdentity(songs, { preferPlatforms: [...SUPPORTED_PLATFORMS] });
}

/**
 * 安全出池（失败返回空数组，不抛错）。
 *
 * @param deps 依赖
 * @param limit 条数
 * @param exclude 排除的 `platform + id` 键
 */
async function safePickPool(
    deps: IDailyAllDeps,
    limit: number,
    exclude: ReadonlySet<string>,
): Promise<IMusic.IMusicItem[]> {
    try {
        return (await deps.pickPool(limit, exclude)) ?? [];
    } catch (error) {
        console.warn("[home-feed] 本地候选池出池失败（不补充）", error);
        return [];
    }
}

/**
 * 安全读取「是否有本地资料」（失败按首次使用处理）。
 *
 * @param deps 依赖
 */
async function safeHasLocal(deps: IDailyAllDeps): Promise<boolean> {
    try {
        return await deps.hasLocal();
    } catch (error) {
        console.warn("[home-feed] 本地资料判定失败（按首次使用处理）", error);
        return false;
    }
}

/**
 * 真正算一份全量每日推荐（**永不 reject**）。
 *
 * ## 口径（用户规则）
 * 1. 登录了平台 → 每家取「每日 30 首」（**先多要 10 首再截**，见
 *    {@link PLATFORM_DAILY_FETCH_LIMIT}），剔除本地收藏后跨平台去重；
 * 2. 登录了账号 → 再补 10 首本地池；
 * 3. 没登录任何账号 → 只用本地推荐池取 30 首；
 * 4. 连本地池都没有（首次使用）→ 各平台热榜各取前 10 首；
 * 5. 每平台最多 30 首，重复合并；总数最多 100 首。
 * 6. QQ 的「每日推荐」优先走内置 qq-api（见 {@link readQqApiDaily}）。
 *
 * @param deps 依赖
 * @returns 结果
 */
async function computeDailyAll(deps: IDailyAllDeps): Promise<IDailyAllResult> {
    let platforms: string[] = [];
    try {
        platforms = (await deps.getAccounts()) ?? [];
    } catch (error) {
        console.warn("[home-feed] 读取登录账号失败，按未登录处理", error);
        platforms = [];
    }

    /** 本地收藏的身份集合（规则 1：日推里不能出现已收藏的歌） */
    let favoriteIdentities: ReadonlySet<string> = new Set();
    try {
        favoriteIdentities = (await deps.getFavoriteIdentities()) ?? new Set();
    } catch (error) {
        console.warn("[home-feed] 读取收藏身份失败（本次不做收藏过滤）", error);
    }

    let songs: IMusic.IMusicItem[] = [];
    /** 是否走了公共兜底（空状态 / 登录了但接口全失败，语义都是「不是账号个性化」） */
    let usedPublicFallback = false;
    let usedHotFallback = false;
    let localCount = 0;

    if (platforms.length === 0) {
        /**
         * 规则 3：没登录任何账号 → 只用本地推荐池取 30 首。
         * 池子本身已排除收藏/历史，这里再按身份过滤一次是保险。
         */
        songs = filterOutIdentities(
            await safePickPool(deps, LOCAL_POOL_SIZE_GUEST, new Set()),
            favoriteIdentities,
        ).slice(0, LOCAL_POOL_SIZE_GUEST);
        localCount = songs.length;

        if (songs.length === 0) {
            /**
             * 规则 4：连本地池都没有（真正的首次使用）→ 各平台热榜各取前 10。
             * 「有本地资料但池子还没铺开」时不补热歌 —— 否则第二天用户会看到一堆
             * 与口味无关的热榜歌。
             */
            if (!(await safeHasLocal(deps))) {
                songs = filterOutIdentities(await fetchHotFallback(deps), favoriteIdentities);
                usedHotFallback = songs.length > 0;
                localCount = songs.length;
            }
        }

        // 无论如何都不是账号个性化
        usedPublicFallback = true;
    } else {
        songs = await fetchAccountDaily(deps, platforms, favoriteIdentities);
        // 跨平台同曲合并；代表项优先登录顺序靠前的平台
        songs = dedupeBySongIdentity(songs, { preferPlatforms: platforms });
        songs = capPerPlatform(songs, PLATFORM_DAILY_LIMIT);

        if (songs.length === 0) {
            /**
             * 登录了但账号日推**全失败/全空**（比如平台接口抽风）→ 公共日推兜底。
             * 兜底数据同样要剔除收藏。
             */
            try {
                const publicSongs = await deps.fetchFeed("daily", PUBLIC_FEED_LIMIT);
                songs = dedupeBySongIdentity(
                    filterOutIdentities(publicSongs, favoriteIdentities),
                );
            } catch (error) {
                console.warn("[home-feed] 公共日推兜底失败", error);
                songs = [];
            }
            usedPublicFallback = true;
        }

        /**
         * 规则 6：登录了账号后，再补充 10 首本地池推荐。
         * 排除键用平台日推的 `platform + id`；跨平台的同一首歌由
         * `appendDeduped` 的身份去重兜底。
         */
        const existingKeys = new Set<string>();
        for (const song of songs) {
            existingKeys.add(songKeyOf(song));
        }
        const pool = filterOutIdentities(
            await safePickPool(deps, LOCAL_POOL_SIZE_LOGGED_IN, existingKeys),
            favoriteIdentities,
        );
        localCount = appendDeduped(songs, pool, LOCAL_POOL_SIZE_LOGGED_IN);
    }

    // 规则 7：总数最多 100 首（3 平台 × 30 + 本地 10）
    songs = songs.slice(0, DAILY_TOTAL_LIMIT);

    return {
        kind: "daily" as FeedKind,
        songs,
        platforms: collectResultPlatforms(songs),
        fallback: usedPublicFallback,
        /**
         * 只有「有登录账号 **且** 日推没落到公共兜底」才算真个性化。
         */
        personalized: platforms.length > 0 && !usedPublicFallback,
        localCount,
        usedHotFallback,
    };
}

/**
 * 加载首页「每日推荐」的**全量**结果。
 *
 * 流程：
 * 1. 已登录平台 → 每家取「每日 30 首」→ 剔除本地收藏 → 跨平台去重（每平台 ≤ 30）；
 *    登录了但全空 → 公共日推兜底（`loadFeed("daily", 100)`），同样剔除收藏；
 * 2. 登录了账号 → 再补 10 首本地池；
 * 3. 没登录任何账号 → 只用本地推荐池取 30 首；
 * 4. 连本地池都没有（首次使用）→ 各平台热榜各取前 10 首；
 * 5. 总数最多 100 首；
 * 6. 60 秒模块级缓存（`clearDailyAllCache()` 可强制失效）。
 *
 * @param deps 依赖（默认走真实平台；单测注入假实现）
 * @returns 结果（**永不 reject**）
 */
export async function loadDailyAll(deps: IDailyAllDeps = defaultDeps): Promise<IDailyAllResult> {
    const now = deps.now ?? Date.now;

    if (cache && now() - cache.at < DAILY_ALL_CACHE_TTL) {
        return cache.result;
    }

    let result: IDailyAllResult;
    try {
        result = await computeDailyAll(deps);
    } catch (error) {
        console.error("[home-feed] 加载每日推荐全量失败", error);
        result = {
            kind: "daily" as FeedKind,
            songs: [],
            platforms: [],
            fallback: false,
            personalized: false,
            localCount: 0,
            usedHotFallback: false,
        };
    }

    cache = { at: now(), result };
    return result;
}
