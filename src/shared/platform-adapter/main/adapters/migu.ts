/**
 * @file adapters/migu.ts
 * @description
 * 咪咕音乐（`mg`）**搜索适配器**：只提供「按关键词搜歌曲」，**不做链接解析、不做账号、不做取址**。
 *
 * ## 为什么需要它
 *
 * 跨平台匹配（`shared/lx-runtime/main/cross-match.ts`）要把一首歌匹配到目标平台的
 * 「同一首歌」，前提是目标平台有「按关键词返回候选（歌名 / 歌手 / 时长 / 封面）」的搜索能力。
 * 咪咕此前只在 `UNIVERSAL_POOL` 里当「自身平台候选」，一旦歌来自 wy/tx 且这两家都失败，
 * 咪咕的歌就完全没有兜底机会。本文件补上搜索能力后，`mg` 才能进 `CROSS_MATCH_TARGETS`。
 *
 * ## 接口（实测结论见 `.codeartsdoer/plans/source-routing-v2/migu-api-feasibility.md`）
 *
 * 1. **搜索（主接口）**：`GET .../MIGUM2.0/v1.0/content/search_all.do`
 *    - 免签名 / 免登录 / 裸请求即 200 + JSON；
 *    - `pageSize` **被服务端忽略，每页固定 20 条**，只能靠 `pageNo` 翻页；
 *    - 歌曲数组 `songResultData.result[]`，含 `id`（songId）/ `contentId` / `copyrightId`、
 *      `name`、`singers[]`、`albums[]`、`imgItems[]` 封面；
 *    - **不含时长**（`duration/length/interval/time` 全量扫过 0 命中）。
 * 2. **补时长（二级接口）**：`GET .../MIGUM2.0/v1.0/content/queryAlbumSong`
 *    - `albumId=<albums[0].id>&pageNo=1&pageSize=100`；
 *    - `data.songList[]` 的 `length` 是 `"mm:ss"` 或 `"hh:mm:ss"`（实测 `"00:04:30"` = 270s）。
 *
 * ## id 口径（**接入前唯一未定项**，W7 真机联调）
 *
 * 三个 id 含义不同：`id` = songId、`copyrightId`（社区 mg 接口常用）、`contentId`。
 * 本适配器对外 `IRemoteSong.id` 取 **`copyrightId` → `contentId` → `id`**，
 * 三者全部保留在 `$raw`（`songId` / `contentId` / `copyrightId` / `albumId`），
 * 等真实 mg 音源脚本核对后再决定往 `getPlatformPayload` 喂哪个。
 *
 * ## 契约
 *
 * - `search()` **永不抛错**：空关键词零请求；HTTP / 业务码 / 网络失败一律返回空页
 *   （`total:0, isEnd:true`）+ `logger.warn`；聚合搜索因此不会被一家拖垮。
 * - `parseSheet` / `getSheetDetail` 抛 `WJ-2004`「暂不支持咪咕歌单链接解析」（零请求）；
 *   `parseSongId` 恒 `null`。所以 `importSource: false`（不进导入歌单页的平台下拉）。
 * - 时长二级请求有**缓存 + 去重 + 缓存上限 + 单请求超时 + 有界并发（3）**五重保护，
 *   且只补**前 5 个候选**涉及的去重专辑（见
 *   {@link createMiguAdapter} 内部实现），避免「每次匹配都放大成 N 次专辑请求」。
 */

import { platformRequest } from "@shared/platform-http/main/index";
import { makeWjError } from "@shared/utils/error";
import type {
    AdapterRequest,
    IAdapterDeps,
    IAdapterResponse,
    IPlatformAdapter,
    IPlatformSearchResult,
    IParseSheetResult,
    IRemoteSheet,
    IRemoteSong,
} from "../types";

/** 搜索接口（推荐域名，实测与 `app.c.nf.migu.cn` 返回体一致） */
export const MIGU_SEARCH_URL = "https://pd.musicapp.migu.cn/MIGUM2.0/v1.0/content/search_all.do";

/** 专辑曲目接口（补时长用） */
export const MIGU_ALBUM_SONG_URL = "https://pd.musicapp.migu.cn/MIGUM2.0/v1.0/content/queryAlbumSong";

/**
 * 单页条数 —— **固定 20**。
 *
 * 实测 `pageSize=2/5/100` 均返回 20 条，服务端忽略该参数；这里保留它只是为了
 * 与接口语义对齐，`isEnd` 必须按 20 计算。
 */
export const MIGU_SEARCH_PAGE_SIZE = 20;

/** `searchSwitch` 原文（`{"song":1}`，只搜歌曲） */
export const MIGU_SEARCH_SWITCH = '{"song":1}';

/** 单次请求超时（搜索 / 专辑曲目共用；接口实测 200–800ms，6s 足够宽松） */
export const MIGU_REQUEST_TIMEOUT_MS = 6000;

/** 专辑时长缓存 TTL（6h：时长基本不变，长缓存能显著减少二级请求） */
export const MIGU_ALBUM_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

/** 专辑时长缓存条目上限（超出淘汰最早插入的那条） */
export const MIGU_ALBUM_CACHE_MAX = 300;

/**
 * 每页最多为前多少个候选补时长（**W4 后 P2-1：15 → 5**）。
 *
 * `cross-match` 只看前 15 个候选，但**补时长是二级请求**：15 个候选可能落在 15 张
 * 不同专辑上，串行逐张拉（每张最多 6s）会让「首次匹配」直接吃掉整个跨平台预算
 * （`min(6s, 剩余-2s)`，mg 在池末常只剩几百毫秒）。
 *
 * 搜索结果按相关度排序，同一首歌几乎总在前几个候选里，所以只给**前 5 个候选**
 * 涉及的去重专辑补时长；其余候选 `duration=0`（未知），由 `cross-match` 的严格时长
 * 规则拒绝（宁可不匹配，也不放宽阈值）。
 */
export const MIGU_DURATION_FILL_LIMIT = 5;

/**
 * 补时长的**有界并发数**（W4 后 P2-1：串行 → 最多 3 个在飞）。
 *
 * 咪咕网关对高频 IP 有 503 风控，不能无界并发；3 路既能把「5 张专辑」压到
 * **最多两轮**（首轮 3 张、次轮 2 张），又不会像 15 路并发那样触发限流。
 */
export const MIGU_ALBUM_FETCH_CONCURRENCY = 3;

/** 专辑曲目单页条数（够拿一张专辑的全部曲目；少数专辑超过 100 首时只拿前 100） */
export const MIGU_DURATION_PAGE_SIZE = 100;

/** 咪咕请求 UA（社区同款；接口当前不校验，带上避免未来网关按 UA 收紧） */
export const MIGU_USER_AGENT = "okhttp/3.4.1";

/** 咪咕接口的业务成功码 */
export const MIGU_SUCCESS_CODE = "000000";

/** 封面图条目（`imgSizeType` 越大分辨率越高，一般为 `"03"`） */
export interface IMiguImgItem {
    imgSizeType?: string;
    img?: string;
    [key: string]: unknown;
}

/** 歌手条目 */
export interface IMiguSinger {
    id?: string;
    name?: string;
    [key: string]: unknown;
}

/** 专辑条目 */
export interface IMiguAlbum {
    id?: string;
    name?: string;
    type?: string;
    [key: string]: unknown;
}

/** 搜索接口返回的一条歌曲 */
export interface IMiguSong {
    /** songId（如 `3790007`） */
    id?: string;
    contentId?: string;
    copyrightId?: string;
    name?: string;
    singers?: IMiguSinger[] | null;
    albums?: IMiguAlbum[] | null;
    imgItems?: IMiguImgItem[] | null;
    [key: string]: unknown;
}

/** 搜索接口响应 */
export interface IMiguSearchResponse {
    code?: string;
    info?: string;
    songResultData?: {
        totalCount?: string | number;
        result?: IMiguSong[] | null;
        [key: string]: unknown;
    } | null;
    [key: string]: unknown;
}

/** 专辑曲目接口的一条 */
export interface IMiguAlbumSong {
    songId?: string;
    songName?: string;
    /** `"mm:ss"` 或 `"hh:mm:ss"` */
    length?: string;
    [key: string]: unknown;
}

/** 专辑曲目接口响应 */
export interface IMiguAlbumSongResponse {
    code?: string;
    info?: string;
    data?: {
        songList?: IMiguAlbumSong[] | null;
        [key: string]: unknown;
    } | null;
    [key: string]: unknown;
}

/** 咪咕三 id + albumId 的归一结果 */
export interface IMiguSongIds {
    /** 对外使用的 id（copyrightId → contentId → id） */
    primary: string;
    songId: string;
    contentId: string;
    copyrightId: string;
    albumId: string;
}

/** 咪咕专属依赖（在通用依赖之上加可注入时钟，单测验证 TTL） */
export interface IMiguAdapterDeps extends IAdapterDeps {
    /** 当前时间（毫秒；默认 `Date.now`，单测注入假时钟验证缓存 TTL） */
    now?: () => number;
}

/** 安全取字符串 */
function trimmedText(value: unknown): string {
    if (typeof value === "string") {
        return value.trim();
    }
    if (typeof value === "number" && Number.isFinite(value)) {
        return String(value);
    }
    return "";
}

/** `http://` → `https://`（Electron 渲染进程会拦混合内容） */
function toHttps(url?: string | null): string | undefined {
    const trimmed = trimmedText(url);
    if (!trimmed) {
        return undefined;
    }
    if (trimmed.startsWith("//")) {
        return `https:${trimmed}`;
    }
    if (trimmed.startsWith("http://")) {
        return `https://${trimmed.slice("http://".length)}`;
    }
    return trimmed;
}

/**
 * 解析咪咕时长（`"mm:ss"` / `"hh:mm:ss"`）。
 *
 * 实测 `"00:04:30"` 表示 4 分 30 秒（**不是** 0 时 4 分 30 秒的另一种写法 —— 以
 * 三段式按 `h:mm:ss` 解释才是对的：晴天 4:30）。两段式按 `mm:ss`。
 *
 * @param value 接口给的 `length`
 * @returns 整数秒；非法 / 缺失返回 0
 */
export function parseMiguLength(value?: string | null): number {
    const text = trimmedText(value);
    if (!text) {
        return 0;
    }
    const parts = text.split(":").map((part) => part.trim());
    if (parts.length < 2 || parts.length > 3) {
        return 0;
    }
    const numbers = parts.map((part) => Number(part));
    if (numbers.some((num) => !Number.isFinite(num) || num < 0)) {
        return 0;
    }
    const seconds =
        numbers.length === 3
            ? (numbers[0] as number) * 3600 + (numbers[1] as number) * 60 + (numbers[2] as number)
            : (numbers[0] as number) * 60 + (numbers[1] as number);
    return Math.round(seconds);
}

/**
 * 取封面：`imgSizeType` 最大者（一般是 `"03"`，分辨率最高）。
 *
 * @param imgItems 接口的 `imgItems`
 * @returns https 地址；没有可用图时 undefined（交给 UI 占位）
 */
export function pickMiguCover(imgItems?: IMiguImgItem[] | null): string | undefined {
    if (!Array.isArray(imgItems)) {
        return undefined;
    }
    let best: { rank: number; url: string } | null = null;
    for (const item of imgItems) {
        if (!item || typeof item !== "object") {
            continue;
        }
        const url = toHttps(item.img);
        if (!url) {
            continue;
        }
        const rankNumber = Number(trimmedText(item.imgSizeType));
        const rank = Number.isFinite(rankNumber) ? rankNumber : -1;
        if (!best || rank >= best.rank) {
            best = { rank, url };
        }
    }
    return best?.url;
}

/**
 * 从一条搜索结果里取三 id + albumId。
 *
 * @param raw 搜索结果条目
 * @returns 归一 id；对外 id 为 `copyrightId → contentId → id`
 */
export function extractMiguSongIds(raw: IMiguSong): IMiguSongIds {
    const songId = trimmedText(raw?.id);
    const contentId = trimmedText(raw?.contentId);
    const copyrightId = trimmedText(raw?.copyrightId);
    const album = Array.isArray(raw?.albums) && raw.albums.length > 0 ? raw.albums[0] : undefined;
    const albumId = trimmedText(album?.id);
    return {
        primary: copyrightId || contentId || songId,
        songId,
        contentId,
        copyrightId,
        albumId,
    };
}

/**
 * 搜索结果 → `IRemoteSong`。
 *
 * 缺 id 或歌名的条目**直接返回 null**（不占列表位）；时长先给 0，由二级接口回填。
 *
 * @param raw 搜索结果条目
 * @returns 统一歌曲结构；脏数据返回 null
 */
export function mapMiguSong(raw: IMiguSong): IRemoteSong | null {
    if (!raw || typeof raw !== "object") {
        return null;
    }
    const ids = extractMiguSongIds(raw);
    const title = trimmedText(raw.name);
    if (!ids.primary || !title) {
        return null;
    }
    const artists = Array.isArray(raw.singers)
        ? raw.singers.map((singer) => trimmedText(singer?.name)).filter((name) => name.length > 0)
        : [];
    const album =
        Array.isArray(raw.albums) && raw.albums.length > 0 ? raw.albums[0] : undefined;
    return {
        platform: "mg",
        id: ids.primary,
        title,
        // 与 MF 约定一致：多歌手用 `/` 连接
        artist: artists.join("/"),
        artists,
        duration: 0,
        album: trimmedText(album?.name) || undefined,
        albumId: ids.albumId || undefined,
        artwork: pickMiguCover(raw.imgItems),
        // 原始条目 + 归一后的三 id（W7 联调切 id 口径时无需重新映射）
        $raw: {
            ...raw,
            songId: ids.songId,
            contentId: ids.contentId,
            copyrightId: ids.copyrightId,
            albumId: ids.albumId,
        },
    };
}

/** 默认请求实现（`platformRequest` 的薄包装，便于单测替换） */
const defaultRequest: AdapterRequest = async (options) => {
    const response = await platformRequest<unknown>({
        platform: options.platform,
        url: options.url,
        method: options.method,
        headers: options.headers,
        params: options.params,
        body: options.body,
        parse: options.parse,
        timeoutMs: options.timeoutMs,
        dedupeKey: options.dedupeKey,
        // 咪咕这套接口不需要登录态：带 Cookie 只会让对方更容易风控
        withAuth: false,
    });
    return {
        data: response.data,
        status: response.status,
        url: response.url,
        rawText: response.rawText,
        verdict: response.verdict,
        elapsedMs: response.elapsedMs,
    } as IAdapterResponse<unknown>;
};

/**
 * 有界并发执行一组异步任务（保序返回）。
 *
 * 为什么不用 `Promise.all` 一次性发：咪咕网关有 503 风控，每页 20 个候选可能对应
 * 十几张专辑，无界并发等于「自己制造限流」。这里最多同时跑 `limit` 个。
 *
 * @param items 待处理项
 * @param limit 最大并发数（<1 时按 1）
 * @param worker 单项处理函数
 * @returns 与 `items` 同序的结果数组
 */
async function runWithConcurrency<T, R>(
    items: readonly T[],
    limit: number,
    worker: (item: T) => Promise<R>,
): Promise<R[]> {
    if (!items.length) {
        return [];
    }
    const safeLimit = Math.min(items.length, Math.max(1, Math.floor(limit) || 1));
    const results = new Array<R>(items.length);
    let nextIndex = 0;

    const runners = Array.from({ length: safeLimit }, async () => {
        while (nextIndex < items.length) {
            const index = nextIndex;
            nextIndex += 1;
            results[index] = await worker(items[index] as T);
        }
    });

    await Promise.all(runners);
    return results;
}

/**
 * 创建咪咕适配器。
 *
 * @param deps 依赖注入（单测传假 request / logger / now）
 * @returns 适配器实例
 */
export function createMiguAdapter(deps: IMiguAdapterDeps = {}): IPlatformAdapter {
    const request = deps.request ?? defaultRequest;
    const now = deps.now ?? (() => Date.now());

    /**
     * 专辑时长缓存：`albumId → { at, durations: Map<songId, seconds> }`。
     *
     * 一次搜索的 20 首通常落在 ≤20 张专辑内（同专辑的曲子共享一张），
     * 按专辑缓存后「同一张专辑的多首歌」只付一次请求。
     */
    const albumCache = new Map<string, { at: number; durations: Map<string, number> }>();

    /** 同一专辑的 in-flight Promise 复用（并发 / 重入时不再重复请求） */
    const albumInFlight = new Map<string, Promise<Map<string, number> | null>>();

    /** 统一的空搜索页（失败时出口） */
    function emptySearch(keyword: string, page: number): IPlatformSearchResult {
        return {
            platform: "mg",
            keyword,
            page,
            pageSize: MIGU_SEARCH_PAGE_SIZE,
            total: 0,
            isEnd: true,
            songs: [],
        };
    }

    /**
     * 写入专辑缓存（按上限淘汰最早插入的条目）。
     *
     * @param albumId 专辑 id
     * @param durations songId → 秒
     */
    function rememberAlbumDurations(albumId: string, durations: Map<string, number>): void {
        if (albumCache.size >= MIGU_ALBUM_CACHE_MAX && !albumCache.has(albumId)) {
            const oldest = albumCache.keys().next().value as string | undefined;
            if (oldest !== undefined) {
                albumCache.delete(oldest);
            }
        }
        albumCache.set(albumId, { at: now(), durations });
    }

    /**
     * 拉一张专辑的曲目时长（带缓存 / TTL / in-flight 复用 / 单次超时 / 失败降级）。
     *
     * 失败返回 `null` 且**不写负缓存**（下次搜索还能重试）；调用方把该专辑的
     * 歌曲时长留 0（未知），不影响整页其它条目。
     *
     * @param albumId 专辑 id
     * @returns songId → 秒；失败 null
     */
    async function loadAlbumDurations(albumId: string): Promise<Map<string, number> | null> {
        const cached = albumCache.get(albumId);
        if (cached) {
            if (now() - cached.at < MIGU_ALBUM_CACHE_TTL_MS) {
                return cached.durations;
            }
            albumCache.delete(albumId);
        }

        const pending = albumInFlight.get(albumId);
        if (pending) {
            return pending;
        }

        const task = (async (): Promise<Map<string, number> | null> => {
            try {
                const response = await request({
                    platform: "mg",
                    url: MIGU_ALBUM_SONG_URL,
                    method: "GET",
                    headers: { "User-Agent": MIGU_USER_AGENT, Accept: "application/json" },
                    params: { albumId, pageNo: 1, pageSize: MIGU_DURATION_PAGE_SIZE },
                    timeoutMs: MIGU_REQUEST_TIMEOUT_MS,
                    dedupeKey: `migu:album:${albumId}`,
                });
                if (response.status !== 200) {
                    deps.logger?.warn("migu 专辑曲目返回异常，时长按未知处理", {
                        albumId,
                        status: response.status,
                    });
                    return null;
                }
                const data = response.data as IMiguAlbumSongResponse | null | undefined;
                if (trimmedText(data?.code) !== MIGU_SUCCESS_CODE) {
                    deps.logger?.warn("migu 专辑曲目业务码异常，时长按未知处理", {
                        albumId,
                        code: trimmedText(data?.code),
                    });
                    return null;
                }
                const rows = Array.isArray(data?.data?.songList) ? data.data.songList : [];
                const durations = new Map<string, number>();
                for (const row of rows) {
                    const songId = trimmedText(row?.songId);
                    const seconds = parseMiguLength(row?.length);
                    if (songId && seconds > 0) {
                        durations.set(songId, seconds);
                    }
                }
                rememberAlbumDurations(albumId, durations);
                return durations;
            } catch (error) {
                deps.logger?.warn("migu 专辑曲目请求失败，时长按未知处理", {
                    albumId,
                    error: error instanceof Error ? error.message : String(error),
                });
                return null;
            }
        })();

        // 先登记 in-flight，再挂清理：即使 `request` 同步抛错（注入的替身可能这样），
        // 也不会把一条「已结束的 promise」永久留在 map 里堵住后续重试。
        albumInFlight.set(albumId, task);
        void task.then(() => {
            if (albumInFlight.get(albumId) === task) {
                albumInFlight.delete(albumId);
            }
        });
        return task;
    }

    /**
     * 给一页搜索结果回填时长（**有界并发 + 只补前 N 个候选**）。
     *
     * - 只取前 {@link MIGU_DURATION_FILL_LIMIT} 个候选涉及的去重专辑（其余 `duration=0`）；
     * - 专辑请求按 {@link MIGU_ALBUM_FETCH_CONCURRENCY} 有界并发（最多 3 个在飞），
     *   把「5 张专辑」压到最多两轮，避免首次匹配被串行请求拖过跨平台预算；
     * - 拿不到时长的条目保持 0（未知），`cross-match` 会按「严格时长目标缺时长拒绝」处理。
     *
     * @param songs 已映射的候选（原地修改 `duration`）
     */
    async function fillDurations(songs: IRemoteSong[]): Promise<void> {
        const albumIds: string[] = [];
        const seen = new Set<string>();
        const limit = Math.min(songs.length, MIGU_DURATION_FILL_LIMIT);
        for (let index = 0; index < limit; index++) {
            const albumId = songs[index]?.albumId;
            if (!albumId || seen.has(albumId)) {
                continue;
            }
            seen.add(albumId);
            albumIds.push(albumId);
        }
        if (!albumIds.length) {
            return;
        }

        // 有界并发：缓存命中（同步返回）不占网络；未命中的专辑最多 3 张同时在飞
        const durationList = await runWithConcurrency(
            albumIds,
            MIGU_ALBUM_FETCH_CONCURRENCY,
            (albumId) => loadAlbumDurations(albumId),
        );
        const durationByAlbum = new Map<string, Map<string, number> | null>();
        albumIds.forEach((albumId, index) => {
            durationByAlbum.set(albumId, durationList[index] ?? null);
        });

        for (const song of songs) {
            const albumId = song.albumId;
            if (!albumId) {
                continue;
            }
            const durations = durationByAlbum.get(albumId);
            if (!durations) {
                continue;
            }
            const raw = song.$raw as { songId?: unknown } | null | undefined;
            const songId = trimmedText(raw?.songId);
            const seconds = songId ? durations.get(songId) ?? 0 : 0;
            if (seconds > 0) {
                song.duration = seconds;
            }
        }
    }

    return {
        platform: "mg",
        displayName: "咪咕音乐",
        /** 搜索已实测可用（免签名 / 裸请求 200 + JSON），进 `listAdapters()`（聚合搜索 / 结果筛选） */
        tier: 1,
        verified: true,
        /**
         * **不作为导入源**：咪咕没有链接解析实现（`parseSheet` 抛 `WJ-2004`），
         * 放进导入歌单页的平台下拉只会让用户粘贴链接后必然失败。
         * `listImportAdapters()` 用 `importSource !== false` 排除本平台。
         */
        importSource: false,

        /**
         * 链接解析：**不支持**（零请求）。
         *
         * @returns 永不返回
         */
        async parseSheet(): Promise<IParseSheetResult> {
            throw makeWjError(
                "WJ-2004",
                "暂不支持咪咕歌单链接解析",
                "migu:parseSheet",
            );
        },

        /**
         * 在线搜索（**永不抛错**）。
         *
         * @param keyword 关键词
         * @param page 页码（1 基）
         * @returns 搜索结果；失败 / 空关键词返回空页（`total:0, isEnd:true`）
         */
        async search(keyword: string, page = 1): Promise<IPlatformSearchResult | null> {
            const trimmed = String(keyword ?? "").trim();
            const safePage = Math.max(1, Math.floor(Number(page)) || 1);
            if (!trimmed) {
                return emptySearch(trimmed, safePage);
            }

            try {
                const response = await request({
                    platform: "mg",
                    url: MIGU_SEARCH_URL,
                    method: "GET",
                    headers: { "User-Agent": MIGU_USER_AGENT, Accept: "application/json" },
                    params: {
                        ua: "Android_migu",
                        version: "5.0.1",
                        text: trimmed,
                        pageNo: safePage,
                        pageSize: MIGU_SEARCH_PAGE_SIZE,
                        searchSwitch: MIGU_SEARCH_SWITCH,
                    },
                    timeoutMs: MIGU_REQUEST_TIMEOUT_MS,
                    dedupeKey: `migu:search:${trimmed}:${safePage}`,
                });
                if (response.status !== 200) {
                    deps.logger?.warn("migu 搜索返回异常", {
                        status: response.status,
                        page: safePage,
                    });
                    return emptySearch(trimmed, safePage);
                }

                const data = response.data as IMiguSearchResponse | null | undefined;
                if (trimmedText(data?.code) !== MIGU_SUCCESS_CODE) {
                    deps.logger?.warn("migu 搜索业务码异常", {
                        code: trimmedText(data?.code),
                        page: safePage,
                    });
                    return emptySearch(trimmed, safePage);
                }

                const rows = Array.isArray(data?.songResultData?.result)
                    ? data.songResultData.result
                    : [];
                const declaredTotal = Number(trimmedText(data?.songResultData?.totalCount));
                const total = Number.isFinite(declaredTotal) && declaredTotal > 0
                    ? Math.floor(declaredTotal)
                    : 0;

                const songs: IRemoteSong[] = [];
                for (const row of rows) {
                    const mapped = mapMiguSong(row);
                    if (mapped) {
                        songs.push(mapped);
                    }
                }

                await fillDurations(songs);

                return {
                    platform: "mg",
                    keyword: trimmed,
                    page: safePage,
                    pageSize: MIGU_SEARCH_PAGE_SIZE,
                    total: total > 0 ? total : songs.length,
                    // 平台每页固定 20：本页不足 20 或已覆盖声明总数即到底
                    isEnd:
                        rows.length < MIGU_SEARCH_PAGE_SIZE ||
                        (total > 0 && safePage * MIGU_SEARCH_PAGE_SIZE >= total),
                    songs,
                };
            } catch (error) {
                deps.logger?.warn("migu 搜索失败", {
                    page: safePage,
                    error: error instanceof Error ? error.message : String(error),
                });
                return emptySearch(trimmed, safePage);
            }
        },

        /** 咪咕不做链接解析，恒返回 null */
        parseSongId(): string | null {
            return null;
        },

        /**
         * 不做链接解析（零请求）。
         *
         * @returns 永不返回
         */
        async getSheetDetail(sheetId: string): Promise<IRemoteSheet> {
            throw makeWjError(
                "WJ-2004",
                "暂不支持咪咕歌单链接解析",
                `migu:getSheetDetail:${String(sheetId ?? "")}`,
            );
        },
    };
}

/** 默认实例（注册表用） */
export const miguAdapter = createMiguAdapter();