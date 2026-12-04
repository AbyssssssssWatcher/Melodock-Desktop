/**
 * @file main/folia/audio-proxy.ts
 * @description
 * 音频代理的**纯函数**部分（可离线单测）。
 *
 * 代理本身在 `now-playing.ts` 的 `handleAudioProxy` 里，需要真实 HTTP / 流，
 * 而「回给页面的 Content-Type 该是什么」是可以单独验证的判定，所以拆出来。
 */

/** 音频后缀 → Content-Type（代理兜底用；代理 URL 本身没有扩展名） */
export const AUDIO_MIME_TYPES: Record<string, string> = {
    ".mp3": "audio/mpeg",
    ".m4a": "audio/mp4",
    ".mp4": "audio/mp4",
    ".flac": "audio/flac",
    ".ogg": "audio/ogg",
    ".oga": "audio/ogg",
    ".opus": "audio/opus",
    ".wav": "audio/wav",
    ".aac": "audio/aac",
    ".ape": "audio/x-ape",
};

/**
 * 音频代理回给页面的 `Content-Type`。
 *
 * 代理地址是 `/melo/audio/<id>`，没有扩展名，Chromium 的 `<audio>` 完全靠这个头
 * 判断能否解码。但是平台 CDN 有时回 `application/octet-stream` 或 `text/plain`，
 * 此时 `<audio>` 会直接报 `MEDIA_ERR_SRC_NOT_SUPPORTED` —— 表现就是「Folia 里点了歌
 * 没声音，但代理本身是 200 / 有字节」。
 *
 * @param upstreamType 上游的 Content-Type（可能带 `; charset=...`）
 * @param url 上游真实地址（用来取后缀）
 * @returns 音视频类型原样透传，否则按后缀兜底，再不行给 `audio/mpeg`
 */
export const audioContentTypeOf = (upstreamType: string | null, url: string): string => {
    const raw = upstreamType ?? "";
    const type = raw.split(";")[0]?.trim().toLowerCase() ?? "";
    if (type.startsWith("audio/") || type.startsWith("video/")) {
        return raw;
    }
    try {
        // 只用 pathname：查询串里常有 `?key=...flac...` 之类的噪音，别被它带偏
        const ext = extnameOf(new URL(url).pathname);
        return AUDIO_MIME_TYPES[ext] ?? "audio/mpeg";
    } catch {
        // 地址畸形时别再抛错，否则会盖掉真正的失败原因
        return "audio/mpeg";
    }
};

/**
 * 取路径后缀（小写）。
 *
 * 刻意不用 `path.extname`：这里只需「最后一个点之后」，而且要让本文件保持
 * 零依赖，单测在纯 Node 环境下也能直接跑。
 *
 * @param pathname 路径
 * @returns 后缀（含点）；没有则空串
 */
function extnameOf(pathname: string): string {
    const slash = Math.max(pathname.lastIndexOf("/"), pathname.lastIndexOf("\\"));
    const dot = pathname.lastIndexOf(".");
    if (dot <= slash) {
        return "";
    }
    return pathname.slice(dot).toLowerCase();
}