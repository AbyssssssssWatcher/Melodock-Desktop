/**
 * @file main/folia/now-playing.ts
 * @description
 * MeloDock → Folia 的 **Now Playing 桥**。
 *
 * ## 为什么是 WebSocket 服务
 *
 * Folia（AGPL-3.0 的开源歌词可视化播放器）提供了「Now Playing 接入」：
 * 它的 OBS 歌词页会连 `ws://<host>/api/ws/lyric`，接收 `Track` / `Lyric` /
 * `PlayerPauseState` / `PlayerProgress` 四类事件，据此驱动全部歌词动画。
 * 宿主集成里多推一个 `queue` 事件，让播放队列页 / 拼贴墙也有内容（老 OBS 页
 * 走 default 分支忽略它，向后兼容）。
 *
 * 所以集成不需要改 Folia 一行代码：MeloDock 只要按这套协议**推**当前歌曲、
 * 歌词（含 QRC 逐字）和播放进度，Folia 页面就是一块纯渲染画布。
 *
 * ## 协议（与 Folia `src/services/nowPlayingProvider.ts` 对齐）
 *
 * | 事件 | data |
 * | --- | --- |
 * | `Track` | `{ title, author, album, cover, duration(秒), id }` |
 * | `Lyric` | `{ source, title, author, duration(秒), hasLyric, hasTranslatedLyric, hasKaraokeLyric, lrc, translatedLyric, karaokeLyric }` |
 * | `PlayerPauseState` | `{ hasSong, isPaused, seekbarCurrentPosition(秒), statePercent }` |
 * | `PlayerProgress` | `{ progress: 毫秒 }` |
 * | `queue` | `[{ id, name, artist, album, cover, duration(秒) }]`（宿主扩展，OBS 页忽略） |
 * | `Volume` | `{ volume: 0..1 }`（宿主扩展：trackPlayer 的真实音量回推给 F 显示） |
 *
 * `queue` 用小写事件名，避开 Folia 既有 OBS 事件的 PascalCase 命名空间；
 * 只有队列内容变化时才推，切歌 / 加减歌都会同步到 F 侧。 *
 * `karaokeLyric` 只有 `source !== "netease"` 时才按 QRC 解析，所以 MeloDock
 * 推 QQ 逐字歌词时把 `source` 设成 `"qq"`。
 *
 * ## 端口
 *
 * Folia 默认连 `localhost:9863`。若该端口被占（比如本机开着官方 Now Playing），
 * 依次顺延到 9872，并把**实际端口**返回给渲染进程拼进页面 URL。
 */

import { app, BrowserWindow, ipcMain, screen, session, webContents } from "electron";
import { WebSocketServer, WebSocket } from "ws";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "http";
import { readFile } from "fs";
import { extname, join } from "path";
import { pathToFileURL } from "url";
import { Readable } from "node:stream";
import getResourcePath from "@/common/get-resource-path";
import logger from "@shared/logger/main";
/**
 * 平台适配器（按 id 补单曲详情用）。
 *
 * 只用到 `getAdapter("wy").parseSheet()` 这一条现成能力 —— 主进程本来就在
 * `setupPlatformAdapterIpc()` 里加载过同一份模块，这里不会额外拉起任何东西。
 */
import { getAdapter } from "@shared/platform-adapter/main";
import {
    buildSubsonicBody,
    EMPTY_LIBRARY_SNAPSHOT,
    resolveCoverUrl,
    resolveStreamUrl,
    type IMeloLibrarySnapshot,
    type SubsonicParams,
} from "./subsonic";
import {
    emptyProviderPayload,
    getProviderPrimary,
    isProviderErrorPayload,
    LOCAL_PROVIDER_ACTION,
    MANUAL_REFRESH_CHANNEL,
    providerErrorPayload,
    PROVIDER_ERROR_RESOLVE_FAILED,
    requestManualPlatformRefresh,
    resolveProviderPayload,
    setProviderPrimary,
    EMPTY_PROVIDER_SOURCE,
    type IFoliaProviderSource,
} from "./provider-api";
import { createQqProviderSource } from "./provider-qq";
import { FoliaProviderBridge } from "./provider-bridge";
import {
    isFoliaLibraryUrl,
    refreshFoliaLibraryTargets,
} from "./library-refresh";
import { toFavoriteAnswer } from "./favorite-answer";
import { resolveVolumeCommand } from "./volume-command";
import { audioContentTypeOf } from "./audio-proxy";
import {
    detectFoliaVersion,
    fetchVisualizerManifest,
    installVisualizerPack,
    parseApplyPayload,
    parseManifestSourceList,
    resolveOverlayRoot,
    resolveStaticCandidate,
    VISUALIZER_MANIFEST_URL_ENV,
    VISUALIZER_PACK_DIR_NAME,
} from "./visualizer-pack";
import {
    CLICK_THROUGH_POLL_INTERVAL_MS,
    INITIAL_CLICK_THROUGH_PROBE_STATE,
    isPointInHotspot,
    nextClickThroughProbe,
    type IClickThroughProbeState,
} from "./click-through";
import qqApiManager from "@main/qq-api/manager";

export type { IMeloLibrarySnapshot } from "./subsonic";

/** 静态文件的 Content-Type（按扩展名；缺省交给浏览器嗅探） */
const MIME_TYPES: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".webmanifest": "application/manifest+json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".ico": "image/x-icon",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".ttf": "font/ttf",
    ".otf": "font/otf",
    ".wasm": "application/wasm",
    ".mp3": "audio/mpeg",
    ".txt": "text/plain; charset=utf-8",
};

const contentTypeOf = (filePath: string): string => MIME_TYPES[extname(filePath).toLowerCase()] ?? "application/octet-stream";

/** Folia 页面需要的单曲信息（字段名与 Folia 的 Track 消息一致） */
export interface IFoliaTrackPayload {
    /** 歌曲 id（`platform:id`，仅用于 Folia 判断换歌） */
    id: string;
    /** 歌名 */
    title: string;
    /** 歌手 */
    author: string;
    /** 专辑名 */
    album?: string;
    /** 封面地址 */
    cover?: string;
    /** 时长（秒） */
    duration: number;
}

/** Folia 页面需要的歌词数据 */
export interface IFoliaLyricPayload {
    /** 歌词来源。非 `netease` 时 Folia 把 `karaokeLyric` 当 QRC 解析 */
    source: string;
    title: string;
    author: string;
    /** 时长（秒） */
    duration: number;
    hasLyric: boolean;
    hasTranslatedLyric: boolean;
    hasKaraokeLyric: boolean;
    /** 原文 LRC */
    lrc?: string;
    /** 翻译 LRC */
    translatedLyric?: string;
    /** QRC 正文（`[行起始,行时长]字(起始,时长)...`） */
    karaokeLyric?: string;
}

/** Folia 播放队列里的一首歌（与 F 侧 `NowPlayingQueueItem` 对齐） */
export interface IFoliaQueuePayload {
    /** 稳定 id（`platform:id`，与 Track 的 id 一致） */
    id: string;
    name: string;
    artist: string;
    album: string;
    cover: string;
    /** 时长（秒） */
    duration: number;
}

/** 渲染进程每次推送的完整快照 */
export interface IFoliaSnapshot {
    track: IFoliaTrackPayload | null;
    lyric: IFoliaLyricPayload | null;
    isPaused: boolean;
    /** 当前播放位置（毫秒） */
    progressMs: number;
    /** 当前播放队列（可能为空数组；缺省值由主进程兜底） */
    queue?: IFoliaQueuePayload[];
    /**
     * 宿主播放器当前音量（0..1，A2 音量闭环）。
     *
     * 由 `snapshot-bridge.tsx` 的 `useVolume()` 每 500ms 随快照一起推来；老版渲染层
     * 不传这个字段时主进程不广播 `Volume`，向后兼容。
     */
    volume?: number;
}

/** IPC 通道（与 preload 逐字一致） */
export const FOLIA_IPC_CHANNELS = {
    start: "@main/folia/start",
    update: "@main/folia/update",
    status: "@main/folia/status",
    /** 鼠标穿透：让整个窗口变成「桌面壁纸」，只在边缘热区接管鼠标 */
    clickThrough: "@main/folia/click-through",
    /**
     * 主进程 → 渲染进程：穿透状态（是否打开 + 光标此刻是否在顶部热区）。
     *
     * 热区由**主进程采样光标**判定（`screen.getCursorScreenPoint()`），渲染层只负责按
     * 这个状态收起 / 放出顶栏与底部胶囊 —— 不再自己监听 `mousemove`。
     */
    clickThroughState: "@main/folia/click-through-state",
    /** 渲染进程推送曲库快照（伪装成 Subsonic 服务器，给资料库页用） */
    library: "@main/folia/library",
    /**
     * 主进程 → 渲染进程：Folia 资料库里点了播放 / 按了播放键。
     *
     * 方向反过来（主进程发、渲染进程收）：资料库页是 `<webview>` 的客人，
     * 它没法直接碰宿主的播放器，只能通过本地 HTTP 打到主进程，再由主进程转给宿主窗口。
     */
    hostCommand: "@main/folia/host-command",
    /** 主进程 → 渲染进程：资料库 provider 要取数（`/melo/provider/*`） */
    providerRequest: "@main/folia/provider-request",
    /** 渲染进程 → 主进程：取数结果 */
    providerResponse: "@main/folia/provider-response",
    /**
     * 渲染进程 → 主进程：按 Folia 的 raw 歌曲 id（`tx::<songmid>` 等）补歌曲详情。
     *
     * 为什么要反着问主进程：QQ 的歌曲池在**主进程**（`provider-qq.ts` 的
     * `__meloFoliaTxSongPool`），渲染层只持有本地歌单的条目。资料库点播回传的 id 是
     * provider 的 raw id，渲染层拿不到它的标题/歌手/封面，播放队列就重建不出来。
     */
    songDetails: "@main/folia/song-details",
    /**
     * 渲染进程 → 主进程：手动刷新的 60 秒记账（MD 首页的刷新按钮）。
     *
     * 与 HTTP `POST /melo/provider/refresh`（F 的资料库刷新按钮）**共用同一份记账**
     * （`provider-api.ts` 的模块级 `lastManualRefreshAt`），所以两个界面不会在
     * 一分钟内各打一轮平台请求。
     */
    manualRefresh: MANUAL_REFRESH_CHANNEL,
} as const;

/** Folia 侧发来的播放请求（`POST /melo/play`） */
export interface IFoliaPlayRequest {
    /**
     * 队列里每首歌在 Folia 侧的 id，按顺序。
     *
     * 资料库是**在线 provider** 之后有两种形态：
     * - `tx::<songmid>` / `<platform>::<id>`：provider 的 raw id（QQ 歌单 / 日推 / 榜单）；
     * - `sheet:<sheetId>/song/<platform>::<id>`：宿主本地歌单（渲染层回落分支）。
     */
    ids: string[];
    /** 要播的那首在 `ids` 里的下标 */
    index: number;
}

/** 主进程转给宿主窗口的指令 */
export type FoliaHostCommand =
    | { type: "play"; ids: string[]; index: number }
    | { type: "toggle" }
    | { type: "next" }
    | { type: "prev" }
    | { type: "seek"; value: number }
    /**
     * A2：F 播放页音量滑块 → `POST /melo/command {name:"volume",value}`。
     *
     * 值域 0..1 由 `volume-command.ts` 的 `resolveVolumeCommand` 统一裁决后才会到这里，
     * 渲染层 `setupFoliaHostCommands` 落到 `trackPlayer.setVolume()`（真实出声的播放器）。
     */
    | { type: "volume"; value: number }
    | { type: "close-panel" }
    /**
     * 添加到歌单：宿主弹出 MeloDock 自己的歌单选择框，把当前播放这首加进去。
     *
     * Folia 的歌单在宿主模式下没有可写数据（它自己的库是空的），所以只能由宿主弹窗。
     * ♥️ 喜欢**不是**这条通道：它需要写库后的状态，走 `/melo/command {name:"favorite"}`
     * 的请求-回答分支（见 `handleFavoriteCommand`）。
     */
    | { type: "add-to-sheet" }
    /**
     * Folia 内部「返回」（左上角返回 / 鼠标右键）。
     *
     * 来源是 Folia 页面里的右键手势（`index.html` 的 contextmenu 绑定）：宿主窗口收不到
     * webview 内部的鼠标事件，所以只能由客人页面回传一条
     * `POST /melo/command {name:"melo-back"}`，再由这里转给宿主窗口。宿主拿到后会对
     * 那个 webview 执行 `window.__meloBack()` —— **不退出 F 模式**（用户 2026-11-18 定义：
     * 返回只在 F 内部循环，退出只有右上角那颗按钮）。
     */
    | { type: "melo-back" };

/** Folia 默认端口（与它的 `NOW_PLAYING_WS_URL` 一致） */
const DEFAULT_PORT = 9863;
/** 端口顺延上限 */
const MAX_PORT = 9872;
/** Folia 固定的 WS 路径 */
const WS_PATH = "/api/ws/lyric";
/**
 * QQ 登录透传的超时（毫秒）。
 *
 * `/login/qr/create` 要连 QQ 的 MQTT 通道，冷启动实测几百毫秒到数秒；20s 与子进程
 * ready 超时对齐，超过它基本就是网络不通，回 502 比让页面一直转圈好。
 */
const QQ_LOGIN_TIMEOUT_MS = 20_000;

/** 启动结果 */
export interface IFoliaStartResult {
    /** 实际监听的端口 */
    port: number;
    /** 内置 Folia 页面的 file:// 地址（含 `?obs=1...` 由渲染进程拼） */
    builtinPageUrl: string;
}

/** 运行状态 */
export interface IFoliaStatus {
    /** 未启动时为 0 */
    port: number;
    /** 当前连接的 Folia 页面数 */
    clients: number;
}

/*
 * 网易云单曲详情的并发闸门。
 *
 * 一次 `/melo/play` 可能带着**整条队列**（FM / 日推 100~500 首）进来，那时每首歌都要
 * 补一次详情。全并发会把网易云的 `song/detail` 打成限流；8 路足够在几秒内补完，
 * 又不会把账号打到风控上。队列快照能命中的那些根本不会走到这里（0 请求）。
 */
const WY_SONG_DETAIL_CONCURRENCY = 8;

/** 正在跑的 wy 详情请求数 */
let wySongDetailRunning = 0;

/** 排队等待的 wy 详情请求（释放时只唤醒一个） */
const wySongDetailQueue: Array<() => void> = [];

/**
 * 在并发闸门里跑一次 wy 详情请求。
 *
 * @param task 实际请求
 * @returns 请求结果
 */
async function withWySongDetailSlot<T>(task: () => Promise<T>): Promise<T> {
    if (wySongDetailRunning >= WY_SONG_DETAIL_CONCURRENCY) {
        await new Promise<void>((resolve) => wySongDetailQueue.push(resolve));
    }
    wySongDetailRunning += 1;
    try {
        return await task();
    } finally {
        wySongDetailRunning -= 1;
        wySongDetailQueue.shift()?.();
    }
}

/**
 * 网易云：按数字 id 取单曲详情（**复用平台适配器**，不新写请求）。
 *
 * 适配器没有「按 id 取单曲」的公开方法，但 `parseSheet()` 的**单曲分支**就是这件事：
 * `url-parser` 认 `https://music.163.com/song?id=<id>`，适配器内部会去 `song/detail`
 * 批量接口补全，并带它自己的缓存与登录态。所以这里用规范单曲链接借道，等价于
 * 「按 id 问 wy 要这首歌」，且不改适配器契约。
 *
 * @param mediaId 网易云数字歌曲 id
 * @returns Folia raw；适配器不可用 / 解析失败（如版权下架）时为 null
 */
async function resolveWySong(mediaId: string): Promise<IFoliaSongRaw | null> {
    const adapter = getAdapter("wy");
    if (!adapter) {
        return null;
    }
    const parsed = await withWySongDetailSlot(() =>
        adapter.parseSheet(`https://music.163.com/song?id=${encodeURIComponent(mediaId)}`),
    );
    if (!parsed || parsed.kind !== "song") {
        return null;
    }
    return toFoliaSongRawOfRemote("wy", parsed.song);
}

/**
 * Folia 侧的歌曲 raw（与渲染层 `renderer/core/folia/play-queue.ts` 的 `IFoliaSongRaw` 同构）。
 *
 * 在宿主侧**本地声明**：主进程不该为一个类型去 import 渲染层模块；`provider-qq.ts`
 * 里那份同名接口没有导出，也不该为了这个反向耦合它。
 */
interface IFoliaSongRaw {
    /** `platform::mediaId` */
    id: string;
    name?: string;
    artists?: string[];
    album?: string;
    albumId?: string;
    coverUrl?: string;
    durationMs?: number;
}

/**
 * raw 歌曲 id：`<platform>::<id>`。
 *
 * 与渲染层 `renderer/core/folia/play-queue.ts` 的 `splitRawId` **同一个口径**：
 * 平台段必须是短令牌，这样 `sheet:1/song/wy::123` 这种带外壳的 id 不会被误判成
 * 「平台 = sheet:1/song/wy」。
 */
const RAW_SONG_ID_PATTERN = /^([a-z][a-z0-9_]*)::(.+)$/;

/** 拆 raw 歌曲 id；不是 raw 形态返回 null */
function parseRawSongId(id: string): { platform: string; mediaId: string } | null {
    const match = RAW_SONG_ID_PATTERN.exec(id);
    if (!match) {
        return null;
    }
    return { platform: match[1] as string, mediaId: match[2] as string };
}

/** 歌手串 → 数组（与 `provider-qq.ts` 的 `" / "` 口径一致） */
function splitArtistNames(artist: unknown): string[] {
    const raw = typeof artist === "string" ? artist : "";
    return raw
        .split(/\s*\/\s*/)
        .map((name) => name.trim())
        .filter((name) => name.length > 0);
}

/**
 * 平台适配器的一首歌 → Folia raw。
 *
 * 字段名是 Folia 侧的口径（`name` / `artists` / `coverUrl` / `durationMs`），
 * 与 `play-queue.ts` 的 `IFoliaSongRaw` 逐字对齐 —— 少一个字段那边就会构造半截条目。
 *
 * @param platform 平台（`wy` / `kg` …）
 * @param song 适配器归一后的歌曲
 * @returns Folia raw；id 缺失时为 null
 */
function toFoliaSongRawOfRemote(
    platform: string,
    song: { id?: unknown; title?: unknown; artist?: unknown; artists?: unknown; album?: unknown; artwork?: unknown; duration?: unknown },
): IFoliaSongRaw | null {
    const mediaId = String(song?.id ?? "").trim();
    if (!mediaId) {
        return null;
    }
    const artists = Array.isArray(song.artists) && song.artists.length > 0
        ? (song.artists as unknown[]).map((name) => String(name ?? "").trim()).filter(Boolean)
        : splitArtistNames(song.artist);
    const seconds = Number(song.duration);
    const album = typeof song.album === "string" ? song.album.trim() : "";
    const cover = typeof song.artwork === "string" ? song.artwork.trim() : "";
    return {
        id: `${platform}::${mediaId}`,
        name: String(song.title ?? "").trim() || "未知歌曲",
        artists,
        ...(album ? { album } : {}),
        ...(cover ? { coverUrl: cover } : {}),
        ...(Number.isFinite(seconds) && seconds > 0 ? { durationMs: Math.round(seconds * 1000) } : {}),
    };
}

/**
 * Now Playing 服务。
 *
 * 单例：整个应用只监听一个端口，Folia 页面开几个都能同时收到同一份数据。
 */
class FoliaNowPlayingService {
    private server: WebSocketServer | null = null;
    private port = 0;
    /** 静态文件 + Subsonic 的 HTTP 服务；和 WebSocket 共用同一个端口 */
    private httpServer: Server | null = null;
    /**
     * 「歌词可视化构建包」覆盖层的根目录（`userData/folia-visualizer-pack/<version>`）。
     *
     * 为 null 表示没装过（或装的包已失效）—— 此时静态服务的行为与没有这个功能时
     * **逐字节一致**，一律从内置产物 `res/folia` 读。
     *
     * 启动时读一次 `active.json`；apply 成功后立即刷新（用户刷新页面就能看到新界面）。
     */
    private activeOverlayRoot: string | null = null;
    /** 是否有一次构建包安装正在进行（防止用户连点导致两次解压互相踩） */
    private visualizerApplyInFlight = false;
    /** 曲库快照（渲染进程推来的 Subsonic 数据）；未推时是空书架 */
    private library: IMeloLibrarySnapshot = EMPTY_LIBRARY_SNAPSHOT;
    /**
     * 资料库在线 provider 的数据来源。
     *
     * 默认走渲染层桥（曲库在渲染进程）；`setProviderSource(null)` 可退回空实现。
     */
    private readonly providerBridge = new FoliaProviderBridge();

    private providerSource: IFoliaProviderSource = this.providerBridge;
    /**
     * 正在启动的 Promise。
     *
     * Folia 改成独立窗口后，**主窗口快照桥和 Folia 窗口都会调 `start()`**。
     * 原来的 `if (this.server)` 只能挡住「已启动完成」的重复调用：
     * `await this.listen(port)` 期间 `this.server` 仍是 null，两个并发的 `start()`
     * 会一起进循环 —— 第二个拿到 EADDRINUSE 后顺延端口，反而**开出第二个 WS 服务**
     * 并覆盖 `this.server` / `this.port`，快照就推到错误端口去了。
     *
     * 用 in-flight Promise 去重：无论几个窗口同时调，都只跑一次端口探测，
     * 且都拿到同一份 `{ port, builtinPageUrl }`。
     */
    private starting: Promise<IFoliaStartResult> | null = null;
    private snapshot: IFoliaSnapshot | null = null;
    /** 上一次广播的 track/lyric 指纹，用来避免重复推同一份大歌词 */
    private lastTrackKey = "";
    private lastLyricKey = "";
    /** 上一次广播的队列指纹：只有队列真的变了才推（进度是 500ms 一次） */
    private lastQueueKey = "";
    private lastPaused: boolean | null = null;
    /** 上一次广播的音量指纹：音量不随进度变化，不必 500ms 推一次 */
    private lastVolumeKey = "";

    /**
     * 启动（幂等，含并发去重）。
     *
     * @returns 实际监听端口与内置 Folia 页面地址
     */
    start(): Promise<IFoliaStartResult> {
        if (this.server) {
            return Promise.resolve({ port: this.port, builtinPageUrl: this.builtinPageUrl() });
        }
        if (this.starting) {
            return this.starting;
        }
        this.starting = this.listenOnAvailablePort().finally(() => {
            this.starting = null;
        });
        return this.starting;
    }

    /**
     * 页面地址。
     *
     * 走本地 HTTP 而不是 `file://`：Folia 的「歌词样式大棚」和歌词舞台是两个
     * `<webview>`，同源才能共用 localStorage —— 面板改一个滑杆，舞台立刻跟上。
     * `file://` 下每个文件各自一个 origin，参数就传不过去了。
     *
     * @returns 内置页面的 http 地址（端口未起时也给出可用形式）
     */
    private builtinPageUrl(): string {
        return `http://127.0.0.1:${this.port}/index.html`;
    }

    /**
     * 从 9863 起顺序试端口，占用就顺延到 9872。
     *
     * @returns 启动结果；全部占用时 `port` 为 0
     */
    private async listenOnAvailablePort(): Promise<IFoliaStartResult> {
        for (let port = DEFAULT_PORT; port <= MAX_PORT; port++) {
            try {
                this.server = await this.listen(port);
                this.port = port;
                // 刚启动就清掉上一版 Folia 留下的 Service Worker 与缓存。
                // 不清的话 workbox 会继续用它清单里的旧 bundle（文件名哈希已变），
                // 页面跑的是上一版界面 —— 改了代码却看不到变化。
                void this.clearStaleServiceWorker(port);
                logger.logInfo(
                    `[folia] Now Playing 服务已启动 http://127.0.0.1:${port}/ + ws://127.0.0.1:${port}${WS_PATH}`,
                );
                return { port, builtinPageUrl: this.builtinPageUrl() };
            } catch {
                // 端口被占：顺延
            }
        }

        logger.logError(
            "[folia] Now Playing 服务启动失败：9863-9872 全部被占用",
            new Error("Folia Now Playing 端口全部被占用"),
        );
        return { port: 0, builtinPageUrl: "" };
    }

    /**
     * 清掉这个 origin 上的 Service Worker 与缓存。
     *
     * Folia 自带 PWA（workbox 预缓存 index.html 与全部 assets）。MeloDock 升级时整体替换
     * `res/folia`，文件名全变，但旧 worker 仍按自己的清单从 Cache Storage 里取 ——
     * 页面会一直跑升级前的 bundle，表现是「改完代码界面没变」。
     *
     * 只在服务启动时清一次、且只清这个本地 origin：`<webview>` 没有指定 partition，
     * 用的就是默认 session。`/sw.js` 已在 HTTP 层返回 404，清完不会再注册回来。
     *
     * @param port 实际端口（决定 origin）
     */
    private async clearStaleServiceWorker(port: number): Promise<void> {
        try {
            await session.defaultSession.clearStorageData({
                origin: `http://127.0.0.1:${port}`,
                storages: ["serviceworkers", "cachestorage"],
            });
        } catch (error) {
            logger.logError("[folia] 清理旧 Service Worker 失败（不影响画面，只是可能看到缓存版）", error as Error);
        }
    }

    /** 当前状态 */
    getStatus(): IFoliaStatus {
        return {
            port: this.server ? this.port : 0,
            clients: this.server ? this.server.clients.size : 0,
        };
    }

    /**
     * 渲染进程推送新快照。
     *
     * @param snapshot 当前歌曲 / 歌词 / 进度
     */
    update(snapshot: IFoliaSnapshot): void {
        if (!snapshot || typeof snapshot !== "object") {
            return;
        }
        this.snapshot = snapshot;
        if (!this.server) {
            return;
        }

        const trackKey = snapshot.track ? JSON.stringify(snapshot.track) : "";
        if (trackKey !== this.lastTrackKey) {
            this.lastTrackKey = trackKey;
            this.broadcast("Track", snapshot.track);
        }

        const lyricKey = snapshot.lyric ? JSON.stringify(snapshot.lyric) : "";
        if (lyricKey !== this.lastLyricKey) {
            this.lastLyricKey = lyricKey;
            this.broadcast("Lyric", snapshot.lyric);
        }

        /**
         * 队列反向事件（MD → F）。
         *
         * unknown 事件对老版本 OBS 歌词页无害：F 的 WS 解析走 default 分支忽略它。
         * 渲染层还没推过队列时也推一次空数组，F 侧据此清掉自己的旧队列。
         */
        const queue = Array.isArray(snapshot.queue) ? snapshot.queue : [];
        const queueKey = JSON.stringify(queue);
        if (queueKey !== this.lastQueueKey) {
            this.lastQueueKey = queueKey;
            this.broadcast("queue", queue);
        }

        if (this.lastPaused !== snapshot.isPaused) {
            this.lastPaused = snapshot.isPaused;
            this.broadcastPauseState();
        }

        /**
         * A2 音量回推（MD → F）。快照是 500ms 一份，但音量只在 `audio.onvolumechange`
         * 触发时才变，所以按值去重广播；老版渲染层不带 `volume` 字段时整段跳过。
         */
        if (typeof snapshot.volume === "number" && Number.isFinite(snapshot.volume)) {
            const volumeKey = String(snapshot.volume);
            if (volumeKey !== this.lastVolumeKey) {
                this.lastVolumeKey = volumeKey;
                this.broadcast("Volume", { volume: snapshot.volume });
            }
        }

        this.broadcast("PlayerProgress", { progress: Math.max(0, Math.round(snapshot.progressMs || 0)) });
    }

    /** 关闭服务（退出时调用） */
    stop(): void {
        this.server?.close();
        this.httpServer?.close();
        this.httpServer = null;
        this.server = null;
        this.port = 0;
    }

    /**
     * 监听指定端口。
     *
     * @param port 端口
     * @returns 已监听的 server
     */
    private listen(port: number): Promise<WebSocketServer> {
        // 静态服务每处理一个请求都要知道「有没有覆盖层」，启动时读一次缓存住。
        this.refreshVisualizerOverlay();
        return new Promise((resolve, reject) => {
            const httpRoot = getResourcePath("folia");
            const httpServer = createServer((request, response) => {
                this.handleHttpRequest(request, response, httpRoot);
            });
            const server = new WebSocketServer({ server: httpServer, path: WS_PATH });
            const onError = (error: Error): void => {
                server.close();
                httpServer.close();
                reject(error);
            };
            httpServer.once("error", onError);
            httpServer.once("listening", () => {
                httpServer.off("error", onError);
                server.on("connection", (socket) => this.handleConnection(socket));
                server.on("error", (error) => {
                    logger.logError("[folia] WebSocket 服务异常", error);
                });
                this.httpServer = httpServer;
                resolve(server);
            });
            httpServer.listen(port, "127.0.0.1");
        });
    }

    /**
     * HTTP 侧：`/rest/*` 是伪装成 Subsonic 音乐服务器的接口（资料库页要用），
     * 其余路径按静态文件从 `res/folia` 读。
     *
     * @param request 请求
     * @param response 响应
     * @param root 静态根目录（`res/folia`）
     */
    private handleHttpRequest(
        request: IncomingMessage,
        response: ServerResponse,
        root: string,
    ): void {
        response.setHeader("Access-Control-Allow-Origin", "*");
        if (request.method === "OPTIONS") {
            response.writeHead(204);
            response.end();
            return;
        }

        let pathname = "/";
        try {
            pathname = decodeURIComponent(new URL(request.url || "/", "http://127.0.0.1").pathname);
        } catch {
            response.writeHead(400);
            response.end("bad request");
            return;
        }

        if (pathname.startsWith("/rest/")) {
            this.handleSubsonicRequest(pathname, request, response);
            return;
        }

        /**
         * 音频代理：必须排在 `/melo/` 之前，否则会被宿主桥当成普通 JSON 动作。
         *
         * 为什么需要代理：Folia 的 webview 直接播平台 CDN 会被 Referer / CORS /
         * 混合内容拦掉（表现为点了歌没声音）。这里由主进程代取字节流，Folia 播的
         * 是同源 `/melo/audio/<id>`。
         */
        if (pathname.startsWith("/melo/audio/")) {
            void this.handleAudioProxy(pathname, request, response);
            return;
        }

        /**
         * QQ 音乐 API 子进程的登录透传（P0-1）。
         *
         * 必须排在通用 `/melo/` 分支**之前** —— 那个分支只接受 POST 并按动作名分发，
         * 会把 `GET /melo/qq/login/qr/key` 判成 405。
         *
         * 为什么由主进程中转而不是页面直连：子进程监听的是一个**每次启动都会变**的
         * 随机端口，Folia 页面拿不到；而且中转后登录二维码仍是同源请求，省掉一层
         * CORS / 混合内容问题。
         */
        if (pathname.startsWith("/melo/qq/login/")) {
            void this.handleQqLoginProxy(pathname, request, response);
            return;
        }

        /**
         * 歌词可视化构建包：清单 + 应用更新（F 设置页「更新可视化」用）。
         *
         * 必须排在 `/melo/` 通用分支**之前** —— 那个分支只接受 POST 并按动作名分发，
         * 会把 `GET /melo/visualizer/manifest` 判成 405，也不会读 apply 的请求体。
         */
        if (pathname === "/melo/visualizer/manifest") {
            void this.handleVisualizerManifest(request, response);
            return;
        }
        if (pathname === "/melo/visualizer/apply") {
            void this.handleVisualizerApply(request, response);
            return;
        }

        if (pathname.startsWith("/melo/")) {
            this.handleHostBridge(pathname, request, response);
            return;
        }

        const relative = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");

        /**
         * 宿主模式下不提供 Service Worker。
         *
         * Folia 自带 PWA，workbox 会预缓存 index.html 与全部 assets。MeloDock 升级时
         * 整体替换 `res/folia`（文件名全变），旧 worker 仍从 Cache Storage 取自己清单里
         * 的文件，页面就跑成上一版界面 —— 表现是「改了代码，界面没变」。
         *
         * 这里一律 404，配合 Folia 入口 HTML 里的注销逻辑，宿主模式永远走网络。
         */
        if (relative === "sw.js") {
            response.writeHead(404, {
                "Content-Type": "text/plain; charset=utf-8",
                "Cache-Control": "no-store",
            });
            response.end("service worker disabled in host mode");
            return;
        }

        /**
         * 覆盖层优先，内置产物回落。
         *
         * 用户装过「可视化构建包」时，先在 `userData/folia-visualizer-pack/<version>`
         * 里找同名文件；找不到（或路径越界）就走原来的 `res/folia`。
         * `activeOverlayRoot` 为 null（没装过 / 包装坏了）时，`resolveStaticCandidate`
         * 返回的路径与越界判定和改动前**完全一致**，保证不影响任何现有用户。
         */
        const resolution = resolveStaticCandidate(this.activeOverlayRoot, root, relative);
        if (resolution.forbidden) {
            response.writeHead(403);
            response.end("forbidden");
            return;
        }
        const filePath = resolution.filePath;

        readFile(filePath, (error, data) => {
            if (error) {
                response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
                response.end("not found");
                return;
            }
            response.writeHead(200, {
                "Content-Type": contentTypeOf(filePath),
                // 宿主模式一律不缓存：覆盖安装会整批换掉带哈希的 bundle，但旧版产物仍
                // 残留在安装目录里（卸载器不删程序资源）。只要 webview 留着任何一层缓存，
                // 就可能跑回上一版界面 —— 表现为「代码改了、界面没变」。
                // 静态文件来自本地磁盘，没有网络开销，no-store 比按扩展名分别处理更稳。
                "Cache-Control": "no-store",
            });
            response.end(data);
        });
    }

    /**
     * 覆盖层根目录（`userData/folia-visualizer-pack`）。
     *
     * @returns 绝对路径
     */
    private visualizerPackRoot(): string {
        return join(app.getPath("userData"), VISUALIZER_PACK_DIR_NAME);
    }

    /**
     * 重新解析「当前生效的覆盖层」并缓存。
     *
     * 服务启动时调一次，apply 成功后再调一次。目录不存在 / 缺 `index.html` / JSON 损坏
     * 都静默视为「没有覆盖层」—— 这是回滚路径（删掉 `active.json` 即回落内置产物）。
     */
    private refreshVisualizerOverlay(): void {
        try {
            const overlay = resolveOverlayRoot(this.visualizerPackRoot());
            if (overlay && overlay !== this.activeOverlayRoot) {
                logger.logInfo(`[folia] 歌词可视化覆盖层已启用：${overlay}`);
            }
            this.activeOverlayRoot = overlay;
        } catch (error) {
            // userData 不可读也不能让 HTTP 服务起不来：当作没有覆盖层，回落内置产物。
            this.activeOverlayRoot = null;
            logger.logError("[folia] 读取可视化覆盖层失败（回落内置产物）", error as Error);
        }
    }

    /**
     * `GET /melo/visualizer/manifest` —— 可视化构建包清单。
     *
     * 源地址由环境变量 `MELODOCK_VISUALIZER_MANIFEST_URL` 提供（逗号分隔多源，
     * 按顺序取第一个成功的）。**未配置不是错误**：回一份
     * `{ latest: <内置 F 版本>, packages: [] }`，设置页显示「已是最新」即可。
     *
     * @param request 请求
     * @param response 响应
     */
    private async handleVisualizerManifest(
        request: IncomingMessage,
        response: ServerResponse,
    ): Promise<void> {
        if (request.method !== "GET") {
            response.writeHead(405, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
            response.end(JSON.stringify({ error: "method_not_allowed" }));
            return;
        }

        const currentVersion = detectFoliaVersion(getResourcePath("folia"));
        const sources = parseManifestSourceList(process.env[VISUALIZER_MANIFEST_URL_ENV]);
        const result = await fetchVisualizerManifest({
            sources,
            currentVersion,
            log: (message, detail) => {
                logger.logInfo(message, detail ?? {});
            },
        });

        if (result.ok === false) {
            // 502：清单源全挂了。页面只拿到短错误码，细节在 main.log 里。
            response.writeHead(502, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
            response.end(JSON.stringify({ error: result.code }));
            return;
        }

        this.respondJson(response, result.manifest);
    }

    /**
     * `POST /melo/visualizer/apply` —— 下载并启用一个构建包。
     *
     * 入参 `{ version, url, sha256, size? }`（由 {@link parseApplyPayload} 全量校验）。
     * 成功写 `active.json` 并刷新覆盖层；失败**保留原有生效版本不变**，只回短错误码。
     *
     * @param request 请求（要读 JSON body）
     * @param response 响应
     */
    private async handleVisualizerApply(
        request: IncomingMessage,
        response: ServerResponse,
    ): Promise<void> {
        if (request.method !== "POST") {
            response.writeHead(405, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
            response.end(JSON.stringify({ error: "method_not_allowed" }));
            return;
        }

        const body = await this.readJsonBody(request);
        if (!body) {
            response.writeHead(400, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
            response.end(JSON.stringify({ error: "invalid_payload" }));
            return;
        }

        const validation = parseApplyPayload(body);
        if (validation.ok === false) {
            response.writeHead(400, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
            response.end(JSON.stringify({ error: validation.code }));
            return;
        }

        /**
         * 同一时刻只允许一次安装：30MB 下载 + 解压要几十秒，用户连点两次会互相踩
         * `.tmp` 目录。第二次直接回 409，页面据 `error` 提示「正在更新」。
         */
        if (this.visualizerApplyInFlight) {
            response.writeHead(409, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
            response.end(JSON.stringify({ error: "busy" }));
            return;
        }

        this.visualizerApplyInFlight = true;
        try {
            const result = await installVisualizerPack({
                packRoot: this.visualizerPackRoot(),
                payload: validation.value,
                log: (message, detail) => {
                    logger.logInfo(message, detail ?? {});
                },
            });
            if (result.ok === false) {
                response.writeHead(500, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
                response.end(JSON.stringify({ error: result.code }));
                return;
            }
            // 立刻生效：用户刷新 F 页面就能看到新界面（不必等重启整个应用）。
            this.refreshVisualizerOverlay();
            this.respondJson(response, { ok: true, version: result.version });
        } finally {
            this.visualizerApplyInFlight = false;
        }
    }

    /**
     * 读一个 JSON 请求体（有大小上限，解析失败返回 null）。
     *
     * @param request 请求
     * @param limit 上限字节数（apply 只需要几十字节的 JSON）
     * @returns 解析后的对象；非法 / 超限返回 null
     */
    private readJsonBody(request: IncomingMessage, limit = 64 * 1024): Promise<Record<string, unknown> | null> {
        return new Promise((resolve) => {
            const chunks: Buffer[] = [];
            let size = 0;
            let settled = false;
            const finish = (value: Record<string, unknown> | null): void => {
                if (settled) {
                    return;
                }
                settled = true;
                resolve(value);
            };

            request.on("data", (chunk: Buffer) => {
                if (settled) {
                    return;
                }
                size += chunk.length;
                if (size > limit) {
                    // 超限直接断开：不把用户的 200MB 塞进内存。
                    finish(null);
                    request.destroy();
                    return;
                }
                chunks.push(chunk);
            });
            request.on("end", () => {
                if (settled) {
                    return;
                }
                try {
                    const text = Buffer.concat(chunks).toString("utf8");
                    const parsed: unknown = text.length > 0 ? JSON.parse(text) : null;
                    finish(parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null);
                } catch {
                    finish(null);
                }
            });
            request.on("error", () => finish(null));
        });
    }

    /**
     * Subsonic 接口。
     *
     * Folia 的资料库（侧栏「Navi」）走 navidromeService，等价于 Subsonic：
     * 只要按它的响应形状回数据，书库墙、专辑页、搜索就都是它自己的 UI。
     * 数据由渲染进程通过 {@link setLibrary} 推来 —— 主进程不碰曲库。
     *
     * `getCoverArt` / `stream` 是二进制：这里代取远程封面 / 302 到音频直链，
     * 其余方法走 {@link buildSubsonicBody} 的纯翻译。
     *
     * @param pathname 请求路径（`/rest/<method>`）
     * @param request 请求（要读查询串）
     * @param response 响应
     */
    private handleSubsonicRequest(
        pathname: string,
        request: IncomingMessage,
        response: ServerResponse,
    ): void {
        const method = pathname.slice("/rest/".length).replace(/\.view$/, "");
        const params: SubsonicParams = {};
        try {
            const search = new URL(request.url || "/", "http://127.0.0.1").searchParams;
            search.forEach((value, key) => {
                params[key] = value;
            });
        } catch {
            // 查询串畸形：按空参数处理，各方法都有默认值
        }

        if (method === "getCoverArt") {
            this.proxyCoverArt(params.id || "", response);
            return;
        }
        if (method === "stream") {
            const url = resolveStreamUrl(this.library, params.id || "");
            if (url) {
                response.writeHead(302, { Location: url });
                response.end();
                return;
            }
            response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
            response.end("no direct stream");
            return;
        }

        const body = buildSubsonicBody(this.library, method, params);
        response.writeHead(200, {
            "Content-Type": "application/json; charset=utf-8",
            /**
             * Subsonic 数据是**动态的**（曲库 / 歌单随时会变，快照也是后到的）。
             *
             * 不加这条时 Chromium 会按启发式规则缓存这份 JSON：Folia 第一次拿到的
             * 「只有 6 张本地歌单」会被缓存住，之后重建 webview 仍然读缓存，新加的
             * 虚拟歌单（每日推荐 / 刷歌）永远不出现（2026-11-16 实测）。
             */
            "Cache-Control": "no-store",
        });
        response.end(
            JSON.stringify({
                "subsonic-response": {
                    status: "ok",
                    version: "1.16.1",
                    type: this.library.name || "MeloDock",
                    serverVersion: "1.0.0",
                    openSubsonic: false,
                    ...body,
                },
            }),
        );
    }

    /**
     * 封面代理。
     *
     * 封面在网易云 / QQ 的 CDN 上（`http://` 居多），Folia 页面直连会被混合内容拦掉，
     * 所以由主进程代取再原样回给页面。
     *
     * @param id 封面 id（就是专辑 id）
     * @param response 响应
     */
    private proxyCoverArt(id: string, response: ServerResponse): void {
        const url = resolveCoverUrl(this.library, id);
        if (!url) {
            response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
            response.end("no cover");
            return;
        }

        fetch(url)
            .then(async (result) => {
                if (!result.ok) {
                    response.writeHead(404);
                    response.end("cover fetch failed");
                    return;
                }
                const buffer = Buffer.from(await result.arrayBuffer());
                response.writeHead(200, {
                    "Content-Type": result.headers.get("content-type") || "image/jpeg",
                    "Cache-Control": "public, max-age=86400",
                });
                response.end(buffer);
            })
            .catch((error: unknown) => {
                logger.logError("[folia] 封面代理失败", error as Error);
                response.writeHead(502);
                response.end("cover fetch failed");
            });
    }

    /**
     * 音频代理。
     *
     * Folia 的 webview 直接播平台 CDN 会被 Referer / CORS / 混合内容拦掉（表现为
     * 「点了歌没声音」）。这里向渲染层要平台真实地址，由主进程代取字节流再原样回给
     * 页面，Folia 播的是同源 `/melo/audio/<id>`。
     *
     * 透传 `Range` 是必要的：音频元素按需分段请求，不支持 Range 时拖进度条会把整首
     * 重新拉一遍。
     *
     * @param pathname 请求路径（`/melo/audio/<urlencoded id>`）
     * @param request 请求（要读 Range）
     * @param response 响应
     */
    private async handleAudioProxy(
        pathname: string,
        request: IncomingMessage,
        response: ServerResponse,
    ): Promise<void> {
        try {
            let id = pathname.slice("/melo/audio/".length);
            try {
                id = decodeURIComponent(id);
            } catch {
                // 路径已在 handleHttpRequest 里解码过一次，这里失败就直接用原值。
            }
            const real = await this.providerSource.request("streamUrl", { id });
            const url = typeof real === "string" ? real : (real as { url?: string } | null)?.url;
            if (!url) {
                response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
                response.end("no audio source");
                return;
            }
            // 只代理 http(s)：`melodock-cache://` / `blob:` 之类 Node fetch 解析不了，
            // 直接当作「没有音源」比抛 502 更容易定位。
            if (!/^https?:\/\//i.test(url)) {
                logger.logInfo("[folia] 音频代理跳过非 http 地址", { id, url });
                response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
                response.end("no audio source");
                return;
            }

            const range = request.headers.range;
            // HEAD 只问长度：走 GET 会把整首拉一遍，白白吃掉带宽
            const isHead = (request.method ?? "GET").toUpperCase() === "HEAD";
            const upstream = await fetch(url, {
                method: isHead ? "HEAD" : "GET",
                headers: range ? { Range: range } : {},
            });

            const headers: Record<string, string> = {
                "Content-Type": audioContentTypeOf(upstream.headers.get("content-type"), url),
                "Accept-Ranges": "bytes",
                // 平台地址是短期签名链接，缓存住会播到过期地址。
                "Cache-Control": "no-store",
            };
            const contentLength = upstream.headers.get("content-length");
            const contentRange = upstream.headers.get("content-range");
            if (contentLength) {
                headers["Content-Length"] = contentLength;
            }
            if (contentRange) {
                headers["Content-Range"] = contentRange;
            }
            response.writeHead(upstream.status, headers);

            if (isHead || !upstream.body) {
                response.end();
                return;
            }
            /**
             * 客户端中途断开是**常态**：拖进度条、切歌、离开播放页都会 abort 当前请求。
             * 不挂 listener 的话，`pipe` 继续往已销毁的 response 写数据会抛 EPIPE，
             * Node 把它当未捕获异常 —— 主进程直接退出。所以两侧都要收拾干净。
             */
            const body = Readable.fromWeb(upstream.body as any);
            response.once("close", () => body.destroy());
            body.once("error", (error: Error) => {
                logger.logError("[folia] 音频代理流中断", error, { id });
                response.destroy();
            });
            body.pipe(response);
        } catch (error) {
            logger.logError("[folia] 音频代理失败", error as Error);
            // 已经 writeHead 过（例如 pipe 中途失败）时再写头会抛 ERR_HTTP_HEADERS_SENT，
            // 那会把原本的失败原因盖掉。
            if (!response.headersSent) {
                response.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
            }
            response.end("audio proxy failed");
        }
    }

    /**
     * QQ 音乐 API 登录透传（`/melo/qq/login/*` → 子进程同路径）。
     *
     * 只转发、不改写：上游回什么状态码、什么 JSON，就原样回给页面（Folia / 宿主登录窗
     * 都按 QQ 官方形状解析 `code` / `data.unikey` / `data.qrimg`）。
     *
     * 上游端口是每次启动由系统分配的随机端口，页面拿不到，所以必须由这里解析
     * `qqApiManager` 的 base URL；子进程没起时**按需拉起**（登录是最典型的首个用户动作）。
     *
     * 注意 `Cache-Control: no-store`：二维码 key 每次调用都不同，缓存住会导致
     * 「扫了没反应」（页面拿到的是上一轮的过期 key）。
     *
     * @param pathname `/melo/qq/login/qr/key` 之类
     * @param request 请求（要读查询串）
     * @param response 响应
     */
    private async handleQqLoginProxy(
        pathname: string,
        request: IncomingMessage,
        response: ServerResponse,
    ): Promise<void> {
        if ((request.method ?? "GET").toUpperCase() !== "GET") {
            response.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
            response.end("method not allowed");
            return;
        }

        const info = await qqApiManager.startIfNeeded();
        if (!info) {
            logger.logInfo("[folia] QQ API 子进程不可用，登录透传中止", { pathname });
            response.writeHead(502, {
                "Content-Type": "application/json; charset=utf-8",
                "Cache-Control": "no-store",
            });
            response.end(
                JSON.stringify({ code: 502, message: "QQ API subprocess unavailable", data: null }),
            );
            return;
        }

        // `/melo/qq/login/qr/key` → 上游 `/login/qr/key`；查询串原样带走（`?key=...`）
        const upstreamPath = pathname.replace(/^\/melo\/qq/, "");
        let search = "";
        try {
            search = new URL(request.url || "/", "http://127.0.0.1").search;
        } catch {
            // 畸形 URL：按无查询串处理，上游会回它自己的参数错误
        }

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), QQ_LOGIN_TIMEOUT_MS);
        try {
            const upstream = await fetch(`${info.baseUrl}${upstreamPath}${search}`, {
                signal: controller.signal,
            });
            const body = await upstream.text();
            response.writeHead(upstream.status, {
                "Content-Type": upstream.headers.get("content-type") || "application/json; charset=utf-8",
                "Cache-Control": "no-store",
            });
            response.end(body);
        } catch (error) {
            logger.logError("[folia] QQ 登录透传失败", error as Error, { pathname });
            if (!response.headersSent) {
                response.writeHead(502, {
                    "Content-Type": "application/json; charset=utf-8",
                    "Cache-Control": "no-store",
                });
            }
            response.end(
                JSON.stringify({ code: 502, message: "QQ API request failed", data: null }),
            );
        } finally {
            clearTimeout(timer);
        }
    }

    /**
     * 宿主桥：Folia 页面 → MeloDock 播放器。
     *
     * 资料库是 `<webview>` 里的客人，碰不到宿主的播放器；它把动作打到这个同源接口，
     * 主进程再转给宿主窗口。这样「在 Folia 书库里点一首」= 「MeloDock 播这首」，
     * 舞台（另一个 webview）自然跟着变。
     *
     * @param pathname `/melo/play` 或 `/melo/command`
     * @param request 请求
     * @param response 响应
     */
    private handleHostBridge(
        pathname: string,
        request: IncomingMessage,
        response: ServerResponse,
    ): void {
        if (request.method !== "POST") {
            response.writeHead(405);
            response.end("method not allowed");
            return;
        }

        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
            let payload: Record<string, unknown> = {};
            try {
                payload = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
            } catch {
                payload = {};
            }

            /**
             * 真机可观测性：F 内部关键决策链经 `POST /melo/diag` 回传，由主进程写进 main.log。
             *
             * 与取数完全解耦：请求体的解析照抄上面 `/melo/provider/*` 的写法，日志失败
             * 一律吞掉，响应照常给 200，绝不改任何取数分支，也不动静态文件的 no-store。
             */
            if (pathname === "/melo/diag") {
                const tag = typeof payload.tag === "string" && payload.tag.length > 0 ? payload.tag : "unknown";
                try {
                    logger.logInfo(`[folia][diag] ${tag}`, payload.payload ?? {});
                } catch {
                    // 诊断日志失败绝不影响正常取数（连响应都照常给）。
                }
                response.writeHead(200, {
                    "Content-Type": "application/json; charset=utf-8",
                    "Cache-Control": "no-store",
                });
                response.end('{"ok":true}');
                return;
            }

            if (pathname.startsWith("/melo/provider/")) {
                // 资料库在线 provider：每个 action 一份 JSON（骨架阶段是空结构）。
                const action = pathname.slice("/melo/provider/".length);
                void this.handleProviderRequest(action, payload, response);
                return;
            }

            if (pathname === "/melo/play") {
                const ids = Array.isArray(payload.ids) ? payload.ids.map(String) : [];
                const index = Number(payload.index);
                /**
                 * 打一行日志：资料库点播「点了没反应」时，这是第一个要确认的地方 ——
                 * 有没有收到请求、id 是什么形态（`tx::<songmid>` / `sheet:<id>/song/...`）。
                 */
                logger.logInfo(`[folia] 资料库点播：${ids.length} 首，播第 ${index}`, {
                    sample: ids.slice(0, 3),
                });
                this.sendHostCommand({
                    type: "play",
                    ids,
                    index: Number.isFinite(index) ? Math.max(0, Math.trunc(index)) : 0,
                });
            } else if (pathname === "/melo/command") {
                const name = String(payload.name || "");
                if (name === "toggle" || name === "next" || name === "prev") {
                    this.sendHostCommand({ type: name });
                } else if (name === "seek") {
                    // 进度条的拖动：Folia 只报「用户想跳到第几秒」，真正的 seek 由宿主执行，
                    // 执行完的进度再经 now-playing 的 `PlayerState` 推回去（两边不会各走各的时钟）。
                    const seconds = Number(payload.value);
                    if (Number.isFinite(seconds) && seconds >= 0) {
                        this.sendHostCommand({ type: "seek", value: seconds });
                    }
                } else if (name === "volume") {
                    /**
                     * A2：F 播放页的音量滑块。值域 0..1 与合法性由 `resolveVolumeCommand`
                     * 统一裁决（纯模块，单测不加载 electron）；非法值直接忽略，不写播放器。
                     * 宿主应用后 `audio.onvolumechange` 会把真实音量写回 snapshot，
                     * `update()` 再广播 `Volume` 给 F，闭环完成。
                     */
                    const volumeCommand = resolveVolumeCommand({ name, value: payload.value });
                    if (volumeCommand) {
                        this.sendHostCommand(volumeCommand);
                    }
                } else if (name === "favorite") {
                    /**
                     * ♥️ 喜欢：写给宿主的「我喜欢」，而且**要等结果**。
                     *
                     * 与 `toggle` / `next` 那种单向命令不同：Folia 的按钮要按结果画
                     * 实心 / 空心，`void` 出去的 IPC 给不了状态，所以这里一直挂着响应，
                     * 等渲染层把写库结果交回来再 `end`（见 handleFavoriteCommand）。
                     */
                    void this.handleFavoriteCommand(response);
                    return;
                } else if (name === "favorite-state") {
                    // 换歌后问一次「这首在宿主里收藏了没有」，同理需要回答。
                    void this.handleFavoriteStateCommand(response);
                    return;
                } else if (name === "add-to-sheet") {
                    // 添加到歌单：Folia 在宿主模式下没有可写的歌单，弹窗由宿主自己打开
                    this.sendHostCommand({ type: name });
                } else if (name === "melo-back" || name === "back-to-md") {
                    /**
                     * 右键 / 左上返回（见 Folia `index.html`）：让宿主对源 webview 执行同一个
                     * 「F 内部返回」。
                     *
                     * `back-to-md` 是旧产物的名字（当时的设计是右键退出 F）。这里把它也接到
                     * melo-back 上：产物更新前后右键都不会再把用户甩回 MeloDock。
                     */
                    this.sendHostCommand({ type: "melo-back" });
                }
            } else if (pathname === "/melo/panel-closed") {
                // 大棚自己关掉了（‹ 返回 / × / Esc）：让宿主把整块 webview 卸掉，
                // 否则 Folia 的歌单首页会留在舞台上，既不是画面也退不出去。
                this.sendHostCommand({ type: "close-panel" });
            }

            response.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
            response.end('{"ok":true}');
        });
    }

    /**
     * ♥️ 喜欢：让渲染层把**当前播放的歌**写进宿主「我喜欢」，再把这个动作的结果回给 Folia。
     *
     * 走 `providerBridge`（与资料库取数同一条请求/回答通道，见 provider-bridge.ts）：
     * 收藏表在渲染层的 IndexedDB 里，主进程读不到，也无法在写完之后拿到新状态。
     *
     * @param response 这次 HTTP 请求的响应（由本方法收尾）
     */
    private async handleFavoriteCommand(response: ServerResponse): Promise<void> {
        const answer = await this.providerBridge.request("toggleFavorite", {});
        this.respondJson(response, toFavoriteAnswer(answer));
    }

    /**
     * 当前播放这首歌在宿主「我喜欢」里的状态（换歌后 Folia 用它决定红心实心 / 空心）。
     *
     * @param response 这次 HTTP 请求的响应（由本方法收尾）
     */
    private async handleFavoriteStateCommand(response: ServerResponse): Promise<void> {
        const answer = await this.providerBridge.request("favoriteState", {});
        this.respondJson(response, toFavoriteAnswer(answer));
    }

    /**
     * 收尾一次宿主桥请求。
     *
     * @param response 响应
     * @param body 要写出去的 JSON
     */
    private respondJson(response: ServerResponse, body: unknown): void {
        response.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        response.end(JSON.stringify(body ?? null));
    }

    /**
     * 资料库在线 provider 的一次请求。
     *
     * B1 的 `accounts`（已登录平台清单 + 头像）也走这条通用 `/melo/provider/*` 转发：
     * 主进程只把 action / params 交给 `resolveProviderPayload`，由渲染层的
     * `PlatformAuth` 回答，不需要为它单开分支或新开 IPC 通道（保持轻量）。
     *
     * @param action 接口名（`playlists` / `daily` / `explore` / `accounts` …）
     * @param params 请求参数
     * @param response 响应
     */
    private async handleProviderRequest(
        action: string,
        params: Record<string, unknown>,
        response: ServerResponse,
    ): Promise<void> {
        try {
            const body = await resolveProviderPayload(this.providerSource, action, params);
            /**
             * 显式错误应答（目前只有本地曲库会走）：回 **503** 而不是 200 + 空页。
             *
             * 为什么状态码必须区分：Folia 用 `response.ok` 判成败，200 的空页在它眼里
             * 就是「宿主确实没有歌」，界面会显示「无本地歌曲」；503 会抛
             * `MelodockRequestError`，界面显示「读取失败，可重试」。用户报的「始终空态」
             * 里混着这两种情况，不分开就永远判断不了到底有没有歌。
             */
            if (isProviderErrorPayload(body)) {
                response.writeHead(503, {
                    "Content-Type": "application/json; charset=utf-8",
                    "Cache-Control": "no-store",
                });
                response.end(JSON.stringify(body));
                return;
            }
            response.writeHead(200, {
                "Content-Type": "application/json; charset=utf-8",
                "Cache-Control": "no-store",
            });
            response.end(JSON.stringify(body ?? null));
        } catch (error) {
            logger.logError(`[folia] provider 请求失败：${action}`, error as Error);
            // 出错也给这个 action 的**正确空形状**：Folia 会当成「还没有内容」，
            // 而不是让整页报错（它不区分「空」与「格式不对」）。
            // 例外同样是本地曲库：把失败伪装成空库会让界面说「无本地歌曲」，所以回错误应答。
            const failed = action === LOCAL_PROVIDER_ACTION
                ? providerErrorPayload(PROVIDER_ERROR_RESOLVE_FAILED)
                : emptyProviderPayload(action, params);
            response.writeHead(action === LOCAL_PROVIDER_ACTION ? 503 : 500, {
                "Content-Type": "application/json; charset=utf-8",
                "Cache-Control": "no-store",
            });
            response.end(JSON.stringify(failed));
        }
    }

    /**
     * 注入资料库在线 provider 的数据来源。
     *
     * @param source 数据来源；null 恢复空实现
     */
    setProviderSource(source: IFoliaProviderSource | null): void {
        this.providerSource = source ?? EMPTY_PROVIDER_SOURCE;
    }

    /**
     * 渲染层对某次 provider 请求的回答。
     *
     * @param payload `{ id, data }`
     */
    handleProviderResponse(payload: unknown): void {
        this.providerBridge.handleResponse(payload);
    }

    /**
     * 按 Folia 的 raw 歌曲 id 补详情（给宿主播放队列用）。
     *
     * ## 三条来源，按平台分流
     *
     * 1. **宿主队列快照**（0 请求）：`update(snapshot)` 已经把每首队列歌的
     *    `name / artist / album / cover / duration` 记在 `this.snapshot.queue` 里，
     *    而这条 IPC 要补的正是「队列里的 raw id」—— 命中就直接给，不打平台。
     *    混平台的 FM / 日推歌在 Folia 重载后走的就是这条路（渲染层的 raw 池是空的）。
     * 2. **`tx::<songmid>`**：QQ 数据面（`provider-qq.ts` 的歌曲池 + `song/batch`）。
     * 3. **`wy::<id>`**：复用平台适配器的单曲解析（`parseSheet` 的单曲分支，内部就是
     *    `song/detail` 批量接口）。**不新写请求**：适配器已经实现并缓存。
     *
     * ## 为什么 kg 没有第四条
     *
     * kg 适配器**没有**「按 hash 取单曲」的能力：`parseSheet` 对单曲链接明确回
     * `WJ-2004`（「酷狗单曲链接暂不支持导入」），搜索接口按 hash 查也是 0 条
     * （2026-11-19 实测）。所以 kg 只走第 1 条 —— 宿主队列快照里带着完整条目，
     * 重载后的点播照样能还原；命中不了才给 `null`（调用方跳过这首歌，与改造前一致）。
     *
     * ## 渲染层回问会造成自环
     *
     * 渲染层是这条 IPC 的**调用方**，再转回去问它（`providerSource`）会自己等自己；
     * `sheet:` 那类本地歌单 id 本来就不需要问主进程（渲染层池里就有完整条目）。
     *
     * ## 失败一律降级
     *
     * 任何一首失败都不能连累整批：队列里少一首歌，比「点了 20 首一首都不播」好得多。
     *
     * @param ids Folia 侧的 raw 歌曲 id 列表
     * @returns 成功取到的 Folia raw 歌曲（顺序与入参不一定一致）
     */
    async resolveSongDetails(ids: unknown): Promise<unknown[]> {
        const all = Array.isArray(ids) ? ids.map((id) => String(id ?? "")).filter((id) => id.length > 0) : [];
        /**
         * 上限只防「一次点播几千首」把 IPC 撑爆。
         *
         * 定 500 而不是 200：资料库歌单一页最多 150 首，翻两页也还在范围内；被截断时
         * 渲染层那边的槽位会是 `null`（会被跳过的歌），所以必须打日志，不能静默。
         */
        const limit = 500;
        const wanted = all.slice(0, limit);
        if (all.length > limit) {
            logger.logInfo(`[folia] 点播队列超过 ${limit} 首，只补前 ${limit} 首的详情`, {
                total: all.length,
            });
        }
        const primary = getProviderPrimary();
        if (!wanted.length) {
            return [];
        }

        const answers = await Promise.all(
            wanted.map(async (id) => {
                try {
                    return await this.resolveOneSong(id, primary);
                } catch (error) {
                    logger.logError(`[folia] 补歌曲详情失败：${id}`, error as Error);
                    return null;
                }
            }),
        );
        const resolved = answers.filter((item) => item !== null && item !== undefined);
        logger.logInfo(`[folia] 补歌曲详情：${resolved.length}/${wanted.length}`, {
            sample: wanted.slice(0, 3),
            platforms: [...new Set(wanted.map((id) => parseRawSongId(id)?.platform ?? "?"))],
        });
        return resolved;
    }

    /**
     * 补一首歌的详情：队列快照 → 平台分流（见 {@link resolveSongDetails}）。
     *
     * @param id Folia 的 raw 歌曲 id（`<platform>::<id>`）
     * @param primary QQ 数据源（未注入时为 null）
     * @returns Folia raw；解析不出来时为 null
     */
    private async resolveOneSong(id: string, primary: IFoliaProviderSource | null): Promise<IFoliaSongRaw | null> {
        const parsed = parseRawSongId(id);
        if (!parsed) {
            return null;
        }
        const { platform, mediaId } = parsed;

        // 1) 宿主队列快照：混平台 FM 的歌都曾由宿主推过完整条目，重载后不必再打平台
        const queued = this.findQueuedSong(platform, mediaId);
        if (queued) {
            return queued;
        }

        // 2) 平台分流
        if (platform === "tx") {
            const answer = primary ? await primary.request("song", { id }) : null;
            return (answer as IFoliaSongRaw | null) ?? null;
        }
        if (platform === "wy") {
            return await resolveWySong(mediaId);
        }
        return null;
    }

    /**
     * 在宿主推来的队列快照里找这首歌。
     *
     * 快照里的 id 是 `platform:id`（`buildFoliaQueueMessage` 的拼接口径，单个冒号），
     * 而 IPC 传进来的是 `platform::id`，所以按「平台 + 媒体 id」比对，不直接比字符串。
     *
     * @param platform 平台
     * @param mediaId 平台侧歌曲 id
     * @returns Folia raw；队列里没有这首歌时为 null
     */
    private findQueuedSong(platform: string, mediaId: string): IFoliaSongRaw | null {
        const queue = this.snapshot?.queue;
        if (!Array.isArray(queue) || queue.length === 0) {
            return null;
        }
        const expected = `${platform}:${mediaId}`;
        const hit = queue.find((item) => String(item?.id ?? "").replace("::", ":") === expected);
        if (!hit) {
            return null;
        }
        const seconds = Number(hit.duration);
        const cover = String(hit.cover ?? "").trim();
        const album = String(hit.album ?? "").trim();
        return {
            id: `${platform}::${mediaId}`,
            name: String(hit.name ?? "").trim() || "未知歌曲",
            artists: splitArtistNames(hit.artist),
            ...(album ? { album } : {}),
            ...(cover ? { coverUrl: cover } : {}),
            ...(Number.isFinite(seconds) && seconds > 0 ? { durationMs: Math.round(seconds * 1000) } : {}),
        };
    }

    /**
     * 把指令发给宿主窗口。
     *
     * 广播给所有窗口：宿主播放器只挂在主窗口上，其它窗口收到后什么也不做，
     * 比在这里判断「哪个是主窗口」更省事，也不会在将来加窗口时漏掉。
     *
     * @param command 指令
     */
    private sendHostCommand(command: FoliaHostCommand): void {
        for (const window of BrowserWindow.getAllWindows()) {
            if (!window.isDestroyed()) {
                window.webContents.send(FOLIA_IPC_CHANNELS.hostCommand, command);
            }
        }
    }

    /**
     * 换一份曲库快照（渲染进程推来）。
     *
     * @param snapshot Subsonic 数据快照
     * @param options `refreshFolia: true` = 这一次是**迟到补推**，推完要通知已打开的资料库页刷新
     *   （见 {@link notifyFoliaLibraryRefresh}；普通推送不通知，否则会和 Folia 自己的刷新互相打）
     */
    setLibrary(snapshot: IMeloLibrarySnapshot | null, options: { refreshFolia?: boolean } = {}): void {
        this.library = snapshot && Array.isArray(snapshot.albums) ? snapshot : EMPTY_LIBRARY_SNAPSHOT;
        if (options.refreshFolia === true) {
            this.notifyFoliaLibraryRefresh();
        }
    }

    /**
     * 通知**已经打开的资料库页**重新拉一次曲库。
     *
     * ## 为什么必须有这一步
     *
     * 缺陷 A 的修法是「先推只有本地歌单的快照，虚拟歌单迟到再补推一份」。
     * 但 `setLibrary()` 只改主进程里的快照，页面**不知道**；Folia 的资料库只在
     * 「打开 / 点刷新」时请求 `/rest/*`。所以补推之后必须显式通知，否则用户眼前的
     * 书库墙还是空的（要手动刷新才出现）—— 等于症状没修完。
     *
     * ## 为什么按 webContents 找、而不是按窗口找
     *
     * 资料库是主窗口里的一个 `<webview>`（`?melo=library`），它的 `webContents`
     * 与主窗口不是同一个；对主窗口 `executeJavaScript` 打不到它。
     * `webContents.getAllWebContents()` 里包含 webview 的 guest contents，
     * 按 URL 过滤就能同时命中「F 模式里的 webview」与将来可能的独立窗口。
     *
     * ## 为什么不用 reload
     *
     * `reload()` 会丢滚动位置 / 当前页签，舞台上的歌词动画也会黑一下。
     * 这里用 Folia 自己暴露的 `window.__meloLibraryRefresh`（见 `library-refresh.ts`）。
     */
    private notifyFoliaLibraryRefresh(): void {
        /**
         * 收集目标时也要容错：`getAllWebContents()` 可能返回正在销毁的 webContents，
         * 对它调 `getURL()` 会抛 `Object has been destroyed`。
         */
        const targets: Electron.WebContents[] = [];
        for (const contents of webContents.getAllWebContents()) {
            try {
                if (!contents.isDestroyed() && isFoliaLibraryUrl(contents.getURL())) {
                    targets.push(contents);
                }
            } catch {
                /** 已销毁：跳过即可 */
            }
        }
        if (targets.length === 0) {
            /** 页面没打开（用户此刻不在资料库）：不需要通知，下次打开会重新拉 */
            logger.logInfo("[folia] 虚拟歌单迟到补推后未找到打开的资料库页（下次打开会重新取数）");
            return;
        }
        /**
         * 真正的执行交给 `refreshFoliaLibraryTargets`：它会在 `await` 之前把 URL 读成
         * 字符串，之后不再碰 webContents（否则用户中途关掉面板就会在异步回调里抛
         * `Object has been destroyed`，变成 unhandledRejection，还把日志一起丢掉）。
         */
        void refreshFoliaLibraryTargets(targets, logger).catch((error: unknown) => {
            /** 兜底：通知失败绝不能影响快照推送本身 */
            logger.logError("[folia] 通知资料库页刷新时出现意外错误", error as Error);
        });
    }

    /**
     * 新客户端接入：立刻补一份完整快照，否则 Folia 要等到下一次状态变化才出画面。
     *
     * @param socket 客户端连接
     */
    private handleConnection(socket: WebSocket): void {
        const snapshot = this.snapshot;
        if (!snapshot) {
            return;
        }
        this.send(socket, "Track", snapshot.track);
        this.send(socket, "Lyric", snapshot.lyric);
        // 新连上的 F 页面立刻拿到队列；否则要等下一次队列变化才看得到列表。
        this.send(socket, "queue", Array.isArray(snapshot.queue) ? snapshot.queue : []);
        this.send(socket, "PlayerPauseState", this.buildPauseState());
        // A2：新连上的 F 页面立刻拿到宿主的真实音量，否则要等下一次音量变化才同步显示值。
        if (typeof snapshot.volume === "number" && Number.isFinite(snapshot.volume)) {
            this.send(socket, "Volume", { volume: snapshot.volume });
        }
        this.send(socket, "PlayerProgress", {
            progress: Math.max(0, Math.round(snapshot.progressMs || 0)),
        });
    }

    /** 暂停状态消息 */
    private buildPauseState(): Record<string, unknown> {
        const snapshot = this.snapshot;
        const duration = snapshot?.track?.duration ?? 0;
        const progressSeconds = (snapshot?.progressMs ?? 0) / 1000;
        return {
            hasSong: Boolean(snapshot?.track),
            isPaused: Boolean(snapshot?.isPaused),
            seekbarCurrentPosition: progressSeconds,
            statePercent: duration > 0 ? Math.min(1, progressSeconds / duration) : 0,
        };
    }

    private broadcastPauseState(): void {
        this.broadcast("PlayerPauseState", this.buildPauseState());
    }

    /**
     * 广播一条事件。
     *
     * @param event 事件名
     * @param data 事件数据
     */
    private broadcast(event: string, data: unknown): void {
        if (!this.server) {
            return;
        }
        const message = JSON.stringify({ event, data });
        for (const client of this.server.clients) {
            if (client.readyState === WebSocket.OPEN) {
                client.send(message);
            }
        }
    }

    private send(socket: WebSocket, event: string, data: unknown): void {
        if (socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ event, data }));
        }
    }
}

/** 单例 */
const service = new FoliaNowPlayingService();

/** 穿透态下通知渲染层的载荷（与 `types/preload.d.ts` 的同名类型一致） */
export interface IFoliaClickThroughState {
    /** 穿透是否打开 */
    enabled: boolean;
    /** 光标此刻是否停在顶部热区（`true` = 窗口已收回，顶栏可点） */
    hotspot: boolean;
}

/**
 * 当前正在进行的穿透会话（`null` = 没有穿透）。
 *
 * 同一时间只允许一份：重复开启时先收掉旧轮询，否则会叠加多个 interval。
 */
let clickThroughSession:
    | { window: BrowserWindow; timer: ReturnType<typeof setInterval>; onLoadStart: () => void }
    | null = null;

/** 停掉穿透轮询（**不改窗口的穿透状态**，调用方自己负责复位） */
function stopClickThroughPolling(): void {
    if (!clickThroughSession) {
        return;
    }
    const { window, timer, onLoadStart } = clickThroughSession;
    clickThroughSession = null;
    clearInterval(timer);
    if (!window.isDestroyed()) {
        window.webContents.removeListener("did-start-loading", onLoadStart);
    }
}

/** 通知渲染层穿透状态（窗口已销毁时静默跳过） */
function notifyClickThroughState(win: BrowserWindow, state: IFoliaClickThroughState): void {
    if (win.isDestroyed()) {
        return;
    }
    win.webContents.send(FOLIA_IPC_CHANNELS.clickThroughState, state);
}

/**
 * 关闭穿透并复位窗口。
 *
 * 之所以单独抽出来：除了用户点「穿透」关掉之外，**宿主页面重新加载**（开发期热更新 /
 * 手动刷新）时 React 的 unmount 清理不一定跑得到 —— 穿透如果没被复位，窗口就彻底点不动了。
 * 所以「加载开始」也走同一条复位逻辑。
 *
 * @param win 目标窗口
 */
function resetClickThrough(win: BrowserWindow): void {
    const previousWindow = clickThroughSession?.window ?? null;
    stopClickThroughPolling();

    // 复位「上一次真正被设成穿透」的那个窗口，避免重复开启后漏复位
    if (previousWindow && previousWindow !== win && !previousWindow.isDestroyed()) {
        previousWindow.setIgnoreMouseEvents(false);
    }
    if (win.isDestroyed()) {
        return;
    }
    win.setIgnoreMouseEvents(false);
    notifyClickThroughState(win, { enabled: false, hotspot: false });
}

/**
 * 开关一个窗口的鼠标穿透（桌面壁纸模式）。
 *
 * ## 为什么判定在主进程
 *
 * 渲染层监听 `mousemove` 的那版有两个坑（见 `click-through.ts` 头注释）：
 * 开启按钮本身就在顶部热区里，点完的第一次移动会立刻把穿透关掉（表现为「点了没反应」）；
 * 而 `{ forward: true }` 的转发在个别环境下收不到，穿透一开就再也回不来。
 * 这里改成主进程每 80ms 采一次光标屏幕坐标，和窗口 bounds 做几何比较，与网页事件无关。
 *
 * ## 三段时间线
 *
 * 1. **开启瞬间**：立刻穿透（`ignoreMouse: true`）+ 通知渲染层收 chrome；
 * 2. 光标离开顶部热区 → 武装热区，继续保持穿透；
 * 3. 光标再进热区并**连续停留 200ms** → `ignoreMouse: false` + 通知渲染层放出顶栏，
 *    用户就能点「穿透 / 退出」把窗口收回来；离开热区又恢复穿透。
 *
 * @param win 目标窗口（主窗口）
 * @param enabled 是否开启穿透
 */
function setWindowClickThrough(win: BrowserWindow, enabled: boolean): void {
    if (!enabled) {
        resetClickThrough(win);
        return;
    }

    const previousWindow = clickThroughSession?.window ?? null;
    stopClickThroughPolling();
    if (previousWindow && previousWindow !== win && !previousWindow.isDestroyed()) {
        previousWindow.setIgnoreMouseEvents(false);
    }

    let state: IClickThroughProbeState = INITIAL_CLICK_THROUGH_PROBE_STATE;
    /** 上一次真正写进窗口的穿透值（只在变化时调用，避免 80ms 一次的无意义调用） */
    let appliedIgnoreMouse: boolean | null = null;
    /** 上一次通知渲染层的热区状态 */
    let appliedHotspot = false;

    const tick = (): void => {
        if (win.isDestroyed()) {
            stopClickThroughPolling();
            return;
        }
        const inHotspot = isPointInHotspot(screen.getCursorScreenPoint(), win.getBounds());
        const outcome = nextClickThroughProbe(state, inHotspot, Date.now());
        state = outcome.state;

        if (appliedIgnoreMouse !== outcome.ignoreMouse) {
            appliedIgnoreMouse = outcome.ignoreMouse;
            win.setIgnoreMouseEvents(outcome.ignoreMouse, { forward: true });
        }
        if (appliedHotspot !== state.released) {
            appliedHotspot = state.released;
            notifyClickThroughState(win, { enabled: true, hotspot: state.released });
        }
    };

    /**
     * 宿主页面重新加载时兜底复位。
     *
     * 开发期热更新 / 手动刷新会让 React 来不及跑 unmount 清理，穿透若留在窗口上，
     * 用户就彻底点不动了（只能重启）。会话结束时 {@link stopClickThroughPolling} 会摘掉这个监听。
     */
    const onLoadStart = (): void => resetClickThrough(win);
    win.webContents.on("did-start-loading", onLoadStart);

    // 先立刻跑一次：点完按钮马上变壁纸，不等第一个 80ms
    tick();
    if (win.isDestroyed()) {
        return;
    }
    const timer = setInterval(tick, CLICK_THROUGH_POLL_INTERVAL_MS);
    clickThroughSession = { window: win, timer, onLoadStart };
}

/**
 * 注册 Folia 相关 IPC（app ready 之后调用）。
 *
 * 服务是**懒启动**的：只有打开 Folia 页面时才监听端口，
 * 不打开就完全不占资源。
 */
export function setupFoliaIpc(): void {
    /**
     * P0-3：资料库数据源改成「QQ 账号优先 + 渲染层本地回落」。
     *
     * 注入放在装配阶段而不是 `provider-api.ts` 里自动创建 —— 否则任何一次
     * `resolveProviderPayload()`（包括单测）都会去拉 qq-api 子进程。
     */
    setProviderPrimary(createQqProviderSource());
    ipcMain.handle(FOLIA_IPC_CHANNELS.start, () => service.start());
    ipcMain.handle(FOLIA_IPC_CHANNELS.status, () => service.getStatus());
    ipcMain.on(FOLIA_IPC_CHANNELS.update, (_event, snapshot: IFoliaSnapshot) => {
        service.update(snapshot);
    });
    ipcMain.on(
        FOLIA_IPC_CHANNELS.library,
        (_event, snapshot: IMeloLibrarySnapshot | null, options?: { refreshFolia?: boolean }) => {
            service.setLibrary(snapshot, { refreshFolia: options?.refreshFolia === true });
        },
    );
    /**
     * 渲染层对 `/melo/provider/*` 的回答。
     *
     * 请求方向是「主进程 → 主窗口」，回答方向反过来，所以是 `ipcMain.on`
     * 而不是 `handle`（没有调用方在 await 这条通道）。
     */
    ipcMain.on(FOLIA_IPC_CHANNELS.providerResponse, (_event, payload: unknown) => {
        service.handleProviderResponse(payload);
    });
    /**
     * 渲染层按 raw 歌曲 id 补详情（`tx::<songmid>` → 标题 / 歌手 / 专辑 / 封面）。
     *
     * 这条是 `handle`（有调用方在 await）：资料库点播回传的 id 只有字符串，
     * 渲染层必须在 `playMusicWithReplaceQueue` 之前把完整条目拿到手。
     */
    ipcMain.handle(FOLIA_IPC_CHANNELS.songDetails, (_event, ids: unknown) =>
        service.resolveSongDetails(ids),
    );
    /**
     * 手动刷新的 60 秒记账（MD 首页的刷新按钮）。
     *
     * 只是把 `provider-api.ts` 里那份**唯一的**计时器暴露给渲染层：这里既不取数
     * 也不同步打平台请求，渲染层拿到 `ok:true` 后自己去重取各页。
     */
    ipcMain.handle(FOLIA_IPC_CHANNELS.manualRefresh, () => requestManualPlatformRefresh());
    /**
     * 鼠标穿透。
     *
     * 判定逻辑在主进程（见 `setWindowClickThrough`）：`forward: true` 仍然带上 ——
     * 它让画面里的 hover 效果还能收到 mousemove；但「什么时候收回窗口」**不依赖**
     * 这条转发，而是主进程自己采光标坐标，避免转发失效时窗口彻底点不动。
     */
    ipcMain.on(FOLIA_IPC_CHANNELS.clickThrough, (event, enabled: boolean) => {
        const window = BrowserWindow.fromWebContents(event.sender);
        if (!window || window.isDestroyed()) {
            return;
        }
        setWindowClickThrough(window, Boolean(enabled));
    });
    app.on("before-quit", () => {
        // 退出时先停掉穿透轮询：否则 interval 会在窗口销毁后继续跑
        stopClickThroughPolling();
        service.stop();
    });
}

export default service;
