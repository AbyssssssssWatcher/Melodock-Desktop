/**
 * @file save-as.ts
 * @description
 * 「收藏 / 订阅」两个落点的**唯一实现**。
 *
 * ## 语义（用户原话）
 * - **收藏**：变成本地歌单（快照）。之后不再跟随链接同步，用户可以在里面删歌、加歌；
 * - **订阅**：在线歌单。启动 / 打开 / 点「更新」时同步（同一歌单 1 分钟最多一次），
 *   源有增删必须同步过来，用户不能手动改。
 *
 * ## 为什么单独一个文件
 * 「网络歌单页（平台歌单）」和「feed 页（每日推荐 / 热歌速递 / 新歌推荐）」
 * 都要落这两个点。以前 `remote-sheet` 自己写了一份 `addSheet → updateSheet →
 * replaceSheetMusicList` 的三步流程，feed 页再抄一份就必然漂移（字段补一处漏一处）。
 * 收敛到这里，两步流程只存在一份。
 *
 * ## feed 的伪协议源地址不在这里拼
 * `melodock://feed/...` 的**生成与解析**都在同步器
 * （`core/music-sheet/sync/subscribed-sync.ts` 的 `buildFeedSourceUrl` / `parseFeedSourceUrl`）。
 * 调用方直接 import 那个构造函数，不要在这里再写一份拼接逻辑 ——
 * 两处拼格式，改一处漏一处就会出现「能订阅但永远同步失败」的歌单。
 *
 * ## 榜单为什么反过来（生成在这里、解析在同步器）
 * 榜单不仅要拼地址，还要**先翻页拿全量**再落库（见 `fetchToplistSongs`），
 * 这两件事是同一个业务动作的两半，放一起才能保证「拼出来的地址」和「拉取用的参数」同源。
 * 前缀字面量 `TOPLIST_SOURCE_URL_PREFIX` 只在这里定义一份，同步器 import 过去解析——
 * 依旧是「格式只有一个出处」，只是出处从同步器挪到了这里。
 *
 * ## 为什么是惰性 `require` 而不是顶层 `import`
 * `@renderer/core/music-sheet` → `frontend` → `backend` → `default-sheet` →
 * `@shared/i18n/renderer` 依赖 `window`，在 Node 里加载不了。
 * 本模块的顺序编排需要被单测覆盖（`node:test` 跑在 Node 里），
 * 所以 API 面通过 `import type` 拿类型（编译期擦除、无运行时依赖），
 * 真实实现用惰性 `require`（同一套写法见 `core/home-feed/platforms.ts`）。
 */

import { localPluginName } from "@/common/constant";

/** `music-sheet/frontend` 的模块类型（仅用于惰性 require 与类型派生） */
type SheetsFrontendModule = typeof import("@renderer/core/music-sheet/frontend/index.old");

/**
 * 落库所需的最小 API 面。
 *
 * 直接用 `frontend` 模块的真实签名派生，避免这里再抄一份签名（抄了就会漂）。
 */
export type ISaveAsApi = Pick<
    SheetsFrontendModule,
    "addSheet" | "updateSheet" | "replaceSheetMusicList" | "upsertSubscribedSheet" | "getAllSheets"
>;

/**
 * 取真实 API。
 *
 * @returns MusicSheet frontend 模块（满足 {@link ISaveAsApi}）
 */
function resolveDefaultApi(): ISaveAsApi {
    // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
    const module = require("@renderer/core/music-sheet/frontend/index.old") as SheetsFrontendModule;
    return module;
}

/** 「收藏」落点的入参 */
export interface ISaveSongsAsLocalInput {
    /** 歌单名（原歌单标题） */
    title: string;
    /** 封面 */
    cover?: string;
    /** 简介 */
    description?: string;
    /** 要存进新歌单的曲目（会浅拷贝一份再写库） */
    songs: IMusic.IMusicItem[];
}

/** 「订阅」落点的入参 */
export interface ISaveSongsAsSubscribedInput extends ISaveSongsAsLocalInput {
    /**
     * 订阅源链接原文（或 feed 的伪协议地址）。
     *
     * feed 场景**不要手拼**，用同步器导出的构造函数：
     * `buildFeedSourceUrl({ kind, platforms, size })`
     * （`@renderer/core/music-sheet/sync/subscribed-sync`），
     * 保证生成与解析在同一个文件里改，不会两边格式单点不一致。
     */
    sourceUrl: string;
    /** 订阅源平台（feed 场景填占位平台，只参与 upsert 去重键） */
    sourcePlatform: string;
    /** 订阅源远端 id（feed 场景填 {@link buildFeedSourceListId}） */
    sourceListId: string;
}

/** feed 三栏（与 `FeedKind` 对齐；`brush` 是占位页，没有可订阅内容） */
export type FeedSourceKind = "daily" | "hot" | "new";

/**
 * feed 订阅的去重键（`sourceListId`）。
 *
 * 取值固定为 `feed:<kind>`，**只到栏目粒度**：
 * - 不含平台：用户从「wy,tx」换到「wy,tx,kg」再点订阅时，应该**更新**已有那份订阅
 *   （后续同步会自己按最新平台组合重新取），而不是堆出第二条「每日推荐」；
 * - 不含 size：列表从 30 首涨到 100 首不该变成一张新歌单。
 *
 * `(sourcePlatform, sourceListId)` 是 `upsertSubscribedSheet` 的去重键，所以这两条
 * 合起来表达的是「每日推荐我只订阅一份」。平台组合与条数都写在 `sourceUrl` 里，
 * 同步时以 URL 为准（见 `sync/subscribed-sync.ts` 的 `parseFeedSourceUrl`）。
 *
 * @param kind 栏目
 * @returns 形如 `feed:daily` 的去重键
 */
export function buildFeedSourceListId(kind: FeedSourceKind): string {
    return `feed:${kind}`;
}

/**************************** 榜单（toplist）订阅 ****************************
 *
 * 榜单和 feed 一样「不是一个可以直接 `parseSheet` 的链接」，但比 feed 多一个维度：
 * 它是**某个平台上的某个榜单**（`platform` + `id`），所以订阅源地址里必须带上这两段。
 *
 * ```text
 * melodock://toplist/<platform>/<encodeURIComponent(id)>
 * 例：melodock://toplist/wy/3778678
 * ```
 *
 * ⚠️ 地址的**解析**在同步器（`sync/subscribed-sync.ts` 的 `parseToplistSourceUrl`），
 * 前缀字面量只在这里定义一份，同步器 import 过去用（见该文件的 import）。
 * 两边各写一份字符串，改一处漏一处就会出现「能订阅但永远同步失败」的歌单。
 */

/**
 * 榜单订阅源地址前缀。
 *
 * 导出是为了让同步器复用同一个字面量（生成与解析不能各写一份）。
 */
export const TOPLIST_SOURCE_URL_PREFIX = "melodock://toplist/";

/**
 * 生成榜单订阅源地址。
 *
 * @param platform 平台 key（wy / tx / kg / kw / qishui）
 * @param id 榜单 id（数字或字符串，会先 trim）
 * @returns 形如 `melodock://toplist/wy/3778678`
 *
 * @example
 * buildToplistSourceUrl("wy", "3778678"); // "melodock://toplist/wy/3778678"
 * buildToplistSourceUrl("tx", "a/b");      // "melodock://toplist/tx/a%2Fb"
 */
export function buildToplistSourceUrl(platform: string, id: string): string {
    const safePlatform = String(platform ?? "").trim();
    const safeId = String(id ?? "").trim();
    // id 必须编码：榜单 id 理论上可能带 `/`（编码后仍是单段，解析侧 split 才不会多切一段）
    return `${TOPLIST_SOURCE_URL_PREFIX}${safePlatform}/${encodeURIComponent(safeId)}`;
}

/**
 * 榜单订阅的去重键（`sourceListId`）。
 *
 * 取值固定为 `toplist:<platform>:<id>`：一个榜单只订阅一份。
 * 带上平台是必须的 —— 网易云和 QQ 的榜单 id 可能撞号（都是纯数字），
 * 只用 id 会把两个平台的榜单判成同一条订阅。
 *
 * @param platform 平台 key
 * @param id 榜单 id
 * @returns 形如 `toplist:wy:3778678`
 */
export function buildToplistSourceListId(platform: string, id: string): string {
    return `toplist:${String(platform ?? "").trim()}:${String(id ?? "").trim()}`;
}

/**
 * 可以写进 `sourcePlatform` 的平台集合（与 `OnlinePlatform` 一致）。
 *
 * 榜单页的 `params.platform` 来自路由，理论上可能是任意字符串
 * （手改地址栏 / 历史脏数据），而 `upsertSubscribedSheet` 的入参类型只接受这五个值。
 */
const TOPLIST_SUBSCRIBE_PLATFORMS = ["wy", "tx", "kg", "kw", "qishui"] as const;

/** 上述集合的元素类型 */
export type ToplistSubscribePlatform = (typeof TOPLIST_SUBSCRIBE_PLATFORMS)[number];

/**
 * 把路由里的平台 key 收敛成 `upsertSubscribedSheet` 能接受的值。
 *
 * 不在白名单时退化成 `wy`（与 `home-feed` 的兜底平台同口径）并 `console.warn`：
 * 榜单本身仍然能拉取（拉取用的是 `params.platform`，不是这个值），
 * 只是订阅行的「来源平台」标签会落到网易云 —— 比直接不显示按钮好。
 *
 * @param platform 路由平台 key
 * @returns 白名单内的平台 key
 */
export function normalizeToplistSubscribePlatform(platform: string): ToplistSubscribePlatform {
    const value = String(platform ?? "").trim() as ToplistSubscribePlatform;
    if ((TOPLIST_SUBSCRIBE_PLATFORMS as readonly string[]).includes(value)) {
        return value;
    }
    console.warn(
        `[save-as] 榜单平台「${String(platform ?? "")}」不在订阅支持范围内，sourcePlatform 退化为 wy`,
    );
    return "wy";
}

/** 榜单分页拉取的默认页数上限（护栏：插件 `isEnd` 不可信时别无限翻） */
const TOP_LIST_DEFAULT_MAX_PAGES = 10;

/** 插件 `getTopListDetail` 单页返回里我们用到的字段 */
export interface ITopListDetailPage {
    /** 本页曲目 */
    musicList?: IMusic.IMusicItem[];
    /** 是否已经到底 */
    isEnd?: boolean;
}

/** 拉取榜单某一页的调用签名（生产走插件管理器，单测注入桩） */
export type TopListDetailPageLoader = (
    topListItem: unknown,
    page: number,
) => Promise<ITopListDetailPage | null | undefined>;

/** `fetchToplistSongs` 的入参 */
export interface IFetchToplistSongsInput {
    /** 平台 key（wy / tx / kg / kw / qishui） */
    platform: string;
    /** 榜单 id */
    id: string;
    /** 最多翻几页，默认 10（护栏：插件 isEnd 不可信时别无限翻） */
    maxPages?: number;
}

/** `fetchToplistSongs` 的可注入依赖（单测用；不传走真实插件） */
export interface IFetchToplistSongsDeps {
    /** 拉取某一页（默认实现见 {@link resolveDefaultTopListLoader}） */
    callTopListDetail?: TopListDetailPageLoader;
}

/** `plugin-manager/renderer` 里我们用到的最小 API 面 */
interface IPluginManagerLike {
    callPluginDelegateMethod: (
        delegate: { platform?: string },
        method: "getTopListDetail",
        ...args: unknown[]
    ) => Promise<unknown>;
}

/**
 * 取真实的「按页拉榜单」实现。
 *
 * 惰性 `require`（不给顶层 `import`）的理由同文件头：`plugin-manager/renderer`
 * 在模块顶层读 `window["@shared/plugin-manager"]`，Node 里 import 就炸，
 * 而本函数要被 `node:test` 覆盖（虽然是靠注入桩，但模块本身得能被加载）。
 *
 * @param platform 平台 key（插件按 platform 定位 delegate）
 * @returns 按页拉取函数
 */
function resolveDefaultTopListLoader(platform: string): TopListDetailPageLoader {
    // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
    const loaded = require("@shared/plugin-manager/renderer") as
        | IPluginManagerLike
        | { default?: IPluginManagerLike };
    // 兼容两种产物形态：webpack 的 ESM 命名空间（有 default）/ CJS 直接给对象
    const manager = ((loaded as { default?: IPluginManagerLike })?.default ??
        loaded) as IPluginManagerLike;

    return async (topListItem, page) =>
        (await manager.callPluginDelegateMethod(
            { platform },
            "getTopListDetail",
            topListItem,
            page,
        )) as ITopListDetailPage | null | undefined;
}

/**
 * 把 `maxPages` 收敛成 `>= 1` 的整数，非法值回落到默认 10。
 *
 * @param maxPages 用户传入值
 * @returns 页数上限
 */
function normalizeMaxPages(maxPages: number | undefined): number {
    const value = Number(maxPages);
    if (!Number.isFinite(value)) {
        return TOP_LIST_DEFAULT_MAX_PAGES;
    }
    const pageCount = Math.floor(value);
    return pageCount >= 1 ? pageCount : TOP_LIST_DEFAULT_MAX_PAGES;
}

/**
 * **把一个榜单翻到底，拿全量曲目**。
 *
 * 为什么必须翻到底：榜单详情页首屏只拉了第一页（`pageSize` 通常 100），
 * 直接拿页面上的 `musicList` 去落库，用户会得到一张「只有前 100 首」的收藏 / 订阅，
 * 而且**不会报错**——只能等他滚到第 200 首时才发现少了一半。
 *
 * 停止条件（任一命中就停）：
 * 1. 本页 `isEnd === true`；
 * 2. 本页空（`musicList` 为空或缺失）—— 空页再翻只会重复打请求；
 * 3. 返回 `null` / 抛错；
 * 4. 已经翻满 `maxPages`（默认 10）。
 *
 * ⚠️ **任何一页失败都返回已拿到的部分**，不整体抛错：用户点「收藏」时
 * 拿到 300 首总比「失败，请重试」好；剩余缺失部分他还能自己加歌（收藏是快照）。
 *
 * @param input 平台 / 榜单 id / 页数上限
 * @param deps 可注入的按页拉取实现（单测用）
 * @returns 累积曲目（按页顺序；可能为空数组）
 *
 * @example
 * const songs = await fetchToplistSongs({ platform: "wy", id: "3778678" });
 * await saveSongsAsLocalSheet({ title: "飙升榜", songs });
 */
export async function fetchToplistSongs(
    input: IFetchToplistSongsInput,
    deps?: IFetchToplistSongsDeps,
): Promise<IMusic.IMusicItem[]> {
    const platform = String(input?.platform ?? "").trim();
    const listId = String(input?.id ?? "").trim();
    if (!platform || !listId) {
        // 缺平台或缺 id 时连请求都不该发（插件会返回空，白打一次 IPC）
        return [];
    }

    const maxPages = normalizeMaxPages(input?.maxPages);
    const callTopListDetail = deps?.callTopListDetail ?? resolveDefaultTopListLoader(platform);
    // 与页面首屏调用保持同一形态（`getTopListDetail(topListItem, page)`）
    const topListItem = { platform, id: listId };

    const songs: IMusic.IMusicItem[] = [];
    for (let page = 1; page <= maxPages; page++) {
        let result: ITopListDetailPage | null | undefined;
        try {
            result = await callTopListDetail(topListItem, page);
        } catch (error) {
            // 带 page 号：插件哪一页挂了要能直接从日志看出来
            console.warn(
                `[save-as] 榜单分页拉取失败（platform=${platform} id=${listId} page=${page}），已保留前 ${songs.length} 首`,
                error,
            );
            break;
        }
        if (!result) {
            console.warn(
                `[save-as] 榜单分页返回空（platform=${platform} id=${listId} page=${page}），已保留前 ${songs.length} 首`,
            );
            break;
        }
        const pageSongs = Array.isArray(result.musicList) ? result.musicList : [];
        songs.push(...pageSongs);
        if (!pageSongs.length || result.isEnd === true) {
            break;
        }
    }
    return songs;
}

/**
 * 把一批曲目**收藏**成新的本地歌单（快照）。
 *
 * 顺序固定为 `addSheet → updateSheet（封面/简介）→ replaceSheetMusicList`：
 * `addSheet` 只能给名字，元信息与曲目必须后补；反过来写（先 replace 再 update）
 * 会让歌单在列表里闪一下无封面状态。
 *
 * @param input 歌单名 / 封面 / 简介 / 曲目
 * @param deps 可注入的 API（单测用；不传则取真实 frontend）
 * @returns 新歌单 id
 * @throws 新建歌单失败时抛错（调用方负责 toast）
 */
export async function saveSongsAsLocalSheet(
    input: ISaveSongsAsLocalInput,
    deps?: ISaveAsApi,
): Promise<string> {
    const api = deps ?? resolveDefaultApi();
    const created = await api.addSheet(input.title);
    if (!created?.id) {
        throw new Error("新建收藏歌单失败");
    }
    await api.updateSheet(created.id, {
        artwork: input.cover,
        description: input.description,
    });
    await api.replaceSheetMusicList(created.id, [...input.songs]);
    return created.id;
}

/**
 * 生成 feed 收藏歌单的标题：`<base>(<YYYY-MM-DD>)`。
 *
 * 三栏（每日推荐 / 热歌速递 / 新歌推荐）口径一致：收藏名带本地日期，
 * 同一天再收藏就复用同名歌单整份刷新（见 {@link saveDatedSnapshotAsLocalSheet}）。
 *
 * 为什么日期由调用方传入、不在这里 `new Date()`：
 * 1. 纯函数好单测（不用 mock 时间）；
 * 2. 日期时区由调用方决定 —— 调用方用 `dayjs().format("YYYY-MM-DD")`
 *    （**本地时区**，与 `core/home-feed/day-seed.ts` 的本地日期口径一致），
 *    避免东八区凌晨把「今天」算成 UTC 的昨天。
 *
 * @param base 标题前缀（feed 传 `FEED_TITLE[kind]`，如「每日推荐」）
 * @param dateStr 已格式化好的日期字符串（`YYYY-MM-DD`）
 * @returns 带日期后缀的标题；日期为空时退回前缀本身（不留下空括号）
 *
 * @example
 * buildDatedSheetTitle("每日推荐", "2026-12-05"); // "每日推荐(2026-12-05)"
 */
export function buildDatedSheetTitle(base: string, dateStr: string): string {
    const date = String(dateStr ?? "").trim();
    if (!date) {
        return String(base ?? "");
    }
    return `${String(base ?? "")}(${date})`;
}

/** feed 带日期快照落库的返回 */
export interface ISaveDatedSnapshotResult {
    /** 歌单 id（复用的旧歌单或新建的歌单） */
    id: string;
    /** 是否复用了**同名**的本地歌单（true = 整份刷新了今天已有的收藏） */
    reused: boolean;
}

/**
 * 把 feed 快照（每日推荐 / 热歌速递 / 新歌推荐）存成本地歌单，
 * **同一天重复收藏复用同名歌单并整份刷新**。
 *
 * 语义与 `saveSongsAsLocalSheet` 的「快照」一致，区别只在去重：
 * 1. 先 `getAllSheets()` 找 `title === 目标名 && platform === localPluginName && type === "local"`
 *    的第一张；
 * 2. **命中** → `updateSheet`（封面 / 简介）+ `replaceSheetMusicList`（整份替换），不新建；
 * 3. **未命中** → 走 `saveSongsAsLocalSheet` 新建。
 *
 * 为什么只按 `(title, platform, type)` 精确匹配：
 * - `title` 里已带日期，跨天自然得到新名字 → 新歌单，符合「每日快照」；
 * - 不加来源标记字段是项目目前没有该字段，最小方案按标题精确匹配；
 *   若用户手动把某张本地歌单改名成同一天的名字，会被当成「今天那份」刷新（已知取舍）。
 *
 * ⚠️ `type === "local"` 不能省：订阅 / 聚合 / 我喜欢都不是 feed 快照，
 * 同名也不该被覆盖。
 *
 * @param input 歌单名（应已带日期）/ 封面 / 简介 / 曲目
 * @param deps 可注入的 API（单测用；不传则取真实 frontend）
 * @returns 歌单 id 与「是否复用」
 */
export async function saveDatedSnapshotAsLocalSheet(
    input: ISaveSongsAsLocalInput,
    deps?: ISaveAsApi,
): Promise<ISaveDatedSnapshotResult> {
    const api = deps ?? resolveDefaultApi();
    const existing = api.getAllSheets().find(
        (sheet) =>
            sheet?.title === input.title &&
            sheet?.platform === localPluginName &&
            sheet?.type === "local",
    );

    if (existing?.id) {
        await api.updateSheet(existing.id, {
            artwork: input.cover,
            description: input.description,
        });
        await api.replaceSheetMusicList(existing.id, [...input.songs]);
        return { id: existing.id, reused: true };
    }

    const id = await saveSongsAsLocalSheet(input, api);
    return { id, reused: false };
}

/**
 * 把一批曲目**订阅**成在线歌单（按 `(sourcePlatform, sourceListId)` 去重）。
 *
 * 已存在同源订阅时只更新内容与元信息，不重复建行（`created === false`）。
 *
 * @param input 源信息 + 歌单名 / 封面 / 简介 / 曲目
 * @param deps 可注入的 API（单测用；不传则取真实 frontend）
 * @returns 歌单 id 与「本次是否新建」
 */
export async function saveSongsAsSubscribedSheet(
    input: ISaveSongsAsSubscribedInput,
    deps?: ISaveAsApi,
): Promise<{ sheetId: string; created: boolean }> {
    const api = deps ?? resolveDefaultApi();
    const result = await api.upsertSubscribedSheet({
        sourceUrl: input.sourceUrl,
        sourcePlatform: input.sourcePlatform as OnlinePlatform,
        sourceListId: input.sourceListId,
        title: input.title,
        cover: input.cover,
        description: input.description,
        songCount: input.songs.length,
        musicList: [...input.songs],
        // 源歌单真有 0 首时不能建空订阅（否则每次同步都会被判定成"远端为空"）
        allowEmpty: false,
    });
    return { sheetId: result.sheetId, created: result.created };
}
