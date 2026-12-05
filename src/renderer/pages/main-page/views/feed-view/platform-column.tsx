/**
 * @file renderer/pages/main-page/views/feed-view/platform-column.tsx
 * @description
 * feed 三页（每日推荐 / 热歌速递 / 新歌推荐）列表末尾的**「平台」列**。
 *
 * 与「我喜欢」的平台列同形（`MusicSheetlikeView/components/Body/platform-column.tsx`），
 * 区别只有取值口径：
 * - 「我喜欢」标的是「这条喜欢同步到了哪家」（可能与歌曲自身平台不同）；
 * - feed 聚合了多家来源，标的是**这首歌本身来自哪个平台** —— 直接取 `song.platform`。
 *
 * 列宽可拖动：`MusicList` 给每个可见 `<th>` 都挂了 `music-list-column-resizer`
 * （双击恢复默认），宽度按列 id 持久化在 `normal.musicListColumnWidths`。
 * 列 id 故意与「我喜欢」的 `sheet-source-platform` **不同**：两张表互不干扰，
 * 在 feed 页拖出来的宽度不会改掉「我喜欢」那一列。
 */

import type { ColumnDef } from "@tanstack/react-table";

import PlatformIcon from "@renderer/components/PlatformIcon";

/** 列 id（`MusicList` 用它做列显隐 / 列宽记忆键，必须稳定） */
export const FEED_PLATFORM_COLUMN_ID = "feed-source-platform";

/** 列宽：18px 图标 + 单元格左右 padding，留一点余量 */
export const FEED_PLATFORM_COLUMN_SIZE = 56;

/** 造列时的可配置项 */
export interface ICreateFeedPlatformColumnOptions {
    /** 表头文案（已本地化） */
    headerLabel: string;
    /** 平台 key → 展示名（tooltip 用） */
    labelOf: (platform: string) => string;
}

/**
 * 造 feed 的「平台」列。
 *
 * @param options 文案
 * @returns `MusicList` 可直接消费的列定义
 */
export function createFeedPlatformColumn(
    options: ICreateFeedPlatformColumnOptions,
): ColumnDef<IMusic.IMusicItem, any> {
    const { headerLabel, labelOf } = options;
    return {
        id: FEED_PLATFORM_COLUMN_ID,
        header: () => headerLabel,
        size: FEED_PLATFORM_COLUMN_SIZE,
        enableSorting: false,
        cell: (info) => {
            const item = info?.row?.original;
            if (!item) {
                return null;
            }
            const platform = typeof item.platform === "string" ? item.platform : "";
            return (
                <span className="feed-source-platform" title={labelOf(platform)} data-source={platform}>
                    <PlatformIcon platform={platform} size={18} />
                </span>
            );
        },
    } as ColumnDef<IMusic.IMusicItem, any>;
}
