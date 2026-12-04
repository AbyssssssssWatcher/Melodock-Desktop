/**
 * 无界音乐导出的歌单文件解析。
 *
 * 实测格式（v1.2.8 导出，「无界收藏.json」）：
 * ```json
 * {
 *   "type": "playListPart_v2",
 *   "data": {
 *     "id": "wanting_1793188737530",
 *     "name": "无界收藏",
 *     "list": [
 *       {
 *         "id": "tx_000MCGCE2vTNt8",
 *         "name": "当世界年纪小",
 *         "singer": "任素汐",
 *         "source": "tx",
 *         "interval": "04:56",
 *         "meta": { "songId": "...", "albumName": "...", "picUrl": "https://..." }
 *       }
 *     ]
 *   }
 * }
 * ```
 *
 * 也兼容「直接是数组」「单首歌对象」等结构，方便导入别人整理的歌单。
 */

/** 解析结果 */
export interface IParsedSheet {
    /** 歌单名（取不到时由调用方兜底） */
    name?: string;
    /** 歌曲列表 */
    songs: IMusic.IMusicItem[];
}

/** 无界导出的单首歌 */
interface IWujieSong {
    id?: string;
    name?: string;
    singer?: string;
    source?: string;
    interval?: string;
    meta?: {
        songId?: string | number;
        albumName?: string;
        picUrl?: string;
        albumId?: string | number;
        [key: string]: unknown;
    };
    [key: string]: unknown;
}

/**
 * `mm:ss` → 秒。
 *
 * @param interval 形如 "04:56"
 * @returns 秒数，解析失败返回 0
 */
function parseInterval(interval?: string): number {
    if (!interval) {
        return 0;
    }
    const match = String(interval).match(/^(\d+):(\d{1,2})$/);
    if (!match) {
        return 0;
    }
    return Number(match[1]) * 60 + Number(match[2]);
}

/**
 * 从 `tx_000MCGCE2vTNt8` 这类复合 id 里取出平台与真实歌曲 id。
 *
 * @param raw 原始 id
 * @param fallbackPlatform 顶层 source
 * @returns 平台与歌曲 id
 */
function splitSongId(raw: string | undefined, fallbackPlatform?: string): {
    platform: string;
    id: string;
} {
    const text = String(raw ?? "");
    const match = text.match(/^(wy|tx|kg|kw|mg|local)_(.+)$/);
    if (match) {
        return { platform: match[1], id: match[2] };
    }
    return { platform: fallbackPlatform ?? "unknown", id: text };
}

/**
 * 把一首无界歌曲映射成 `IMusic.IMusicItem`。
 *
 * @param raw 原始歌曲
 * @returns 统一结构，无法识别时返回 null
 */
function toMusicItem(raw: IWujieSong): IMusic.IMusicItem | null {
    if (!raw) {
        return null;
    }
    const { platform, id } = splitSongId(raw.id, raw.source);
    const meta = raw.meta ?? {};
    const songId = meta.songId != null ? String(meta.songId) : id;

    const title = String(raw.name ?? "").trim();
    if (!title || !songId) {
        return null;
    }

    const singer = String(raw.singer ?? "").trim();

    return {
        platform,
        id: songId,
        title,
        artist: singer,
        artists: singer ? singer.split(/[/、,，&]/).filter(Boolean) : [],
        duration: parseInterval(raw.interval),
        album: meta.albumName ? String(meta.albumName) : undefined,
        albumId: meta.albumId != null ? String(meta.albumId) : undefined,
        artwork: meta.picUrl ? String(meta.picUrl) : undefined,
    } as IMusic.IMusicItem;
}

/**
 * 解析无界导出的歌单 JSON。
 *
 * 支持三种根结构：
 * 1. `{ type: "playListPart_v2", data: { name, list } }` —— 官方导出
 * 2. `{ name, list }` —— 简化结构
 * 3. `[ {...}, {...} ]` —— 纯歌曲数组（无歌单名）
 *
 * @param text 文件内容
 * @returns 解析结果
 * @throws 内容不是合法 JSON 或找不到歌曲列表时抛错
 */
export function parseWujieSheetJson(text: string): IParsedSheet {
    let root: unknown;
    try {
        root = JSON.parse(text);
    } catch {
        throw new Error("文件不是合法的 JSON");
    }

    // 情况 3：纯数组
    if (Array.isArray(root)) {
        const songs = root.map((item) => toMusicItem(item as IWujieSong)).filter(Boolean);
        if (songs.length === 0) {
            throw new Error("文件里没有识别到歌曲");
        }
        return { songs: songs as IMusic.IMusicItem[] };
    }

    if (!root || typeof root !== "object") {
        throw new Error("文件结构无法识别");
    }

    const obj = root as Record<string, unknown>;

    // 情况 1：官方导出
    const data = obj.data as Record<string, unknown> | undefined;
    const container = data && typeof data === "object" ? data : obj;

    const rawList = container.list ?? container.songs ?? container.tracks;
    if (!Array.isArray(rawList)) {
        throw new Error("文件里找不到歌曲列表（缺少 list 字段）");
    }

    const songs = rawList.map((item) => toMusicItem(item as IWujieSong)).filter(Boolean);
    if (songs.length === 0) {
        throw new Error("文件里没有识别到歌曲");
    }

    const name = typeof container.name === "string" ? container.name.trim() : undefined;

    return { name, songs: songs as IMusic.IMusicItem[] };
}

/**
 * 解析 CSV / TXT 歌单。
 *
 * 每行一首歌，支持这几种分隔：
 * - `歌名 - 歌手`
 * - `歌名,歌手`
 * - `歌名\t歌手`
 * - 只有歌名
 *
 * 会跳过表头行（含「歌名」「歌曲」「name」等字样且不是有效歌曲行的）。
 *
 * @param text 文件内容
 * @returns 只含歌名与歌手的歌曲列表（平台未知，播放时靠跨平台匹配找源）
 */
export function parsePlainTextSheet(text: string): IParsedSheet {
    const lines = String(text ?? "")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);

    const songs: IMusic.IMusicItem[] = [];

    for (const line of lines) {
        // 跳过明显是表头的行
        if (/^(歌名|歌曲|名称|title|name)[,，\t]/.test(line) || /^(歌名|歌曲名)$/.test(line)) {
            continue;
        }

        let title = line;
        let artist = "";

        if (line.includes("\t")) {
            const [first, second] = line.split("\t");
            title = first?.trim() ?? "";
            artist = second?.trim() ?? "";
        } else if (line.includes(",") || line.includes("，")) {
            const parts = line.split(/[,，]/);
            title = parts[0]?.trim() ?? "";
            artist = parts[1]?.trim() ?? "";
        } else if (line.includes(" - ")) {
            const index = line.indexOf(" - ");
            title = line.slice(0, index).trim();
            artist = line.slice(index + 3).trim();
        }

        if (!title) {
            continue;
        }

        // 本地文本歌单没有平台 id，用「标题+歌手」拼一个稳定 id，
        // 播放时由跨平台匹配去找真正的源
        const syntheticId = `text:${title}${artist ? `|${artist}` : ""}`;

        songs.push({
            platform: "local",
            id: syntheticId,
            title,
            artist,
            artists: artist ? artist.split(/[/、,，&]/).filter(Boolean) : [],
            duration: 0,
        } as IMusic.IMusicItem);
    }

    if (songs.length === 0) {
        throw new Error("文件里没有识别到歌曲");
    }

    return { songs };
}

/**
 * 按文件扩展名选择解析方式。
 *
 * @param filename 文件名
 * @param text 文件内容
 * @returns 解析结果
 */
export function parseSheetFile(filename: string, text: string): IParsedSheet {
    const lower = filename.toLowerCase();
    if (lower.endsWith(".json")) {
        return parseWujieSheetJson(text);
    }
    if (lower.endsWith(".csv") || lower.endsWith(".txt")) {
        return parsePlainTextSheet(text);
    }
    throw new Error("只支持 .json / .csv / .txt 文件");
}
