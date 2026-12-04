#!/usr/bin/env node
/**
 * @file tools/probe-recommend.ts
 * @description
 * 刷歌推荐引擎的**离线验收探针**：不需要 UI，就能看到「画像 / 候选 / 出队」三段到底跑出了什么。
 *
 * ## 用法
 *
 * ```bash
 * # ① 合成数据（确定性种子，零网络零依赖，随时可跑）
 * npx tsx tools/probe-recommend.ts
 *
 * # ② 真实播放历史：从**正在运行**的应用里读 IndexedDB
 * #    （另开终端先 `MELODOCK_DEBUG_PORT=9222 npm run start`）
 * npx tsx tools/probe-recommend.ts --cdp
 *
 * # ③ 真实播放历史：从 JSON 文件读（数组，元素是 IEcho.IPlayEvent）
 * npx tsx tools/probe-recommend.ts --events=.tmp/play-events.json
 *
 * # ④ 候选扩展打**真实平台接口**（tx / kw / wy 主进程适配器直连，需要网络）
 * npx tsx tools/probe-recommend.ts --cdp --live
 *
 * # ⑤ 强制演示冷启动（清空播放历史，只看「我喜欢」兜底那条路）
 * npx tsx tools/probe-recommend.ts --cold
 * ```
 *
 * ## 为什么 Node 读不了真实播放历史
 *
 * 播放事件在 Electron 的 IndexedDB 里（`musicSheetDB` / `playEvents`），
 * 而本项目**没有** `fake-indexeddb`（T43 / T08 都踩过），所以 Node 里 new Dexie 会直接失败。
 * 于是真实数据只能通过 CDP 让**渲染进程自己**读出来再回传（`--cdp`）。
 *
 * ## 合成数据是干什么的
 *
 * 它**不是**假设的真实数据，而是一份**确定性**的数据集（固定种子），用来验证：
 * - 权重压缩 / dislike 惩罚的数值对不对；
 * - 过滤（常听歌、已 dislike、调用方排除）有没有漏；
 * - 连出约束（同歌手 ≤2、同平台 ≤2）守不守得住。
 * 所有合成条目都带 `[demo]` 前缀，不会被误认成真实歌曲。
 */

import fs from "node:fs";
import process from "node:process";

import type {
    IPlatformAdapter,
    IRemoteAlbum,
    IRemoteArtist,
    IRemoteArtistBrief,
    IRemoteSong,
    SheetPlatform,
} from "../src/shared/platform-adapter/main/types";
import { REC } from "../src/renderer/core/recommend/consts";
import { resetRecommendDeps, setRecommendDeps } from "../src/renderer/core/recommend/runtime";
import {
    buildProfileFromEvents,
    buildUserProfile,
    formatPlayRatio,
    type IUserProfile,
} from "../src/renderer/core/recommend/profile";
import {
    expandCandidatesDetailed,
    type ICandidateExpansion,
} from "../src/renderer/core/recommend/candidates";
import { countByArtist, countByPlatform, rankSongs } from "../src/renderer/core/recommend/rank";
import { runNextBatch } from "../src/renderer/core/recommend/pipeline";
import { songKey } from "../src/renderer/core/recommend/keys";
import type {
    IArtistIdHit,
    IPlayEventSource,
    IRecommendAdapterPort,
    IRecommendDeps,
} from "../src/renderer/core/recommend/ports";
import { createMemoryDislikeStore } from "../src/renderer/core/recommend/dislike";

/* ------------------------------------------------------------------ *
 * 一、参数
 * ------------------------------------------------------------------ */

const argv = process.argv.slice(2);
const hasFlag = (name: string): boolean => argv.includes(`--${name}`);
const readArg = (name: string, fallback = ""): string => {
    const prefix = `--${name}=`;
    const hit = argv.find((item) => item.startsWith(prefix));
    return hit ? hit.slice(prefix.length) : fallback;
};

const USE_CDP = hasFlag("cdp");
const USE_LIVE = hasFlag("live");
const FORCE_COLD = hasFlag("cold");
const EVENTS_FILE = readArg("events");
const CDP_PORT = readArg("port", "9222");
const BATCH_SIZE = Number(readArg("size", String(REC.DEFAULT_BATCH_SIZE))) || REC.DEFAULT_BATCH_SIZE;

/* ------------------------------------------------------------------ *
 * 二、真实播放历史：CDP 读 IndexedDB
 * ------------------------------------------------------------------ */

/** 在渲染进程里执行的取数脚本（不依赖 Dexie，直接用原生 IndexedDB） */
const CDP_SCRIPT = `(async () => {
    const openDb = () => new Promise((resolve, reject) => {
        const request = indexedDB.open("musicSheetDB");
        request.onerror = () => reject(new Error(String(request.error && request.error.message)));
        request.onsuccess = () => resolve(request.result);
        request.onblocked = () => reject(new Error("indexeddb blocked"));
    });
    const readAll = (db, store) => new Promise((resolve, reject) => {
        if (!db.objectStoreNames.contains(store)) {
            resolve([]);
            return;
        }
        const request = db.transaction(store, "readonly").objectStore(store).getAll();
        request.onsuccess = () => resolve(request.result || []);
        request.onerror = () => reject(new Error(String(request.error && request.error.message)));
    });
    const db = await openDb();
    const stores = Array.from(db.objectStoreNames);
    const playEvents = await readAll(db, "playEvents");
    const dislikeItems = await readAll(db, "dislikeItems");
    // 「我喜欢」：sheets 里 id === "favorite" 的 musicList 只有 { platform, id }，
    // 详情在 musicStore（主键 [platform+id]）
    const sheets = await readAll(db, "sheets");
    const favorite = sheets.find((sheet) => sheet && sheet.id === "favorite");
    const refs = (favorite && favorite.musicList) || [];
    const favorites = [];
    for (const ref of refs.slice(0, 60)) {
        if (!ref || !ref.platform || !ref.id) { continue; }
        const row = await new Promise((resolve) => {
            const request = db.transaction("musicStore", "readonly").objectStore("musicStore").get([ref.platform, ref.id]);
            request.onsuccess = () => resolve(request.result || null);
            request.onerror = () => resolve(null);
        });
        if (row) { favorites.push(row); }
    }
    db.close();
    return JSON.stringify({ stores, playEvents, dislikeItems, favorites });
})()`;

interface ICdpResult {
    stores: string[];
    playEvents: IEcho.IPlayEvent[];
    dislikeItems: IRecommend.IDislikeItem[];
    favorites: IMusic.IMusicItem[];
}

/**
 * 通过 CDP 在渲染进程里执行脚本（用 Node 22 自带的 WebSocket）。
 *
 * @param port CDP 端口
 * @param expression 要执行的表达式
 * @returns 表达式返回值（字符串）
 */
async function cdpEvaluate(port: string, expression: string): Promise<string> {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`);
    const targets = (await response.json()) as Array<{ type: string; webSocketDebuggerUrl: string; url: string }>;
    const page = targets.find((item) => item.type === "page" && Boolean(item.webSocketDebuggerUrl));
    if (!page) {
        throw new Error("找不到可调试的渲染进程页面（应用起了吗？）");
    }
    const socket = new WebSocket(page.webSocketDebuggerUrl);
    return await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
            try {
                socket.close();
            } catch {
                /* 忽略关闭异常 */
            }
            reject(new Error("CDP 执行超时（15s）"));
        }, 15_000);
        socket.addEventListener("open", () => {
            socket.send(
                JSON.stringify({
                    id: 1,
                    method: "Runtime.evaluate",
                    params: { expression, awaitPromise: true, returnByValue: true },
                }),
            );
        });
        socket.addEventListener("error", () => {
            clearTimeout(timer);
            reject(new Error("CDP 连接失败"));
        });
        socket.addEventListener("message", (event: MessageEvent) => {
            const payload = JSON.parse(String(event.data)) as {
                id?: number;
                result?: { result?: { value?: unknown }; exceptionDetails?: { text?: string } };
            };
            if (payload.id !== 1) {
                return;
            }
            clearTimeout(timer);
            socket.close();
            if (payload.result?.exceptionDetails) {
                reject(new Error(`渲染进程报错：${payload.result.exceptionDetails.text ?? "未知"}`));
                return;
            }
            resolve(String(payload.result?.result?.value ?? ""));
        });
    });
}

/**
 * 从运行中的应用读取真实数据。
 *
 * @returns 真实事件 / dislike / 收藏
 */
async function loadFromCdp(): Promise<ICdpResult> {
    const raw = await cdpEvaluate(CDP_PORT, CDP_SCRIPT);
    const parsed = JSON.parse(raw || "{}") as Partial<ICdpResult>;
    return {
        stores: parsed.stores ?? [],
        playEvents: parsed.playEvents ?? [],
        dislikeItems: parsed.dislikeItems ?? [],
        favorites: parsed.favorites ?? [],
    };
}

/* ------------------------------------------------------------------ *
 * 三、合成数据（确定性种子）
 * ------------------------------------------------------------------ */

/** mulberry32：小而确定的伪随机（同一个种子每次输出完全一致） */
function createRandom(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state += 0x6d2b79f5;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/** 合成歌手表（名字是真实的，但播放记录是编的 —— 输出里会标明「合成数据」） */
const DEMO_ARTISTS: Array<{ name: string; platform: string; albums: string[]; songs: string[] }> = [
    {
        name: "周杰伦",
        platform: "tx",
        albums: ["七里香", "叶惠美"],
        songs: [
            "七里香", "晴天", "搁浅", "稻香", "夜曲", "一路向北", "简单爱",
            "东风破", "发如雪", "龙卷风", "告白气球", "青花瓷",
        ],
    },
    {
        name: "孙燕姿",
        platform: "wy",
        albums: ["Stefanie", "逆光"],
        songs: ["遇见", "天黑黑", "逆光", "我怀念的", "开始懂了", "绿光", "神奇", "克卜勒", "尚好的青春"],
    },
    {
        name: "五月天",
        platform: "wy",
        albums: ["后青春期的诗"],
        songs: ["突然好想你", "倔强", "温柔", "干杯", "知足", "恋爱ing", "后来的我们", "星空"],
    },
    {
        name: "陈奕迅",
        platform: "tx",
        albums: ["认了吧"],
        songs: ["十年", "浮夸", "爱情转移", "孤勇者", "好久不见", "k歌之王", "淘汰", "稳稳的幸福"],
    },
    {
        name: "林俊杰",
        platform: "kw",
        albums: ["编号89757"],
        songs: ["江南", "不为谁而作的歌", "曹操", "修炼爱情", "可惜没如果", "一千年以后", "她说"],
    },
    {
        name: "邓紫棋",
        platform: "wy",
        albums: ["新的心跳"],
        songs: ["泡沫", "光年之外", "来自天堂的魔鬼", "多远都要在一起", "我的秘密", "画"],
    },
    {
        name: "李荣浩",
        platform: "kw",
        albums: ["模特"],
        songs: ["模特", "年少有为", "李白", "戒烟", "喜剧之王", "麻雀"],
    },
    {
        name: "毛不易",
        platform: "wy",
        albums: ["平凡的一天"],
        songs: ["消愁", "像我这样的人", "平凡的一天", "一荤一素", "呓语"],
    },
    {
        name: "薛之谦",
        platform: "tx",
        albums: ["意外"],
        songs: ["演员", "丑八怪", "刚刚好", "绅士", "一半"],
    },
    {
        name: "周深",
        platform: "wy",
        albums: ["深的深"],
        songs: ["大鱼", "化身孤岛的鲸", "玫瑰与小鹿", "触不可及"],
    },
    {
        name: "张学友",
        platform: "kw",
        albums: ["吻别"],
        songs: ["吻别", "一千个伤心的理由", "饿狼传说", "慢慢"],
    },
    {
        name: "Beyond",
        platform: "wy",
        albums: ["乐与怒"],
        songs: ["海阔天空", "光辉岁月", "真的爱你", "不再犹豫", "冷雨夜"],
    },
];

/** 歌手热度（决策用的虚拟分布：周杰伦最常听，长尾很小） */
const DEMO_POPULARITY = [0.26, 0.16, 0.12, 0.1, 0.08, 0.07, 0.06, 0.05, 0.04, 0.03, 0.02, 0.01];

/**
 * 造一批合成播放事件（确定性）。
 *
 * 时间跨度 45 天 → 窗口（30 天）只覆盖约 2/3，用来验证「窗口 + 放宽」两段逻辑。
 *
 * @param total 事件条数
 * @param now 当前时间
 * @returns 事件（按 `startedAt` 升序）
 */
function createDemoEvents(total: number, now: number): IEcho.IPlayEvent[] {
    const random = createRandom(20261109);
    const events: IEcho.IPlayEvent[] = [];
    const spanMs = 45 * 86_400_000;

    for (let index = 0; index < total; index += 1) {
        // 按热度挑歌手（累加分布）
        let roll = random();
        let artistIndex = 0;
        for (let cursor = 0; cursor < DEMO_POPULARITY.length; cursor += 1) {
            roll -= DEMO_POPULARITY[cursor];
            if (roll <= 0) {
                artistIndex = cursor;
                break;
            }
            artistIndex = cursor;
        }
        const artist = DEMO_ARTISTS[artistIndex];
        const title = artist.songs[Math.floor(random() * artist.songs.length) % artist.songs.length];
        const album = artist.albums[Math.floor(random() * artist.albums.length) % artist.albums.length];
        const startedAt = now - Math.floor(random() * spanMs);
        const duration = 210 + Math.floor(random() * 90);
        const completed = random() > 0.35;
        const playedSec = completed
            ? Math.round(duration * (0.9 + random() * 0.1))
            : Math.round(duration * (0.2 + random() * 0.6));

        events.push({
            id: `demo-${index}`,
            platform: artist.platform,
            musicId: `demo-${artistIndex}-${title}`,
            title,
            artist: artist.name,
            album,
            startedAt,
            endedAt: startedAt + playedSec * 1000,
            playedSec,
            duration,
            completed,
            skipped: !completed && playedSec < duration * 0.3,
            context: "queue",
            hour: new Date(startedAt).getHours(),
            sessionId: `demo-session-${Math.floor(index / 12)}`,
            artwork: undefined,
        });
    }
    return events.sort((left, right) => left.startedAt - right.startedAt);
}

/**
 * 造合成的不喜欢记录（演示「歌手降权」）。
 *
 * @param now 当前时间
 * @returns 行
 */
function createDemoDislikes(now: number): IRecommend.IDislikeItem[] {
    return [
        {
            id: "tx:demo-8-演员",
            platform: "tx",
            musicId: "demo-8-演员",
            normKey: "演员|薛之谦",
            title: "演员",
            artist: "薛之谦",
            createdAt: now - 2 * 86_400_000,
        },
        {
            id: "tx:demo-8-丑八怪",
            platform: "tx",
            musicId: "demo-8-丑八怪",
            normKey: "丑八怪|薛之谦",
            title: "丑八怪",
            artist: "薛之谦",
            createdAt: now - 2 * 86_400_000,
        },
        {
            id: "kw:demo-10-吻别",
            platform: "kw",
            musicId: "demo-10-吻别",
            normKey: "吻别|张学友",
            title: "吻别",
            artist: "张学友",
            createdAt: now - 86_400_000,
        },
    ];
}

/**
 * 造合成收藏（冷启动种子演示）。
 *
 * @returns 歌曲
 */
function createDemoFavorites(): IMusic.IMusicItem[] {
    return DEMO_ARTISTS.slice(0, 6).flatMap((artist, artistIndex) =>
        artist.songs.slice(0, 2).map((title, songIndex) => ({
            platform: artist.platform,
            id: `demo-${artistIndex}-${title}-fav`,
            title: `[demo] ${title}`,
            artist: artist.name,
            album: artist.albums[0],
            duration: 240,
            $$fav: true,
            $$index: `${artistIndex}-${songIndex}`,
        })) as IMusic.IMusicItem[],
    );
}

/* ------------------------------------------------------------------ *
 * 四、假适配器（不联网的候选扩展）
 * ------------------------------------------------------------------ */

/**
 * 造一个「按歌手名生成一堆歌」的假适配器。
 *
 * 它模拟的是 `getArtistDetail` / `searchAlbums` / `getAlbumDetail` 的**形状**，
 * 数据是编的。目的是验证过滤、专辑扩展与排序，不是验证接口。
 *
 * ⚠️ 歌曲 id 必须与合成事件的 id 口径**完全一致**（`demo-${artistIndex}-${title}`），
 * 否则「已 dislike 的歌曲应该被过滤掉」这条断言会被假数据糊弄过去（永远过滤不掉也叫通过）。
 *
 * @param random 随机源（让每次的候选池略有差异）
 * @returns 适配器端口
 */
function createDemoAdapter(random: () => number): IRecommendAdapterPort {
    /** 把「歌手下标 + 歌名」拼成与事件一致的 id */
    const songId = (artistIndex: number, title: string): string => `demo-${artistIndex}-${title}`;

    return {
        async searchArtists(platform: SheetPlatform, keyword: string): Promise<IRemoteArtistBrief[]> {
            if (!DEMO_ARTISTS.some((artist) => artist.name === keyword)) {
                return [];
            }
            return [{ platform, id: `demo-artist-${keyword}`, name: keyword }];
        },
        async getArtistDetail(
            platform: SheetPlatform,
            artistId: string,
        ): Promise<IRemoteArtist> {
            const name = artistId.replace("demo-artist-", "");
            const artistIndex = DEMO_ARTISTS.findIndex((item) => item.name === name);
            const artist = DEMO_ARTISTS[artistIndex];
            const songs: IRemoteSong[] = (artist?.songs ?? []).map((title) => ({
                platform,
                id: songId(artistIndex, title),
                title: `[demo] ${title}`,
                artist: name,
                album: artist?.albums[0] ?? "",
                duration: 200 + Math.floor(random() * 100),
            }));
            return { platform, id: artistId, name, songs };
        },
        async getAlbumDetail(platform: SheetPlatform, albumId: string): Promise<IRemoteAlbum> {
            // albumId 形如 `demo-album-${artistIndex}-${album}`
            const parts = albumId.replace("demo-album-", "").split("-");
            const artistIndex = Number(parts[0]);
            const albumName = parts.slice(1).join("-");
            const artist = DEMO_ARTISTS[artistIndex];
            // 专辑里的「非主打」曲目：id 与热门歌不重叠，用来验证专辑扩展真的能补量
            const songs: IRemoteSong[] = Array.from({ length: 6 }, (_unused, index) => ({
                platform,
                id: `demo-${artistIndex}-album-${albumName}-${index}`,
                title: `[demo] ${albumName} 曲目${index + 1}`,
                artist: artist?.name ?? "",
                album: albumName,
                duration: 220,
            }));
            return { platform, id: albumId, title: albumName, artist: artist?.name, songs };
        },
        async searchAlbums(_platform, keyword: string) {
            const artistIndex = DEMO_ARTISTS.findIndex((artist) => artist.albums.includes(keyword));
            if (artistIndex < 0) {
                return { items: [], isEnd: true };
            }
            return {
                items: [
                    {
                        platform: _platform,
                        id: `demo-album-${artistIndex}-${keyword}`,
                        title: keyword,
                        artist: DEMO_ARTISTS[artistIndex].name,
                    },
                ],
                isEnd: true,
            };
        },
    };
}

/**
 * 造一个「名字直接当 id」的反查器（假适配器专用）。
 *
 * @returns 端口实现
 */
function createDemoResolver(): (name: string) => Promise<IArtistIdHit[]> {
    return async (name: string): Promise<IArtistIdHit[]> => {
        const artist = DEMO_ARTISTS.find((item) => item.name === name);
        if (!artist) {
            return [];
        }
        return [
            { platform: artist.platform as SheetPlatform, id: `demo-artist-${name}` },
            { platform: "wy", id: `demo-artist-wy-${name}` },
        ];
    };
}

/* ------------------------------------------------------------------ *
 * 五、真实适配器（--live）
 * ------------------------------------------------------------------ */

/**
 * 用主进程适配器直连真实接口（`--live`）。
 *
 * 动态 import：不联网的场景不应该把 axios / 三个平台的适配器拉进来。
 *
 * @returns 适配器 + 反查器
 */
async function createLiveAdapter(): Promise<{
    adapter: IRecommendAdapterPort;
    resolve: (name: string) => Promise<IArtistIdHit[]>;
}> {
    const { createTxAdapter } = await import("../src/shared/platform-adapter/main/adapters/tx");
    const { createKwAdapter } = await import("../src/shared/platform-adapter/main/adapters/kw");
    const { createWyAdapter } = await import("../src/shared/platform-adapter/main/adapters/wy");

    const adapters: Record<string, IPlatformAdapter> = {
        tx: createTxAdapter(),
        kw: createKwAdapter(),
        wy: createWyAdapter(),
    };
    /** 平台优先级与 `core/artist` 一致 */
    const priority = ["tx", "kw", "wy"] as const;

    const resolve = async (name: string): Promise<IArtistIdHit[]> => {
        const hits: IArtistIdHit[] = [];
        for (const platform of priority) {
            try {
                const list = await adapters[platform].searchArtists?.(name, 5);
                const exact = (list ?? []).find((item) => item.name === name) ?? (list ?? [])[0];
                if (exact?.id) {
                    hits.push({ platform, id: String(exact.id), name: exact.name });
                }
            } catch {
                // 单平台失败不影响其它平台
            }
        }
        return hits;
    };

    const adapter: IRecommendAdapterPort = {
        searchArtists: async (platform, keyword, limit) => {
            const impl = adapters[platform];
            return (await impl?.searchArtists?.(keyword, limit ?? 5)) ?? [];
        },
        getArtistDetail: async (platform, artistId, limit) => {
            const impl = adapters[platform];
            if (!impl?.getArtistDetail) {
                return { platform, id: artistId, name: "", songs: [] };
            }
            return await impl.getArtistDetail(artistId, limit ?? 20);
        },
        getAlbumDetail: async (platform, albumId) => {
            const impl = adapters[platform];
            if (!impl?.getAlbumDetail) {
                return { platform, id: albumId, title: "", songs: [] };
            }
            return await impl.getAlbumDetail(albumId);
        },
        searchAlbums: async (platform, keyword, page, limit) => {
            const impl = adapters[platform];
            if (!impl?.searchAlbums) {
                return { items: [], isEnd: true };
            }
            return await impl.searchAlbums(keyword, page ?? 1, limit ?? 5);
        },
    };
    return { adapter, resolve };
}

/* ------------------------------------------------------------------ *
 * 六、装配 & 打印
 * ------------------------------------------------------------------ */

/** 内存事件源（按 `startedAt` 过滤，语义与 Dexie 的 `between` 一致） */
function createMemoryEventSource(events: readonly IEcho.IPlayEvent[]): IPlayEventSource {
    const sorted = [...events].sort((left, right) => left.startedAt - right.startedAt);
    return {
        async loadEvents(fromMs: number, toMs: number): Promise<IEcho.IPlayEvent[]> {
            return sorted.filter((event) => event.startedAt >= fromMs && event.startedAt <= toMs);
        },
        async countEvents(fromMs: number, toMs: number): Promise<number> {
            return sorted.filter((event) => event.startedAt >= fromMs && event.startedAt <= toMs).length;
        },
    };
}

/** 打印一行（探针输出用） */
function line(text = ""): void {
    process.stdout.write(`${text}\n`);
}

/** 打印画像 */
function printProfile(profile: IUserProfile, label: string): void {
    line(`=== ${label} ===`);
    if (profile.totalPlays === 0) {
        line("无播放历史，走冷启动（下面用「我喜欢」兜底演示）");
        return;
    }
    const windowText = profile.window.widened
        ? `放宽到全部历史（窗口内不足 ${REC.PROFILE_MIN_PLAYS} 次）`
        : `最近 ${profile.window.days} 天`;
    line(`总播放次数: ${profile.totalPlays}（${windowText}；全部历史 ${profile.allTimePlays} 次）`);
    line("Top 歌手:");
    for (const artist of profile.artists.slice(0, 8)) {
        line(
            `  ${artist.name.padEnd(6, " ")} ${String(artist.playCount).padStart(4, " ")} 次  权重 ${artist.weight.toFixed(2)}  主平台 ${artist.platform ?? "-"}`,
        );
    }
    if (profile.artists.length === 0) {
        line("  （空）");
    }
    line("Top 歌曲:");
    for (const song of profile.topSongs.slice(0, 6)) {
        line(
            `  ${`${song.title} / ${song.artist}`.padEnd(24, " ")} ${String(song.playCount ?? 0).padStart(3, " ")} 次  占比 ${formatPlayRatio(song.playCount ?? 0, profile.totalPlays)}`,
        );
    }
    if (profile.topSongs.length === 0) {
        line("  （空）");
    }
    line("Top 专辑:");
    for (const album of profile.topAlbums.slice(0, 5)) {
        line(`  ${`${album.name} / ${album.artist ?? "-"}`.padEnd(24, " ")} 权重 ${album.weight.toFixed(2)}`);
    }
    if (profile.topAlbums.length === 0) {
        line("  （空 —— 旧事件没有 album 字段，v5 起才会写）");
    }
    const disliked = [...profile.dislikedArtists.entries()]
        .sort((left, right) => right[1] - left[1])
        .map(([name, count]) => `${name}(${count})`);
    line(`被 dislike 的歌手: ${disliked.length ? disliked.join(", ") : "无"}`);
    line(`已 dislike 的歌曲: ${profile.dislikedSongs.size} 首`);
}

/** 打印候选扩展 */
function printExpansion(expansion: ICandidateExpansion): void {
    line("=== 候选扩展 ===");
    line(`歌手扩展: ${expansion.artistSummary.artists} 个歌手 → ${expansion.artistSummary.songs} 首候选`);
    line(`专辑扩展: ${expansion.albumSummary.albums} 张专辑 → ${expansion.albumSummary.songs} 首候选`);
    line(`合计去重后: ${expansion.songs.length} 首`);
}

/** 打印出队结果 */
function printBatch(title: string, songs: readonly IMusic.IMusicItem[], artists: readonly string[]): void {
    line(`=== ${title} ===`);
    songs.forEach((song, index) => {
        line(` ${String(index + 1).padStart(2, " ")}. [${song.platform}] ${song.title} / ${song.artist}`);
    });
    if (songs.length === 0) {
        line("  （空）");
    }
    const platformText = Object.entries(countByPlatform(songs))
        .map(([platform, count]) => `${platform} ${count}`)
        .join(" / ");
    line(`平台分布: ${platformText || "-"}`);
    const artistText = countByArtist(songs)
        .slice(0, 8)
        .map(([name, count]) => `${name} ${count}`)
        .join(", ");
    line(`歌手分布: ${artistText || "-"}`);
    line(`涉及歌手数: ${artists.length}`);
}

/**
 * 检查「同歌手 / 同平台最长连出」（验收用）。
 *
 * @param songs 出队结果
 * @returns 两个最长连出长度
 */
function longestRuns(songs: readonly IMusic.IMusicItem[]): { artist: number; platform: number } {
    let artistMax = 0;
    let platformMax = 0;
    let artistRun = 0;
    let platformRun = 0;
    for (let index = 0; index < songs.length; index += 1) {
        const current = songs[index];
        const previous = songs[index - 1];
        const sameArtist = previous && previous.artist === current.artist;
        const samePlatform = previous && previous.platform === current.platform;
        artistRun = sameArtist ? artistRun + 1 : 1;
        platformRun = samePlatform ? platformRun + 1 : 1;
        artistMax = Math.max(artistMax, artistRun);
        platformMax = Math.max(platformMax, platformRun);
    }
    return { artist: artistMax, platform: platformMax };
}

/* ------------------------------------------------------------------ *
 * 七、主流程
 * ------------------------------------------------------------------ */

async function main(): Promise<void> {
    const now = Date.now();

    // ── 数据源 ──
    let events: IEcho.IPlayEvent[] = [];
    let dislikeRows: IRecommend.IDislikeItem[] = [];
    let favorites: IMusic.IMusicItem[] = [];
    let sourceLabel = "";

    if (USE_CDP) {
        const real = await loadFromCdp();
        events = real.playEvents;
        dislikeRows = real.dislikeItems;
        favorites = real.favorites;
        sourceLabel = `真实数据（CDP :${CDP_PORT}，表: ${real.stores.join(", ")}）`;
    } else if (EVENTS_FILE) {
        const raw = fs.readFileSync(EVENTS_FILE, "utf8");
        const parsed = JSON.parse(raw) as IEcho.IPlayEvent[];
        events = Array.isArray(parsed) ? parsed : [];
        sourceLabel = `真实数据（${EVENTS_FILE}）`;
    } else {
        events = createDemoEvents(260, now);
        dislikeRows = createDemoDislikes(now);
        favorites = createDemoFavorites();
        sourceLabel = "合成数据（确定性种子 20261109，条目带 [demo] 前缀）";
    }

    if (FORCE_COLD) {
        events = [];
        sourceLabel += " + --cold（已清空播放历史）";
    }

    line("=== 数据源 ===");
    line(`模式: ${sourceLabel}`);
    line(`播放事件: ${events.length} 条`);
    if (events.length > 0) {
        const earliest = Math.min(...events.map((event) => event.startedAt));
        const latest = Math.max(...events.map((event) => event.startedAt));
        line(
            `时间跨度: ${new Date(earliest).toISOString().slice(0, 10)} ~ ${new Date(latest).toISOString().slice(0, 10)}`,
        );
    }
    line(`不喜欢记录: ${dislikeRows.length} 条；「我喜欢」种子: ${favorites.length} 首`);
    line("");

    // ── 装配依赖（真实/假适配器） ──
    const random = createRandom(42);
    let adapter: IRecommendAdapterPort = createDemoAdapter(random);
    let resolveArtist = createDemoResolver();
    if (USE_LIVE) {
        try {
            const live = await createLiveAdapter();
            adapter = live.adapter;
            resolveArtist = live.resolve;
            line("候选扩展: 使用**真实平台接口**（tx / kw / wy）");
        } catch (error) {
            line(`候选扩展: 真实适配器加载失败，退回合成适配器（${String(error)}）`);
        }
    } else {
        line("候选扩展: 使用合成适配器（加 --live 可打真实接口）");
    }
    line("");

    const deps: IRecommendDeps = {
        events: createMemoryEventSource(events),
        adapter,
        artistIds: { resolve: resolveArtist },
        favorites: {
            async loadFavorites(limit: number): Promise<IMusic.IMusicItem[]> {
                return favorites.slice(0, limit);
            },
        },
        dislikes: createMemoryDislikeStore(dislikeRows),
        now: () => now,
        random,
    };
    setRecommendDeps(deps);

    // ── 画像 ──
    const profile = await buildUserProfile({}, deps);
    printProfile(profile, "用户画像");
    line("");

    if (profile.totalPlays === 0) {
        // 冷启动：直接跑 pipeline，看它回落到了哪
        const cold = await runNextBatch(deps, BATCH_SIZE, { profile });
        printBatch(`冷启动出队（${BATCH_SIZE} 首）`, cold.songs, cold.artists);
        line(`coldStart=${cold.coldStart} fellBackToFavorites=${cold.fellBackToFavorites}`);
        return;
    }

    // ── 候选扩展 ──
    const target = BATCH_SIZE * REC.CANDIDATE_OVERSCAN;
    const startedAt = Date.now();
    const expansion = await expandCandidatesDetailed(profile, target, deps);
    printExpansion(expansion);
    line("");

    // ── 出队（与 pipeline 用同一个 rankSongs） ──
    const weightMap = new Map(profile.artists.map((artist) => [artist.name, artist.weight]));
    const songs = rankSongs(expansion.songs, {
        size: BATCH_SIZE,
        artistWeightOf: (name) => weightMap.get(name) ?? 0,
        random,
    });
    const batchArtists = [...new Set(songs.map((song) => song.artist))];
    printBatch(`出队测试（${BATCH_SIZE} 首，${Date.now() - startedAt}ms）`, songs, batchArtists);
    const runs = longestRuns(songs);
    line(`最长连出: 同歌手 ${runs.artist} 首（上限 ${REC.MAX_CONSECUTIVE_ARTIST}）/ 同平台 ${runs.platform} 首（上限 ${REC.MAX_CONSECUTIVE_PLATFORM}）`);
    line("");

    // ── 端到端（含过滤 / 兜底 / 画像缓存路径） ──
    const exclude = new Set(songs.slice(0, 5).map((song) => songKey(song.platform, String(song.id))));
    const endToEnd = await runNextBatch(deps, BATCH_SIZE, { profile, exclude });
    line(`=== nextShuffleBatch(${BATCH_SIZE}) 端到端 ===`);
    line(`条数 ${endToEnd.songs.length} / coldStart ${endToEnd.coldStart} / 收藏兜底 ${endToEnd.fellBackToFavorites}`);
    line(`涉及歌手 ${endToEnd.artists.length} 个`);
    const leaked = endToEnd.songs.filter((song) =>
        exclude.has(songKey(song.platform, String(song.id))) || profile.dislikedSongs.has(songKey(song.platform, String(song.id))),
    );
    const heard = new Set(profile.topSongs.map((song) => songKey(song.platform, song.musicId)));
    const heardLeaked = endToEnd.songs.filter((song) => heard.has(songKey(song.platform, String(song.id))));
    line(`被排除/已 dislike 却漏进来的: ${leaked.length}`);
    line(`常听歌漏进来的: ${heardLeaked.length}`);
    line(`平台分布: ${Object.entries(countByPlatform(endToEnd.songs)).map(([platform, count]) => `${platform} ${count}`).join(" / ") || "-"}`);
    line("");

    // ── 复算一次纯函数，交叉验证画像没被 pipeline 改坏 ──
    const recomputed = buildProfileFromEvents({
        events: events.filter((event) => event.startedAt >= profile.window.fromMs),
        allTimePlays: events.length,
        window: profile.window,
        dislikedArtists: profile.dislikedArtists,
        dislikedSongs: profile.dislikedSongs,
        builtAt: now,
    });
    line(`画像自检: 歌手数 ${recomputed.artists.length} / 歌曲数 ${recomputed.topSongs.length} / totalPlays ${recomputed.totalPlays}`);
}

resetRecommendDeps();
main()
    .catch((error: unknown) => {
        process.stderr.write(`探针失败: ${String(error instanceof Error ? error.stack : error)}\n`);
        process.exitCode = 1;
    })
    .finally(() => {
        resetRecommendDeps();
    });
