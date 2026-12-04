/**
 * @file account-albums-view/album-groups.ts
 * @description
 * 「专辑」页的分组纯逻辑（无 React / 无 IPC，可直接在 node 单测里 import）。
 *
 * ## 背景（用户需求）
 *
 * 原来这一页顶部挂了一个平台筛选器，一次只显示**一个平台**的收藏专辑。
 * 用户要求改成「同一页从上到下按平台分组」，并且：
 * - **MD 本地收藏也算一组**（本地曲库按专辑聚合出来的那些，口径见
 *   `core/home-feed/md-library.ts` 的 `groupLocalAlbums`）；
 * - **只有该平台有收藏（取到非空列表）才显示该组**，否则整组隐藏；
 * - 保留平台顺序（wy → tx → kg → qishui → bodian），本地组排在最后。
 *
 * 规则收敛在这里，页面只负责取数与渲染 —— 这样「空组过滤 / 排序」这种
 * 容易两处写歪的判断可以离线断言。
 */

import type { IRemoteAlbumBrief } from "@shared/platform-adapter/main/types";
import type { ILocalAlbumGroup } from "@renderer/core/home-feed/md-library";

/** 一个在线平台的专辑组 */
export interface IOnlineAlbumGroup {
    kind: "platform";
    /** 平台 key（wy / tx / kg / qishui / bodian） */
    platform: string;
    items: IRemoteAlbumBrief[];
}

/** MD 本地收藏的专辑组 */
export interface ILocalAlbumGroupView {
    kind: "local";
    items: ILocalAlbumGroup[];
}

/** 分组视图（在线平台组 或 本地组） */
export type IAlbumGroupView = IOnlineAlbumGroup | ILocalAlbumGroupView;

/**
 * 按平台分组、过滤空组。
 *
 * 规则：
 * 1. 只遍历传入的 `platforms`（调用方传“已登录平台”，顺序即展示顺序）；
 * 2. 某平台没有专辑（空数组 / 未取到）→ **整组不返回**；
 * 3. 本地专辑非空时**追加一组**（永远放最后）；
 * 4. 全部为空 → 返回 `[]`（页面据此走空态 / 登录引导）。
 *
 * @param params 组装入参
 * @returns 可见分组列表（已过滤空组、已排序）
 */
export function buildAlbumGroups(params: {
    /** 已登录平台（顺序即展示顺序） */
    platforms: readonly string[];
    /** 平台 → 该平台的收藏专辑（缺失 / 空数组都视为没有） */
    albumsByPlatform: Readonly<
        Record<string, readonly IRemoteAlbumBrief[] | undefined>
    >;
    /** MD 本地专辑分组 */
    localAlbums: readonly ILocalAlbumGroup[];
}): IAlbumGroupView[] {
    const groups: IAlbumGroupView[] = [];
    for (const platform of params.platforms ?? []) {
        const items = params.albumsByPlatform?.[platform];
        if (Array.isArray(items) && items.length > 0) {
            groups.push({ kind: "platform", platform, items: [...items] });
        }
    }
    const localAlbums = params.localAlbums ?? [];
    if (localAlbums.length > 0) {
        groups.push({ kind: "local", items: [...localAlbums] });
    }
    return groups;
}

/**
 * 是否有任何可见分组（决定页面走「空态」还是「有内容」）。
 *
 * @param groups 分组列表
 * @returns 至少一组返回 `true`
 */
export function hasVisibleAlbumGroups(groups: readonly IAlbumGroupView[]): boolean {
    return (groups?.length ?? 0) > 0;
}
