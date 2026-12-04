/**
 * @file src/renderer/utils/avatar-image.ts
 * @description
 * 「选一张本地图片当 MeloDock 头像」的全部图像处理：读文件 → 转 dataURL →
 * 超限就压到 256×256。
 *
 * 为什么要有这一层：
 * 1. **不能存文件路径**。用户把原图挪走、删掉、改个名，头像就白了；配置文件里
 *    存 dataURL 才是自洽的（app-config 是整体 JSON 落盘的）。
 * 2. **但 dataURL 不能大**。一张手机拍的 4MB JPEG 转成 base64 约 5.3MB，直接写进
 *    app-config 会让「每次启动读配置」都被这坨字符串拖慢，主进程每次 `setConfig`
 *    也要重写整个 JSON。所以超过 {@link AVATAR_MAX_BYTES} 就重新编码。
 * 3. 读文件走 preload 的 `fsUtil.readFile`（本地 `fs/promises`，**不新增 IPC**），
 *    文件选择走已有的 `dialogUtil.showOpenDialog`（主进程 `dialog.showOpenDialog`）。
 *
 * 交互层（`SideBar`）只负责弹对话框，剩下的都收在这里，方便后面别的地方
 * （比如皮肤面板）复用。
 */

import { fsUtil } from "@shared/utils/renderer";
import { bytesToBase64, toUint8Array } from "@/renderer/utils/binary-text";

/**
 * 头像 dataURL 的体积上限（字节）。
 *
 * 200KB 是经验值：256×256 的 WebP 一般在 10~30KB，给「用户原图本来就不大、
 * 不需要重编码」留出空间，同时保证最坏情况（重编码也压不下来）时能兜住。
 */
export const AVATAR_MAX_BYTES = 200 * 1024;

/** 头像边长（像素）。128 在高分屏下会糊，256 在 40px 的展示位里绰绰有余 */
export const AVATAR_MAX_SIZE = 256;

/** 默认重编码质量（WebP / JPEG 都用这个） */
const AVATAR_QUALITY = 0.85;

/**
 * 扩展名 → MIME。
 *
 * 只列 `dialog` 过滤器里放出来的格式；不认识的按 png 处理不可靠，
 * 所以读文件前先判一次，避免把 pdf 当图片塞进 `<img>`。
 */
const MIME_BY_EXT: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".bmp": "image/bmp",
};

/** 文件选择对话框里允许的扩展名（不带点，Electron `filters` 要的格式） */
export const AVATAR_FILE_EXTENSIONS: readonly string[] = Object.freeze([
    "png",
    "jpg",
    "jpeg",
    "webp",
    "gif",
    "bmp",
] as string[]);

/**
 * 估算 dataURL 的实际字节数（base64 载荷长度 × 3/4）。
 *
 * 比 `dataUrl.length` 更接近落盘体积：base64 每 4 个字符表示 3 个字节。
 * 只需要判断「是否超过阈值」，不用精确到 ±1 字节。
 *
 * @param dataUrl dataURL 字符串
 * @returns 字节数（非法入参返回 0）
 */
export function estimateDataUrlBytes(dataUrl: string): number {
    if (!dataUrl) {
        return 0;
    }
    const commaIndex = dataUrl.indexOf(",");
    if (commaIndex < 0) {
        return 0;
    }
    const payload = dataUrl.length - commaIndex - 1;
    return Math.max(0, Math.ceil((payload * 3) / 4));
}

/**
 * 取文件扩展名（小写，带点）。
 *
 * @param filePath 绝对路径
 * @returns 如 `.png`；没有扩展名返回空串
 */
function extName(filePath: string): string {
    const match = /(\.[^./\\]+)$/.exec(filePath ?? "");
    return match ? match[1].toLowerCase() : "";
}

/**
 * 读一张本地图片，返回 dataURL。
 *
 * `readFile` 拿到的是 preload 侧 `fs/promises` 的 Buffer（跨 contextBridge 后
 * 按 `Uint8Array` 处理，写法与 `ImportSheetDialog` 一致）。
 *
 * ⚠️ 渲染进程**没有 `Buffer`**（浏览器环境，不注入 Node polyfill）：
 * 这里必须用 `binary-text.ts` 的标准 Web API 版本，否则会抛
 * `Buffer is not defined`，整条「换头像」链路直接不可用。
 *
 * @param filePath 绝对路径
 * @returns `data:image/...;base64,...`
 * @throws 扩展名不在白名单 / 文件为空 / 读失败
 */
export async function readImageAsDataUrl(filePath: string): Promise<string> {
    const ext = extName(filePath);
    const mime = MIME_BY_EXT[ext];
    if (!mime) {
        throw new Error("不支持的图片格式，请选择 png / jpg / webp / gif / bmp");
    }

    const buffer = await fsUtil.readFile(filePath);
    const bytes = toUint8Array(buffer);
    if (!bytes.length) {
        throw new Error("图片内容为空");
    }

    return `data:${mime};base64,${bytesToBase64(bytes)}`;
}

/**
 * 把 dataURL 装进 `HTMLImageElement`。
 *
 * @param dataUrl 图片 dataURL
 * @returns 已解码完成的图片元素
 * @throws 解码失败（文件损坏 / 其实不是图片）
 */
function loadImageElement(dataUrl: string): Promise<HTMLImageElement> {
    return new Promise((resolve, reject) => {
        const image = new Image();
        image.onload = () => resolve(image);
        image.onerror = () => reject(new Error("图片无法解码，换一张试试"));
        image.src = dataUrl;
    });
}

/**
 * 把一张 dataURL 重编码成 {@link AVATAR_MAX_SIZE} 见方的头像。
 *
 * 裁剪方式与 `ImageCropper` / 平台头像的展示方式一致：**居中 cover**。
 * 头像在界面上是圆形的，非正方形原图用 cover 至少能保证脸在中间。
 *
 * 编码优先 WebP（同画质下体积最小）；`toDataURL` 在个别环境下会忽略
 * `image/webp` 直接吐 png —— 那种情况按返回值判断并退回 png，不猜。
 *
 * @param dataUrl 原图 dataURL
 * @param maxSize 输出边长（像素）
 * @param quality 编码质量（0~1）
 * @returns 新的 dataURL
 * @throws 画布不可用（`getContext` 返回 null）/ 图片解码失败
 */
export async function shrinkImageDataUrl(
    dataUrl: string,
    maxSize: number = AVATAR_MAX_SIZE,
    quality: number = AVATAR_QUALITY,
): Promise<string> {
    const image = await loadImageElement(dataUrl);
    const sourceWidth = image.naturalWidth || 1;
    const sourceHeight = image.naturalHeight || 1;

    const canvas = document.createElement("canvas");
    canvas.width = maxSize;
    canvas.height = maxSize;

    const context = canvas.getContext("2d");
    if (!context) {
        throw new Error("画布不可用，无法处理图片");
    }

    // 居中 cover：短边先填满，长边超出部分裁掉
    const scale = maxSize / Math.min(sourceWidth, sourceHeight);
    const drawWidth = sourceWidth * scale;
    const drawHeight = sourceHeight * scale;

    context.drawImage(
        image,
        (maxSize - drawWidth) / 2,
        (maxSize - drawHeight) / 2,
        drawWidth,
        drawHeight,
    );

    const webp = canvas.toDataURL("image/webp", quality);
    if (webp.startsWith("data:image/webp")) {
        return webp;
    }
    return canvas.toDataURL("image/png");
}

/**
 * 「选好的本地图片」→「能直接写进配置的头像 dataURL」。
 *
 * 流程：读文件 → 没超限就原样用（保留原始格式与画质）→ 超限压到 256×256
 * → 还超限就再降一档（192×192 / 0.72）。
 *
 * @param filePath 用户选中的文件绝对路径
 * @returns 可直接写入 `normal.brandCustomAvatar` 的 dataURL
 * @throws 格式不支持 / 解码失败 / 压完仍然过大
 */
export async function prepareAvatarDataUrl(filePath: string): Promise<string> {
    const raw = await readImageAsDataUrl(filePath);
    if (estimateDataUrlBytes(raw) <= AVATAR_MAX_BYTES) {
        return raw;
    }

    const shrunk = await shrinkImageDataUrl(raw);
    if (estimateDataUrlBytes(shrunk) <= AVATAR_MAX_BYTES) {
        return shrunk;
    }

    // 兜底：极少数带巨量细节的图，256×256@0.85 也可能压不进 200KB
    const aggressive = await shrinkImageDataUrl(raw, 192, 0.72);
    if (estimateDataUrlBytes(aggressive) <= AVATAR_MAX_BYTES) {
        return aggressive;
    }

    throw new Error("图片过复杂，压缩后仍然太大，换一张试试");
}
