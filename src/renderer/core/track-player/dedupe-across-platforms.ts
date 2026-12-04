/**
 * @file renderer/core/track-player/dedupe-across-platforms.ts
 * @description
 * 「跨平台同歌去重」的**纯逻辑**（零 Electron / 零 store / 零 IDB）。
 *
 * ## 为什么单独拆出来
 *
 * `track-player/index.ts` 一 import 就会连带 `window` 上的 preload 模块、`hls.js`、
 * `AudioController`（`HTMLAudioElement`）—— 在 Node 里跑不起来。把「哪些歌是同一首、
 * 合并后队列长什么样」抽成纯函数之后，单测可以覆盖真正的实现
 * （`TrackPlayer.playMusicWithReplaceQueue` 只是它的一层包装）。
 *
 * ## 去重口径（R6）
 *
 * 一次「播放全部 / 整表入队」时，四个平台返回的同一首歌会出现 4 条。
 * 合并键 = **归一歌名 + 歌手集合 + 版本词**，再用 **时长方差（弱证据）** 做最后一道护栏：
 *
 * 1. **归一歌名**：全角转半角、括号统一成半角、去空白、小写。**保留括号内的修饰词**
 *    （`《晴天》` 与 `《晴天 (Live)》` 是两首歌，括号一去掉就会把 Live 版吞掉 ——
 *    历史踩过这个坑，见 `search-view/hooks/search-ranking.ts` 的注释）。
 * 2. **歌手集合**：按 `、 , & / ;` 拆分、各自归一后排序再拼；「同一批人换署名顺序」
 *    会合并，「合唱 vs 独唱」不会。
 * 3. **版本词硬隔离**：`Live / 现场 / 伴奏 / 纯音乐 / Remix / 翻唱 / 钢琴版 …`
 *    命中集合不同就**永不合并**。这是防止「原版和 Live 版被合成一条」的最后一道闸。
 * 4. **时长弱证据**：同一首歌跨平台时长通常一致；若两条都带时长且相差超过
 *    {@link DEFAULT_DURATION_TOLERANCE_SEC} 秒，则判为不同版本（比如 2 分钟剪辑 vs 5 分钟原曲），
 *    不合并。任一条缺时长时不拦截（弱证据，不作为身份）。
 *
 * ## 「内部保留多平台源」
 *
 * 合并后队列里只留 **1 条代表**，但分组里保留 `sources`（该首歌在全部平台的原始条目）。
 * 代表的选择：优先 {@link ICrossPlatformDedupeOptions.preferPlatform} 指定的平台，
 * 否则取该组第一次出现的条目 —— 即「首选自身平台或第一个」。
 * 这样「从 A 平台整表播放」时会播 A 平台的音源，而不是随便挑一个。
 *
 * ## flag 可关
 *
 * `options.enabled === false` 时逐条原样返回（恢复 4 条），供 `playback.dedupeAcrossPlatforms`
 * 一键回退旧行为。
 */

/** 默认的时长方差容差（秒）。弱证据：只有「两条都有时长」时才用它拦截。 */
export const DEFAULT_DURATION_TOLERANCE_SEC = 5;

/**
 * 版本词。命中集合不同 = 不同版本，**永不合并**。
 *
 * 拉丁词（live / inst / remix / dj / cover …）必须带 `\b` 词边界，避免把
 * `Delivery` 里的 `live`、`Instant` 里的 `inst` 误判成版本标记（那会导致
 * 「原版和 Live 版被错误合并」）；中文词按字面匹配即可。
 */
const VERSION_WORD_PATTERN = /\blive\b|现场|演唱会|伴奏|\binstrumental\b|\binst\b|纯音乐|\bremix\b|\bdj\b|片段|翻唱|\bcover\b|钢琴版|吉他版|女声版|男声版|\bacoustic\b|\bkaraoke\b|\bdemo\b|试听|剪辑|铃声版|加快版|放慢版/gi;

/** 选项 */
export interface ICrossPlatformDedupeOptions {
    /** 是否去重（默认 true）。`false` = 原样返回，用于 flag 回退。 */
    enabled?: boolean;
    /** 代表项优先平台（不传则取该组第一个） */
    preferPlatform?: string;
    /** 时长弱证据容差（秒），默认 {@link DEFAULT_DURATION_TOLERANCE_SEC} */
    durationToleranceSec?: number;
}

/** 一个合并分组 */
export interface ICrossPlatformDedupeGroup {
    /** 稳定分组键（仅供调试/测试，不参与业务） */
    key: string;
    /** 该组进队列的代表项 */
    representative: IMusic.IMusicItem;
    /** 该组的全部原始条目（含代表项本身；顺序 = 原始出现顺序） */
    sources: IMusic.IMusicItem[];
}

/** 去重结果 */
export interface ICrossPlatformDedupeResult {
    /** 去重后的队列（每组合并成 1 条，顺序 = 各组首次出现的顺序） */
    items: IMusic.IMusicItem[];
    /** 全部分组（内部保留多平台源） */
    groups: ICrossPlatformDedupeGroup[];
    /** 被合并掉的条目数（去重前 - 去重后） */
    removed: number;
    /** 给定任意原始条目（或同 `platform+id` 的等价对象），返回它所在组的代表项 */
    representativeOf: (item: IMusic.IMusicItem) => IMusic.IMusicItem;
}

/** 有没有身份（`platform` + `id`）：没有的不能参与归一，单独成组 */
function hasIdentity(item?: IMusic.IMusicItem | null): boolean {
    return Boolean(item && String(item.platform ?? "") !== "" && String(item.id ?? "") !== "");
}

/** 全角转半角 + 括号统一 + 去空白 + 小写 */
function normalizeText(text: unknown): string {
    return String(text ?? "")
        // 全角 → 半角
        .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
        // 各类括号统一成半角，避免「（Live）」与「(Live)」被当作不同
        .replace(/[（【\[]/g, "(")
        .replace(/[）】\]]/g, ")")
        .replace(/[\s\u3000]+/g, "")
        .toLowerCase();
}

/** 版本词集合的归一标签（去重、排序后拼接，保证与顺序无关） */
function versionTagOf(text: unknown): string {
    const matched = String(text ?? "").match(VERSION_WORD_PATTERN) ?? [];
    const normalized = matched.map((token) => normalizeText(token)).filter(Boolean);
    return Array.from(new Set(normalized)).sort().join("+");
}

/** 歌手集合（归一后排序拼接；顺序无关） */
function artistSetKeyOf(artist: unknown): string {
    const parts = String(artist ?? "")
        .split(/[、,，&/;；]+/)
        .map((part) => normalizeText(part))
        .filter(Boolean);
    return Array.from(new Set(parts)).sort().join(",");
}

/** 取一个合法的时长（秒）；无效返回 null */
function durationOf(item: IMusic.IMusicItem): number | null {
    const value = Number(item?.duration);
    return Number.isFinite(value) && value > 0 ? value : null;
}

/** 同一个 base 分组内按时长做弱证据聚类 */
function splitByDuration(
    items: IMusic.IMusicItem[],
    toleranceSec: number,
): IMusic.IMusicItem[][] {
    const clusters: IMusic.IMusicItem[][] = [];
    for (const item of items) {
        const dur = durationOf(item);
        let placed = false;
        if (dur !== null) {
            for (const cluster of clusters) {
                const reference = cluster
                    .map(durationOf)
                    .find((value): value is number => value !== null);
                if (reference === undefined) {
                    // 该簇只有缺时长的条目：把带时长的这条也放进去
                    cluster.push(item);
                    placed = true;
                    break;
                }
                if (Math.abs(reference - dur) <= toleranceSec) {
                    cluster.push(item);
                    placed = true;
                    break;
                }
            }
        } else if (clusters.length > 0) {
            // 缺时长的条目挂到首个簇（时长是弱证据，不单独分组）
            clusters[0].push(item);
            placed = true;
        }
        if (!placed) {
            clusters.push([item]);
        }
    }
    return clusters;
}

/**
 * 跨平台同歌去重。
 *
 * @param list 原始歌曲（顺序即各平台原始顺序）
 * @param options 选项（可关闭）
 * @returns 去重结果
 */
export function dedupeAcrossPlatforms(
    list: readonly IMusic.IMusicItem[] | undefined,
    options: ICrossPlatformDedupeOptions = {},
): ICrossPlatformDedupeResult {
    const all = list ?? [];
    const enabled = options.enabled !== false;
    const toleranceSec = options.durationToleranceSec ?? DEFAULT_DURATION_TOLERANCE_SEC;
    const preferPlatform = options.preferPlatform;

    // 关闭 flag：逐条原样返回
    if (!enabled) {
        const groups: ICrossPlatformDedupeGroup[] = all.map((item, index) => ({
            key: `raw:${index}`,
            representative: item,
            sources: [item],
        }));
        const identity = new Map<IMusic.IMusicItem, IMusic.IMusicItem>();
        const byIdRaw = new Map<string, IMusic.IMusicItem>();
        for (const item of all) {
            identity.set(item, item);
            if (hasIdentity(item)) {
                const id = `${item.platform}\u0000${item.id}`;
                if (!byIdRaw.has(id)) {
                    byIdRaw.set(id, item);
                }
            }
        }
        return {
            items: all.slice(),
            groups,
            removed: 0,
            representativeOf: (item) => identity.get(item) ?? byIdRaw.get(`${item?.platform}\u0000${item?.id}`) ?? item,
        };
    }

    // 1) 按「归一歌名 + 版本词 + 歌手集合」分 base 分组
    const baseGroups = new Map<string, IMusic.IMusicItem[]>();
    for (const item of all) {
        // 没有身份的条目无法归一，单独用一个唯一键占位（保证不误合）
        const baseKey = hasIdentity(item)
            ? [
                  normalizeText(item.title),
                  versionTagOf(`${item.title ?? ""} ${item.album ?? ""}`),
                  artistSetKeyOf(item.artist),
              ].join("|")
            : `__noid__:${item?.platform ?? ""}:${item?.id ?? ""}:${Math.random().toString(36).slice(2)}`;
        // 空歌名不参与跨平台合并（避免把一堆「未知歌曲」合成一条）
        const safeKey = hasIdentity(item) && normalizeText(item.title) === ""
            ? `${baseKey}__${item.platform}\u0000${item.id}`
            : baseKey;
        const bucket = baseGroups.get(safeKey) ?? [];
        bucket.push(item);
        baseGroups.set(safeKey, bucket);
    }

    // 2) 每个 base 分组内按时长弱证据再聚类 → 最终分组
    const groupList: ICrossPlatformDedupeGroup[] = [];
    const groupIdOf = new Map<IMusic.IMusicItem, string>();
    let groupSeq = 0;
    for (const [baseKey, bucket] of baseGroups) {
        const clusters = splitByDuration(bucket, toleranceSec);
        for (const cluster of clusters) {
            const key = `${baseKey}#${groupSeq += 1}`;
            const representative =
                (preferPlatform &&
                    cluster.find((item) => String(item.platform ?? "") === preferPlatform)) ||
                cluster[0];
            const group: ICrossPlatformDedupeGroup = {
                key,
                representative,
                sources: cluster,
            };
            groupList.push(group);
            for (const item of cluster) {
                groupIdOf.set(item, key);
            }
        }
    }
    const groupByKey = new Map(groupList.map((group) => [group.key, group] as const));

    // 3) 按原顺序输出（每组第一次出现时输出其代表项）
    const items: IMusic.IMusicItem[] = [];
    const emitted = new Set<string>();
    for (const item of all) {
        const key = groupIdOf.get(item);
        if (!key) {
            // 理论上不会发生（每个 item 都被分到某个 group）
            items.push(item);
            continue;
        }
        if (emitted.has(key)) {
            continue;
        }
        emitted.add(key);
        const group = groupByKey.get(key);
        if (group) {
            items.push(group.representative);
        }
    }

    // 4) 代表项查找（身份优先，再按 platform+id 兜底）
    const identity = new Map<IMusic.IMusicItem, IMusic.IMusicItem>();
    const byId = new Map<string, IMusic.IMusicItem>();
    for (const group of groupList) {
        for (const source of group.sources) {
            identity.set(source, group.representative);
            if (hasIdentity(source)) {
                const id = `${source.platform}\u0000${source.id}`;
                if (!byId.has(id)) {
                    byId.set(id, group.representative);
                }
            }
        }
    }

    return {
        items,
        groups: groupList,
        removed: all.length - items.length,
        representativeOf: (item) => identity.get(item) ?? byId.get(`${item?.platform}\u0000${item?.id}`) ?? item,
    };
}
