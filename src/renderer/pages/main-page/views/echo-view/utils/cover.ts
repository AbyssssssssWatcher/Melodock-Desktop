/**
 * @file echo-view/utils/cover.ts
 * @description 把封面地址转成页面里能直接用的 URL。
 *
 * 本地歌曲的 `artwork` 是 `file:///D:/a/b.png`，页面直接加载会被 Chromium 的跨域策略
 * 拦掉（不报错、就是不出图）。走主进程注册的 `melodock-file://` 协议即可，口径与
 * `home-view` 里的同名函数一致（那边没有导出，这里按同一规则再写一份）。
 *
 * 在线封面（`http(s)://`）原样返回。
 */

/**
 * 转换封面地址。
 *
 * @param artwork 封面地址
 * @returns 可直接放进 `src` 的地址；空值 / 解析失败返回 `undefined`（调用方沿用渐变底）
 */
export function toCoverUrl(artwork?: string): string | undefined {
    if (typeof artwork !== "string" || artwork.length === 0) {
        return undefined;
    }

    // Windows 绝对路径（本地音乐扫描给的就是这种）→ 走自定义协议
    if (/^[a-zA-Z]:[\\/]/.test(artwork) || artwork.startsWith("\\\\")) {
        return `melodock-file://local/?p=${encodeURIComponent(artwork)}`;
    }

    // `file://`（标准）与 `file:/` / `file:`（早期写入的少一个斜杠）
    if (!artwork.startsWith("file:")) {
        return artwork;
    }
    try {
        // `file:///D:/a/b.png` 去掉 scheme 与开头的斜杠，得到绝对路径
        const absolutePath = decodeURIComponent(artwork.slice("file:".length).replace(/^\/+/, ""));
        if (absolutePath.length === 0) {
            return undefined;
        }
        return `melodock-file://local/?p=${encodeURIComponent(absolutePath)}`;
    } catch {
        // 非法百分号转义：宁可退回渐变底，也不要让一个坏地址把整张卡片变成白块
        return undefined;
    }
}
