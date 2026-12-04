/**
 * @file renderer/core/shuffle-pool/plan.ts
 * @description
 * 抓取计划与标签权重的**纯函数**（零 IO、零 Dexie、零网络，可直接单测）。
 *
 * ## 三件事
 *
 * 1. **拍平标签**：`ISheetTagGroup[]` → `{ platform, tagId, name, group }[]`，
 *    顺手丢掉「全部」这种伪标签（它不是分类，抓它等于「不限分类」，
 *    会把整个广场最热的几张歌单反复抓进来，把池子洗成排行榜）；
 * 2. **排标签**：学到的偏好优先 → 最久没抓的先抓 → 同权重同时间的段内轮转
 *    （保证冷门 / 新标签也能轮到，不至于被前几个高权重标签吃光预算）；
 * 3. **种子 → 标签权重**：把「收藏 + 播放历史」映射成标签的 raw 分
 *    （精确命中为主，**同歌手 × 0.5 兜底** —— 首轮池子小，只靠精确命中会让画像接近 0），
 *    归一化到 -2 ~ 2，并与**用户点出来的权重**混合（绝不覆盖反馈）。
 *
 * ## 权重混合为什么不直接覆盖
 *
 * `weight` 有两个来源：种子（我们算的）和反馈（用户点的）。种子每天重算一次，
 * 用户反馈是**立刻生效且更值钱**的信号。如果每天都被种子覆盖，
 * 用户点过的「不喜欢」第二天就复活了 —— 所以：
 * - 有反馈行（`seedHits === 0` 且 `weight !== 0`）→ **原样保留**；
 * - 上一次也是种子算的（`seedHits > 0`）→ 0.6 新 + 0.4 旧（跟随新口味但别抖）；
 * - 从来没有过 → 直接取种子权重。
 */

import { splitArtists } from "@shared/platform-adapter/main/normalize";
import { POOL } from "./consts";
import { tagKeyOf, type IPoolSongRow, type ISeedSong, type ITagWeightRow } from "./types";
import type { ISheetTagGroup, SheetPlatform } from "@shared/platform-adapter/main/types";

export type { ISeedSong } from "./types";

/**
 * 种子匹配只需要行上的 `key` / `tags` / `song.artist`。
 *
 * `song` 声明成可选结构而不是 `IMusic.IMusicItem`：单测里造「只有 key + tags」的行
 * 不该被要求补齐歌名 / 时长这些与匹配无关的字段。
 */
export type ITagMatchRow = Pick<IPoolSongRow, "key" | "tags"> & {
    song?: { artist?: string };
};

/** 拍平后的标签（抓取计划的最小单元） */
export interface ITagCandidate {
    /** `${platform}:${tagId}` */
    key: string;
    platform: SheetPlatform;
    tagId: string;
    name: string;
    /** 分组名（语种 / 风格 / 场景…） */
    group: string;
}

/** 排序用的权重提示（来自 `tagWeights` 表） */
export interface ITagHint {
    weight: number;
    updatedAt: number;
}

/** 种子累加结果：每个标签的原始分与命中次数 */
export interface ITagRawWeight {
    /** 命中种子的权重之和（≥ 0，种子权重本身非负） */
    raw: number;
    /** 被多少首种子歌命中（也累计权重，解释性用） */
    hits: number;
}

/** 种子算出来的权重（写库前的形态） */
export interface ITagWeightPlan {
    weight: number;
    seedHits: number;
}

/**
 * 把 `weight` 钳进 [-2, 2]。
 *
 * @param value 原始权重
 * @returns 钳制后的权重（非有限数按 0 处理）
 */
export function clampWeight(value: number): number {
    if (!Number.isFinite(value)) {
        return 0;
    }
    if (value < POOL.WEIGHT_MIN) {
        return POOL.WEIGHT_MIN;
    }
    if (value > POOL.WEIGHT_MAX) {
        return POOL.WEIGHT_MAX;
    }
    return value;
}

/**
 * 「全部」类伪标签判定。
 *
 * wy 的标签 id 就是中文名，广场第一项永远是「全部」；tx 的 categoryId
 * 里也有「全部」分组。这类标签必须剔除，否则每轮都在抓同一批最热歌单。
 *
 * @param name 标签展示名
 * @returns 是伪标签时为 true
 */
export function isPseudoTag(name: string): boolean {
    const text = (name ?? "").trim();
    if (!text) {
        return true;
    }
    return text.startsWith("全部") || text === "所有";
}

/**
 * 拍平分组 → 标签候选（剔除伪标签与空 id）。
 *
 * @param platform 平台
 * @param groups 平台返回的分组
 * @returns 候选标签（顺序沿用平台返回顺序）
 */
export function flattenTagGroups(
    platform: SheetPlatform,
    groups: readonly ISheetTagGroup[] | undefined | null,
): ITagCandidate[] {
    const out: ITagCandidate[] = [];
    const seen = new Set<string>();
    for (const group of groups ?? []) {
        const groupName = (group?.name ?? "").trim();
        for (const tag of group?.tags ?? []) {
            const tagId = (tag?.id ?? "").trim();
            const name = (tag?.name ?? "").trim() || tagId;
            if (!tagId || isPseudoTag(name)) {
                continue;
            }
            const key = tagKeyOf(platform, tagId);
            // 同一个标签可能被平台挂在两个分组下（wy 的「怀旧」既在场景也在情感），
            // 只留第一次出现的那条，否则同一标签会被算两个预算。
            if (seen.has(key)) {
                continue;
            }
            seen.add(key);
            out.push({ key, platform, tagId, name, group: groupName });
        }
    }
    return out;
}

/**
 * 段内轮转：让「游标之后」的那一项排到最前面。
 *
 * @param bucket 同 (weight, updatedAt) 的一组候选（已按 key 升序）
 * @param cursor 上一轮最后抓的标签键
 * @returns 轮转后的数组
 */
function rotateBucket(bucket: readonly ITagCandidate[], cursor?: string): ITagCandidate[] {
    if (bucket.length <= 1 || !cursor) {
        return [...bucket];
    }
    const at = bucket.findIndex((item) => item.key === cursor);
    if (at < 0) {
        return [...bucket];
    }
    // 从游标的**下一个**开始：上一轮已经抓到游标，这一轮该轮到它后面的
    return [...bucket.slice(at + 1), ...bucket.slice(0, at + 1)];
}

/**
 * 标签排序（纯函数）。
 *
 * 三级键：
 * 1. `weight` 降序 —— 学到的偏好优先（权重高 = 用户口味所在，先抓它的歌单）；
 * 2. `updatedAt` 升序 —— 同权重里最久没抓的先抓（保证覆盖度轮转）；
 * 3. 同 (weight, updatedAt) 段内按 `tagCursor` 轮转 —— 新标签的
 *    `weight/updatedAt` 都是 0，会全部落在同一段里，靠轮转一个个轮到。
 *
 * 为什么轮转只作用于**同段**而不是整个列表：整表轮转会把一个权重 -1.2
 * （用户明确反感）的标签排到权重 +1.8 前面，等于丢掉了第 1 级键的意义。
 *
 * @param candidates 候选标签
 * @param hints 标签键 → 权重提示（缺失视为 0 / 从未抓过）
 * @param cursor 上一轮游标
 * @returns 排好序的新数组（不改入参）
 */
export function orderTagCandidates(
    candidates: readonly ITagCandidate[],
    hints: ReadonlyMap<string, ITagHint> | undefined,
    cursor?: string,
): ITagCandidate[] {
    const decorated = candidates.map((candidate) => {
        const hint = hints?.get(candidate.key);
        return {
            candidate,
            weight: Number.isFinite(hint?.weight) ? (hint as ITagHint).weight : 0,
            updatedAt: Number.isFinite(hint?.updatedAt) ? (hint as ITagHint).updatedAt : 0,
        };
    });
    decorated.sort((a, b) => {
        if (b.weight !== a.weight) {
            return b.weight - a.weight;
        }
        if (a.updatedAt !== b.updatedAt) {
            return a.updatedAt - b.updatedAt;
        }
        // key 升序：让「同段」的分组边界稳定，也让轮转有确定的起点
        return a.candidate.key < b.candidate.key ? -1 : a.candidate.key > b.candidate.key ? 1 : 0;
    });

    const out: ITagCandidate[] = [];
    let start = 0;
    while (start < decorated.length) {
        let end = start + 1;
        while (
            end < decorated.length &&
            decorated[end].weight === decorated[start].weight &&
            decorated[end].updatedAt === decorated[start].updatedAt
        ) {
            end += 1;
        }
        const bucket = decorated.slice(start, end).map((item) => item.candidate);
        out.push(...rotateBucket(bucket, cursor));
        start = end;
    }
    return out;
}

/**
 * 多平台列表交叉合并（wy[0], tx[0], wy[1], tx[1]…）。
 *
 * 为什么不直接拼起来：拼起来等于「先跑完 wy 再跑 tx」，
 * 预算一旦被 wy 用完，tx 一个歌单都抓不到（反之亦然）。
 * 交叉后两家都按自己的排序公平消耗预算，某一家标签少也不会饿死另一家。
 *
 * @param lists 每个平台一份已排好序的候选
 * @returns 交叉合并后的候选
 */
export function interleaveTagCandidates(
    lists: readonly (readonly ITagCandidate[])[],
): ITagCandidate[] {
    const out: ITagCandidate[] = [];
    const longest = lists.reduce((max, list) => Math.max(max, list.length), 0);
    for (let i = 0; i < longest; i += 1) {
        for (const list of lists) {
            if (i < list.length) {
                out.push(list[i]);
            }
        }
    }
    return out;
}

/**
 * 播放次数 → 种子权重（`min(1, 次数/3)`）。
 *
 * 为什么除以 3：听 1 次可能只是试听，听满 3 次基本能确认「这是我喜欢的」；
 * 超过 3 次不再加权，避免单曲循环把整晚的画像带偏。
 *
 * @param playCount 播放次数
 * @returns 0 ~ 1
 */
export function seedWeightOfPlayCount(playCount: number): number {
    if (!Number.isFinite(playCount) || playCount <= 0) {
        return 0;
    }
    return Math.min(1, playCount / POOL.SEED_PLAYS_FOR_FULL);
}

/**
 * 合并种子（同一首歌可能既是收藏又被播过 → 取较大权重，不叠加）。
 *
 * 叠加会让「收藏 + 听过 5 次」的歌权重飙到 2.0，把一颗种子当成三颗用。
 *
 * @param seeds 种子列表（可含重复键）
 * @returns 歌曲键 → 权重（0 权重的会被丢掉）
 */
export function mergeSeeds(seeds: readonly ISeedSong[]): Map<string, number> {
    const out = new Map<string, number>();
    for (const seed of seeds ?? []) {
        const key = seed?.key;
        const weight = Number.isFinite(seed?.weight) ? seed.weight : 0;
        if (!key || weight <= 0) {
            continue;
        }
        const prev = out.get(key) ?? 0;
        if (weight > prev) {
            out.set(key, weight);
        }
    }
    return out;
}

/**
 * 种子 → 标签 raw 权重（纯函数）。
 *
 * ## 两遍匹配
 *
 * 1. **精确命中**：种子歌的 `key` 就在池子里 → 给它所有标签加满权重
 *    （「收藏的一首华语摇滚」→ `华语` +1、`摇滚` +1）；
 * 2. **同歌手兜底**：`key` 没命中 → 用歌手名去池子里找同歌手的歌，
 *    把这些歌的标签每个加 `weight * 0.5`（去重后加一次）。
 *
 * 为什么必须有第二遍：首轮只抓 60~120 张歌单（几千首），用户收藏几百上千首里
 * 可能只命中几十首 → raw 权重过小 → 归一化后排序近乎随机 → 用户第一晚看不到「懂我」。
 * 同歌手是弱但有效的证据，能把首轮画像救活。
 *
 * 为什么标签要先 `Set` 去重再累加：一位多产歌手名下有几十首歌、几十个标签，
 * 如果按「每首歌加一次」，光靠歌曲数量就能把某个标签刷到 2.0，把真正的偏好盖掉。
 *
 * 两遍的先后顺序有讲究：**先跑完所有精确命中，再跑兜底**。反过来的话，
 * 兜底累积的 raw 会把 `maxRaw` 抬高，精确命中的标签反而被归一化压小。
 *
 * @param seeds 种子（收藏 1.0 / 历史 min(1, n/3)，可带 `artist`）
 * @param songRows 池子里的歌曲行（`key` + `tags`，`song.artist` 用于兜底）
 * @returns 标签键 → `{ raw, hits }`
 */
export function accumulateTagWeights(
    seeds: readonly ISeedSong[],
    songRows: readonly ITagMatchRow[],
): Map<string, ITagRawWeight> {
    const seedWeights = mergeSeeds(seeds);
    const out = new Map<string, ITagRawWeight>();
    if (seedWeights.size === 0) {
        return out;
    }

    /** 精确匹配：歌曲键 → 行 */
    const byKey = new Map<string, ITagMatchRow>();
    /** 兜底索引：归一化歌手名 → 该歌手名下所有歌的标签（**已去重**） */
    const byArtist = new Map<string, Set<string>>();
    for (const row of songRows ?? []) {
        if (!row?.key) {
            continue;
        }
        byKey.set(row.key, row);
        const tags = row.tags ?? [];
        if (tags.length === 0) {
            continue;
        }
        for (const name of splitArtists(row.song?.artist ?? "")) {
            let set = byArtist.get(name);
            if (!set) {
                set = new Set<string>();
                byArtist.set(name, set);
            }
            for (const tag of tags) {
                if (tag) {
                    set.add(tag);
                }
            }
        }
    }

    /**
     * 往结果里加一批标签。
     *
     * @param tags 标签键（已去重）
     * @param weight 每标签加多少
     */
    const addTags = (tags: Iterable<string>, weight: number): void => {
        if (!(weight > 0)) {
            return;
        }
        for (const tag of tags) {
            if (!tag) {
                continue;
            }
            const prev = out.get(tag);
            if (prev) {
                prev.raw += weight;
                prev.hits += 1;
            } else {
                out.set(tag, { raw: weight, hits: 1 });
            }
        }
    };

    // ---- 第一遍：精确命中（必须全部先跑完，见函数头「两遍的先后顺序」） ----
    const matched = new Set<string>();
    for (const [key, weight] of seedWeights) {
        const row = byKey.get(key);
        if (!row) {
            continue;
        }
        matched.add(key);
        addTags(new Set(row.tags ?? []), weight);
    }

    // ---- 第二遍：同歌手兜底 ----
    // `matched` 里没有的 key 才走兜底；再用 `fallbackDone` 挡住「种子数组里同一个 key 出现两次」
    // 造成的重复累加（`mergeSeeds` 只合并了权重，数组本身仍可能重复）。
    const fallbackDone = new Set<string>();
    for (const seed of seeds ?? []) {
        const key = seed?.key ?? "";
        const weight = seedWeights.get(key);
        if (!weight || matched.has(key) || fallbackDone.has(key)) {
            continue;
        }
        fallbackDone.add(key);
        const tags = new Set<string>();
        for (const name of splitArtists(seed.artist ?? "")) {
            for (const tag of byArtist.get(name) ?? []) {
                tags.add(tag);
            }
        }
        addTags(tags, weight * POOL.SEED_ARTIST_FALLBACK_RATIO);
    }

    return out;
}

/**
 * raw 权重归一化到 -2 ~ 2。
 *
 * `weight = 2 * raw / maxRaw`：命中最多的标签拿满 +2，其余按比例。
 * 这样「绝对播放量」不影响权重，只影响**标签之间的相对次序** ——
 * 一个只听 3 首歌的新用户和一个听了 3000 首的老用户，画像幅度一致。
 *
 * @param raw 标签键 → `{ raw, hits }`
 * @returns 标签键 → -2 ~ 2（`maxRaw === 0` 时为空 Map）
 */
export function normalizeTagWeights(
    raw: ReadonlyMap<string, ITagRawWeight>,
): Map<string, number> {
    const out = new Map<string, number>();
    let maxRaw = 0;
    for (const value of raw.values()) {
        if (Number.isFinite(value?.raw) && value.raw > maxRaw) {
            maxRaw = value.raw;
        }
    }
    if (maxRaw <= 0) {
        return out;
    }
    for (const [key, value] of raw) {
        out.set(key, clampWeight((POOL.WEIGHT_SCALE * value.raw) / maxRaw));
    }
    return out;
}

/**
 * 归一化 + 与已有权重混合（写库前的最终计划）。
 *
 * 三条分支见文件头「权重混合为什么不直接覆盖」。
 *
 * @param raw 种子累加结果
 * @param existing 库里已有的标签权重行
 * @returns 标签键 → `{ weight, seedHits }`（只含**种子命中过**的标签）
 */
export function planTagWeights(
    raw: ReadonlyMap<string, ITagRawWeight>,
    existing: readonly ITagWeightRow[],
): Map<string, ITagWeightPlan> {
    const seeds = normalizeTagWeights(raw);
    const byKey = new Map<string, ITagWeightRow>();
    for (const row of existing ?? []) {
        if (row?.key) {
            byKey.set(row.key, row);
        }
    }
    const out = new Map<string, ITagWeightPlan>();
    for (const [key, seedWeight] of seeds) {
        const row = byKey.get(key);
        const hits = raw.get(key)?.hits ?? 0;
        if (!row) {
            out.set(key, { weight: seedWeight, seedHits: hits });
            continue;
        }
        if (row.seedHits > 0) {
            // 上一轮也是种子算的 → 平滑跟随，避免权重一天一跳
            const blended =
                POOL.SEED_BLEND_RATIO * seedWeight +
                (1 - POOL.SEED_BLEND_RATIO) * (Number.isFinite(row.weight) ? row.weight : 0);
            out.set(key, { weight: clampWeight(blended), seedHits: hits });
            continue;
        }
        if (Number.isFinite(row.weight) && row.weight !== 0) {
            // 只有用户反馈过：一个字节都不动
            out.set(key, { weight: clampWeight(row.weight), seedHits: row.seedHits });
            continue;
        }
        out.set(key, { weight: seedWeight, seedHits: hits });
    }
    return out;
}
