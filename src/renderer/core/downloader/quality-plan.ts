/**
 * @file renderer/core/downloader/quality-plan.ts
 * @description
 * 「下载音质设置」→「取源请求参数」的**唯一换算入口**。
 *
 * 纯函数、零依赖（Node 里可直接 import 单测），不碰 window / Dexie / worker。
 *
 * ## 为什么需要这一层
 * 用户的抱怨是「设置里的下载音质和播放页听到的音质对不上」：
 * - 播放：**默认从最高档开始请求**，取不到时由取源服务自己降档（播放设置页因此没有「默认音质」项）；
 * - 下载（旧实现）：**从用户选的那一档开始**，而且自己算一份降档顺序 ——
 *   于是两边第一个请求的档位就不一样，用户下到的音质和听到的不一致，
 *   表现还常常是「下载取不到 / 下载比播放慢」。
 *
 * 这一层只做一件事：把下载侧的「档位意图」换算成一个**请求计划**，
 * 真正的取址交给 `MediaSourceService.fetch` —— 音源顺序、平台优先顺序、档位阶梯
 * **都在服务层内部**（播放和下载共用同一份），在这里重写一遍就会再次分叉。
 */

/**
 * MF 四档，**从低到高**，顺序与 `src/common/constant.ts` 的 `qualityKeys` 严格一致。
 *
 * 这里刻意不 import（`constant.ts` 会牵进别的模块），代价是这份顺序要人工保持一致；
 * 单测用 `qualityKeys` 校验它的顺序，改一边忘了另一边会直接红。
 */
export const QUALITY_TIERS: readonly IMusic.IQualityKey[] = [
    "low",
    "standard",
    "high",
    "super",
];

/**
 * 「自动」档标记。
 *
 * ⚠️ 它**不是** `IMusic.IQualityKey`，只存在于「下载音质」这个设置项里。
 * 千万不要往 `IQualityKey` 里加 —— 那个类型被插件协议、`MF_QUALITY_ANCHOR`、
 * 原生档位映射大量引用，加上它等于给整条链路塞一个不存在的档位。
 */
export const AUTO_QUALITY = "auto";

/** 自动模式的起始档：最高档（与播放默认 `playMusic.defaultQuality = "super"` 一致） */
const AUTO_START_QUALITY: IMusic.IQualityKey = "super";

/** 取不到所选档位时的退让策略（`skip` 只可能来自播放设置） */
export type TQualityFallback = "skip" | "lower" | "higher";

/** 下载音质设置页的五个选项，数组顺序即界面展示顺序 */
export const DOWNLOAD_QUALITY_CHOICES: Array<IMusic.IQualityKey | "auto"> = [
    AUTO_QUALITY,
    "low",
    "standard",
    "high",
    "super",
];

/** 下载取源的请求计划（纯数据，可直接断言） */
export interface IDownloadQualityPlan {
    /** 真正传给 `MediaSourceService.fetch` 的起始档 */
    startQuality: IMusic.IQualityKey;
    /**
     * 降档策略，**永远是播放的那一份**（`playMusic.whenQualityMissing`）。
     *
     * 为什么下载侧不自己带一份：`MediaSourceService` 内部只读播放设置
     * （见 `core/media-source/singleton.ts`），下载页那份「取不到时」曾经是个
     * **不生效的开关** —— 用户设了没反应，比没这个开关更糟，所以那个设置项已删除。
     * 这个字段现在的用途是让调用方看到「即将生效的策略」，与事实一致。
     */
    whenQualityMissing: TQualityFallback;
    /** 是否走「自动」模式（最高优先 + 服务层自动降档） */
    auto: boolean;
}

/**
 * 把配置里的档位值收敛成「合法档位」或 `null`（= 走自动）。
 *
 * 脏数据的来源很现实：老版本备份、手改配置文件、schema 迁移漏项。
 * 这里**不抛异常**，直接回落自动模式 —— 用户最坏也只是拿到「和播放一样」的行为。
 *
 * @param value 配置里的原始值
 * @returns 合法档位；`"auto"` / 缺省 / 非法值一律返回 `null`
 */
function normalizeExplicitTier(
    value: IMusic.IQualityKey | "auto" | undefined | null,
): IMusic.IQualityKey | null {
    if (typeof value !== "string" || !value) {
        return null;
    }
    if (value === AUTO_QUALITY) {
        return null;
    }
    return QUALITY_TIERS.includes(value as IMusic.IQualityKey)
        ? (value as IMusic.IQualityKey)
        : null;
}

/**
 * 收敛「取不到时」策略（只有播放这一份来源）。
 *
 * 缺省 / 脏数据回落到 `"lower"`：这是播放设置里的默认值，
 * 也是用户最能接受的行为（宁可听差一点，也不要干脆没声音）。
 *
 * @param value 播放设置里的原始值
 * @returns 三选一策略
 */
function normalizePlayFallback(value: string | undefined | null): TQualityFallback {
    if (value === "skip" || value === "higher" || value === "lower") {
        return value;
    }
    return "lower";
}

/**
 * 计算下载取源计划。
 *
 * 规则（与播放对齐的唯一真相）：
 * - `defaultQuality === "auto"`（或缺失 / 脏数据）→ 起始最高档 `super`，`auto: true`；
 * - 显式选了档位 → 起始就是那一档，`auto: false`。
 * - **降档策略两边都取播放的那一份**：降档发生在取源服务内部（播放/下载共用），
 *   下载侧单独放一份设置只会变成不生效的死开关。
 *
 * @param config 原始配置值（都允许缺省，函数不抛）
 * @returns 请求计划
 */
export function resolveDownloadQualityPlan(config: {
    defaultQuality?: IMusic.IQualityKey | "auto";
    playWhenQualityMissing?: string;
}): IDownloadQualityPlan {
    const explicitTier = normalizeExplicitTier(config.defaultQuality);
    const whenQualityMissing = normalizePlayFallback(config.playWhenQualityMissing);

    if (!explicitTier) {
        // 自动：和播放完全一致 —— 最高档起步，退让策略沿用播放设置
        return {
            startQuality: AUTO_START_QUALITY,
            whenQualityMissing,
            auto: true,
        };
    }

    // 显式档位：用户明确要的就是这一档，从它开始请求（降档仍按播放设置走）
    return {
        startQuality: explicitTier,
        whenQualityMissing,
        auto: false,
    };
}
