/**
 * @file renderer/core/cover-url.ts
 * @description 把「封面地址」转成页面里能直接用的 URL（纯函数，无 React / 无桥）。
 *
 * 本地歌曲的 `artwork` 可能是 `file:///D:/a/b.png`，也可能是 Windows 绝对路径
 * （`D:\a\b.png`）。页面直接加载 `file://` 资源会被 Chromium 的跨域策略拦掉
 * （不报错、就是不出图），所以统一走主进程注册的 `melodock-file://` 协议。
 *
 * 在线封面（`http(s)://`）原样返回；空值 / 解析失败返回 `undefined`
 * （调用方据此沿用主题渐变兜底，绝不让一个坏地址把卡片变成白块）。
 *
 * 说明：`home-view` 与 `echo-view` 原先各自维护了一份同口径实现，本文件是
 * 给首页「无限播放卡」封面复用的**唯一来源**，避免再出现第三份拷贝。
 */

/**
 * 转换封面地址。
 *
 * @param artwork 封面地址
 * @returns 可直接放进 `src` / `background-image` 的地址；空值 / 解析失败返回 `undefined`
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