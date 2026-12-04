/**
 * @file renderer/core/folia/library-publish.ts
 * @description 「这份曲库快照要不要通知 Folia 刷新」的**纯逻辑**（可离线单测）。
 *
 * ## 为什么「要不要通知」不能绑在「哪一代聚合负责补推」上
 *
 * 第一版把通知写成了「迟到补推（`onLate`）才通知」，又用一个代数标记
 * （`latePublishToken`）去重，结果 QA 找到一个真实的静默失败竞态：
 *
 * ```
 * t=0.0  进 F      → 聚合 gen1（token=1），1.2s 没等到虚拟歌单 → 先推「只有本地歌单」
 * t=4.8  点开资料库 → 聚合 gen2（token=2），预算截止 6.0s
 * t=5.0  虚拟歌单落地 → gen2 **在预算内**拿到值（不触发 onLate）→ 推了完整快照但 refresh=false
 *        gen1 的 onLate 也在这一刻触发，却因为 token(1) !== 最新(2) 被抑制
 * → 主进程快照是对的，但**一次通知都没发**，用户眼前的资料库仍只有本地歌单。
 * ```
 *
 * 症状与缺陷 A 完全同类（数据到了、页面不知道），所以判据必须改成**与代次无关的事实**：
 * **这一份快照里有没有上次没推过的歌单 id**。有 = 页面缺了东西 = 通知；没有 = 不用通知。
 *
 * ## 为什么按 id 集合做差，而不是「上次有几张」
 *
 * 首屏快照本来就有 5 张本地歌单（真机日志：`曲库快照已推送：5 张歌单 / 2016 首歌`），
 * 所以「上次是 0 张」永远不成立；必须比较 id 集合：`{本地 5 张}` → `{本地 5 张 + 日推 + 刷歌}`
 * 里多出来的那两个 id 才是「页面还没见过的内容」。
 *
 * ## 代数标记还留着，但只干一件事
 *
 * {@link createGenerationGuard} 现在**只**用来抑制「过期代」的重复推送（同一个补推被
 * 两代各推一次没有意义），**不参与**「要不要通知」的判断 —— 这正是这次 bug 的分界线。
 */

/** 曲库快照里与判定相关的最小形状（结构类型，单测可以直接造对象） */
export interface ILibrarySnapshotShape {
    playlists?: ReadonlyArray<{ id?: unknown }>;
}

/**
 * 取快照里可用的歌单 id 列表。
 *
 * 依据：`library-snapshot.ts` 构造快照时 `playlists.push({ id: seed.id, name, cover, songIds })`，
 * 主键字段名就是 `id`（`pl:daily` / `pl:shuffle` / `pl:<sheetId>`）。这里过滤掉空 id
 * 并**去重**（首尾空白也归一），免得脏数据把「新增」判成命中。
 *
 * @param snapshot 快照（可为 null）
 * @returns 非空且唯一的字符串 id 列表（保持首次出现顺序）
 */
export function playlistIdsOf(snapshot: ILibrarySnapshotShape | null | undefined): string[] {
    const playlists = snapshot?.playlists ?? [];
    const seen = new Set<string>();
    const ids: string[] = [];
    for (const playlist of playlists) {
        const id = typeof playlist?.id === "string" ? playlist.id.trim() : "";
        if (!id || seen.has(id)) {
            continue;
        }
        seen.add(id);
        ids.push(id);
    }
    return ids;
}

/** 歌单 id 的记录器 */
export interface IPlaylistIdTracker {
    /**
     * 记一份快照，返回**上次没出现过**的 id。
     *
     * @param ids 本次快照的歌单 id
     * @returns 新增 id（首次调用恒为空：没有基线就谈不上「新增」）
     */
    commit(ids: readonly string[]): string[];
    /** 丢弃基线（单测 / 退出 F 模式时复位） */
    reset(): void;
}

/**
 * 创建歌单 id 记录器。
 *
 * @returns 记录器
 */
export function createPlaylistIdTracker(): IPlaylistIdTracker {
    let last: Set<string> | null = null;
    return {
        commit(ids) {
            const current = new Set<string>();
            const added: string[] = [];
            const baseline = last;
            for (const raw of ids) {
                const id = String(raw ?? "").trim();
                if (!id || current.has(id)) {
                    continue;
                }
                current.add(id);
                if (baseline !== null && !baseline.has(id)) {
                    added.push(id);
                }
            }
            last = current;
            return added;
        },
        reset() {
            last = null;
        },
    };
}

/** 代次守卫 */
export interface IGenerationGuard {
    /** 开一代：返回这一代的 token（递增） */
    next(): number;
    /** 这一代是否仍是最新的一代 */
    isCurrent(token: number): boolean;
}

/**
 * 创建代次守卫（只用于抑制过期代的重复推送）。
 *
 * @returns 守卫
 */
export function createGenerationGuard(): IGenerationGuard {
    let current = 0;
    return {
        next() {
            current += 1;
            return current;
        },
        isCurrent(token) {
            return token === current;
        },
    };
}

/** 一次推送的裁决结果 */
export interface ILibraryPublishDecision {
    /** 是否通知资料库页刷新 */
    refresh: boolean;
    /** 本次新增的歌单 id（写日志 / 断言用） */
    newPlaylistIds: string[];
    /** 本次快照的歌单 id（调试用） */
    playlistIds: string[];
}

/** 推送裁决的输入 */
export interface ILibraryPublishInput {
    snapshot: ILibrarySnapshotShape | null | undefined;
    tracker: IPlaylistIdTracker;
    /** 调用方显式要求通知（目前只有「手动刷新后重推」这类场景会用到） */
    forceRefresh?: boolean;
}

/**
 * 裁决「这份快照要不要通知 Folia 刷新」。
 *
 * @param input 快照 + 记录器 + 显式要求
 * @returns 裁决结果
 */
export function decideLibraryPublishRefresh(input: ILibraryPublishInput): ILibraryPublishDecision {
    const playlistIds = playlistIdsOf(input.snapshot);
    const newPlaylistIds = input.tracker.commit(playlistIds);
    return {
        refresh: input.forceRefresh === true || newPlaylistIds.length > 0,
        newPlaylistIds,
        playlistIds,
    };
}
