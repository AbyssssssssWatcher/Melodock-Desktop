/**
 * @file main/folia/provider-api.ts
 * @description
 * 宿主侧 `/melo/provider/*` 的**协议骨架**：把 Folia 在线 provider 的每个 action
 * 映射成一份 JSON，由 HTTP 层回给资料库页面。
 *
 * ## 为什么不是 Subsonic 了
 *
 * Folia 的资料库原本只认 Navidrome/Subsonic，所以上一版把宿主伪装成一台 Subsonic
 * 服务器，结果五分类全部挤在「Navi」一个页签里。现在改成注册一个在线 provider
 * （`services/onlineMusic/melodock`），它的每个调用都落到这里：
 *
 * | action | 语义 |
 * | --- | --- |
 * | `playlists` | 收藏：宿主收藏歌单 + 订阅歌单 |
 * | `playlistTracks` | 某个歌单的曲目 |
 * | `albums` | 专辑：宿主收藏的专辑 |
 * | `albumTracks` | 某张专辑的曲目 |
 * | `daily` | 推荐：每日推荐 |
 * | `personalFm` | 推荐：私人 FM |
 * | `recommendedPlaylists` | 推荐 / 探索：平台推荐歌单（账号 5 分类的 `featured`） |
 * | `explore` | 探索：账号 `radio` + MD 热歌 / 新歌 + `featured`（渲染层独占） |
 * | `accountFeed` | 账号 5 分类（`daily/featured/liked/playlists/radio`，渲染层聚合器独占） |
 * | `accountAlbums` | 账号「收藏的专辑」（与 5 分类并列，渲染层聚合器独占） |
 * | `accounts` | B1：已登录平台清单 + 头像（F 宿主模式平台筛选菜单用，渲染层独占） |
 * | `refresh` | 手动刷新的 60 秒节流记账（**不发任何平台请求**） |
 * | `search` | 搜索：关键词 → 歌曲 / 专辑 / 歌单 / 歌手（聚合平台） |
 * | `artist` | 歌手：`part=detail/songs/albums` → 详情 + 热门歌曲 + 专辑 |
 * | `song` / `audioSource` / `lyrics` | 单曲详情 / 播放地址 / 歌词 |
 *
 * ## 手动刷新的 60 秒记账**只有一份**（在主进程）
 *
 * 权威计时就是下面 {@link requestManualPlatformRefresh} 的模块级 `lastManualRefreshAt`。
 * 两个入口共用这一份记账，所以「先点 MD 首页刷新、5 秒后再点 F 资料库刷新」不会在
 * 一分钟内打出两轮平台请求（那正是用户要求 1 分钟 CD 想规避的风控场景）：
 *
 * - HTTP：`POST /melo/provider/refresh` → `action === "refresh"`（F 的刷新按钮）；
 * - IPC：`@main/folia/manual-refresh` → 渲染层 `window["@main/folia"].manualRefresh()`
 *   （MD 首页的刷新按钮）。
 *
 * 渲染层**不再**自己维护第二份计时：`renderer/core/folia/provider-source.ts` 的
 * `resolveManualRefresh` 已改成转调这条 IPC，拿不到桥（单测 / 非 Electron 预览）时不做限制。
 *
 * ## 数据从哪来
 *
 * 曲库在渲染进程（IndexedDB + 平台适配器）。这里只定义 `IFoliaProviderSource`，
 * 由渲染层的桥实现「主进程收到 HTTP → 问主窗口 → 拿到数据」。骨架阶段用空实现，
 * 保证五分类页能正常渲染（空列表而不是报错）。
 *
 * ## P0-3：QQ 账号优先 + 渲染层回落
 *
 * 现在每个 action 走两段：
 *
 * ```
 * QQ 数据层（MeloPlatformData，见 provider-qq.ts）——有数据就用
 *    ↓ 没数据 / 未登录 / 出错
 * 渲染层桥（provider-bridge.ts，本地歌单 / 日推 / 刷歌）
 * ```
 *
 * ## 渲染层应答预算按 action 分类
 *
 * 本地读 8 秒、要打平台的 45 秒（见 `provider-timeout.ts`）。**统一 10 秒**会把
 * 「慢」判成「没有数据」—— 缺陷 A 的「推荐 / 探索 / 搜索页永远空」就是它：
 * 慢网下 `daily` / `explore` / `search` 十几秒才回来，桥早就按空数组答完了。
 *
 * **回落必须保留**：QQ 未登录时如果只认 QQ，F 资料库会整页空白。响应形状两段完全一致，
 * Folia 侧不需要改代码。
 */

/**
 * 宿主日志（懒加载）。
 *
 * 顶层 `import logger` 会把 electron 拉进单测进程；这里按需 require 并吞掉失败。
 *
 * @returns logger；不可用时 null
 */
function getLogger(): { logInfo: (message: string, extra?: unknown) => void; logError: (message: string, error: Error, extra?: unknown) => void } | null {
    try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- 懒加载：单测进程里 electron 不可用
        const module = require("@shared/logger/main") as {
            default?: { logInfo: (message: string, extra?: unknown) => void; logError: (message: string, error: Error, extra?: unknown) => void };
        };
        return module?.default ?? null;
    } catch {
        return null;
    }
}

/** 已注入的 QQ 数据源（由主进程装配阶段设置；单测里保持 null） */
let primarySource: IFoliaProviderSource | null = null;

/**
 * 注入 QQ 数据源（主进程启动时调一次）。
 *
 * **为什么不让本模块自己 `createQqProviderSource()`**：那会让任何一次
 * `resolveProviderPayload()` 调用（包括单测）都去拉子进程 —— 实测会让测试挂住，
 * 也会让「只想回落」的场景产生无谓的 spawn。装配关系交给主进程显式表达。
 *
 * @param source QQ 数据源；null 关闭 QQ 优先（强制回落）
 */
export function setProviderPrimary(source: IFoliaProviderSource | null): void {
    primarySource = source;
}

/**
 * 当前的 QQ 数据源。
 *
 * @returns 已注入的数据源；未注入为 null
 */
export function getProviderPrimary(): IFoliaProviderSource | null {
    return primarySource;
}

/** 一页的通用形状（Folia `ProviderPage` 同构） */
export interface IFoliaProviderPage {
    items: unknown[];
    hasMore: boolean;
    nextOffset: number;
}

/**
 * 数据源：真正回答每个 action 的地方。
 *
 * 由主进程注入（现在是空实现，后续接渲染层）。
 */
export interface IFoliaProviderSource {
    /**
     * @param action 接口名（`playlists` 等）
     * @param params 参数（`limit` / `offset` / `id` / `cursor`）
     * @returns 该 action 的 JSON；`null` 表示「没有」，会落空实现
     */
    request(action: string, params: Record<string, unknown>): Promise<unknown>;
}

/** 空数据源：所有 action 都没有数据 */
export const EMPTY_PROVIDER_SOURCE: IFoliaProviderSource = {
    async request(): Promise<unknown> {
        return null;
    },
};

/** 取整数参数 */
const readInt = (params: Record<string, unknown>, key: string, fallback: number): number => {
    const raw = Number(params[key]);
    return Number.isFinite(raw) ? Math.trunc(raw) : fallback;
};

/**
 * 空页（分页接口用）。
 *
 * @param offset 当前偏移，原样回给 Folia 当 `nextOffset`
 * @returns 空页
 */
export const emptyPage = (offset: number): IFoliaProviderPage => ({
    items: [],
    hasMore: false,
    nextOffset: offset,
});

/**
 * `accountFeed` 的空形状。
 *
 * F 侧按 `available` / `needLogin` / `itemType` 三个标记决定渲染分支，
 * 少一个字段就会被当成「数据格式错误」而不是「这一栏没有内容」。
 */
export const emptyAccountFeedPayload = (): IAccountFeedPayload => ({
    available: false,
    needLogin: false,
    itemType: "song",
    items: [],
    hasMore: false,
});

/** 账号推荐分类的返回形状（与 `IAccountFeedPage` 同构，主进程不依赖渲染层类型） */
export interface IAccountFeedPayload {
    available: boolean;
    needLogin: boolean;
    itemType: "song" | "sheet";
    items: unknown[];
    hasMore: boolean;
}

/** `accountFeed` 是账号源的专属 action：由渲染层聚合器回答，不走 QQ primary 二选一 */
const ACCOUNT_FEED_ACTION = "accountFeed";

/**
 * `accountAlbums` 与 `accountFeed` 同源：账号「收藏的专辑」也只有渲染层聚合器会答
 * （wy 的收藏专辑接口 / kg 的云列表 `type=5` / tx 的 `qq-api` 都在渲染层那一侧），
 * QQ primary 没有这个 action 的口径，让它先答只会落空。
 */
const ACCOUNT_ALBUMS_ACTION = "accountAlbums";

/**
 * B1：已登录平台清单 action。
 *
 * 只有渲染层的 `PlatformAuth` 知道哪些平台登录着（以及各自的头像），QQ primary
 * 没有这个口径。所以这一支**显式绕过 primary / 合并链路**，直接问渲染层；
 * 读不到就回空清单 —— F 侧据此不画平台项（遵守「不编造平台清单」约束）。
 */
const ACCOUNTS_ACTION = "accounts";

/** 手动刷新 action（只做节流记账） */
const REFRESH_ACTION = "refresh";

/**
 * 手动刷新的最短间隔。
 *
 * 这是**唯一**的一份窗口定义：渲染层不再自己算（它转调 IPC 拿结果），
 * 所以调整冷却时长只改这里一处。
 */
const MANUAL_REFRESH_INTERVAL_MS = 60 * 1000;

/** 最近一次受理手动刷新的时间戳（模块级；`0` = 从未刷新过） */
let lastManualRefreshAt = 0;

/** 手动刷新的返回形状（F 侧据此提示「已刷新 / 太频繁」） */
export interface IRefreshPayload {
    ok: boolean;
    throttled: boolean;
    retryAfterMs: number;
}

/** 手动刷新 IPC 通道名（与 `main/folia/now-playing.ts` 的 `FOLIA_IPC_CHANNELS` 逐字一致） */
export const MANUAL_REFRESH_CHANNEL = "@main/folia/manual-refresh";

/**
 * 计算一次手动刷新的结果（**不发任何平台请求**）。
 *
 * 刷新在这里的职责是「告诉调用方现在能不能刷新」：真正的数据重取由调用方在收到
 * `ok:true` 后自己重新拉各页（它的缓存本来就以请求为粒度）。在这里同步打一轮平台
 * 请求会让按钮等上好几秒，且与随后的重取重复。
 *
 * **这是全应用唯一的一份 60 秒记账**：HTTP `refresh`（F 的资料库刷新按钮）与
 * IPC `@main/folia/manual-refresh`（MD 首页的刷新按钮）都走它，因此两个界面共享
 * 同一个窗口。模块级状态天然串行（JS 单线程 + 纯同步函数），并发两次点击只会
 * 有一次拿到 `ok:true`。
 *
 * @param now 当前时间戳（单测注入；默认 `Date.now()`）
 * @returns 节流结果
 */
export function requestManualPlatformRefresh(now: number = Date.now()): IRefreshPayload {
    const elapsed = now - lastManualRefreshAt;
    if (lastManualRefreshAt > 0 && elapsed >= 0 && elapsed < MANUAL_REFRESH_INTERVAL_MS) {
        return {
            ok: false,
            throttled: true,
            retryAfterMs: MANUAL_REFRESH_INTERVAL_MS - elapsed,
        };
    }
    lastManualRefreshAt = now;
    return { ok: true, throttled: false, retryAfterMs: 0 };
}

/**
 * 复位刷新记账（**只给单测用**）。
 *
 * `lastManualRefreshAt` 是模块级状态，同进程内多个用例会互相污染；
 * 生产代码任何地方都不该调它。
 */
export function resetManualRefreshClock(): void {
    lastManualRefreshAt = 0;
}

/** `accountAlbums` 的空形状（缺字段会被 F 当成数据格式错误） */
export const emptyAccountAlbumsPayload = (): IAccountAlbumsPayload => ({
    available: false,
    needLogin: false,
    items: [],
});

/** 账号「收藏的专辑」的返回形状（与渲染层 `IAccountAlbumPage` 同构，主进程不依赖其类型） */
export interface IAccountAlbumsPayload {
    available: boolean;
    needLogin: boolean;
    items: unknown[];
}

/**
 * 某个 action 在「没有数据」时的标准形状。
 *
 * Folia 侧对每种形状都有判据：分页接口要 `items` 数组，列表接口要数组，
 * 探索页要 `sections` 数组；给错形状会让它对整页报错。
 *
 * @param action 接口名
 * @param params 参数
 * @returns 该 action 的空结构
 */
export const emptyProviderPayload = (
    action: string,
    params: Record<string, unknown> = {},
): unknown => {
    switch (action) {
        case "playlists":
        case "albums":
        case "playlistTracks":
        case "albumTracks":
        case "search":
        case "local":
            return emptyPage(Math.max(0, readInt(params, "offset", 0)));
        case "artist": {
            // `artist` 一个 action 服务三个调用：详情给 `null`、歌曲 / 专辑给空页
            const part = String(params.part ?? "detail");
            return part === "songs" || part === "albums"
                ? emptyPage(Math.max(0, readInt(params, "offset", 0)))
                : null;
        }
        case "daily":
        case "personalFm":
        case "recommendedPlaylists":
            return [];
        case "explore":
            return { sections: [] };
        case "accountFeed":
            return emptyAccountFeedPayload();
        case "accountAlbums":
            return emptyAccountAlbumsPayload();
        case "accounts":
            // B1：读不到登录态时回空清单，F 侧不画任何平台项（仍保留「全部平台」默认项）
            return { accounts: [] };
        case "song":
        case "audioSource":
        case "lyrics":
            return null;
        default:
            return null;
    }
};

/**
 * 需要「账号 + 本地」合并的分页集合 action。
 *
 * - `playlists`：QQ 账号收藏歌单 + MD 本地「我喜欢 / 收藏 / 订阅 / 聚合」；
 * - `albums`：QQ 账号收藏专辑 + MD 侧（**目前没有「收藏专辑」这个功能**，
 *   见 `album-view` 的裁决：收藏专辑/歌手已明确不做）。这里照样走合并，
 *   等以后真有本地专辑来源时不用再改协议。
 */
const MERGED_COLLECTION_ACTIONS: ReadonlySet<string> = new Set(["playlists", "albums"]);

/**
 * **只由渲染层回答**的 action（绕过 QQ primary）。
 *
 * `explore`：QQ primary 也有一套探索页（榜单 + 推荐歌单），栏 id 与渲染层的
 * 5 分类口径不同，两边同时答会让探索页出现两栏「推荐歌单」。T03 的裁决是
 * 「探索页 = 账号 radio + MD 热歌 / 新歌」，所以这里让渲染层独占；
 * 没有内容时落 `{sections: []}`，不会抛错。
 *
 * `local`：MD 本地曲库**只存在于渲染层**（`localMusicListStore` 由文件监听器写入），
 * QQ primary 里没有任何本地来源。让它独占还顺便保证未登录 QQ 时也能出本地列表。
 * 渲染层**答了**就照它答（可能确实是空库 `{items: [], hasMore: false, nextOffset}`）；
 * 渲染层**没答**（超时 / 无主窗口）回 {@link IProviderErrorPayload}，让界面说「可重试」
 * 而不是「无本地歌曲」（见 {@link LOCAL_PROVIDER_ACTION}）。
 */
const RENDERER_ONLY_ACTIONS: ReadonlySet<string> = new Set(["explore", "local"]);

/**
 * 「宿主本地曲库」的 action 名。
 *
 * 它和 `explore` 同为「只由渲染层回答」，但两者的**失败语义**不同：
 * `explore` 空一栏无所谓，而本地曲库「读不到」和「确实没有歌」在界面上必须是两件事。
 * 用户报的「本地歌曲始终空态」里就混着这两种情况：请求超时回落成空页，
 * 界面却显示「无本地歌曲」，看起来像 bug 也像真的没歌，谁都判断不了。
 */
export const LOCAL_PROVIDER_ACTION = "local";

/**
 * provider 的**显式错误**应答（HTTP 层据此回 503，而不是把失败伪装成空页）。
 *
 * Folia 侧 `requestMelodok` 见到非 2xx 会抛 `MelodockRequestError`，
 * 于是「失败」会一路传到界面，由它显示「可重试」而不是「无本地歌曲」。
 */
export interface IProviderErrorPayload {
    /** 稳定的错误码（`renderer-unavailable` / `resolve-failed`） */
    error: string;
    /** 是否值得重试（界面据此决定要不要给「刷新」入口） */
    retryable: boolean;
}

/** 渲染层没有应答（无主窗口 / IPC 超时）。 */
export const PROVIDER_ERROR_RENDERER_UNAVAILABLE = "renderer-unavailable";

/** 取数过程中抛错（映射失败、store 读取异常）。 */
export const PROVIDER_ERROR_RESOLVE_FAILED = "resolve-failed";

/**
 * 判断一个 provider 应答是不是 {@link IProviderErrorPayload}。
 *
 * @param value 渲染层 / 回落层的返回值
 * @returns 是错误应答时 true
 */
export function isProviderErrorPayload(value: unknown): value is IProviderErrorPayload {
    if (!value || typeof value !== "object") {
        return false;
    }
    const candidate = value as { error?: unknown };
    return typeof candidate.error === "string" && candidate.error.length > 0;
}

/** 构造一条 provider 错误应答。 */
export function providerErrorPayload(error: string, retryable = true): IProviderErrorPayload {
    return { error, retryable };
}

/**
 * **渲染层优先、QQ 兜底**的列表 action。
 *
 * - `daily`：MD 首页的日推是**跨平台聚合**（wy / tx / kg + 本地池，上限 100 首，
 *   见 `core/home-feed/daily-all.ts`）；QQ primary 只有 QQ 一家的 30 首。
 *   两边都叫「每日推荐」但内容不同，用户要的是与 MD 首页同源的那份。
 * - `personalFm`：私人 FM 与 MD 首页「电台」同源（账号 5 分类的 `radio`，跨平台合并）。
 *   QQ primary 的 `getPersonalFm` 是另一套单平台电台；不把渲染层排到前面，
 *   登录 QQ 后它永远先返回 10 首，渲染层的新逻辑就永远不被调用。
 * - `recommendedPlaylists`：账号聚合器的 `featured` 是跨平台（wy / tx / kg）合并的，
 *   比 QQ primary 的单平台列表更完整。
 *
 * 三者的兜底都不能丢：聚合器要求平台登录状态登记在 `PlatformAuth` 里，某些情况下
 * （QQ 只在内置 qq-api 里登录）它会是空的 —— 那时必须回落到 QQ primary，
 * **不能返回空数组把 QQ 的内容吞掉**。
 */
const RENDERER_FIRST_LIST_ACTIONS: ReadonlySet<string> = new Set(["daily", "personalFm", "recommendedPlaylists"]);

/**
 * 合并时一次向每个来源要多少条。
 *
 * 两个来源都只能一次给一页，所以「跨来源连续翻页」的做法是：
 * 把请求窗口之前（`offset + limit`）的全部条目都取回来，合并后再本地切片。
 * 200 是上游/回落层共同的上限；超过它就没法连续翻了（此时 `hasMore` 置 false，
 * 见 {@link resolveMergedCollection}）。
 */
const MERGE_WINDOW_MAX = 200;

/** 分页集合 action 的默认页大小（Folia 不传时用） */
const DEFAULT_PAGE_LIMIT = 20;

/** 归一化用于「同一张歌单」判定的名字（大小写、全半角、首尾空白都不算区别） */
const collectionNameKeyOf = (item: unknown): string => {
    const entry = item as { name?: unknown; title?: unknown } | null;
    const raw = typeof entry?.name === "string" ? entry.name : typeof entry?.title === "string" ? entry.title : "";
    return raw.normalize("NFKC").trim().toLocaleLowerCase();
};

/** 一页的条目（分页 `{items}` 或裸数组都认；其它形状给空数组） */
const collectionItemsOf = (payload: unknown): unknown[] => {
    if (Array.isArray(payload)) {
        return payload;
    }
    const items = (payload as { items?: unknown } | null)?.items;
    return Array.isArray(items) ? items : [];
};

/** 取一页；失败 / null 都当「这个来源没有数据」，绝不连累另一来源 */
const requestCollectionSafely = async (
    source: IFoliaProviderSource | null,
    action: string,
    params: Record<string, unknown>,
): Promise<unknown> => {
    if (!source) {
        return null;
    }
    try {
        return await source.request(action, params);
    } catch (error) {
        getLogger()?.logError(`[folia] provider ${action} 单侧取数失败（合并时忽略该来源）`, error as Error);
        return null;
    }
};

/**
 * 合并「账号 + 本地」两页并重新切片。
 *
 * ## 顺序与去重的取舍
 *
 * 顺序：**账号收藏 → 本地「我喜欢」→ 本地「收藏」→ 本地「订阅」→ 聚合**。
 * 账号收藏排在最前是因为它是「登录后才看得到」的那部分，用户登录后第一眼要看它；
 * 本地四类则是这个应用自己的库（渲染层已按 `favorite → local → subscribed → aggregate`
 * 排好，见 `SHEETS_TYPE_RANK`）。
 *
 * 同名冲突（例如两边都有「我喜欢」）**保留本地那份**：
 * - 本地那份是 MD 里真实可管理、可播的书（跨平台曲目，点开就是 `sheet:` 条目）；
 * - 账号那份是 QQ 服务器上的同名副本，点进去是另一套曲目，两个并存只会让人选错。
 *
 * ## 分页
 *
 * 两边都按 `offset` 切片，所以合并前先把 `[0, offset+limit)` 全取回来再本地切片，
 * `offset` 才能跨来源连续。窗口上限 {@link MERGE_WINDOW_MAX}：到顶时 `hasMore=false`。
 *
 * @param source 渲染层本地来源
 * @param action `playlists` / `albums`
 * @param params 含 `offset` / `limit`
 * @param primary 账号来源
 * @returns 合并后的分页；两边都没数据时返回空页
 */
async function resolveMergedCollection(
    source: IFoliaProviderSource,
    action: string,
    params: Record<string, unknown>,
    primary: IFoliaProviderSource | null,
): Promise<unknown> {
    const offset = Math.max(0, readInt(params, "offset", 0));
    const limit = Math.max(
        1,
        Math.min(readInt(params, "limit", DEFAULT_PAGE_LIMIT), MERGE_WINDOW_MAX),
    );
    const window = Math.min(offset + limit, MERGE_WINDOW_MAX);
    const probe = { ...params, offset: 0, limit: window };

    const [accountPayload, localPayload] = await Promise.all([
        requestCollectionSafely(primary, action, probe),
        requestCollectionSafely(source, action, probe),
    ]);
    const accountItems = collectionItemsOf(accountPayload);
    const localItems = collectionItemsOf(localPayload);

    /**
     * 名字认领顺序 = **本地先认领，账号后认领**：
     * 本地那张是 MD 里真实可管理、可播的书（点开就是 `sheet:` 条目），
     * 账号那张是平台服务器上的同名副本 —— 同名时留下能点开看的那张。
     *
     * 本地内部也按名字认领一次：MD 里可能存在「我喜欢」（`favorite`）与
     * 「订阅的 QQ 我喜欢」两张同名歌单，界面上不该出现两张一模一样的卡；
     * 本地顺序（favorite → local → subscribed → aggregate）保证留下的是 `favorite`。
     */
    const winners: Array<{ item: unknown; local: boolean }> = [];
    const seenNames = new Set<string>();
    const claim = (items: readonly unknown[], local: boolean): void => {
        for (const item of items) {
            const key = collectionNameKeyOf(item);
            if (key && seenNames.has(key)) {
                continue;
            }
            if (key) {
                seenNames.add(key);
            }
            winners.push({ item, local });
        }
    };
    claim(localItems, true);
    claim(accountItems, false);

    // 输出顺序：账号在前、本地在后（各自保留来源里的相对顺序）
    const accountOnly = winners.filter((entry) => !entry.local).map((entry) => entry.item);
    const localWinners = winners.filter((entry) => entry.local).map((entry) => entry.item);
    const merged = [...accountOnly, ...localWinners];

    const page = merged.slice(offset, offset + limit);
    const truncated = window >= MERGE_WINDOW_MAX && merged.length > window;
    getLogger()?.logInfo(`[folia] provider ${action} 合并：账号 ${accountOnly.length} + 本地 ${localItems.length}`, {
        offset,
        limit,
        total: merged.length,
        page: page.length,
    });
    return {
        items: page,
        hasMore: !truncated && offset + page.length < merged.length,
        nextOffset: offset + page.length,
    };
}

/**
 * 解析一次 provider 请求（QQ 优先，回落渲染层）。
 *
 * @param source 渲染层数据源（回落）
 * @param action 接口名
 * @param params 参数
 * @param primary QQ 数据源；传 null 可强制走回落（单测 / 灰度）
 * @returns 响应体（QQ 的答案，或回落答案，或该 action 的空结构）
 */
export async function resolveProviderPayload(
    source: IFoliaProviderSource,
    action: string,
    params: Record<string, unknown> = {},
    primary: IFoliaProviderSource | null = primarySource,
): Promise<unknown> {
    const logger = getLogger();

    /**
     * B1：已登录平台清单只有渲染层的 `PlatformAuth` 知道（见 {@link ACCOUNTS_ACTION}）。
     * 这里在 QQ primary / 合并链路之前直接问渲染层；异常或形状不对都回空清单，
     * 不让 F 侧的菜单因为一次取数失败收到 `null` 或半截数据。
     */
    if (action === ACCOUNTS_ACTION) {
        try {
            const answer = await source.request(action, params);
            if (answer && typeof answer === "object" && Array.isArray((answer as { accounts?: unknown }).accounts)) {
                return answer;
            }
        } catch (error) {
            logger?.logError("[folia] provider accounts 渲染层失败，回空清单", error as Error);
        }
        return { accounts: [] };
    }

    /**
     * `accountFeed` 的唯一数据源是**账号聚合器**（渲染层 `core/account-feed`）：
     * 它按 kind 循环 wy/tx/kg 三家已登录平台并合并结果。QQ primary 回答的是
     * 老协议（daily / playlists …），没有 5 分类语义，让它先答只会把
     * 「跨平台的 featured / radio」吞掉。所以这里**显式绕过 primary**，
     * 直接把请求汇到账号源；没有答案时落空形状，保持响应稳定。
     */
    if (action === ACCOUNT_FEED_ACTION) {
        try {
            const answer = await source.request(action, params);
            const page = answer as IAccountFeedPayload | null | undefined;
            if (page && Array.isArray(page.items)) {
                logger?.logInfo("[folia] provider accountFeed → 账号源（渲染层聚合器）", {
                    params,
                    size: page.items.length,
                });
                return page;
            }
        } catch (error) {
            // 渲染层异常也必须回稳定形状：裸 await 会让 HTTP 层返 500，F 侧整页报错
            logger?.logError("[folia] provider accountFeed 账号源失败，回空形状", error as Error);
        }
        return emptyAccountFeedPayload();
    }

    /**
     * `accountAlbums` 与 `accountFeed` 完全同理（见 {@link ACCOUNT_ALBUMS_ACTION}）：
     * 绕过 QQ primary，直接问渲染层聚合器；没有答案时落空形状，**不向 HTTP 层冒 500**。
     */
    if (action === ACCOUNT_ALBUMS_ACTION) {
        try {
            const answer = await source.request(action, params);
            const page = answer as IAccountAlbumsPayload | null | undefined;
            if (page && Array.isArray(page.items)) {
                logger?.logInfo("[folia] provider accountAlbums → 账号源（渲染层聚合器）", {
                    params,
                    size: page.items.length,
                });
                return page;
            }
        } catch (error) {
            logger?.logError("[folia] provider accountAlbums 账号源失败，回空形状", error as Error);
        }
        return emptyAccountAlbumsPayload();
    }

    /**
     * 手动刷新：**纯记账**，在这里就答完，不下发给渲染层也不打平台请求。
     *
     * 位置在 QQ primary 之前即可：刷新是「用户点按钮」的动作，
     * 不该因为某家平台取数失败而变成不可刷新。
     *
     * 记账函数与 IPC `@main/folia/manual-refresh` 共用（见
     * {@link requestManualPlatformRefresh}），两个界面因此共享同一个 60 秒窗口。
     */
    if (action === REFRESH_ACTION) {
        const payload = requestManualPlatformRefresh();
        logger?.logInfo("[folia] provider refresh（手动刷新节流记账）", payload);
        return payload;
    }

    /**
     * 探索页 / 本地曲库只由渲染层回答（见 {@link RENDERER_ONLY_ACTIONS}）。
     *
     * 走 `requestCollectionSafely`：渲染层取数失败不能让整页 500，落空结构即可。
     *
     * **例外是本地曲库**：它没有别的数据源，「渲染层没应答」不能当成「宿主本来没有歌」——
     * 那会让界面把一次超时显示成「无本地歌曲」，用户无从判断要不要重试。所以 `local`
     * 在这一层返回 {@link IProviderErrorPayload}，由 HTTP 层回 503，Folia 侧按「可重试的失败」处理。
     */
    if (RENDERER_ONLY_ACTIONS.has(action)) {
        const answer = await requestCollectionSafely(source, action, params);
        const answered = answer !== null && answer !== undefined;
        logger?.logInfo(`[folia] provider ${action} → 渲染层（独占）`, {
            params,
            hasAnswer: answered,
        });
        if (answered) {
            return answer;
        }
        if (action === LOCAL_PROVIDER_ACTION) {
            logger?.logError(
                "[folia] provider local 渲染层没有应答（主窗口未就绪 / 取数超时），回 503 让 Folia 显示可重试",
                new Error(PROVIDER_ERROR_RENDERER_UNAVAILABLE),
            );
            return providerErrorPayload(PROVIDER_ERROR_RENDERER_UNAVAILABLE);
        }
        return emptyProviderPayload(action, params);
    }

    /**
     * 渲染层优先、QQ 兜底（见 {@link RENDERER_FIRST_LIST_ACTIONS}）。
     *
     * 只有渲染层**真的给了内容**才用它的；空数组（未登录 / 该分类不支持）
     * 继续往下走原来的「QQ 优先 → 回落」链路。
     */
    if (RENDERER_FIRST_LIST_ACTIONS.has(action)) {
        const fromRenderer = await requestCollectionSafely(source, action, params);
        if (Array.isArray(fromRenderer) && fromRenderer.length > 0) {
            logger?.logInfo(`[folia] provider ${action} → 账号源（渲染层聚合）`, {
                params,
                size: fromRenderer.length,
            });
            return fromRenderer;
        }
    }

    /**
     * 歌单 / 专辑是**合并**语义，不是「账号优先、本地兜底」：
     * 登录后也要能看到 MD 自己的「我喜欢 / 收藏 / 订阅」。没有账号来源时保持原有
     * 单来源回落（行为与改造前完全一致）。
     */
    if (primary && MERGED_COLLECTION_ACTIONS.has(action)) {
        return resolveMergedCollection(source, action, params, primary);
    }

    if (primary) {
        try {
            const fromQq = await primary.request(action, params);
            if (fromQq !== null && fromQq !== undefined) {
                // 真机验收要能一眼看出每个 action 走的是哪条链路
                logger?.logInfo(`[folia] provider ${action} → QQ`, {
                    params,
                    size: Array.isArray(fromQq) ? fromQq.length : undefined,
                });
                return fromQq;
            }
        } catch (error) {
            logger?.logError(`[folia] QQ provider 取数失败，回落渲染层：${action}`, error as Error);
        }
    }

    const answer = await source.request(action, params);
    logger?.logInfo(`[folia] provider ${action} → 回落（渲染层本地）`, {
        params,
        hasAnswer: answer !== null && answer !== undefined,
    });
    return answer === null || answer === undefined ? emptyProviderPayload(action, params) : answer;
}