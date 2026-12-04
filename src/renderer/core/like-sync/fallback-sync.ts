/**
 * @file renderer/core/like-sync/fallback-sync.ts
 * @description
 * 「点♥️时自身平台写不进去 → 挨个平台找同一首歌再写」的**纯编排**（零 IO，依赖全注入）。
 *
 * ## 一次兜底尝试的完整语义
 *
 * 1. 先按 {@link buildFallbackCandidateOrder} 排候选：**自身平台 → mirror 记忆 → 固定顺序**；
 * 2. 每个候选平台：
 *    - 不是自身平台 → **先匹配**（`matchToPlatform`，内部必须走
 *      `cross-match` 的三条件硬判定：歌名完全相等 + 歌手有交集 + 时长差 ≤15s）；
 *      **匹配不到就跳过这个平台**（绝不"取第一条最像的"）；
 *    - 匹配到（或就是自身平台）→ 写一次 `setSongLiked`；
 * 3. 写成功 → 立刻返回（**不再写第二个平台**：多平台同时收藏会让用户下次取消时
 *    要在好几家挨个取消）；
 * 4. 写失败（`not_logged_in` / `unsupported` / `failed`）→ 记一条 attempt，继续下一个；
 * 5. 全部失败 → 返回一条**合并后的失败结果**（`detail` 以 `fallback_exhausted:` 开头），
 *    由调用方**只提示一次**「这首歌暂时无法同步」。
 *
 * ## 为什么要拆成独立文件
 *
 * - 这里是**纯函数 + 注入**，单测可以精确覆盖「顺序、跳过、mirror 失效、只写一次」，
 *   不用 mock 网络、不用 mock 平台桥；
 * - `like-sync/index.ts` 只负责「开关 / 串行槽位 / 代际号 / 提示」，把编排塞进去会让
 *   那一份已经很难读的并发代码更难读。
 *
 * ## 不在这里做的事（很重要）
 *
 * - **不发提示**：全失败只提示一次的要求由调用方（`like-sync/index.ts` 的 `notify` 分支）
 *   实现；这里连 `notify` 依赖都没有，想弹两次也弹不出来；
 * - **不改本地收藏**：本地写库在更外层（`addMusicToFavorite`）已经成功了，兜底失败
 *   **绝不回滚**。
 */

import type { ISetSongLikedResult } from "@shared/platform-adapter/main/types";

import {
    buildFallbackCandidateOrder,
    normalizeLikeFallbackPlatform,
    type LikeFallbackPlatform,
} from "./fallback-order";
import type { ILikeFallbackMirrorLike } from "./fallback-mirror";

/** 匹配到目标平台的结果 */
export interface ILikeFallbackMatchOutcome {
    /** 匹配到的目标平台歌曲 id；`null` = 没匹配上 */
    matchedId: string | null;
    /** 没匹配上的原因（日志 / 诊断用，**不参与**判定） */
    reason?: string;
}

/**
 * 单次尝试的结果分类。
 *
 * `skipped` 与 `no_match` 都**不是**「平台写失败」：前者是没有匹配能力，
 * 后者是平台上没有这首歌 —— 两者都只影响「下一家」，不影响最终提示的措辞。
 */
export type LikeFallbackAttemptOutcome =
    | "ok"
    | "no_match"
    | "skipped"
    | "not_logged_in"
    | "unsupported"
    | "failed";

/** 一次尝试（诊断 / 单测断言用） */
export interface ILikeFallbackAttempt {
    /** 尝试的平台 */
    platform: LikeFallbackPlatform;
    /** 在候选顺序里的下标（0 = 第一个） */
    rank: number;
    /** 为什么会试它：自身平台 / mirror 记忆 / 固定顺序 */
    origin: "source" | "mirror" | "order";
    /** 结果 */
    outcome: LikeFallbackAttemptOutcome;
    /** 匹配到的目标 id（`ok` / 写失败时有值） */
    matchedId?: string;
    /** 说明（匹配失败原因 / 适配器 detail） */
    detail?: string;
}

/** 编排依赖（全部注入，便于单测） */
export interface IRunLikeFallbackOptions {
    /** 歌曲自身的 key（`platform:id`），mirror 记忆的键 */
    songKey: string;
    /** `true` = 加收藏；`false` = 取消收藏 */
    liked: boolean;
    /** 歌曲自身平台（可能是脏值 / 不在白名单 → 只按固定顺序试） */
    sourcePlatform?: string | null;
    /** 歌曲自身平台上的 id（自身平台那一次尝试直接用它，不做匹配） */
    sourceSongId?: string;
    /**
     * 允许作为**跨平台目标**的平台（可选，不传 = {@link LIKE_FALLBACK_ORDER}）。
     *
     * 只筛「跨平台匹配」的目标，**不筛自身平台**（自身平台不叫跨平台）。
     * 单测 / 将来按设置页勾选平台时用；非法的 key 会被丢掉。
     */
    crossTargets?: readonly string[];
    /** 匹配到目标平台（**必须**是三条件硬判定；返回 null 视为没匹配上） */
    matchToPlatform?: (platform: LikeFallbackPlatform) => Promise<ILikeFallbackMatchOutcome | null | undefined>;
    /** 写一次收藏（由调用方接平台桥；**返回值必须是已归一的结果**） */
    write: (
        platform: LikeFallbackPlatform,
        targetSongId: string,
        isSourcePlatform: boolean,
    ) => Promise<ISetSongLikedResult>;
    /** mirror 记忆（不传 = 不记忆） */
    mirror?: ILikeFallbackMirrorLike | null;
    /**
     * 平台当前是否可用（登出 / 不可用 → 立刻让 mirror 失效）。
     *
     * 不传 = 不探测（只靠写请求的 `not_logged_in` 来失效）。
     */
    isPlatformUsable?: (platform: LikeFallbackPlatform) => boolean | Promise<boolean>;
    /** 每次尝试的回调（日志 / 进度；不传则静默） */
    onAttempt?: (attempt: ILikeFallbackAttempt) => void;
}

/** 编排结果 */
export interface IRunLikeFallbackResult {
    /** 最终结果（`ok` 或 `fallback_exhausted:*` 的合并失败） */
    result: ISetSongLikedResult;
    /** 实际落地的平台（全失败时 = 最后一个尝试过的平台） */
    platform: LikeFallbackPlatform | null;
    /** 所有尝试（按发生顺序） */
    attempts: ILikeFallbackAttempt[];
    /** 是否「全军覆没」 */
    exhausted: boolean;
    /** 这次是否因为「平台不可用 / 未登录 / 不支持」把 mirror 清掉了 */
    mirrorInvalidated: boolean;
}

/**
 * 把一条适配器结果收敛成「一定可判」的形状（**不编造成功**）。
 *
 * 编排层拿到的 `write` 来自 `like-sync/index.ts`（那边已经归一过一次）；
 * 这里再做一层是因为「写接口把 `undefined` / 脏对象丢回来」在第三方桥里真实发生过，
 * 而编排层要拿 `reason` 决定「下一家」和「mirror 要不要失效」。
 *
 * @param raw 桥返回值
 * @returns 归一结果
 */
function readWriteResult(raw: unknown): ISetSongLikedResult {
    const value = raw as Partial<ISetSongLikedResult> | null | undefined;
    if (!value || typeof value !== "object" || typeof value.ok !== "boolean") {
        return { ok: false, reason: "failed", detail: "invalid_result" };
    }
    const reason =
        value.reason === "ok" ||
        value.reason === "not_logged_in" ||
        value.reason === "unsupported" ||
        value.reason === "failed"
            ? value.reason
            : value.ok
              ? "ok"
              : "failed";
    return {
        ok: value.ok,
        reason,
        detail: typeof value.detail === "string" ? value.detail : undefined,
    };
}

/**
 * 把「所有平台都失败」压成一条可读的失败结果。
 *
 * 归因规则（只影响 UI 文案之外的技术日志，用户看到的都是「暂时无法同步」）：
 * - 全部是 `not_logged_in` → `not_logged_in`（最可能的原因：一家都没登录）；
 * - 全部是 `unsupported` → `unsupported`；
 * - 其它（含混合 / 全是匹配失败）→ `failed`。
 *
 * `detail` 保留每一家的结果（`fallback_exhausted:tx=failed,wy=not_logged_in,...`），
 * 排查「为什么这首歌同步不了」时这是唯一线索。
 *
 * @param attempts 所有尝试
 * @returns 合并后的结果
 */
function buildExhaustedResult(
    attempts: readonly ILikeFallbackAttempt[],
): ISetSongLikedResult {
    const writeOutcomes = attempts
        .map((attempt) => attempt.outcome)
        .filter((outcome) => outcome !== "no_match" && outcome !== "skipped");
    let reason: ISetSongLikedResult["reason"] = "failed";
    if (writeOutcomes.length > 0 && writeOutcomes.every((outcome) => outcome === "not_logged_in")) {
        reason = "not_logged_in";
    } else if (writeOutcomes.length > 0 && writeOutcomes.every((outcome) => outcome === "unsupported")) {
        reason = "unsupported";
    }
    return {
        ok: false,
        reason,
        detail: `fallback_exhausted:${attempts
            .map((attempt) => `${attempt.platform}=${attempt.outcome}`)
            .join(",")}`,
    };
}

/**
 * 一个平台「这次尝试」的定位（自身 / mirror / 固定顺序）。
 *
 * @param platform 平台
 * @param source 自身平台（归一后）
 * @param mirrorPlatform mirror 平台（归一后，可为 null）
 * @returns origin
 */
function resolveAttemptOrigin(
    platform: LikeFallbackPlatform,
    source: LikeFallbackPlatform | null,
    mirrorPlatform: LikeFallbackPlatform | null,
): ILikeFallbackAttempt["origin"] {
    if (source && platform === source) {
        return "source";
    }
    if (mirrorPlatform && platform === mirrorPlatform) {
        return "mirror";
    }
    return "order";
}

/**
 * 跑一次兜底编排（**永不 reject**）。
 *
 * @param options 编排依赖
 * @returns 编排结果（`attempts` 里能看到每一次尝试的结论）
 */
export async function runLikeFallbackSync(
    options: IRunLikeFallbackOptions,
): Promise<IRunLikeFallbackResult> {
    const attempts: ILikeFallbackAttempt[] = [];
    const record = (attempt: ILikeFallbackAttempt): void => {
        attempts.push(attempt);
        try {
            options.onAttempt?.(attempt);
        } catch {
            // 诊断回调失败与「同步」无关
        }
    };

    const source = normalizeLikeFallbackPlatform(options?.sourcePlatform);
    const sourceSongId =
        typeof options?.sourceSongId === "string" ? options.sourceSongId.trim() : "";
    const liked = options?.liked === true;
    const songKey = String(options?.songKey ?? "").trim();
    const mirror = options?.mirror ?? null;

    /** mirror 是否在这次被判定失效（登出 / 不支持 / 过期） */
    let mirrorInvalidated = false;

    /** ① 取记忆：过期 / 平台不可用 → 当场失效，回到正常顺序 */
    let mirrorPlatform: LikeFallbackPlatform | null = null;
    if (mirror && songKey) {
        const entry = mirror.get(songKey);
        if (entry) {
            let usable = true;
            if (typeof options.isPlatformUsable === "function") {
                try {
                    usable = (await options.isPlatformUsable(entry.platform)) !== false;
                } catch {
                    // 探不到 = 不知道；不要据此清掉记忆（写请求会给出真实答案）
                    usable = true;
                }
            }
            if (usable) {
                mirrorPlatform = entry.platform;
            } else {
                mirror.forget(songKey);
                mirrorInvalidated = true;
            }
        }
    }

    /** ② 排候选：自身平台 → mirror → 固定顺序（`crossTargets` 可覆盖「跨平台目标」集合） */
    const order = buildFallbackCandidateOrder({
        sourcePlatform: source,
        mirrorPlatform,
        ...(options?.crossTargets ? { crossTargets: options.crossTargets } : {}),
    });

    /** ③ 依次尝试（**一次成功即止**：多平台同时收藏会让取消变麻烦） */
    let lastPlatform: LikeFallbackPlatform | null = null;
    for (let index = 0; index < order.length; index += 1) {
        const platform = order[index];
        const rank = index;
        const origin = resolveAttemptOrigin(platform, source, mirrorPlatform);
        const isSourcePlatform = origin === "source";
        lastPlatform = platform;

        /** 目标 id：自身平台直接用原 id；跨平台必须先硬匹配 */
        let targetSongId = "";
        if (isSourcePlatform) {
            targetSongId = sourceSongId;
        } else {
            if (typeof options.matchToPlatform !== "function") {
                record({
                    platform,
                    rank,
                    origin,
                    outcome: "skipped",
                    detail: "no_matcher",
                });
                continue;
            }
            let matched: ILikeFallbackMatchOutcome | null | undefined = null;
            try {
                matched = await options.matchToPlatform(platform);
            } catch (error) {
                matched = {
                    matchedId: null,
                    reason: `match_error:${error instanceof Error ? error.message : String(error)}`,
                };
            }
            const matchedId = typeof matched?.matchedId === "string" ? matched.matchedId.trim() : "";
            if (!matchedId) {
                // 匹配不到（歌名/歌手/时长任一条不满足，或平台上压根没有这首歌）→ 跳过这家。
                // ⚠️ 这里**不许**退化成「用歌名相近的那个 id」：给错的歌点♥️是历史事故。
                record({
                    platform,
                    rank,
                    origin,
                    outcome: "no_match",
                    detail: matched?.reason ?? "matched_id_missing",
                });
                // 记忆里那家已经匹配不到了 → 这条记忆不再可用（否则每次点♥️都白搜一遍）
                if (mirror && songKey && platform === mirrorPlatform) {
                    mirror.forget(songKey);
                    mirrorInvalidated = true;
                }
                continue;
            }
            targetSongId = matchedId;
        }

        if (!targetSongId) {
            // 自身平台但 id 是脏值：没什么可写的（调用方一般已经在更外层挡掉了）
            record({ platform, rank, origin, outcome: "skipped", detail: "empty_target_id" });
            continue;
        }

        let result: ISetSongLikedResult;
        try {
            result = readWriteResult(await options.write(platform, targetSongId, isSourcePlatform));
        } catch {
            result = { ok: false, reason: "failed", detail: "write_threw" };
        }

        if (result.ok) {
            record({ platform, rank, origin, outcome: "ok", matchedId: targetSongId });
            /** ④ 成功：只更新记忆，不需要任何提示（提示由调用方做一次） */
            if (mirror && songKey) {
                if (liked) {
                    if (isSourcePlatform) {
                        // 原平台自己写成功了 → 「上次落地在哪」已经没有意义
                        mirror.forget(songKey);
                    } else {
                        mirror.remember({ songKey, platform, songId: targetSongId });
                    }
                } else if (platform === mirrorPlatform) {
                    // 取消收藏把记忆里那家清掉了 → 记忆失效（否则下次点♥️会以为还在）
                    mirror.forget(songKey);
                }
            }
            return {
                result,
                platform,
                attempts,
                exhausted: false,
                mirrorInvalidated,
            };
        }

        /** ⑤ 失败：记一条，按需失效 mirror，继续下一家 */
        record({
            platform,
            rank,
            origin,
            outcome: result.reason === "ok" ? "failed" : result.reason,
            matchedId: targetSongId,
            detail: result.detail,
        });
        if (
            mirror &&
            songKey &&
            platform === mirrorPlatform &&
            (result.reason === "not_logged_in" || result.reason === "unsupported")
        ) {
            // 记忆里那家**登出了 / 能力没了** → 立刻作废（下次别再白试一次）。
            // ⚠️ 只在该平台**自己**失败时才清：别家失败不能拿来否定记忆。
            mirror.forget(songKey);
            mirrorInvalidated = true;
        }
    }

    /** ⑥ 全失败：一条合并结果（提示次数由调用方保证只有一次） */
    return {
        result: buildExhaustedResult(attempts),
        platform: lastPlatform,
        attempts,
        exhausted: true,
        mirrorInvalidated,
    };
}