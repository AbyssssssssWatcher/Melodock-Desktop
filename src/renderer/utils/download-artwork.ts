/**
 * @file renderer/utils/download-artwork.ts
 * @description 「下载封面」逻辑：把歌曲封面图取回本地并由用户选择保存位置。
 *
 * ## 分层（为了能离线单测）
 *
 * - 纯函数（{@link sanitizeArtworkFileName} / {@link resolveArtworkExtension} /
 *   {@link buildArtworkSaveFileName}）：只做文件名与扩展名推导；
 * - {@link downloadArtworkWithDeps}：完整流程，**所有外部依赖（fetch / 保存对话框 /
 *   写文件 / 提示）都由入参注入**，单测用假依赖断言「fetch 被调用 / 写文件被调用」；
 * - {@link downloadSongArtwork}：给 UI 用的便捷入口，运行时惰性加载 Electron 桥与 toast，
 *   避免单测 / 非 Electron 环境下模块加载期就访问 `window`。
 *
 * ## 为什么要显示保存对话框
 *
 * 封面图是用户资产，直接写死到某个目录既不透明也可能被误删。沿用「导出运行日志」的做法：
 * 弹系统保存框，用户自己选路径；取消就什么都不做。
 *
 * ## 跨域
 *
 * 主窗口 `webPreferences.webSecurity: false`，`fetch` 跨域图片不会被 CORS 拦，
 * 不会出现 canvas 被污染的问题。取回的是原始字节，原样落盘，不重编码。
 */

import type { SvgAssetIconNames } from "@renderer/components/SvgAsset";

/** 保存对话框返回（只取用到的字段） */
export interface IArtworkSaveResult {
    canceled?: boolean;
    filePath?: string;
}

/** 可注入依赖：默认值在 {@link downloadSongArtwork} 里构造 */
export interface IDownloadArtworkDeps {
    /** 取图（默认 `fetch`） */
    fetch: (url: string) => Promise<{
        ok?: boolean;
        status?: number;
        headers?: { get?: (name: string) => string | null };
        arrayBuffer: () => Promise<ArrayBuffer>;
    }>;
    /** 弹保存对话框 */
    showSaveDialog: (options: {
        title?: string;
        defaultPath?: string;
        filters?: Array<{ name: string; extensions: string[] }>;
    }) => Promise<IArtworkSaveResult>;
    /** 写文件（二进制） */
    writeFile: (filePath: string, data: Uint8Array) => Promise<unknown>;
    /** 根据文件名推导默认保存路径（含目录） */
    resolveDefaultPath: (fileName: string) => Promise<string>;
    /** 成功提示 */
    notifySuccess: (message: string) => void;
    /** 失败提示 */
    notifyError: (message: string) => void;
}

/** 图片扩展名白名单（保存框过滤器用） */
export const ARTWORK_EXTENSIONS: readonly string[] = Object.freeze([
    "jpg",
    "jpeg",
    "png",
    "webp",
    "gif",
    "bmp",
]);

/** Windows / POSIX 文件名非法字符 */
const ILLEGAL_FILENAME_CHARS = /[\\/:*?"<>|\u0000-\u001f]/g;

/**
 * 把任意字符串清理成合法的文件名（去掉路径分隔符、非法字符、首尾空白）。
 *
 * @param raw 原始文本（一般是歌名）
 * @returns 安全文件名；清理后为空时退化为 `cover`
 */
export function sanitizeArtworkFileName(raw: string): string {
    const cleaned = String(raw ?? "")
        .replace(ILLEGAL_FILENAME_CHARS, "_")
        .replace(/\s+/g, " ")
        .replace(/^\.+/, "")
        .trim()
        // Windows 文件名长度上限 255；留出扩展名与后缀余量
        .slice(0, 120);
    return cleaned || "cover";
}

/**
 * 归一扩展名（小写、无点）。
 *
 * @param ext 原始扩展名（可带点）
 * @returns 白名单内的扩展名；不认识返回空串
 */
function normalizeExt(ext: string): string {
    const clean = String(ext ?? "").replace(/^\./, "").toLowerCase();
    return ARTWORK_EXTENSIONS.includes(clean) ? clean : "";
}

/**
 * 推导封面保存扩展名：优先 URL 后缀，其次 content-type，最后兜底 `jpg`。
 *
 * @param url 封面地址
 * @param contentType 响应头 content-type（可空）
 * @returns 扩展名（不带点）
 */
export function resolveArtworkExtension(
    url: string,
    contentType?: string | null,
): string {
    // 1. URL 后缀
    try {
        const pathname = String(url ?? "").split(/[?#]/)[0];
        const match = /\.([a-z0-9]+)$/i.exec(pathname);
        if (match) {
            const byUrl = normalizeExt(match[1]);
            if (byUrl) {
                return byUrl;
            }
        }
    } catch {
        // 非法 URL 忽略，继续看 content-type
    }
    // 2. content-type（image/jpeg → jpeg，image/png → png …）
    const type = String(contentType ?? "").toLowerCase();
    const slash = type.indexOf("/");
    if (slash >= 0) {
        const subtype = type.slice(slash + 1).split(";")[0].trim();
        const mapped = subtype === "svg+xml" ? "" : normalizeExt(subtype);
        if (mapped) {
            return mapped;
        }
    }
    // 3. 兜底：绝大多数封面是 jpeg
    return "jpg";
}

/**
 * 组装「歌名 + 扩展名」的保存文件名。
 *
 * @param title 歌曲名（或专辑名）
 * @param url 封面地址
 * @param contentType 响应 content-type（可空）
 * @returns 形如 `晴天.jpg`
 */
export function buildArtworkSaveFileName(
    title: string,
    url: string,
    contentType?: string | null,
): string {
    return `${sanitizeArtworkFileName(title)}.${resolveArtworkExtension(url, contentType)}`;
}

/**
 * 完整下载流程（依赖全部注入，可单测）。
 *
 * @param artworkUrl 封面地址（空 = 直接失败提示）
 * @param title 歌曲名（用于默认文件名）
 * @param deps 依赖
 * @returns 是否成功保存（用户取消 / 任何失败都返回 `false`）
 */
export async function downloadArtworkWithDeps(
    artworkUrl: string,
    title: string,
    deps: IDownloadArtworkDeps,
): Promise<boolean> {
    const url = String(artworkUrl ?? "").trim();
    if (!url) {
        deps.notifyError("这首歌没有封面可下载");
        return false;
    }
    try {
        const response = await deps.fetch(url);
        if (!response || response.ok === false) {
            throw new Error(`HTTP ${response?.status ?? "unknown"}`);
        }
        const contentType = response.headers?.get?.("content-type") ?? null;
        const buffer = new Uint8Array(await response.arrayBuffer());
        if (buffer.byteLength === 0) {
            throw new Error("封面内容为空");
        }

        const fileName = buildArtworkSaveFileName(title, url, contentType);
        const defaultPath = await deps.resolveDefaultPath(fileName);

        const result = await deps.showSaveDialog({
            title: "下载封面",
            defaultPath,
            filters: [{ name: "图片", extensions: [...ARTWORK_EXTENSIONS] }],
        });
        if (result?.canceled || !result?.filePath) {
            return false;
        }

        await deps.writeFile(result.filePath, buffer);
        deps.notifySuccess("封面已保存");
        return true;
    } catch (error) {
        deps.notifyError(
            `下载封面失败：${error instanceof Error ? error.message : String(error)}`,
        );
        return false;
    }
}

/**
 * 给 UI 用的便捷入口：惰性加载 Electron 桥与 toast，构造默认依赖后调用
 * {@link downloadArtworkWithDeps}。
 *
 * @param artworkUrl 封面地址
 * @param title 歌曲名
 * @returns 是否成功保存
 */
export async function downloadSongArtwork(
    artworkUrl: string,
    title: string,
): Promise<boolean> {
    const [{ dialogUtil, fsUtil, appUtil }, { toast }] = await Promise.all([
        import("@shared/utils/renderer"),
        import("react-toastify"),
    ]);

    return downloadArtworkWithDeps(artworkUrl, title, {
        fetch: (url) => fetch(url) as unknown as ReturnType<IDownloadArtworkDeps["fetch"]>,
        showSaveDialog: (options) => dialogUtil.showSaveDialog(options),
        writeFile: (filePath, data) => fsUtil.writeFile(filePath, data),
        resolveDefaultPath: async (fileName) => {
            try {
                const pictures = await appUtil.getPath("pictures");
                const path = (window as unknown as { path?: typeof import("node:path") })
                    .path;
                if (pictures && path) {
                    return path.join(pictures, fileName);
                }
            } catch {
                // 拿不到图片目录就退回裸文件名，保存框会落在默认目录
            }
            return fileName;
        },
        notifySuccess: (message) => toast.success(message),
        notifyError: (message) => toast.error(message),
    });
}

/** 供 UI 复用：封面下载菜单项的图标 */
export const ARTWORK_DOWNLOAD_ICON: SvgAssetIconNames = "array-download-tray";
