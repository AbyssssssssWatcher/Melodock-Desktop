import { protocol } from "electron";
import fs from "fs/promises";
import path from "path";
import logger from "@shared/logger/main";

/**
 * 本地图片协议
 *
 * 为什么需要它：主窗口页面本身是 `http://localhost:xxxx`（开发）或
 * `file://`（打包后），Chromium 的跨域策略会把页面里的 `file:///…` 资源拦掉
 * ——图片直接不显示，且不报错。项目里媒体缓存也踩过同一个坑。
 *
 * 用法：`melodock-file://local/?p=<encodeURIComponent(绝对路径)>`
 */
export const LOCAL_ASSET_SCHEME = "melodock-file";

const MIME_BY_EXT: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".bmp": "image/bmp",
    ".avif": "image/avif",
};

/**
 * 特权登记统一放在 `main/index.ts` 的那一次 `registerSchemesAsPrivileged` 里
 * （多次调用会互相覆盖），这里只保留协议处理器。
 */
export function setupLocalAssetProtocol() {
    protocol.handle(LOCAL_ASSET_SCHEME, async (request) => {
        try {
            const url = new URL(request.url);
            const rawPath = url.searchParams.get("p");
            if (!rawPath) {
                return new Response("", { status: 400 });
            }

            const filePath = path.normalize(decodeURIComponent(rawPath));
            const data = await fs.readFile(filePath);
            const mime =
                MIME_BY_EXT[path.extname(filePath).toLowerCase()] ??
                "application/octet-stream";

            return new Response(data, {
                headers: {
                    "content-type": mime,
                    // 皮肤背景图不会频繁变，交给 Chromium 缓存
                    "cache-control": "public, max-age=86400",
                },
            });
        } catch (e) {
            logger.logError("[local-asset] 读取失败", e as Error, { url: request.url });
            return new Response("", { status: 404 });
        }
    });
}

/** 把本地绝对路径转成本协议 URL（供渲染进程拼 `url()`） */
export function toLocalAssetUrl(absolutePath: string): string {
    return `${LOCAL_ASSET_SCHEME}://local/?p=${encodeURIComponent(absolutePath)}`;
}
