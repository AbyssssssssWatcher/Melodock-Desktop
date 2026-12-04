/**
 * @file renderer/core/like-sync/group-liked-duplicates.ts
 * @description
 * 「把可能重复的条目按『同一首歌』分组」的**纯函数**（零 IO、零 store、零 i18n）。
 *
 * ## 与 `markDuplicateEntries` 的关系（**同一个判重口径，两种视图**）
 *
 * `plan-liked-merge.markDuplicateEntries()` 回答的是「**哪几条**是多余的」（第 2 条起），
 * 它把「保留的那条」隐藏了。而「清理重复项」弹窗要回答的是
 * 「**这一首歌一共有几条、分别在哪家**」—— 用户必须能看到**全部** N 条
 * （包括列表里排在最前那条），否则永远清不掉「先出现的那条」。
 *
 * 所以这里输出的是**分组视图**：
 *
 * | 函数 | 输出 | 谁在用 |
 * | --- | --- | --- |
 * | `markDuplicateEntries(items)` | 第 2 条起的条目（打角标 / 计数） | 列表行的重复标记、`Body` 的「x 首可能重复」计数 |
 * | `groupLikedDuplicates(items)` | 每个重复组的**全部**条目（≥2 条才算） | 「清理重复项」弹窗（逐行删除） |
 *
 * 两者**必须**用同一个身份键（{@link import("./plan-liked-merge").likedSongIdentityKey}），
 * 否则会出现「角标说 3 条、弹窗里只有 2 行」这种对不上的事故。
 * 单测里有一条专门锁定：`countLikedDuplicates(groupLikedDuplicates(x)) === markDuplicateEntries(x).length`。
 *
 * ## 分组口径（照抄 `plan-liked-merge`，不要自造）
 *
 * - 「同一首歌」= `getNormKey(归一(歌名), 归一(歌手))`（剥括号版本注记 / `live` / `feat.` 等噪音）；
 * - **歌名归一后为空 = 没有身份信息 → 不参与分组**（否则「同一歌手的每首纯噪音歌名」会被
 *   判成同一首，用户照着去清 = 凭空删掉真实存在的别的歌）；
 * - 组内顺序 = 入参顺序；组间顺序 = 该组第一次出现的顺序。
 *
 * @example
 * // 同一首歌在网易云 + QQ 各一条
 * groupLikedDuplicates([wy(晴天), tx(晴天)])
 * // [{ identityKey: "晴天|周杰伦", rows: [wy, tx], platforms: ["wy", "tx"] }]
 */

import {
    likedEntryKey,
    likedSongIdentityKey,
    type ILikedMergeSongLike,
} from "./plan-liked-merge";

/** 分组里的一行（= 一个平台上的那一条） */
export interface ILikedDuplicateRow<T extends ILikedMergeSongLike = ILikedMergeSongLike> {
    /** 条目本身（**引用不变**，就是入参数组里的那个对象） */
    song: T;
    /** 条目标识 `platform:id`（与 `MusicList.getMusicSelectionKey` 同口径） */
    key: string;
    /**
     * 条目自身的平台 key（归一：trim + 小写；缺失时 `""`）。
     *
     * ⚠️ 这里给的是**歌曲自身的 platform**，不是「同步落到了哪家」。
     * 「这条喜欢实际同步到哪个平台」由 UI 用
     * {@link import("./liked-source").resolveLikedSourcePlatform} 二次解析
     * （那个要读 localStorage 同步记录，不能进纯函数）。
     */
    platform: string;
}

/** 一个「同一首歌」分组（只包含重复的组，即 ≥2 条） */
export interface ILikedDuplicateGroup<T extends ILikedMergeSongLike = ILikedMergeSongLike> {
    /** 身份键（`归一(歌名)|归一(歌手)`），非空 */
    identityKey: string;
    /** 组内第一条的原始歌名（脏值归一成 `""`） */
    title: string;
    /** 组内第一条的原始歌手（脏值归一成 `""`） */
    artist: string;
    /** 组内全部条目（顺序 = 入参顺序，长度 ≥2） */
    rows: ILikedDuplicateRow<T>[];
    /** 组内出现过的平台（去重、保序；只用于摘要展示） */
    platforms: string[];
}

/**
 * 把可能是任意脏值的字段读成字符串（与 `plan-liked-merge` 的 `readText` 同口径）。
 *
 * @param value 原始值
 * @returns 去空白后的字符串（非字符串 / 空 → `""`）
 */
function readText(value: unknown): string {
    if (typeof value === "number" && Number.isFinite(value)) {
        return String(value);
    }
    return typeof value === "string" ? value.trim() : "";
}

/**
 * 平台 key 归一（与 `plan-liked-merge` 的 `readPlatform` 同口径：只 trim + 小写）。
 *
 * @param platform 原始平台标识
 * @returns 归一后的 key（空 → `""`）
 */
function readPlatform(platform: unknown): string {
    return typeof platform === "string" ? platform.trim().toLowerCase() : "";
}

/**
 * 把条目按「同一首歌」分组，**只保留重复的组**（≥2 条）。
 *
 * @param items 条目（顺序 = 当前展示顺序；允许脏值 / 空）
 * @returns 重复组（组间顺序 = 首次出现顺序，组内顺序 = 入参顺序）
 */
export function groupLikedDuplicates<T extends ILikedMergeSongLike>(
    items: readonly T[] | null | undefined,
): ILikedDuplicateGroup<T>[] {
    const list = (items ?? []).filter((song): song is T => Boolean(song));

    /** 身份键 → 分组（`Map` 保插入顺序 = 首次出现顺序） */
    const buckets = new Map<string, ILikedDuplicateGroup<T>>();

    for (const song of list) {
        /** 无身份信息（歌名归一后为空）→ 不参与分组，见文件头 */
        const identityKey = likedSongIdentityKey(song);
        if (!identityKey) {
            continue;
        }

        let group = buckets.get(identityKey);
        if (!group) {
            group = {
                identityKey,
                title: readText(song.title),
                artist: readText(song.artist),
                rows: [],
                platforms: [],
            };
            buckets.set(identityKey, group);
        }

        const platform = readPlatform(song.platform);
        group.rows.push({ song, key: likedEntryKey(song), platform });
        if (platform && !group.platforms.includes(platform)) {
            group.platforms.push(platform);
        }
    }

    return [...buckets.values()].filter((group) => group.rows.length >= 2);
}

/**
 * 「可能重复」的条目数（= 每组「多出来的那几条」之和）。
 *
 * 与 `markDuplicateEntries(items).length` **完全等价**（每个组 `rows.length - 1` 相加），
 * 用于弹窗里的摘要；列表工具行的计数仍走 `markDuplicateEntries`，两处不会打架。
 *
 * @param groups {@link groupLikedDuplicates} 的输出
 * @returns 条数（空 → 0）
 */
export function countLikedDuplicates(
    groups: readonly ILikedDuplicateGroup[] | null | undefined,
): number {
    let total = 0;
    for (const group of groups ?? []) {
        const copies = group?.rows?.length ?? 0;
        if (copies >= 2) {
            total += copies - 1;
        }
    }
    return total;
}