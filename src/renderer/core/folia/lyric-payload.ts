/**
 * @file renderer/core/folia/lyric-payload.ts
 * @description 把 MeloDock 解析好的歌词转成 Folia Now Playing 需要的三种格式。
 *
 * - `lrc`：原文（普通 LRC）
 * - `translatedLyric`：翻译（普通 LRC）
 * - `karaokeLyric`：QRC 正文。Folia 的 `source !== "netease"` 分支会把它当 QRC 解析，
 *   所以我们把 QQ 的逐字时间轴（`charStarts`）重新拼回 `[行起始,行时长]字(起始,时长)`。
 *
 * 逐字只对「行内字数与 charStarts 长度完全一致」的行生成；对不齐就跳过该行
 * （宁可少一行逐字，也不能让整首歌词错位）。
 */

import type { IParsedLrcItem } from "@/renderer/utils/lyric-parser";

/** 末行没有下一行时的兜底行长（毫秒），与逐字渲染层一致 */
const LAST_LINE_FALLBACK_MS = 4000;

/**
 * 由逐字时间轴重建 QRC 正文。
 *
 * @param items 解析后的歌词行（按时间升序）
 * @returns QRC 文本；没有任何有效逐字行时返回 null
 */
export function buildQrcFromLyricItems(items: IParsedLrcItem[]): string | null {
    if (!Array.isArray(items) || items.length === 0) {
        return null;
    }

    const lines: string[] = [];
    items.forEach((item, index) => {
        const starts = item.charStarts;
        if (!starts?.length) {
            return;
        }
        const chars = Array.from(item.lrc ?? "");
        if (chars.length === 0 || chars.length !== starts.length) {
            return;
        }

        const timeMs = Math.round(item.time * 1000);
        const nextTimeMs =
            index + 1 < items.length
                ? Math.round(items[index + 1].time * 1000)
                : timeMs + LAST_LINE_FALLBACK_MS;
        const durationMs = Math.max(1, nextTimeMs - timeMs);

        let line = `[${timeMs},${durationMs}]`;
        for (let charIndex = 0; charIndex < chars.length; charIndex++) {
            const start = Math.max(0, starts[charIndex]);
            const nextStart =
                charIndex + 1 < starts.length ? starts[charIndex + 1] : durationMs;
            const charDuration = Math.max(1, nextStart - start);
            line += `${chars[charIndex]}(${timeMs + start},${charDuration})`;
        }
        lines.push(line);
    });

    return lines.length ? lines.join("\n") : null;
}

/** Folia 歌词消息（与 `main/folia/now-playing.ts` 的 `IFoliaLyricPayload` 对齐） */
export interface IFoliaLyricMessage {
    source: string;
    title: string;
    author: string;
    duration: number;
    hasLyric: boolean;
    hasTranslatedLyric: boolean;
    hasKaraokeLyric: boolean;
    lrc?: string;
    translatedLyric?: string;
    karaokeLyric?: string;
}

/**
 * 组装 Folia 的歌词消息。
 *
 * @param input 歌词行、是否有翻译、歌曲信息
 * @returns 歌词消息；没有任何歌词内容时返回 null
 */
export function buildFoliaLyricMessage(input: {
    items?: IParsedLrcItem[];
    hasTranslation?: boolean;
    title?: string;
    artist?: string;
    duration?: number;
    /** 歌词来源平台，决定 Folia 用 QRC 还是 YRC 解析 karaokeLyric */
    source?: string;
}): IFoliaLyricMessage | null {
    const items = input.items ?? [];
    const lrc = items
        .map((item) => `[${formatLrcTime(item.time)}]${item.lrc ?? ""}`)
        .join("\n");
    const translation = input.hasTranslation
        ? items
              .map((item) => `[${formatLrcTime(item.time)}]${item.translation ?? ""}`)
              .join("\n")
        : "";
    const karaoke = buildQrcFromLyricItems(items);

    if (!lrc && !translation) {
        return null;
    }

    const message: IFoliaLyricMessage = {
        // 非 netease 才会走 QRC 分支；QQ 逐字必须避开 netease 这个名字
        source: input.source === "wy" ? "netease" : "qq",
        title: input.title ?? "",
        author: input.artist ?? "",
        duration: Math.max(0, input.duration ?? 0),
        hasLyric: Boolean(lrc),
        hasTranslatedLyric: Boolean(translation),
        hasKaraokeLyric: Boolean(karaoke),
    };
    if (lrc) {
        message.lrc = lrc;
    }
    if (translation) {
        message.translatedLyric = translation;
    }
    if (karaoke) {
        message.karaokeLyric = karaoke;
    }
    return message;
}

/**
 * Folia 队列消息的单首歌（与 `main/folia/now-playing.ts` 的 `IFoliaQueuePayload` 对齐）。
 *
 * 用 `name/artist` 而不是 Track 的 `title/author`：F 侧的队列模型字段就叫这两个，
 * 转换只发生在这里一处。
 */
export interface IFoliaQueueMessage {
    id: string;
    name: string;
    artist: string;
    album: string;
    cover: string;
    /** 时长（秒） */
    duration: number;
}

/** 队列来源项：只取用到的字段，不依赖具体的 trackPlayer store 类型 */
export interface IFoliaQueueSourceItem {
    id?: string;
    platform?: string;
    title?: string;
    artist?: string;
    album?: string;
    artwork?: string;
    duration?: number;
}

/**
 * 把 MeloDock 的 trackPlayer 队列转成 F 能直接用的消息。
 *
 * 缺 id 的脏数据直接丢掉：F 靠 id 判断「当前播放」和去重，空 id 会让整行点不动。
 *
 * @param items trackPlayer 队列（`musicQueueStore` / `trackPlayer.musicQueue`）
 * @returns Folia `queue` 事件的 data
 */
export function buildFoliaQueueMessage(items?: IFoliaQueueSourceItem[] | null): IFoliaQueueMessage[] {
    if (!Array.isArray(items)) {
        return [];
    }
    const queue: IFoliaQueueMessage[] = [];
    items.forEach((item) => {
        const id = String(item?.id ?? "").trim();
        if (!id) {
            return;
        }
        queue.push({
            id: item?.platform ? `${item.platform}:${id}` : id,
            name: String(item?.title ?? ""),
            artist: String(item?.artist ?? ""),
            album: String(item?.album ?? ""),
            cover: String(item?.artwork ?? ""),
            duration: Math.max(0, Math.round(Number(item?.duration) || 0)),
        });
    });
    return queue;
}

/**
 * 秒转 `[mm:ss.xx]`。
 *
 * @param seconds 秒
 */
function formatLrcTime(seconds: number): string {
    const total = Math.max(0, seconds);
    const minute = Math.floor(total / 60);
    const second = total - minute * 60;
    return `${String(minute).padStart(2, "0")}:${second.toFixed(2).padStart(5, "0")}`;
}
