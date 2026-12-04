/**
 * @file renderer/core/like-sync/plan-liked-merge.ts
 * @description
 * 「把平台『我喜欢』合并进本地『我喜欢』」的**纯计划函数**（零 IO、零 store、无副作用）。
 *
 * ## 产品决策（用户拍板，实现不许偏离）
 *
 * 1. **只加不删**：合并过程**绝不**删除本地任何条目。本文件没有任何「输出要删哪些」的字段
 *    —— 做不到，也就不会误删；
 * 2. **同一首歌在每个平台只保留一条**：`toAdd` 里不会出现「同一个平台 + 同一首歌 + 两个 id」；
 * 3. **跨平台重复只做标记**：同名同歌手的其它平台副本照样新增（每个平台留它自己的那条），
 *    但会被列进 `duplicates`，由 UI 打角标、由用户手动清理；
 * 4. **时间轴顺序 / 跨平台兜底顺序是两套独立常量**：本文件**不**定义任何一种顺序常量，
 *    它只保证 `toAdd` 的顺序 = 「平台入参顺序 × 平台内返回顺序」的一次拼接
 *    （排序与拖拽在另一个任务里做；兜底顺序在 T05 里建，两者不许共用常量）。
 *
 * ## 四类输出（与需求逐字对应）
 *
 * | 字段 | 含义 | UI 怎么用 |
 * | --- | --- | --- |
 * | `toAdd` | 本地没有、要新增的条目 | 交给 `addMusicToSheet`（**不**走 `addMusicToFavorite`） |
 * | `existing` | 已存在、跳过 | 只统计条数，给用户看「跳过 M 首」 |
 * | `duplicates` | 合并后仍重复的条目（打标，**不删**） | 行角标 + 「清理重复项」入口 |
 * | `failedPlatforms` | 拉取失败的平台与原因 | 摘要里「未同步：…（未登录 / 不支持 / 读取失败）」 |
 *
 * 另加一个 `partialPlatforms`（`whole:false`，只读到一部分收藏）：它**不是失败**，
 * 但也绝不能当成「平台收藏就这么少」，摘要里要如实说出来。
 *
 * ## 去重键复用（**不要自造第二套**）
 *
 * 只复用仓库已有的归一逻辑：
 * - 「同一首歌」= `@shared/platform-adapter/main/normalize` 的
 *   {@link import("@shared/platform-adapter/main/normalize").getNormKey}（`归一(歌名)|归一(歌手)`）。
 *   这个函数在仓库里就是「判断两条记录是否同一首歌」的既定口径（黑名单匹配、
 *   跨平台去重、聚合歌单去重都在用），它的归一会剥掉括号版本注记、
 *   `live` / `remastered` / `feat.` 这类噪音词、全角与重音差异；
 * - 「同一条目」= `platform:id`，与 `MusicList` 的 `getMusicSelectionKey` 同口径
 *   （不另引 `getMediaPrimaryKey` 的 `platform@id`，免得两个页面用的 key 不同）。
 *
 * ⚠️ **没有身份信息的条目（歌名归一后为空）一律不参与判重**：把两条
 * 「什么都不知道」的记录判成重复，等同于凭空删数据（用户会照着角标去清理）。
 */

import { getNormKey, normalizeTitle } from "@shared/platform-adapter/main/normalize";

/** 能被合并的歌曲 / 条目（结构宽松，`IRemoteSong` 与 `IMusic.IMusicItem` 都天然满足） */
export interface ILikedMergeSongLike {
    /** 来源平台（`wy` / `tx` / `kg` / `qishui` / `bodian` …） */
    platform?: string;
    /** 平台内 id */
    id?: string;
    /** 歌名 */
    title?: string;
    /** 歌手（`/` 分隔的整串） */
    artist?: string;
    /** 专辑名（本任务不参与判重，只透传） */
    album?: string;
    /** 时长（秒，本任务不参与判重） */
    duration?: number;
}

/**
 * 一个平台的「我喜欢」拉取结果（主进程 `ILikedSongsPage` 的宽松版）。
 *
 * 四态原样保留：`available:false`（不支持 / 失败）、`needLogin:true`（未登录）、
 * 正常（`available:true && needLogin:false`）、`whole:false`（只读到一部分）。
 */
export interface ILikedMergePlatformResult<T extends ILikedMergeSongLike = ILikedMergeSongLike> {
    /** 平台 key（**以这个字段为准**做分组，不信任歌曲自带的 platform） */
    platform: string;
    /** 平台是否支持且本次请求成功 */
    available: boolean;
    /** 是否因未登录拿不到 */
    needLogin: boolean;
    /** 是否读全了 */
    whole: boolean;
    /** 平台声明的总数（拿不到时省略） */
    total?: number;
    /** 歌曲（`whole:false` 时只是「读到的部分」） */
    songs?: readonly T[];
    /** 拉取阶段的错误（桥异常 / 超时）。**非空即视为失败**，忽略 `songs` */
    error?: string;
}

/** 失败原因（与 i18n `like_sync.merge_failed_reason.*` 一一对应） */
export type LikedMergeFailReason = "not_logged_in" | "unsupported" | "failed";

/** 一个失败的平台 */
export interface ILikedMergeFailedPlatform {
    /** 平台 key */
    platform: string;
    /** 失败原因 */
    reason: LikedMergeFailReason;
    /** 附加信息（目前只有错误文本） */
    detail?: string;
}

/** 一个「只读到一部分」的平台 */
export interface ILikedMergePartialPlatform {
    /** 平台 key */
    platform: string;
    /** 实际读到多少首 */
    got: number;
    /** 平台声明总数（拿不到时省略） */
    total?: number;
}

/** 一条被判为重复的条目 */
export interface ILikedMergeMarkedEntry<T extends ILikedMergeSongLike = ILikedMergeSongLike> {
    /** 条目本身（**引用不变**，就是入参数组里的那个对象） */
    song: T;
    /** 条目标识 `platform:id`（与 `MusicList.getMusicSelectionKey` 同口径） */
    key: string;
    /** 「同一首歌」归一键（`归一(歌名)|归一(歌手)`） */
    identityKey: string;
    /** 这一组同名同歌手共有几条（≥2） */
    copies: number;
}

/** `planLikedMerge` 的入参 */
export interface ILikedMergeInput<T extends ILikedMergeSongLike = ILikedMergeSongLike> {
    /** 本地「我喜欢」现有条目（顺序 = 当前展示顺序） */
    local: readonly T[];
    /** 各平台拉取结果（顺序 = 你希望新条目被拼接进来的顺序） */
    platforms: readonly ILikedMergePlatformResult<T>[];
}

/** `planLikedMerge` 的输出（四类 + 部分读取） */
export interface ILikedMergePlan<T extends ILikedMergeSongLike = ILikedMergeSongLike> {
    toAdd: T[];
    existing: T[];
    duplicates: ILikedMergeMarkedEntry<T>[];
    failedPlatforms: ILikedMergeFailedPlatform[];
    partialPlatforms: ILikedMergePartialPlatform[];
}

/**
 * 把可能是任意脏值的字段读成字符串。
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
 * 平台 key 归一（只做 trim + 小写；认识的集合由调用方决定）。
 *
 * @param platform 原始平台标识
 * @returns 归一后的 key（空 → `""`）
 */
function readPlatform(platform: unknown): string {
    return typeof platform === "string" ? platform.trim().toLowerCase() : "";
}

/**
 * 条目标识：`platform:id`（与 `MusicList` 的 `getMusicSelectionKey` 同口径）。
 *
 * 用冒号而不是 `@`（`getMediaPrimaryKey` 的写法）：跨平台重复标记最终要拿这个 key
 * 去和 `MusicList` 行数据对上，口径必须和列表组件一致。
 *
 * @param song 条目
 * @returns 标识（缺字段时退化成 `:id` / `platform:`，不会撞到正常条目）
 */
export function likedEntryKey(song: ILikedMergeSongLike | null | undefined): string {
    return `${readPlatform(song?.platform)}:${readText(song?.id)}`;
}

/**
 * 「同一首歌」归一键：直接复用 `getNormKey`（`归一(歌名)|归一(歌手)`）。
 *
 * 返回 `""` 表示**没有身份信息**，调用方据此不参与判重（不合并、不标记）。
 *
 * ## 判「无身份」的口径：**歌名归一后为空就算没身份**（哪怕歌手有值）
 *
 * `getNormKey` 的归一很激进：整串都是括号内容（`【晴天】`）或全是噪音词
 * （`(Live)` / `(Instrumental)`）的歌名会被抹成空串。此时键退化成 `|歌手`，
 * 于是「同一个歌手的每一首这类歌」都会被判成同一首 —— 那是**凭空判重**。
 * 所以这里额外要求「归一后的歌名非空」：宁可少标几条重复，也不要把不同的歌判成一首
 * （判重之后用户可能会手动清理，误判 = 让人删掉另一首真实存在的歌）。
 *
 * @param song 条目
 * @returns 归一键；无身份时 `""`
 */
export function likedSongIdentityKey(song: ILikedMergeSongLike | null | undefined): string {
    if (!song) {
        return "";
    }
    const title = normalizeTitle(readText(song.title));
    if (!title) {
        // 歌名归一后为空 → 不敢说「这是同一首歌」（见上面的说明）
        return "";
    }
    return getNormKey(readText(song.title), readText(song.artist));
}

/**
 * 在一串条目里挑出「重复」的那些（**同名同歌手的第 2 条起**）。
 *
 * 语义（与产品决策一致）：
 * - 同一身份键的**第 1 条保留**（顺序即优先级：`我喜欢` 是「最新在最前」，所以留最新的那条）；
 * - 其余全部标记（角标 / 清单），**一条都不删**；
 * - 判定不看平台：wy 与 tx 各一条同一首歌 → 后者被标记（跨平台重复）；
 *   同一个平台两条同一首歌（不同 id）→ 后者被标记（「每平台只留一条」）。
 *
 * 复杂度 O(n)，`587` 首量级完全无压力；`Body` 每次列表变化调一次即可。
 *
 * @param items 条目（顺序 = 当前展示顺序）
 * @returns 被标记的条目（**按入参顺序**输出，`song` 引用不变）
 */
export function markDuplicateEntries<T extends ILikedMergeSongLike>(
    items: readonly T[] | null | undefined,
): ILikedMergeMarkedEntry<T>[] {
    const list = (items ?? []).filter((song): song is T => Boolean(song));

    /** 身份键 → { 首次出现的下标, 该组总条数 } */
    const groups = new Map<string, { firstIndex: number; copies: number }>();
    const identities: string[] = [];

    for (let index = 0; index < list.length; index++) {
        const identity = likedSongIdentityKey(list[index]);
        if (!identity) {
            // 没有身份信息：不参与判重（见文件头「凭空删数据」的说明）
            identities.push("");
            continue;
        }
        identities.push(identity);
        const group = groups.get(identity);
        if (group) {
            group.copies += 1;
        } else {
            groups.set(identity, { firstIndex: index, copies: 1 });
        }
    }

    const marked: ILikedMergeMarkedEntry<T>[] = [];
    for (let index = 0; index < list.length; index++) {
        const identity = identities[index];
        if (!identity) {
            continue;
        }
        const group = groups.get(identity);
        if (!group || group.copies < 2 || group.firstIndex === index) {
            continue;
        }
        marked.push({
            song: list[index],
            key: likedEntryKey(list[index]),
            identityKey: identity,
            copies: group.copies,
        });
    }
    return marked;
}

/**
 * 生成合并计划（**无副作用**：不写库、不写 store、不发请求）。
 *
 * ## 判定顺序（每条候选歌走一遍，先命中先返回）
 *
 * 1. `platform:id` 已在本地 → `existing`（一模一样的那条）；
 * 2. 同一平台内**同一首歌**已在本地（不同 id，例如单曲版与专辑版）→ `existing`
 *    —— 这保证「同一首歌在每个平台只保留一条」；
 * 3. 同一平台内**本次批次**里已经有同一首（平台返回重复行）→ `existing`
 *    （静默去重，不新增第二遍）；
 * 4. 其余 → `toAdd`；**跨平台的同一首歌照样新增**（每个平台要有自己那条），
 *    它会在最后的 `duplicates` 里被标记。
 *
 * 另外：同一条 `platform:id` 在本次批次里出现两次时，第二次直接丢弃
 * （那是平台分页重叠产生的**同一行**，不是「重复的歌」，不该进 `duplicates`）。
 *
 * ## 失败平台的判定顺序
 *
 * `error` → `failed`；`needLogin` → `not_logged_in`；`!available` → `unsupported`。
 * 三者互斥且**都不影响其它平台**（单家失败只丢这一家）。
 *
 * @param input 本地条目 + 各平台结果
 * @returns 计划
 */
export function planLikedMerge<T extends ILikedMergeSongLike>(
    input: ILikedMergeInput<T>,
): ILikedMergePlan<T> {
    const local = (input?.local ?? []).filter((song): song is T => Boolean(song));
    const platforms = (input?.platforms ?? []).filter(
        (page): page is ILikedMergePlatformResult<T> => Boolean(page),
    );

    const toAdd: T[] = [];
    const existing: T[] = [];
    const failedPlatforms: ILikedMergeFailedPlatform[] = [];
    const partialPlatforms: ILikedMergePartialPlatform[] = [];

    /** 本地已有的「同一条目」 */
    const localEntryKeys = new Set<string>();
    /** 平台 → 该平台已有的「同一首」身份键（含本地条目与本次新增） */
    const identityByPlatform = new Map<string, Set<string>>();

    const rememberIdentity = (platform: string, identity: string): void => {
        if (!platform || !identity) {
            return;
        }
        const bucket = identityByPlatform.get(platform) ?? new Set<string>();
        bucket.add(identity);
        identityByPlatform.set(platform, bucket);
    };

    for (const song of local) {
        localEntryKeys.add(likedEntryKey(song));
        rememberIdentity(readPlatform(song.platform), likedSongIdentityKey(song));
    }

    /** 本次批次里已经出现过的 `platform:id`（防平台分页重叠） */
    const seenIncoming = new Set<string>();

    for (const page of platforms) {
        const platform = readPlatform(page.platform);
        if (page.error) {
            failedPlatforms.push({ platform, reason: "failed", detail: String(page.error) });
            continue;
        }
        if (page.needLogin) {
            failedPlatforms.push({ platform, reason: "not_logged_in" });
            continue;
        }
        if (!page.available) {
            failedPlatforms.push({ platform, reason: "unsupported" });
            continue;
        }

        const songs = (page.songs ?? []).filter((song): song is T => Boolean(song));
        if (page.whole !== true) {
            partialPlatforms.push({
                platform,
                got: songs.length,
                ...(typeof page.total === "number" && Number.isFinite(page.total)
                    ? { total: page.total }
                    : {}),
            });
        }

        for (const song of songs) {
            const entryKey = likedEntryKey(song);
            if (seenIncoming.has(entryKey)) {
                // 平台自己把同一行返回了两次（分页重叠）：静默丢弃第二次
                continue;
            }
            seenIncoming.add(entryKey);

            if (localEntryKeys.has(entryKey)) {
                existing.push(song);
                continue;
            }

            /**
             * 「同一首歌每平台只留一条」用**歌曲自身 platform** 判定：
             * 适配器返回的 `IRemoteSong` 一定带 `platform`；万一没带就退回页面平台。
             */
            const songPlatform = readPlatform(song.platform) || platform;
            const identity = likedSongIdentityKey(song);
            if (identity && identityByPlatform.get(songPlatform)?.has(identity)) {
                existing.push(song);
                continue;
            }

            toAdd.push(song);
            rememberIdentity(songPlatform, identity);
        }
    }

    /**
     * 重复标记在「合并之后」的全集上算：`local` + `toAdd`。
     * 这样「本地本来就有两条重复」也会被标出来（用户此前手动点♥️留下的），
     * 而不只是标记本次新增的那些。
     */
    const duplicates = markDuplicateEntries<T>([...local, ...toAdd]);

    return { toAdd, existing, duplicates, failedPlatforms, partialPlatforms };
}