/**
 * @file components/MusicList/context-menu-actions.ts
 * @description
 * 歌曲右键菜单里几个「显示项 -> 动作」的**纯推导**（无 React / 无 Electron，可直接单测）。
 *
 * 菜单本体在 `./index.tsx` 的 `showMusicContextMenu`：它需要 `navigate` / `toast` /
 * `clipboard` 等浏览器能力，跑不到 node 单测里；所以把「复制什么文本」「能不能跳专辑、
 * 跳到哪」这类可判定逻辑单独抽出来验证。
 */

import type { SheetPlatform } from "@shared/platform-adapter/main/types";

/** 内置平台集合（与 `core/artist` 的白名单保持一致，这里独立一份避免运行时依赖） */
const SHEET_PLATFORM_SET = new Set<string>([
    "wy",
    "tx",
    "kg",
    "kw",
    "qishui",
    "bodian",
]);

/** 能**真正打开**专辑页的平台（适配器实现了 `getAlbumDetail` 的三家） */
export const ALBUM_DETAIL_PLATFORMS: readonly SheetPlatform[] = ["wy", "tx", "kw"];

/**
 * 把字符串收窄成内置平台。
 *
 * @param value 任意平台标识
 * @returns 内置平台返回原值，否则 `undefined`
 */
function toSheetPlatform(value?: string | null): SheetPlatform | undefined {
    return typeof value === "string" && SHEET_PLATFORM_SET.has(value)
        ? (value as SheetPlatform)
        : undefined;
}

/**
 * 「复制歌曲名」要复制的文本。
 *
 * 原菜单第一项是 `ID: <platform:id>`，用户反馈「ID 没用、要复制歌名」，
 * 而媒体项没有稳定的对外 ID 接口 —— 直接给歌名。空歌名返回空串（调用方据此提示）。
 *
 * @param item 歌曲项（只读 `title`）
 * @returns 去掉首尾空白的歌名
 */
export function resolveSongCopyTitle(
    item: { title?: string } | null | undefined,
): string {
    return typeof item?.title === "string" ? item.title.trim() : "";
}

/** 专辑菜单项的跳转目标 */
export interface IAlbumMenuTarget {
    platform: SheetPlatform;
    id: string;
    title?: string;
    artwork?: string;
}

/**
 * 「专辑」菜单项点击后能否跳专辑页、跳到哪。
 *
 * 条件与专辑列单元格（`AlbumCell`）一致：必须有 `albumId`，且平台实现了
 * `getAlbumDetail`（`ALBUM_DETAIL_PLATFORMS`）。缺任意一条返回 `null`，
 * 调用方据此给「暂无专辑详情」提示而不是跳一个空页面。
 *
 * @param item 歌曲项
 * @param albumDetailPlatforms 可打开专辑页的平台（默认 {@link ALBUM_DETAIL_PLATFORMS}）
 * @returns 跳转目标或 `null`
 */
export function resolveAlbumMenuTarget(
    item:
        | {
              platform?: string;
              album?: string;
              albumId?: string;
              artwork?: string;
          }
        | null
        | undefined,
    albumDetailPlatforms: readonly SheetPlatform[] = ALBUM_DETAIL_PLATFORMS,
): IAlbumMenuTarget | null {
    if (!item) {
        return null;
    }
    const platform = toSheetPlatform(item.platform);
    const id = typeof item.albumId === "string" ? item.albumId.trim() : "";
    if (!platform || !id || !albumDetailPlatforms.includes(platform)) {
        return null;
    }
    return {
        platform,
        id,
        title: item.album,
        artwork: item.artwork,
    };
}
