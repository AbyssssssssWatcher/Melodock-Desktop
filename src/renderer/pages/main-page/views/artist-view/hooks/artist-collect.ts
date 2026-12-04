/**
 * @file artist-view/hooks/artist-collect.ts
 * @description
 * 「收藏」与「批量管理」的**纯逻辑**：收哪些歌、选中的是哪些歌。
 *
 * ## 收藏的语义（别想多）
 *
 * 用户的原话是「收藏就是收藏为本地歌单」，所以这里**没有**「收藏歌手」这个概念：
 * 点收藏 = 把当前分区里**已经加载出来**的歌加进一个本地歌单（新建还是复用已有，
 * 由公共弹层 `AddMusicToSheet` 让用户选）。不做「我的歌手」列表，不做关注，
 * 不做新歌追踪。
 *
 * 「已经加载出来」是关键口径：歌单里放的是用户此刻**看得见的那些**，
 * 而不是「平台上一共有多少首」（那个数我们本来也拿不全，`tx` 只给 30 首）。
 *
 * ## 这个文件不建歌单、不写 DB
 *
 * 建歌单 / 加歌统一走 `addMusicToSheet` 那个弹层（`MusicList` 行操作、
 * 右键「添加到歌单」、专辑页收藏都是同一个入口）。页面这一层只负责
 * 「把哪几首歌交出去」，行为与全站其它地方保持一致，也不用自己处理
 * 重名歌单、失败提示、弹层关闭时机。
 */

import type { IRemoteSong } from "@shared/platform-adapter/main/types";
import { artistSongKey } from "./artist-page";
import type { ArtistSection, IArtistSectionView } from "./artist-sections";

/**
 * 当前分区里「已经加载出来」的歌曲。
 *
 * - `hot` / `all` → 各自列表里现有的歌；
 * - `albums` → **空**：专辑分区没有歌曲列表，收藏在那里的语义是空的
 *   （页面会把按钮禁掉，而不是偷偷换一个分区的歌去收藏）。
 *
 * @param view 当前平台的视图模型
 * @param section 当前分区
 * @returns 歌曲（可能是空数组）
 */
export function resolveSectionSongs(
    view: IArtistSectionView,
    section: ArtistSection,
): IRemoteSong[] {
    if (section === "hot") {
        return view.hot.songs;
    }
    if (section === "all") {
        return view.all.songs;
    }
    return [];
}

/**
 * 真正会交给弹层的歌曲：按 `platform:id` 去重，丢掉没有 id 的条目。
 *
 * `id` 为空的条目进了 DB 之后再也删不掉 / 播不了（没有主键），所以在这里拦掉；
 * 去重则是为了「收藏」这个动作本身的语义 —— 同一个歌单里不该出现两条同一首歌。
 *
 * ⚠️ 去重 key 必须和 `MusicList` 的 `getMusicSelectionKey` 完全一致
 * （也是 `${platform}:${id}`），否则「批量选中 5 首 → 收藏」会收出别的数量。
 * 两者都复用 `artistSongKey`，只在这里维护一份。
 *
 * @param songs 候选歌曲
 * @returns 去重后的歌曲
 */
export function collectableSongs(
    songs: readonly IRemoteSong[] | null | undefined,
): IRemoteSong[] {
    const seen = new Set<string>();
    const list: IRemoteSong[] = [];
    for (const song of songs ?? []) {
        if (!song || !song.id) {
            continue;
        }
        const key = artistSongKey(song);
        if (seen.has(key)) {
            continue;
        }
        seen.add(key);
        list.push(song);
    }
    return list;
}

/**
 * 多选结果 → 歌曲（**保持列表顺序**，不按点击顺序）。
 *
 * 按列表顺序写入歌单，用户看到的顺序和歌单里的顺序一致 ——
 * 按点击顺序的话，先点第 10 行再点第 1 行，歌单里就是反的。
 *
 * @param songs 当前列表
 * @param selectedKeys 选中的 key 集合（`platform:id`）
 * @returns 选中的歌曲
 */
export function pickSelectedSongs(
    songs: readonly IRemoteSong[] | null | undefined,
    selectedKeys: ReadonlySet<string>,
): IRemoteSong[] {
    if (!selectedKeys || selectedKeys.size === 0) {
        return [];
    }
    return (songs ?? []).filter((song) => Boolean(song) && selectedKeys.has(artistSongKey(song)));
}
