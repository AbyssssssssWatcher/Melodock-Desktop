/**
 * @file renderer/core/radio-list/explore-categories.ts
 * @description
 * 汽水「探索」二级页的**纯数据层**：分类定义 + 下滑追加去重（无 React / 无 IPC）。
 *
 * ## 为什么要「分类」
 *
 * 手机端汽水的探索是「多分类，每分类一条无限流」，但**车机协议没有 tab**：
 * `feed` 操作只接受 `queue ('fm' | 'explore')` / `scene` / `preference` /
 * `first` / `limit`（见 `qishui-music-api/src/api.cjs:75-76` 与
 * `src/feed.cjs:27-40`），既没有分类列表接口，也没有 offset。
 *
 * 接口里**唯一可用的分类维度**是 `feed_preference.preference_mode`，包内注释
 * 明确给出合法值是短名 `familiar` / `fresh`（`src/feed.cjs:28`），适配器的
 * FM 分支也已经在用（`FAMILIAR → familiar`、`EXPLORE → fresh`）。因此这里的
 * 三个分类就是**真实请求参数**的组合：
 *
 * | key | 请求参数 | 说明 |
 * | --- | --- | --- |
 * | `default` | 不传 `preference` | 平台默认探索流（唯一被上游文档明确支持的形态） |
 * | `fresh` | `preference:"fresh"` | 包内注释给出的短名之一 |
 * | `familiar` | `preference:"familiar"` | 包内注释给出的短名之一 |
 *
 * ⚠️ 如实说明：**上游是否真的按 `preference` 区分 `explore` 队列的内容，需要
 * 真机确认**。若被忽略，后两个分类会返回与默认流相近的歌 —— 这是平台行为，
 * 本地不做任何内容伪造，也不把分类数写成「手机端那种十几个 tab」。
 *
 * ## 下滑追加
 *
 * `feed { queue:'explore' }` 没有 offset，靠包内计数推进（`first:false` 向后
 * 取新的一批）。所以追加只能在**页面层按批拼接**，并用 {@link appendExploreSongs}
 * 去重：同一首歌（`platform:id`）在跨批次里重复出现时只保留第一次。
 */

import type { IRemoteSong } from "@shared/platform-adapter/main/types";

/** 一个探索分类（= 一组真实的 `feed` 请求参数） */
export interface IExploreCategory {
    /** 稳定 key（React key / 单测断言） */
    key: string;
    /** 卡面标题 */
    title: string;
    /** 卡面说明（写清它到底是什么维度，不夸大） */
    description: string;
    /** `feed_preference.preference_mode`；`null` = 不传（平台默认流） */
    preference: string | null;
}

/**
 * 探索分类（顺序即渲染顺序）。
 *
 * 只有三个：一个默认流 + 包内注释给出的两个偏好短名。接口拿不到更多维度时
 * **不补假分类**（例如「流行 / 摇滚 / 电子」这种手机端 tab 名车机协议没有）。
 */
export const QISHUI_EXPLORE_CATEGORIES: readonly IExploreCategory[] = [
    {
        key: "default",
        title: "综合探索",
        description: "平台默认探索流",
        preference: null,
    },
    {
        key: "fresh",
        title: "新鲜",
        description: "偏好参数 fresh",
        preference: "fresh",
    },
    {
        key: "familiar",
        title: "熟悉",
        description: "偏好参数 familiar",
        preference: "familiar",
    },
] as const;

/** 一次向平台要多少首（适配器上限 50，这里用 20 保持与 F 的探索流一致） */
export const EXPLORE_PAGE_SIZE = 20;

/**
 * 页面内最多攒多少首。
 *
 * 探索流是无限的，但页面没有虚拟列表；300 首（约 15 批）足够覆盖任何正常浏览，
 * 超出后停止追加并如实显示「已经到底」—— 不因为无限流把 DOM 撑爆。
 */
export const EXPLORE_MAX_SONGS = 300;

/**
 * 取一个分类定义。
 *
 * @param key 分类 key（可能来自 URL / state，未知结构安全处理）
 * @returns 命中的分类；未知值回落到第一个（默认分类）
 */
export function findExploreCategory(key: unknown): IExploreCategory {
    const wanted = typeof key === "string" ? key.trim() : "";
    const hit = QISHUI_EXPLORE_CATEGORIES.find((item) => item.key === wanted);
    return hit ?? QISHUI_EXPLORE_CATEGORIES[0]!;
}

/**
 * 一首歌的稳定身份（`platform:id`）。
 *
 * 探索流是同一平台内的流，`platform` 缺失时按汽水补全，避免「同 id 不同平台」
 * 被误判为重复或漏判。**缺 id 返回空串**（调用方据此丢弃，脏数据不占位）。
 *
 * @param song 统一歌曲结构
 * @returns 去重键；缺 id 时为空串
 */
export function exploreSongIdentity(song: IRemoteSong): string {
    const id = song?.id === undefined || song?.id === null ? "" : String(song.id).trim();
    if (!id) {
        return "";
    }
    const platform = typeof song?.platform === "string" && song.platform ? song.platform : "qishui";
    return `${platform}:${id}`;
}

/** 一次追加的结果 */
export interface IExploreAppendResult {
    /** 追加后的完整列表（新引用；去重后） */
    songs: IRemoteSong[];
    /** 本批真正新增了几首（0 = 全是重复 / 空批） */
    added: number;
    /** 该分类是否已经没有新内容（空批 / 全重复 / 达到上限） */
    exhausted: boolean;
}

/**
 * 把新一批探索歌追加到已有列表（**去重 + 上限 + 到底判定**）。
 *
 * 判定「到底」的三个条件（任一成立即停，避免页面无限打请求）：
 * 1. 本批为空 —— 平台这一轮没有歌了；
 * 2. 本批**一首新歌都没有** —— 流在原地打转（包内计数被重置 / 上游去重），
 *    再拉还是同一批，继续请求只会白打风控；
 * 3. 达到 {@link EXPLORE_MAX_SONGS} 上限。
 *
 * @param current 已有列表
 * @param batch 新一批
 * @param max 上限（默认 {@link EXPLORE_MAX_SONGS}）
 * @returns 追加结果（`songs` 恒为新数组；没有新歌时等于 `current` 的内容）
 */
export function appendExploreSongs(
    current: readonly IRemoteSong[] | null | undefined,
    batch: readonly IRemoteSong[] | null | undefined,
    max: number = EXPLORE_MAX_SONGS,
): IExploreAppendResult {
    const base = Array.isArray(current) ? current.filter(Boolean) : [];
    const incoming = Array.isArray(batch) ? batch.filter(Boolean) : [];
    const safeMax =
        Number.isFinite(max) && (max as number) > 0 ? Math.floor(max as number) : EXPLORE_MAX_SONGS;
    const seen = new Set(base.map((song) => exploreSongIdentity(song)));
    const songs = base.slice(0, safeMax);
    let added = 0;
    for (const song of incoming) {
        if (songs.length >= safeMax) {
            break;
        }
        const identity = exploreSongIdentity(song);
        if (!identity || seen.has(identity)) {
            continue;
        }
        seen.add(identity);
        songs.push(song);
        added += 1;
    }
    const exhausted = incoming.length === 0 || added === 0 || songs.length >= safeMax;
    return { songs, added, exhausted };
}