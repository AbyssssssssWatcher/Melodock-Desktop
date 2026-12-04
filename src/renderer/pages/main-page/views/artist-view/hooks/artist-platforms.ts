/**
 * @file artist-view/hooks/artist-platforms.ts
 * @description
 * 顶部**平台页签**的纯逻辑：页签数据从哪来、兜底怎么兜、默认选哪个。
 *
 * ## 页签数量就是「搜到几个平台」
 *
 * 进页面时用 query 里的 `name` 调 `resolveArtistAllPlatforms(name)`，
 * 它按 `tx → kw → wy` 的顺序返回**每个能匹配上的平台**（一个平台最多一条）。
 * 返回几个就显示几个页签，页签均分整条内容宽度。
 *
 * ## 一个平台都没匹配上怎么办
 *
 * 这时不能白屏 —— 地址里还有 `platform + id`（用户可能是直接输地址 / 从旧链接进来）。
 * 用它们撑起**唯一一个**页签，页面照常拉数据（可能拉不到东西，那就是空态的事）。
 */

import type { SheetPlatform } from "@shared/platform-adapter/main/types";
import type { IResolvedArtist } from "@/renderer/core/artist";
import { isArtistPlatform } from "./artist-page";

/**
 * 一个平台页签。
 *
 * 比 `IResolvedArtist` 多不了什么，但单独起一个名字是为了让「页签」这个概念
 * 在页面里显式存在 —— 后面要给页签加角标 / 歌曲数时改这里就够了。
 */
export interface IArtistPlatformTab {
    /** 平台 key（页签的 key，也是切片的 key） */
    platform: SheetPlatform;
    /** 该平台上的歌手 id */
    id: string;
    /** 平台上的歌手名（可能和用户点进来的名字写法不同） */
    name: string;
    /** 头像（拿不到时 `undefined`，UI 用占位图） */
    avatar?: string;
}

/**
 * `resolveArtistAllPlatforms` 的结果 → 页签。
 *
 * 两道清理：
 * 1. 非受支持平台（插件平台 key 之类）直接丢 —— 页签点下去也拉不到数据；
 * 2. 同一平台只留**先出现的**一条 —— 页签的 key 是 platform，重复会让 React 报重复 key。
 *
 * @param resolved 跨平台解析结果
 * @returns 页签列表（顺序沿用入参，即 `tx → kw → wy`）
 */
export function toPlatformTabs(
    resolved: readonly IResolvedArtist[] | null | undefined,
): IArtistPlatformTab[] {
    const seen = new Set<string>();
    const tabs: IArtistPlatformTab[] = [];
    for (const item of resolved ?? []) {
        if (!item || !isArtistPlatform(item.platform)) {
            continue;
        }
        const id = `${item.id ?? ""}`.trim();
        if (!id) {
            continue;
        }
        if (seen.has(item.platform)) {
            continue;
        }
        seen.add(item.platform);
        tabs.push({
            platform: item.platform,
            id,
            name: (item.name ?? "").trim(),
            avatar: item.avatar,
        });
    }
    return tabs;
}

/**
 * 用地址里的 `platform + id` 兜一个页签。
 *
 * 只在「一个平台都没搜到」时用（直链进来 / 歌手名缺失 / 三家都搜不到）。
 *
 * @param input 地址与 query 里的信息
 * @returns 页签（平台或 id 非法时返回 `null`）
 */
export function buildFallbackTab(input: {
    platform?: string;
    id?: string;
    name?: string;
    avatar?: string;
}): IArtistPlatformTab | null {
    const { platform, id, name, avatar } = input;
    if (!isArtistPlatform(platform)) {
        return null;
    }
    const artistId = `${id ?? ""}`.trim();
    if (!artistId) {
        return null;
    }
    return {
        platform,
        id: artistId,
        name: (name ?? "").trim(),
        avatar: avatar || undefined,
    };
}

/**
 * 默认选中哪个平台：**`songCount` 最大的那个**。
 *
 * ## 为什么用歌曲数当代理
 *
 * 「哪个平台资源更全」是用户切页签时真正关心的事，而歌曲数是它最直接的代理
 * （`tx` 周杰伦 979 首 / `wy` 589 首 / `kw` 若干）。同名匹配在 `core/artist`
 * 那一层已经保证不会进错人，所以这里**只影响默认视图**，不影响正确性 ——
 * 选错了用户点一下别的页签就行，代价很低。
 *
 * ## 为什么「还没全部落地」时返回空串
 *
 * 歌曲数来自各平台的首屏详情。三家的请求是并行的，如果先拿到谁就用谁，
 * 默认页签会先落在 `tx`、几百毫秒后再跳到 `wy` —— 页头写真和名字跟着闪一下。
 * 返回空串让页面继续显示「正在获取歌手信息」，等全部落地再一次性定下来。
 *
 * 并列时取**页签顺序靠前**的那个（`>` 而不是 `>=`），这样 `tx → kw → wy`
 * 的优先级在并列时依然生效。
 *
 * @param tabs 页签列表
 * @param songCounts 各平台歌曲数（未落地时该 key 缺失）
 * @returns 默认平台 key（还定不下来时为 `""`）
 */
export function resolveDefaultPlatform(
    tabs: readonly IArtistPlatformTab[],
    songCounts: Readonly<Record<string, number | undefined>>,
): string {
    if (tabs.length === 0) {
        return "";
    }
    if (tabs.some((tab) => typeof songCounts[tab.platform] !== "number")) {
        return "";
    }
    let best = tabs[0];
    let bestCount = -1;
    for (const tab of tabs) {
        const count = songCounts[tab.platform] as number;
        if (count > bestCount) {
            best = tab;
            bestCount = count;
        }
    }
    return best.platform;
}

/**
 * 当前实际生效的平台。
 *
 * 用户手动选过的平台优先（只要它还在页签里），否则用默认规则。
 * 手动选择要能「锁住」：用户在 3 个平台间比较时，不能让后到的歌曲数把他踢回去。
 *
 * @param tabs 页签列表
 * @param songCounts 各平台歌曲数
 * @param picked 用户手动选中的平台（`""` = 还没选）
 * @returns 生效的平台 key（`""` = 还没定 / 没有可用页签）
 */
export function resolveActivePlatform(
    tabs: readonly IArtistPlatformTab[],
    songCounts: Readonly<Record<string, number | undefined>>,
    picked: string,
): string {
    if (picked && tabs.some((tab) => tab.platform === picked)) {
        return picked;
    }
    return resolveDefaultPlatform(tabs, songCounts);
}

/**
 * 按平台 key 找页签。
 *
 * @param tabs 页签列表
 * @param platform 平台 key
 * @returns 页签（找不到时为 `undefined`）
 */
export function findPlatformTab(
    tabs: readonly IArtistPlatformTab[],
    platform: string,
): IArtistPlatformTab | undefined {
    return tabs.find((tab) => tab.platform === platform);
}
