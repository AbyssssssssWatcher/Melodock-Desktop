/**
 * @file renderer/core/account-feed/index.ts
 * @description
 * 账号推荐 5 分类的**跨平台聚合器**（MD 首页卡片与 Folia 资料库共用）。
 *
 * ## 数据源
 *
 * - `wy` / `kg`：走 `platform-adapter` 的 renderer 桥 `getAccountFeed(platform, kind, limit, page)`；
 * - `tx`：**不走 adapter**（tx 账号数据在内置 qq-api 数据面），走 `window["@main/qq-api"]`
 *   的 `getDaily / getRecommendPlaylists / getLikedSongs / getUserPlaylists / getPersonalFm`。
 *
 * `page` 只对 `featured` 有意义（探索页「换一批」= 整页重读，同一入参要换一批歌单），
 * 其余分类内部一律按第 1 页取 —— 详见 {@link IAccountFeedRequest.page}。
 * tx 的上游不支持分页，所以它的 `featured` 用「多取一批 + 本地轮转」实现换一批。
 *
 * ## 合并规则
 *
 * 1. 只循环**已登录**平台（顺序 wy → tx → kg），请求里带 `platform` 时只取那一家；
 * 2. 跳过 `available:false` / `needLogin:true` / 空 items 的平台，一家失败不影响其它家；
 * 3. 每项打 `feedPlatform` 角标，并归一 `platform` 字段（UI 的 `SongTile showPlatform` 直接读它）；
 * 4. `itemType` 以**第一个有数据的平台**为准，类型不一致的后续平台整份跳过 —— F 侧按
 *    `itemType` 决定渲染歌曲行还是歌单网格，混在一起会被当成另一种条目；
 * 5. **轮转（round-robin）合并**：每轮从每个仍有剩余的平台各取 1 条，直到达到 `limit`
 *    或全部取尽。按平台顺序拼接再截断会让第一家占满配额（首页 `limit=10` 时 wy 一家
 *    就把 10 条占满，tx / kg 永远看不见），详见 {@link mergeAccountFeedPages}；
 * 6. 全部跳过时：`needLogin` 优先返回 `{ available:false, needLogin:true }`，否则
 *    `{ available:false }`；**永不抛异常**。
 *
 * ## 账号「收藏的专辑」
 *
 * 专辑是**第三种渲染形态**，不占用 5 分类的 `itemType`，所以单独一条能力线：
 * {@link loadAccountAlbums}（wy 走 `/api/album/sublist`、kg 走云列表 `type=5`、
 * tx 走 `qq-api.getUserAlbums`），合并同样轮转，每项打 `feedPlatform` 角标。
 *
 * 纯合并逻辑 {@link mergeAccountFeedPages} / {@link mergeAccountAlbumPages} 单独导出，
 * 单测不用 Electron 桥。
 */

import PlatformAdapter from "@shared/platform-adapter/renderer";
import PlatformAuth from "@shared/platform-auth/renderer";
import { rotateWindow } from "@renderer/utils/rotate-window";
import { nonNegativeMod, shuffleByDay } from "@renderer/core/home-feed/day-seed";
import type {
    AccountFeedKind,
    IAccountAlbumPage,
    IAccountFeedPage,
    IRemoteAlbumBrief,
    IRemoteSheetBrief,
    IRemoteSong,
    SheetPlatform,
} from "@shared/platform-adapter/main/types";

/**
 * 参与聚合的平台（顺序固定：wy → tx → kg → qishui → bodian）。
 *
 * ## 两家新平台的可接范围（1.2.0 按上游 Folia 映射补齐）
 *
 * - `qishui`：`liked`（我喜欢）/ `playlists`（我的歌单）/ `featured`（`feed_modes`
 *   场景卡）/ `radio`（`feed { queue:'fm' }`）；**没有** `daily`，也**没有**专辑
 *   （上游 `capabilities.albums:false`，车机 SDK 无专辑端点）。
 * - `bodian`：`liked` / `playlists` / `featured`（`recommendations` +
 *   `home_module`+`ai_playlist_detail`）/ `radio`（`personal_fm`）/ 专辑
 *   （`user_albums`）；**没有** `daily`。
 *
 * 不支持的分类由适配器回 `available:false`，聚合器按既有规则跳过；
 * **空列表不等于不可用**：适配器登录成功但确实没有数据时回 `available:true + 空`，
 * 聚合器在整页为空时仍按既有口径回不可用页（UI 显示空态/隐藏由上层决定）。
 */
export const ACCOUNT_FEED_PLATFORMS = ["wy", "tx", "kg", "qishui", "bodian"] as const;

/** 可参与聚合的平台 key */
export type AccountFeedPlatform = (typeof ACCOUNT_FEED_PLATFORMS)[number];

/** 合法的 5 分类（与共享契约逐字一致） */
export const ACCOUNT_FEED_KINDS: readonly AccountFeedKind[] = Object.freeze([
    "daily",
    "featured",
    "liked",
    "playlists",
    "radio",
]);

/** 聚合器入参（`kind` 允许脏值，内部归一化） */
export interface IAccountFeedRequest {
    /** 只取某个平台；不传 = 全部已登录平台 */
    platform?: string;
    /** 分类 key */
    kind?: string;
    /** 条数上限（默认 30） */
    limit?: number;
    /**
     * 第几页（**仅 `featured` 用**，1 起，默认 1）。
     *
     * 「换一批」在探索页 = 整页重读，同一入参再问一次时必须换一批歌单，所以要把「第几批」
     * 传下来。**支持翻页的平台吃页码**：
     * - wy：`/api/personalized/playlist` 认 `limit` / `offset`（且它本身每次轮换）；
     * - kg：`getSheetSquare({ page })` 认页码（20 页上限，超了绕回）。
     *
     * 不支持翻页的平台（tx，见 {@link rotateRound}）会**忽略**它。
     *
     * 其它分类（daily / liked / playlists / radio）**不支持分页**，一律按第 1 页取
     * —— 给不认页码的接口硬塞参数只会拿到同一份数据，还可能被风控。
     */
    page?: number;
    /**
     * 轮转轮次（**仅 `featured` 里不支持翻页的平台用**，0 = 第一次读）。
     *
     * tx 的 `/recommend/playlists` **只有 `limit`、没有 `offset`**：`page > 1` 会直接回
     * 空页（`main/qq-api/data.ts` 的 `getRecommendPlaylists`），透传页码会让「QQ 的推荐歌单」
     * 整栏消失（比「换了没变化」更糟）。
     *
     * 所以不支持翻页的平台走**本地轮转**：向平台要一个**满额池子**（`limit` 取上游上限），
     * 再按本字段在池子里换窗口起点（{@link rotateFeaturedPage}）。`0` / 不传 = 不轮转，
     * 与改造前逐字一致。
     */
    rotateRound?: number;
    /**
     * 本地日期种子（**仅 `featured` 用**，由首页 `account-cards` 注入）。
     *
     * 目的：让「推荐」区**同一天内稳定、跨天变化**（用户 2026-12-05 拍板「两者都要」：
     * 账号个性化 + 每日轮换）。各平台的口径见 {@link loadAccountFeed}：
     * - `tx`：本地轮转窗口起点 += `dayIndex % 可用窗口数`（保留手动 `rotateRound` 叠加）；
     * - `kg`：歌单广场页码 += `dayIndex % 20`（原来恒第 1 页）；
     * - `qishui` / `bodian`：对返回歌单按天确定性打乱（无分页）；
     * - `wy`：**刻意不用**（保留其天然个性化轮换，见 {@link loadAccountFeed} 注释）。
     *
     * **不传 = 与改造前逐字一致**：Folia / 刷歌等其它调用方不受影响，只有首页会带它。
     */
    dayIndex?: number;
}

/** 带平台角标的条目 */
export type IAccountFeedItem = (IRemoteSong | IRemoteSheetBrief) & {
    /** 数据来自哪个账号平台（与 `platform` 同值，单独给 UI 用） */
    feedPlatform: AccountFeedPlatform;
};

/** 聚合结果（与 `IAccountFeedPage` 同构，`items` 带角标） */
export interface IMergedAccountFeedPage extends IAccountFeedPage {
    items: IAccountFeedItem[];
}

/** 一次聚合里某个平台的返回 */
export interface IAccountFeedContribution {
    platform: AccountFeedPlatform;
    page: IAccountFeedPage;
}

/** 供单测注入的依赖（默认值走真实 preload 桥） */
export interface IAccountFeedDeps {
    /** 已登录账号（未注入桥时返回空数组） */
    getAccounts: () => Promise<Array<{ platform?: string; status?: string }>>;
    /**
     * wy / kg 的适配器取数。
     *
     * `page` 只对 `featured` 有意义（适配器内部只在该分支用它），其余分类适配器忽略 ——
     * 调用方不必自己判断分类，见 {@link loadAccountFeed}。
     */
    getAdapterFeed: (
        platform: AccountFeedPlatform,
        kind: AccountFeedKind,
        limit: number,
        page?: number,
    ) => Promise<IAccountFeedPage>;
    /**
     * tx 的 qq-api 取数（返回已归一化的账号页）。
     *
     * `page` **对 tx 不生效**：上游 `/recommend/playlists` 只支持第一页，`loadAccountFeed`
     * 固定传 1，`featured` 的换一批由本地轮转完成（见该函数里的 tx 分支）。
     */
    getQqPage: (
        kind: AccountFeedKind,
        limit: number,
        page?: number,
    ) => Promise<QqApi.IMeloPage<QqApi.IMeloSong | QqApi.IMeloPlaylist> | null | undefined>;
}

/** 默认条数 */
const DEFAULT_LIMIT = 30;

/**
 * `featured` 里**不支持翻页**的平台（目前只有 tx）一次要取多少。
 *
 * 上游 `/recommend/playlists` 的 `limit` 上限就是 60（`main/qq-api/data.ts` 的
 * `clampLimit(limit, 25, 60)`），所以直接要满：60。池子必须**比展示量大**，
 * 本地轮转才挪得动；拿到 60 条后由 {@link rotateFeaturedPage} 按调用方的 `limit` 切窗口。
 */
const FEATURED_POOL_LIMIT = 60;

/**
 * 本地轮转一页 `featured`（给**不支持翻页**的平台用）。
 *
 * - `round <= 0`（第一次读 / 未传）：**原样返回**（与改造前逐字符一致）；
 * - 池子不够大（`items.length <= limit`）：也原样返回 —— 宁可重复上一批，
 *   也不能把这一栏变成空（QQ 单平台的「推荐歌单」栏一旦空了，用户只会看到少一栏）；
 * - 否则 `rotateWindow(items, round, limit)`：**窗口是调用方要的 `limit`**（不是池子的 60），
 *   每轮起点往后挪一个窗口、到末尾绕回。
 *
 * @param source 平台给的一页（items 是满额池子）
 * @param round 轮转轮次（0 = 不轮转）
 * @param limit 调用方要的条数（窗口大小）
 * @returns 轮转后的页（`available` / `itemType` / `needLogin` 原样保留）
 */
function rotateFeaturedPage<T extends IAccountFeedPage>(source: T, round: number, limit: number): T {
    if (!Number.isFinite(round) || round <= 0) {
        return source;
    }
    const items = Array.isArray(source?.items) ? source.items : [];
    if (items.length <= limit || limit <= 0) {
        return source;
    }
    return { ...source, items: rotateWindow(items, round, limit) };
}

/** 各分类默认条目类型（决定「未登录时空页」的 itemType） */
const DEFAULT_ITEM_TYPE: Record<AccountFeedKind, "song" | "sheet"> = {
    daily: "song",
    featured: "sheet",
    liked: "song",
    playlists: "sheet",
    radio: "song",
};

/** 稳定的空页（每次新对象） */
function emptyPage(
    kind: AccountFeedKind | null,
    over: Partial<IMergedAccountFeedPage> = {},
): IMergedAccountFeedPage {
    return {
        available: false,
        needLogin: false,
        itemType: kind ? DEFAULT_ITEM_TYPE[kind] : "song",
        items: [],
        hasMore: false,
        ...over,
    };
}

/**
 * 归一化分类 key（只认共享契约里的 5 个值）。
 *
 * @param value 原始值
 * @returns 合法分类；非法返回 null
 */
export function normalizeAccountFeedKind(value: unknown): AccountFeedKind | null {
    if (typeof value !== "string") {
        return null;
    }
    const trimmed = value.trim();
    return ACCOUNT_FEED_KINDS.find((kind) => kind === trimmed) ?? null;
}

/**
 * 归一化条数（`1..100`，非法回默认）。
 *
 * @param value 原始值
 * @returns 合法条数
 */
export function normalizeAccountFeedLimit(value: unknown): number {
    const numeric = typeof value === "number" ? value : Number(value);
    if (!Number.isFinite(numeric) || numeric <= 0) {
        return DEFAULT_LIMIT;
    }
    return Math.min(100, Math.floor(numeric));
}

/**
 * 归一化页码（**仅 `featured` 用**，1 起）。
 *
 * 非法值（`undefined` / `NaN` / 0 / 负数）一律回 1：号码是「第几批」的语义，
 * 没有 0 页。小数向下取整 —— 平台接口只认整数页码。
 *
 * @param value 原始值
 * @returns 合法页码（>= 1）
 */
export function normalizeAccountFeedPage(value: unknown): number {
    const numeric = typeof value === "number" ? value : Number(value);
    if (!Number.isFinite(numeric) || numeric < 1) {
        return 1;
    }
    return Math.floor(numeric);
}

/**
 * 归一化轮转轮次（**仅 `featured` 里不支持翻页的平台用**）。
 *
 * 非法值（`undefined` / `NaN` / 0 / 负数）一律回 0 = **不轮转**（第一次读的口径），
 * 小数向下取整 —— 轮次是「第几批」的计数，没有 0.5 批。
 *
 * @param value 原始值
 * @returns 合法轮次（>= 0）
 */
export function normalizeAccountFeedRotateRound(value: unknown): number {
    const numeric = typeof value === "number" ? value : Number(value);
    if (!Number.isFinite(numeric) || numeric <= 0) {
        return 0;
    }
    return Math.floor(numeric);
}

/**
 * 归一化本地日期种子（**仅 `featured` 用**）。
 *
 * `undefined` / `null` / 非法数字一律回 `null`（= **不使用**日轮换，与改造前逐字一致）；
 * 合法值向下取整（天序号本质是整数，可为负）。
 *
 * @param value 原始值
 * @returns 合法天序号；未提供 / 非法返回 null
 */
export function normalizeAccountFeedDayIndex(value: unknown): number | null {
    if (value === undefined || value === null) {
        return null;
    }
    const numeric = typeof value === "number" ? value : Number(value);
    if (!Number.isFinite(numeric)) {
        return null;
    }
    return Math.floor(numeric);
}

/**
 * 酷狗歌单广场的页数上限（用于把日种子映射成 `0..19` 的日偏移）。
 *
 * 与 `adapters/kg.ts` 的 `KG_SQUARE_MAX_PAGES`（=20）保持一致：那边对 `page` 会再做
 * `((page-1) % 20) + 1` 的绕回，所以这里只要给出一个落在 `0..19` 的偏移即可。
 * 说明：两处各有一份「20」是**跨进程**（renderer vs main adapter）无法直接共享常量所致，
 * 语义单一（歌单广场页数），改上游页数时两处需同步。
 */
const KG_SQUARE_ROTATION_PAGES = 20;

/**
 * 对「无分页」平台的 `featured` 结果按天确定性打乱（同日同序、跨天变）。
 *
 * 汽水（`feed_modes` 场景）/ 波点（`recommendations`）的推荐列表本身是固定顺序、
 * 不按天变；直接打乱即可在不改上游的前提下让「同一天稳定、跨天换一批」。
 * 条数 <= 1 或不可用页原样返回。
 *
 * @param source 平台返回的一页
 * @param dayIndex 天序号（打乱种子）
 * @returns 打乱后的页（其它字段原样保留）
 */
function shuffleFeaturedPage<T extends IAccountFeedPage>(source: T, dayIndex: number): T {
    const items = Array.isArray(source?.items) ? source.items : [];
    if (items.length <= 1) {
        return source;
    }
    return { ...source, items: shuffleByDay(items, dayIndex) };
}

/**
 * 给条目打平台角标（不修改原对象）。
 *
 * `platform` 是 UI 取歌 / 拼路由用的字段，适配器一般会自己带上；缺失时用来源平台补齐，
 * 避免跨账号合并后出现 `platform: undefined` 的条目。
 *
 * @param item 条目
 * @param platform 来源平台
 * @returns 带角标的新条目
 */
function withBadge(
    item: IRemoteSong | IRemoteSheetBrief,
    platform: AccountFeedPlatform,
): IAccountFeedItem {
    return {
        ...item,
        platform: item.platform ?? platform,
        feedPlatform: platform,
    } as IAccountFeedItem;
}

/**
 * 合并多个平台的返回（纯函数，单测直接调）。
 *
 * ## 为什么是**轮转**而不是「按平台顺序拼接再截断」
 *
 * 拼接式合并 + `slice(0, limit)` 会让**排在前面的平台独占配额**：调用方（首页卡片）
 * 传 `limit=10`，而这个 `limit` 同时也是**每平台**的请求上限，于是 wy 一家回 10 条
 * 就把 10 条配额占满，tx / kg 的内容永远进不了结果 —— 用户看到的就是
 * 「首页全是网易云的」。轮转（每轮每平台各取 1 条）保证「有几家登录，就有几家出现在
 * 前 `平台数` 条里」，同一平台内部顺序不变（平台自己的推荐排序是有意义的）。
 *
 * 例：三家各 10 条、`limit=10` → `wy, tx, kg, wy, tx, kg, wy, tx, kg, wy`
 * （4 / 3 / 3 条，先到者多一条，符合「每轮都从 wy 开始」的确定顺序）。
 *
 * 跳过规则见文件头。去重键是 `<feedPlatform>:<id>` —— 同一首歌在不同平台各留一份，
 * 因为角标不同、播放链路也不同；同平台内部的重复则只留第一条，且不额外占用别的平台的配额。
 *
 * @param contributions 各平台的返回（按期望顺序传入）
 * @param limit 最多保留多少条
 * @returns 合并后的账号页
 */
export function mergeAccountFeedPages(
    contributions: readonly IAccountFeedContribution[],
    limit = DEFAULT_LIMIT,
    kind: AccountFeedKind | null = null,
): IMergedAccountFeedPage {
    const safeLimit = normalizeAccountFeedLimit(limit);
    let itemType: "song" | "sheet" | null = null;
    let needLogin = false;
    let hasMore = false;
    /** 每个可用平台一个池子，池内已按 `<平台>:<id>` 去重 */
    const pools: Array<{ platform: AccountFeedPlatform; items: Array<IRemoteSong | IRemoteSheetBrief> }> = [];

    for (const contribution of contributions) {
        const page = contribution?.page;
        if (!page) {
            continue;
        }
        if (page.needLogin) {
            needLogin = true;
            continue;
        }
        // 「不支持」与「这次失败」都不贡献数据；失败不能拖垮其它平台
        if (!page.available || !Array.isArray(page.items) || page.items.length === 0) {
            continue;
        }
        if (itemType && page.itemType !== itemType) {
            // F 侧按 itemType 决定渲染形态，不能把歌单和歌曲混进同一页
            continue;
        }
        itemType = page.itemType === "sheet" ? "sheet" : "song";
        hasMore = hasMore || page.hasMore === true;

        const seenInPlatform = new Set<string>();
        const items: Array<IRemoteSong | IRemoteSheetBrief> = [];
        for (const raw of page.items) {
            if (!raw || typeof raw !== "object") {
                continue;
            }
            const id = String((raw as { id?: unknown }).id ?? "");
            if (!id || seenInPlatform.has(id)) {
                continue;
            }
            seenInPlatform.add(id);
            items.push(raw as IRemoteSong | IRemoteSheetBrief);
        }
        if (items.length > 0) {
            pools.push({ platform: contribution.platform, items });
        }
    }

    const cursors = pools.map(() => 0);
    const items: IAccountFeedItem[] = [];
    let exhausted = pools.length === 0;
    while (items.length < safeLimit && !exhausted) {
        exhausted = true;
        for (let index = 0; index < pools.length; index += 1) {
            const pool = pools[index];
            if (!pool) {
                continue;
            }
            const cursor = cursors[index] ?? 0;
            if (cursor >= pool.items.length) {
                continue;
            }
            exhausted = false;
            cursors[index] = cursor + 1;
            const raw = pool.items[cursor];
            if (!raw) {
                continue;
            }
            items.push(withBadge(raw, pool.platform));
            if (items.length >= safeLimit) {
                break;
            }
        }
    }

    // 「截断后还有剩余」才算还有下一页（与改造前的语义一致：只认平台自己报的 hasMore）
    const remaining = pools.some((pool, index) => (cursors[index] ?? 0) < pool.items.length);
    if (items.length === 0) {
        return emptyPage(kind, { needLogin, hasMore: hasMore && remaining });
    }
    return {
        available: true,
        needLogin: false,
        itemType: itemType ?? "song",
        items,
        hasMore: hasMore && remaining,
    };
}

/** QQ 歌曲 →统一歌曲（字段口径与 tx adapter 一致） */
function qqSongToRemote(song: QqApi.IMeloSong): IRemoteSong {
    return {
        platform: "tx",
        id: song.id,
        title: song.name,
        artist: song.singer ?? "",
        artists: song.singer ? song.singer.split(/\s*\/\s*/).filter(Boolean) : [],
        duration: song.duration ?? 0,
        album: song.album,
        artwork: song.cover,
        $raw: song,
    };
}

/** QQ 歌单 →统一歌单摘要 */
function qqPlaylistToRemote(playlist: QqApi.IMeloPlaylist): IRemoteSheetBrief {
    return {
        platform: "tx",
        id: playlist.id,
        title: playlist.name,
        artwork: playlist.cover,
        creator: playlist.creator,
        songCount: playlist.songCount,
        playCount: playlist.playCount,
    };
}

/**
 * 把 qq-api 的分页转成 `IAccountFeedPage`。
 *
 * 未登录（`needLogin`）优先于 `error` / 空列表：用户要看的是「去登录」，
 * 不是「加载失败」。上游没有这个能力时明确给 `available:false`，不编数据。
 *
 * @param kind 分类（决定 itemType）
 * @param page qq-api 的分页
 * @returns 账号页
 */
export function qqPageToAccountFeed(
    kind: AccountFeedKind,
    page: QqApi.IMeloPage<QqApi.IMeloSong | QqApi.IMeloPlaylist> | null | undefined,
): IAccountFeedPage {
    const base: IAccountFeedPage = {
        available: false,
        needLogin: false,
        itemType: DEFAULT_ITEM_TYPE[kind],
        items: [],
        hasMore: false,
    };
    if (!page) {
        return base;
    }
    if (page.needLogin) {
        return { ...base, needLogin: true };
    }
    if (page.error || !Array.isArray(page.items) || page.items.length === 0) {
        return base;
    }
    const items = page.items.filter((item): item is QqApi.IMeloSong & QqApi.IMeloPlaylist =>
        Boolean(item?.id),
    );
    if (items.length === 0) {
        return base;
    }
    return {
        available: true,
        needLogin: false,
        itemType: DEFAULT_ITEM_TYPE[kind],
        items:
            DEFAULT_ITEM_TYPE[kind] === "sheet"
                ? items.map((item) => qqPlaylistToRemote(item as QqApi.IMeloPlaylist))
                : items.map((item) => qqSongToRemote(item as QqApi.IMeloSong)),
        hasMore: page.hasMore === true,
    };
}

/** 默认依赖：真实 preload 桥；未注入时全部降级成空 */
function createDefaultDeps(): IAccountFeedDeps {
    return {
        getAccounts: async () => {
            try {
                return await PlatformAuth.getAccounts();
            } catch {
                return [];
            }
        },
        getAdapterFeed: async (platform, kind, limit, page) => {
            try {
                return await PlatformAdapter.getAccountFeed(platform, kind, limit, page);
            } catch {
                return emptyPage(kind);
            }
        },
        getQqPage: async (kind, limit, page) => {
            try {
                const bridge = typeof window === "undefined" ? undefined : window["@main/qq-api"];
                if (!bridge) {
                    return null;
                }
                /**
                 * `page` 只传给 `featured`（`getRecommendPlaylists` 是唯一支持分页的分类）。
                 * 其余分类固定第 1 页：`getDaily()` 没有页码，`getLikedSongs` /
                 * `getUserPlaylists` / `getPersonalFm` 的「下一页」是**追加**语义，
                 * 换一批时从第 2 页开始取只会让「我喜欢」少掉前 30 首。
                 *
                 * ⚠️ `featured` **也永远是第 1 页**：上游 `/recommend/playlists` 没有
                 * `offset`，`page > 1` 会回空页（`main/qq-api/data.ts` 的实现）。换一批由
                 * {@link loadAccountFeed} 在本地轮转实现，页码到不了这一层。
                 * 这里再钉死一次，避免以后有人把页码透传进来、静默把 QQ 这一栏清空。
                 */
                switch (kind) {
                    case "daily":
                        return bridge.getDaily();
                    case "featured":
                        return bridge.getRecommendPlaylists(1, limit);
                    case "liked":
                        return bridge.getLikedSongs(1, limit);
                    case "playlists":
                        return bridge.getUserPlaylists(1, limit);
                    case "radio":
                        return bridge.getPersonalFm(1, limit);
                    default:
                        return null;
                }
            } catch {
                return null;
            }
        },
    };
}

/**
 * 按 kind 跨平台取账号推荐。
 *
 * **不抛异常**：桥缺失 / 账号读取失败 / 单个平台失败都收敛成稳定空页。
 *
 * `request.page` / `request.rotateRound` 只对 `featured` 生效
 * （见 {@link IAccountFeedRequest.page} / {@link IAccountFeedRequest.rotateRound}）：
 * 支持翻页的平台（wy / kg）吃页码，不支持翻页的平台（tx）吃轮次 —— 后者走本地轮转，
 * 上游永远只问第 1 页。其它分类内部一律按第 1 页取，调用方不需要自己判断分类。
 *
 * @param request 平台（可选）+ 分类 + 条数（`featured` 还认页码 / 轮次）
 * @param overrides 单测注入的依赖（不传 = 真实桥）
 * @returns 合并后的账号页
 */
export async function loadAccountFeed(
    request: IAccountFeedRequest,
    overrides?: Partial<IAccountFeedDeps>,
): Promise<IMergedAccountFeedPage> {
    const kind = normalizeAccountFeedKind(request?.kind);
    if (!kind) {
        return emptyPage(null);
    }
    const limit = normalizeAccountFeedLimit(request?.limit);
    /** 页码只对 `featured` 有意义：其余分类不给平台接口乱传（它们不认页码） */
    const page = kind === "featured" ? normalizeAccountFeedPage(request?.page) : 1;
    /**
     * 轮转轮次：只对 `featured` 里**不支持翻页**的平台生效（目前是 tx），
     * 其它分类恒 0（= 不轮转，与改造前逐字一致）。
     */
    const rotateRound = kind === "featured" ? normalizeAccountFeedRotateRound(request?.rotateRound) : 0;
    /**
     * 本地日期种子：**只对 `featured` 生效**，不传 = null（各平台行为与改造前逐字一致）。
     * 具体口径见 {@link IAccountFeedRequest.dayIndex} 与下面各平台分支。
     */
    const dayIndex = kind === "featured" ? normalizeAccountFeedDayIndex(request?.dayIndex) : null;
    const deps: IAccountFeedDeps = { ...createDefaultDeps(), ...overrides };

    let accounts: Array<{ platform?: string; status?: string }> = [];
    try {
        accounts = await deps.getAccounts();
    } catch {
        accounts = [];
    }
    const loggedIn = ACCOUNT_FEED_PLATFORMS.filter((platform) =>
        accounts.some((account) => account?.platform === platform && account.status === "loggedIn"),
    );

    const requested = typeof request?.platform === "string" ? request.platform.trim() : "";
    const platforms = requested
        ? loggedIn.filter((platform) => platform === requested)
        : loggedIn;
    if (platforms.length === 0) {
        return emptyPage(kind, { needLogin: true });
    }

    const contributions: IAccountFeedContribution[] = [];
    for (const platform of platforms) {
        try {
            if (platform === "tx") {
                /**
                 * **tx 不给上游传页码**：`/recommend/playlists` 只有 `limit`、没有 `offset`
                 * （`main/qq-api/data.ts` 的 `getRecommendPlaylists` 对 `page > 1` 直接回空页），
                 * 传了第 2 页只会让「QQ 的推荐歌单」整栏消失（`available:false`），
                 * 比「换一批无效」更糟。
                 *
                 * 所以这里**固定要第 1 页**、`limit` 要满上游上限（{@link FEATURED_POOL_LIMIT}），
                 * 再按 `rotateRound` 在本地切窗口（{@link rotateFeaturedPage}）——
                 * 窗口大小是调用方要的 `limit`，与探索页热歌 / 新歌同一套轮转语义。
                 *
                 * **日轮换**：有 `dayIndex` 时把窗口起点再加 `dayIndex % 可用窗口数`
                 * （可用窗口数 = 池子条数 / 窗口大小）。同日同窗口、跨天换一批；
                 * 手动 `rotateRound` 仍在其上叠加（Folia「换一批」不受影响）。
                 */
                const txLimit = kind === "featured" ? FEATURED_POOL_LIMIT : limit;
                const page0 = await deps.getQqPage(kind, txLimit, 1);
                const normalized = qqPageToAccountFeed(kind, page0);
                let txRound = rotateRound;
                if (kind === "featured" && dayIndex !== null) {
                    const poolItems = Array.isArray(normalized.items) ? normalized.items : [];
                    const windowSize = limit > 0 ? limit : 1;
                    const poolPages = Math.max(1, Math.floor(poolItems.length / windowSize));
                    txRound += nonNegativeMod(dayIndex, poolPages);
                }
                contributions.push({
                    platform,
                    page: kind === "featured" ? rotateFeaturedPage(normalized, txRound, limit) : normalized,
                });
                continue;
            }
            /**
             * wy / kg 的 `featured` 都认页码（wy 走 `offset`、kg 走歌单广场页码），
             * 所以页码直接透传；其余分类适配器自己忽略它（`loadAccountFeed` 已钉成 1）。
             *
             * **日轮换（仅 `featured` 且有 `dayIndex`）**：
             * - `kg`：歌单广场页码 += `dayIndex % 20`（原来恒第 1 页）→ 每日换一页歌单；
             * - `wy`：**刻意不动**。它的 `/api/personalized/playlist` 本身就是「每次请求换一批」
             *   的个性化推荐（用户裁决「网易云保留其天然个性化轮换」），强行固定 offset 反而
             *   削弱个性化；跨天由带日的缓存键负责，不会命中昨日结果；
             * - `qishui` / `bodian`：无分页，取回后按天确定性打乱（见下）。
             */
            const adapterPlatform = platform as Exclude<AccountFeedPlatform, "tx">;
            let pageForPlatform = page;
            if (kind === "featured" && dayIndex !== null && adapterPlatform === "kg") {
                pageForPlatform = page + nonNegativeMod(dayIndex, KG_SQUARE_ROTATION_PAGES);
            }
            let adapterPage =
                (await deps.getAdapterFeed(adapterPlatform, kind, limit, pageForPlatform)) ??
                emptyPage(kind);
            if (
                kind === "featured" &&
                dayIndex !== null &&
                (adapterPlatform === "qishui" || adapterPlatform === "bodian")
            ) {
                adapterPage = shuffleFeaturedPage(adapterPage, dayIndex);
            }
            contributions.push({ platform, page: adapterPage });
        } catch {
            // 一家平台失败只少一份数据，不能让整页变成错误态
            contributions.push({ platform, page: emptyPage(kind) });
        }
    }

    return mergeAccountFeedPages(contributions, limit, kind);
}

// ========== 账号「收藏的专辑」（与 5 分类并列的独立能力） ==========

/** 聚合器入参（只认平台 + 条数） */
export interface IAccountAlbumRequest {
    /** 只取某个平台；不传 = 全部已登录平台 */
    platform?: string;
    /** 条数上限（默认 30） */
    limit?: number;
}

/** 带平台角标的专辑条目 */
export type IAccountAlbumItem = IRemoteAlbumBrief & {
    /** 数据来自哪个账号平台（与 `platform` 同值，单独给 UI 用） */
    feedPlatform: AccountFeedPlatform;
};

/** 聚合结果（与 `IAccountAlbumPage` 同构，`items` 带角标） */
export interface IMergedAccountAlbumPage {
    available: boolean;
    needLogin: boolean;
    items: IAccountAlbumItem[];
}

/** 一次聚合里某个平台的专辑返回 */
export interface IAccountAlbumContribution {
    platform: AccountFeedPlatform;
    page: IAccountAlbumPage;
}

/** 供单测注入的依赖（默认值走真实 preload 桥） */
export interface IAccountAlbumsDeps {
    /** 已登录账号（未注入桥时返回空数组） */
    getAccounts: () => Promise<Array<{ platform?: string; status?: string }>>;
    /** wy / kg 的适配器取数 */
    getAdapterAlbums: (platform: AccountFeedPlatform, limit: number) => Promise<IAccountAlbumPage>;
    /** tx 的 qq-api 取数（返回已归一化的 QQ 专辑页） */
    getQqAlbums: (
        limit: number,
    ) => Promise<QqApi.IMeloPage<QqApi.IMeloAlbum> | null | undefined>;
}

/** 稳定的空专辑页 */
function emptyAlbumPage(over: Partial<IMergedAccountAlbumPage> = {}): IMergedAccountAlbumPage {
    return {
        available: false,
        needLogin: false,
        items: [],
        ...over,
    };
}

/** QQ 专辑 →统一专辑摘要 */
function qqAlbumToRemote(album: QqApi.IMeloAlbum): IRemoteAlbumBrief {
    return {
        platform: "tx",
        id: album.albumMid,
        title: album.name,
        artwork: album.cover,
        artist: album.singer,
        publishDate: album.publishTime,
        songCount: album.trackCount,
    };
}

/**
 * 合并多个平台的专辑页（**同样轮转**）。
 *
 * 规则与 {@link mergeAccountFeedPages} 一致，只少了 `itemType` 判定（专辑就是专辑）：
 * 跳过 `needLogin` / `available:false` / 空页，每轮每平台各取 1 条，去重键
 * `<feedPlatform>:<id>`，`needLogin` 优先。
 *
 * @param contributions 各平台的返回（按期望顺序传入）
 * @param limit 最多保留多少条
 * @returns 合并后的专辑页
 */
export function mergeAccountAlbumPages(
    contributions: readonly IAccountAlbumContribution[],
    limit = DEFAULT_LIMIT,
): IMergedAccountAlbumPage {
    const safeLimit = normalizeAccountFeedLimit(limit);
    let needLogin = false;
    const pools: Array<{ platform: AccountFeedPlatform; items: IRemoteAlbumBrief[] }> = [];

    for (const contribution of contributions) {
        const page = contribution?.page;
        if (!page) {
            continue;
        }
        if (page.needLogin) {
            needLogin = true;
            continue;
        }
        if (!page.available || !Array.isArray(page.items) || page.items.length === 0) {
            continue;
        }
        const seenInPlatform = new Set<string>();
        const items: IRemoteAlbumBrief[] = [];
        for (const raw of page.items) {
            if (!raw || typeof raw !== "object") {
                continue;
            }
            const id = String((raw as { id?: unknown }).id ?? "");
            if (!id || seenInPlatform.has(id)) {
                continue;
            }
            seenInPlatform.add(id);
            items.push(raw);
        }
        if (items.length > 0) {
            pools.push({ platform: contribution.platform, items });
        }
    }

    const cursors = pools.map(() => 0);
    const items: IAccountAlbumItem[] = [];
    let exhausted = pools.length === 0;
    while (items.length < safeLimit && !exhausted) {
        exhausted = true;
        for (let index = 0; index < pools.length; index += 1) {
            const pool = pools[index];
            if (!pool) {
                continue;
            }
            const cursor = cursors[index] ?? 0;
            if (cursor >= pool.items.length) {
                continue;
            }
            exhausted = false;
            cursors[index] = cursor + 1;
            const raw = pool.items[cursor];
            if (!raw) {
                continue;
            }
            items.push({
                ...raw,
                platform: raw.platform ?? pool.platform,
                feedPlatform: pool.platform,
            });
            if (items.length >= safeLimit) {
                break;
            }
        }
    }

    if (items.length === 0) {
        return emptyAlbumPage({ needLogin });
    }
    return { available: true, needLogin: false, items };
}

/** 默认依赖：真实 preload 桥；未注入时全部降级成空 */
function createDefaultAlbumDeps(): IAccountAlbumsDeps {
    return {
        getAccounts: async () => {
            try {
                return await PlatformAuth.getAccounts();
            } catch {
                return [];
            }
        },
        getAdapterAlbums: async (platform, limit) => {
            try {
                return await PlatformAdapter.getAccountAlbums(platform, limit);
            } catch {
                return { available: false, needLogin: false, items: [] };
            }
        },
        getQqAlbums: async (limit) => {
            try {
                const bridge = typeof window === "undefined" ? undefined : window["@main/qq-api"];
                if (!bridge) {
                    return null;
                }
                return await bridge.getUserAlbums(1, limit);
            } catch {
                return null;
            }
        },
    };
}

/**
 * 跨平台取账号「收藏的专辑」。
 *
 * 平台循环与 {@link loadAccountFeed} 完全一致（只 loop 已登录；传了 `platform`
 * 就只取那一家），合并同样轮转，每项打 `feedPlatform` 角标。**永不抛异常**：
 * 桥缺失 / 账号读取失败 / 单个平台失败都收敛成稳定空页。
 *
 * @param request 平台（可选）+ 条数
 * @param overrides 单测注入的依赖（不传 = 真实桥）
 * @returns 合并后的专辑页
 */
export async function loadAccountAlbums(
    request: IAccountAlbumRequest,
    overrides?: Partial<IAccountAlbumsDeps>,
): Promise<IMergedAccountAlbumPage> {
    const limit = normalizeAccountFeedLimit(request?.limit);
    const deps: IAccountAlbumsDeps = { ...createDefaultAlbumDeps(), ...overrides };

    let accounts: Array<{ platform?: string; status?: string }> = [];
    try {
        accounts = await deps.getAccounts();
    } catch {
        accounts = [];
    }
    const loggedIn = ACCOUNT_FEED_PLATFORMS.filter((platform) =>
        accounts.some((account) => account?.platform === platform && account.status === "loggedIn"),
    );

    const requested = typeof request?.platform === "string" ? request.platform.trim() : "";
    const platforms = requested
        ? loggedIn.filter((platform) => platform === requested)
        : loggedIn;
    if (platforms.length === 0) {
        return emptyAlbumPage({ needLogin: true });
    }

    const contributions: IAccountAlbumContribution[] = [];
    for (const platform of platforms) {
        try {
            if (platform === "tx") {
                const page = await deps.getQqAlbums(limit);
                if (!page || page.error || !Array.isArray(page.items)) {
                    contributions.push({
                        platform,
                        page: { available: false, needLogin: page?.needLogin === true, items: [] },
                    });
                    continue;
                }
                const items = page.items
                    .filter((album): album is QqApi.IMeloAlbum => Boolean(album?.albumMid))
                    .map(qqAlbumToRemote);
                contributions.push({
                    platform,
                    page: {
                        available: items.length > 0,
                        needLogin: false,
                        items,
                    },
                });
                continue;
            }
            const page = (await deps.getAdapterAlbums(
                platform as Exclude<AccountFeedPlatform, "tx">,
                limit,
            )) ?? { available: false, needLogin: false, items: [] };
            contributions.push({ platform, page });
        } catch {
            // 一家平台失败只少一份数据，不能让整页变成错误态
            contributions.push({ platform, page: { available: false, needLogin: false, items: [] } });
        }
    }

    return mergeAccountAlbumPages(contributions, limit);
}

export default {
    ACCOUNT_FEED_KINDS,
    ACCOUNT_FEED_PLATFORMS,
    loadAccountAlbums,
    loadAccountFeed,
    mergeAccountAlbumPages,
    mergeAccountFeedPages,
    normalizeAccountFeedKind,
    normalizeAccountFeedLimit,
    qqPageToAccountFeed,
};
