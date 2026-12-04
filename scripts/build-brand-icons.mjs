/**
 * @file scripts/build-brand-icons.mjs
 * @description
 * 从 `icons/app-1024.png` 母版重新生成品牌图标全套（圆角外**透明**、半径 15%）。
 *
 * ## 为什么需要它
 *
 * 定稿母版 `icons/app-1024.png` 的圆角外是**纯白不透明**（实测四角都是
 * `255,255,255,255`）。铺到深色任务栏 / 深色窗口标题栏 / 托盘上时，四个角
 * 会露出白色三角 —— 看起来像「圆角没抠干净」。图标必须是**圆角矩形 + 透明画布**。
 *
 * 顺带解决第二个问题：母版只有一张 1024，而 Electron / Windows / macOS 需要
 * 16~1024 一整套；`sharp` 的 Lanczos 重采样比系统缩放干净得多。
 *
 * ## 圆角半径
 *
 * 用户口径「圆角 15°」按设计惯例理解为**半径 = 边长 15%**（1024 → 154px），
 * 与母版视觉一致。`RADIUS_RATIO` 是唯一来源，改这里即可。
 *
 * ## 产物
 *
 * - `icons/app-{16,20,24,32,40,48,64,96,128,180,256,512,1024}.png`
 * - `icons/melodock.ico`（16~256 共 9 档，PNG 内嵌，Vista+ 支持）
 * - `icons/melodock.icns`（16~1024 共 7 档）
 *
 * 不碰 `mark-white-*`（纯图案透明底）与 `icon-black-*`（黑底不透明）——
 * 它们不是「应用图标」，用途不同。
 *
 * ## 用法
 *
 * ```bash
 * node scripts/build-brand-icons.mjs           # 只写 icons/
 * node scripts/build-brand-icons.mjs --sync    # 额外同步到 res/logo.* 与 src/assets/imgs/logo.png
 * ```
 */

import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const sharp = require("sharp");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
/** 仓库根（mf-desktop/） */
const ROOT = path.resolve(__dirname, "..");
/** 品牌资源目录（workspace 根下的 icons/） */
const ICON_DIR = path.resolve(ROOT, "..", "icons");
/** 母版 */
const SOURCE = path.join(ICON_DIR, "app-1024.png");

/** 圆角半径占边长的比例（15%） */
const RADIUS_RATIO = 0.15;

/** 需要产出的 PNG 尺寸（与 README 的清单一致） */
const PNG_SIZES = [16, 20, 24, 32, 40, 48, 64, 96, 128, 180, 256, 512, 1024];

/** ICO 里放的尺寸（Windows 任务栏/资源管理器/窗口图标都会挑合适的一档） */
const ICO_SIZES = [16, 20, 24, 32, 40, 48, 64, 128, 256];

/** ICNS 里放的尺寸与类型标识 */
const ICNS_ENTRIES = [
    { type: "icp4", size: 16 },
    { type: "icp5", size: 32 },
    { type: "icp6", size: 64 },
    { type: "ic07", size: 128 },
    { type: "ic08", size: 256 },
    { type: "ic09", size: 512 },
    { type: "ic10", size: 1024 },
];

/**
 * 生成一张「圆角 + 透明背景」的 PNG。
 *
 * 做法：先把母版缩放到目标尺寸（Lanczos3），再用一个**同尺寸的 SVG 圆角矩形**
 * 作为 alpha 蒙版（`dest-in` 只保留蒙版覆盖的区域）—— 圆角边缘的抗锯齿交给
 * resvg/sharp，比自己逐像素算距离再阈值化干净得多。
 *
 * @param size 目标边长
 * @returns PNG 二进制；透明底的圆角方图
 */
async function renderRoundedPng(size) {
    const radius = Math.round(size * RADIUS_RATIO);
    const base = await sharp(SOURCE)
        .resize(size, size, { fit: "fill", kernel: "lanczos3" })
        .png()
        .toBuffer();

    const mask = Buffer.from(
        `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}">` +
            `<rect x="0" y="0" width="${size}" height="${size}" rx="${radius}" ry="${radius}" fill="#fff"/>` +
            `</svg>`,
    );

    return sharp(base)
        .composite([{ input: mask, blend: "dest-in" }])
        .png({ compressionLevel: 9 })
        .toBuffer();
}

/**
 * 打包 ICO（PNG 内嵌格式，Windows Vista 及以上支持）。
 *
 * 结构：ICONDIR(6B) + ICONDIRENTRY×N(16B each) + PNG 数据。
 * `width/height` 字节 0 表示 256（字段只有一个字节）。
 *
 * @param entries `{ size, png }` 列表
 * @returns ICO 二进制
 */
function buildIco(entries) {
    const header = Buffer.alloc(6);
    header.writeUInt16LE(0, 0); // reserved
    header.writeUInt16LE(1, 2); // type = icon
    header.writeUInt16LE(entries.length, 4);

    const dir = Buffer.alloc(entries.length * 16);
    let offset = 6 + entries.length * 16;

    entries.forEach((entry, index) => {
        const pos = index * 16;
        dir.writeUInt8(entry.size >= 256 ? 0 : entry.size, pos);
        dir.writeUInt8(entry.size >= 256 ? 0 : entry.size, pos + 1);
        dir.writeUInt8(0, pos + 2); // color count
        dir.writeUInt8(0, pos + 3); // reserved
        dir.writeUInt16LE(1, pos + 4); // color planes
        dir.writeUInt16LE(32, pos + 6); // bits per pixel
        dir.writeUInt32LE(entry.png.length, pos + 8);
        dir.writeUInt32LE(offset, pos + 12);
        offset += entry.png.length;
    });

    return Buffer.concat([header, dir, ...entries.map((entry) => entry.png)]);
}

/**
 * 打包 ICNS。
 *
 * 结构：magic `icns` + 总长度(4) + 条目（type 4B + length 4B + PNG）。
 * `length` 含 type 与 length 自身（8 字节头）。
 *
 * @param entries `{ type, png }` 列表
 * @returns ICNS 二进制
 */
function buildIcns(entries) {
    const chunks = entries.map((entry) => {
        const head = Buffer.alloc(8);
        head.write(entry.type, 0, 4, "ascii");
        head.writeUInt32BE(entry.png.length + 8, 4);
        return Buffer.concat([head, entry.png]);
    });
    const body = Buffer.concat(chunks);
    const head = Buffer.alloc(8);
    head.write("icns", 0, 4, "ascii");
    head.writeUInt32BE(body.length + 8, 4);
    return Buffer.concat([head, body]);
}

/**
 * 入口。
 */
async function main() {
    const sync = process.argv.includes("--sync");

    const pngBySize = new Map();
    for (const size of PNG_SIZES) {
        const png = await renderRoundedPng(size);
        pngBySize.set(size, png);
        fs.writeFileSync(path.join(ICON_DIR, `app-${size}.png`), png);
        console.log(`✓ icons/app-${size}.png`);
    }

    const icoEntries = [];
    for (const size of ICO_SIZES) {
        icoEntries.push({ size, png: pngBySize.get(size) ?? (await renderRoundedPng(size)) });
    }
    const ico = buildIco(icoEntries);
    fs.writeFileSync(path.join(ICON_DIR, "melodock.ico"), ico);
    console.log(`✓ icons/melodock.ico（${ICO_SIZES.join("/")}，${(ico.length / 1024).toFixed(1)} KB）`);

    const icnsEntries = [];
    for (const { type, size } of ICNS_ENTRIES) {
        icnsEntries.push({ type, png: pngBySize.get(size) ?? (await renderRoundedPng(size)) });
    }
    const icns = buildIcns(icnsEntries);
    fs.writeFileSync(path.join(ICON_DIR, "melodock.icns"), icns);
    console.log(`✓ icons/melodock.icns（${ICNS_ENTRIES.map((item) => item.size).join("/")}）`);

    // 白形 mark 也补一版（部分深色场景直接用 1024 缩）
    const markWhite = await sharp(path.join(ICON_DIR, "mark-white-1024.png"))
        .resize(512, 512, { kernel: "lanczos3" })
        .png({ compressionLevel: 9 })
        .toBuffer();
    fs.writeFileSync(path.join(ICON_DIR, "mark-white-512.png"), markWhite);

    if (sync) {
        const res = path.join(ROOT, "res");
        fs.writeFileSync(path.join(res, "logo.ico"), ico);
        fs.writeFileSync(path.join(res, "logo.icns"), icns);
        fs.writeFileSync(path.join(res, "logo.png"), pngBySize.get(512));
        fs.writeFileSync(path.join(ROOT, "src", "assets", "imgs", "logo.png"), pngBySize.get(256));
        console.log("✓ 已同步 res/logo.{ico,icns,png} 与 src/assets/imgs/logo.png");
    }

    console.log("\n完成。用 --sync 可同时更新应用内资源。");
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
