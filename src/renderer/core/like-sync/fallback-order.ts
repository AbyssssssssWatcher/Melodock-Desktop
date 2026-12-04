/**
 * @file renderer/core/like-sync/fallback-order.ts
 * @description
 * 点♥️时「当前平台写不进去（不支持 / 未登录 / 请求失败），就挨个去其它平台找同一首歌再写」的
 * **尝试顺序**，以及由它派生的纯函数。零 IO、零 store —— `node:test` 里可以直接跑。
 *
 * ## ⚠️ 这是**兜底优先级**，不是展示顺序
 *
 * | | 本文件的 {@link LIKE_FALLBACK_ORDER} | `order-liked.ts` 的 `LIKED_TIMELINE_PLATFORM_ORDER` |
 * | --- | --- | --- |
 * | 语义 | 「这首歌在自身平台写不进去时，**按什么顺序去别家找替代**」 | 「合并进本地列表时，各平台**按什么先后被拼接**」 |
 * | 首元素 | `tx`（QQ 音乐：五家里写接口最稳、命中率最高） | `wy`（= 白名单/拉取顺序，先拉的先拼） |
 * | 谁在用 | {@link buildFallbackCandidateOrder} / `fallback-sync.ts` / `like-sync/index.ts` | `order-liked.ts` / `merge-liked.ts` |
 *
 * **两者不许合并、不许互相引用**（两边的单测都锁了这件事）：
 * 一旦互相引用，「改兜底顺序 → 用户列表顺序莫名变化」这种事故就会变成可能。
 * 本文件**不 import `order-liked.ts`**，也**不 import `like-sync/index.ts`**（避免循环依赖）；
 * 平台 key 的联合类型在本地重新定义（取值相同，结构上互相可赋值）。
 *
 * ## 顺序为什么是 QQ → 网易云 → 酷狗 → 汽水 → 波点（产品已拍板，禁止推翻）
 *
 * 1. **QQ 打头**：五家里只有它有稳定的账号写接口（`user/song/like`，幂等 + identity-check），
 *    而且搜索能给出可靠时长（时长是三条件判定的硬门槛）；
 * 2. **网易云第二**：写接口同样成熟（`/weapi/song/like`），但缺 `__csrf` 时会回 `not_logged_in`，
 *    所以排在 QQ 之后；
 * 3. **酷狗 / 汽水 / 波点**：写入能力相对新（酷狗走 `playlist_tracks_add`，汽水/波点是自研桥），
 *    失败面更大，放在后面；
 * 4. **未登录的平台同样要试**（产品决策 ②）：顺序在这里，登录态由**写请求**自己回答
 *    —— 未登录会回 `not_logged_in`，编排层接着试下一个。**不许**在读账号列表时就把它们跳掉：
 *    账号列表可能是脏的（例如 cookie 还在但 `status` 没刷新），跳过等于替用户放弃。
 */

/**
 * 兜底优先级（**不是**展示顺序，见文件头表格）。
 *
 * 产品已拍板：QQ → 网易云 → 酷狗 → 汽水 → 波点。
 *
 * @type {readonly ["tx", "wy", "kg", "qishui", "bodian"]}
 */
export const LIKE_FALLBACK_ORDER = Object.freeze([
    "tx",
    "wy",
    "kg",
    "qishui",
    "bodian",
] as const);

/** 兜底顺序里的平台 key */
export type LikeFallbackPlatform = (typeof LIKE_FALLBACK_ORDER)[number];

/**
 * 归一化一个平台标识：trim + 小写，且必须在 {@link LIKE_FALLBACK_ORDER} 里。
 *
 * @param value 原始平台标识（可能是脏值 / undefined）
 * @returns 合法平台 key，否则 `null`
 */
export function normalizeLikeFallbackPlatform(value: unknown): LikeFallbackPlatform | null {
    if (typeof value !== "string") {
        return null;
    }
    const key = value.trim().toLowerCase();
    return (LIKE_FALLBACK_ORDER as readonly string[]).includes(key)
        ? (key as LikeFallbackPlatform)
        : null;
}

/**
 * 是否是一个兜底平台 key（类型守卫）。
 *
 * @param value 原始值
 * @returns 是否是合法平台 key
 */
export function isLikeFallbackPlatform(value: unknown): value is LikeFallbackPlatform {
    return normalizeLikeFallbackPlatform(value) !== null;
}

/**
 * 一次兜底尝试的**候选顺序**（去重、保序）。
 *
 * 规则（三条，顺序即优先级）：
 * 1. **歌曲自身平台最前** —— 同平台不需要跨平台匹配，便宜且绝不会配错歌；
 * 2. **mirror 次之** —— 「上一次这首歌是在哪家写成功的」；它必须排在
 *    {@link LIKE_FALLBACK_ORDER} 之前，否则「记忆」等于没记（产品决策 ④）；
 * 3. 其余平台严格按 {@link LIKE_FALLBACK_ORDER} 排。
 *
 * 自身平台不在白名单（例如 `kw` / `local`）时**不参与**：调用方根本不会走到这里
 * （见 `like-sync/index.ts` 的说明：只有五家白名单内的平台才谈得上「先试自身」）。
 *
 * `crossTargets` 是**可选**参数（例如单测 / 将来按设置页勾选平台）：它只筛
 * 「**跨平台目标**」（即除自身平台之外的候选），**不筛自身平台** —— 自身平台那次
 * 不叫跨平台匹配，把它筛掉只会让「先试自身」直接失效。不传 = {@link LIKE_FALLBACK_ORDER}。
 *
 * @param input `sourcePlatform` = 歌曲自身平台；`mirrorPlatform` = 记忆里的平台（可为空）；
 *   `crossTargets` = 允许作为跨平台目标的平台（不传 = 全量兜底顺序）
 * @returns 候选平台数组（可能为空 = 一个都试不了）
 */
export function buildFallbackCandidateOrder(input: {
    sourcePlatform?: unknown;
    mirrorPlatform?: unknown;
    crossTargets?: readonly string[];
}): LikeFallbackPlatform[] {
    const source = normalizeLikeFallbackPlatform(input?.sourcePlatform);
    const targets = resolveCrossTargets(input?.crossTargets);
    const mirrorRaw = normalizeLikeFallbackPlatform(input?.mirrorPlatform);
    const mirror = mirrorRaw && targets.includes(mirrorRaw) ? mirrorRaw : null;
    const order: LikeFallbackPlatform[] = [];
    const push = (platform: LikeFallbackPlatform | null): void => {
        if (platform && !order.includes(platform)) {
            order.push(platform);
        }
    };
    push(source);
    // mirror 与自身平台相同时 push 会去重（自身平台已经在最前，语义不变）
    push(mirror);
    for (const platform of targets) {
        push(platform);
    }
    return order;
}

/**
 * 归一化「允许作为跨平台目标」的平台列表。
 *
 * - 不传 / 传空 / 全是脏值 → 回落到 {@link LIKE_FALLBACK_ORDER}（**默认行为不变**）；
 * - 去重、保序（调用方给的先后即优先级）；
 * - 只接受 {@link LIKE_FALLBACK_ORDER} 里认识的平台（不可能拿 `kw` / `mg` 当目标）。
 *
 * @param crossTargets 调用方给的目标列表
 * @returns 归一后的目标列表
 */
export function resolveCrossTargets(
    crossTargets?: readonly string[],
): LikeFallbackPlatform[] {
    if (!Array.isArray(crossTargets) || crossTargets.length === 0) {
        return [...LIKE_FALLBACK_ORDER];
    }
    const out: LikeFallbackPlatform[] = [];
    for (const item of crossTargets) {
        const key = normalizeLikeFallbackPlatform(item);
        if (key && !out.includes(key)) {
            out.push(key);
        }
    }
    return out.length > 0 ? out : [...LIKE_FALLBACK_ORDER];
}

/**
 * 判断某个平台在这次尝试里是「第几顺位」（从 0 开始；不在候选里返回 -1）。
 *
 * 只用于日志 / 诊断：排查「为什么先写了 QQ」时，能一眼看出是 mirror 让它插队的。
 *
 * @param order 候选顺序（{@link buildFallbackCandidateOrder} 的返回值）
 * @param platform 平台 key
 * @returns 下标；不在候选里返回 -1
 */
export function fallbackCandidateRank(
    order: readonly LikeFallbackPlatform[],
    platform: unknown,
): number {
    const key = normalizeLikeFallbackPlatform(platform);
    if (!key) {
        return -1;
    }
    return order.indexOf(key);
}