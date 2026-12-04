/**
 * @file pages/main-page/views/shuffle-view/wheel-switch.ts
 * @description
 * 刷歌页「滚轮切歌」的**纯逻辑**：把一串 `wheel` 事件收敛成「上一首 / 下一首 / 不动作」。
 *
 * ## 两类事件，两套判据（这是这个文件最重要的一件事）
 *
 * 同为 `wheel` 事件，物理来源只有两种，而它们的**幅度分布完全不重叠**：
 *
 * | 来源 | 事件流 | 单事件幅度 |
 * | --- | --- | --- |
 * | 鼠标滚轮 / 触屏两指「格」 | 一格 = 1 个事件（偶尔 2 个） | **100 / 120**（满量程） |
 * | 触控板惯性 / 平滑滚动 | 几十个事件，幅度递减 | 52 → 1，**永远 < 90** |
 *
 * 所以判据按**事件量级**分流，而不是所有事件一律走「累计 + 冷却」：
 *
 * 1. **离散刻度**（`|Δ| >= 90`）：一次满量程就是一个**独立的主动作**。
 *    只检查「离上次触发够不够久」（`NOTCH_GAP_MS = 90`），越过累计与 700ms 冷却。
 *    第一版没分流，用户 300ms 内连推三格只切了 1 首 —— 而那正是最常见的
 *    「跳三首」动作。同一个刻度若被拆成两个间隔 <90ms 的事件，第二个丢弃且**不累计**。
 * 2. **惯性流**（`|Δ| < 90`）：走「累计阈值 60 + 冷却窗 700ms + 方向去抖」。
 *    一次两指滑动会连发几十个事件（`52 41 33 27 ...`），直接在事件里切歌能连跳五六首；
 *    冷却窗用来吞掉惯性最猛的那一段，方向去抖（反向或停顿 ≥180ms 视为新手势）
 *    防止冷却刚过就借着残余惯性再切一首。
 *
 * 两条路都维护同一个 `lastTriggerAt`：一次满量程刻度之后紧跟的惯性尾巴，
 * 仍然会被惯性流那条路自己的冷却窗挡住。
 *
 * ## 为什么把 `now` 做成可注入
 *
 * 冷却 / 间隔 / 停顿全靠时间判断，而单测要精确控制时间轴。注入之后这里没有任何
 * DOM / 定时器依赖，可以在毫秒级把「三连格」「惯性超长」「来回滚」都跑一遍。
 */

/** 默认累计阈值（像素）。触控板的小幅抖动（个位数）永远凑不满 */
export const DEFAULT_WHEEL_THRESHOLD = 60;

/** 默认冷却时长：惯性衰减一般小于 700ms */
export const DEFAULT_WHEEL_COOLDOWN_MS = 700;

/**
 * 默认「停顿」判定：两个事件间隔超过它就算新手势。
 *
 * 取 180ms 而不是更长：正常连续滚动的事件间隔是个位数毫秒，
 * 手停下来再滚通常已经过了 200ms 以上，180 能把「停顿」和「连续」分开，
 * 又不会把慢速连续滚动误判成新手势（那种情况本来也该重新攒阈值）。
 */
export const DEFAULT_WHEEL_SETTLE_MS = 180;

/**
 * 「离散刻度」的幅度下限（像素）。
 *
 * Chromium / Windows 一格滚轮报 100 或 120；macOS 的鼠标滚轮略小但仍是几十上百，
 * 而触控板惯性的单事件幅度从 52 起就一路衰减 —— 90 落在两条分布的**空档**里。
 * 取 90 而不是 100：留给平台差异（某些驱动报 100 的 0.9 倍）。
 */
export const NOTCH_MAGNITUDE = 90;

/**
 * 两个独立刻度之间的最小间隔（毫秒）。
 *
 * 人手连续滚三格，实测间隔 100~200ms；低于 90ms 的重复满量程事件更可能是
 * 「一格被拆成两个事件」或者自由滚轮飞快空转 —— 那种情况只认第一次。
 */
export const NOTCH_GAP_MS = 90;

/** 行模式的换算高度（`deltaMode === 1` 时 `deltaY` 的单位是「行」） */
export const WHEEL_LINE_HEIGHT_PX = 16;

/** 页模式的换算高度（`deltaMode === 2` 时 `deltaY` 的单位是「页」） */
export const WHEEL_PAGE_HEIGHT_PX = 100;

/** 动作：`-1` 上一首 / `1` 下一首 / `0` 不动作 */
export type WheelSwitchAction = -1 | 0 | 1;

/** 构造参数 */
export interface IWheelSwitchOptions {
    /** 累计阈值（默认 {@link DEFAULT_WHEEL_THRESHOLD}） */
    threshold?: number;
    /** 冷却时长（默认 {@link DEFAULT_WHEEL_COOLDOWN_MS}） */
    cooldownMs?: number;
    /** 停顿判定（默认 {@link DEFAULT_WHEEL_SETTLE_MS}） */
    settleMs?: number;
    /** 离散刻度的幅度下限（默认 {@link NOTCH_MAGNITUDE}） */
    notchMagnitude?: number;
    /** 两个独立刻度的最小间隔（默认 {@link NOTCH_GAP_MS}） */
    notchGapMs?: number;
    /** 取当前时间（默认 `Date.now`；单测注入可控时钟） */
    now?: () => number;
}

/** 状态机对外接口 */
export interface IWheelSwitch {
    /**
     * 喂一个 `wheel` 事件的 `deltaY`。
     *
     * ⚠️ 传进来的必须是**像素**：行 / 页模式的事件先用 {@link normalizeWheelDelta}
     * 归一化，否则一行（`deltaY = 3`, `deltaMode = 1`）永远攒不满阈值。
     *
     * @param deltaY 事件的 `deltaY`（像素）
     * @param at 事件时间（毫秒；不传则取注入的 `now()`）
     * @returns `-1` = 上一首、`1` = 下一首、`0` = 不动作
     */
    push(deltaY: number, at?: number): WheelSwitchAction;
    /** 清空状态（页面重新挂载 / 手动重置时用） */
    reset(): void;
}

/**
 * 把 `wheel` 事件的位移归一化成像素。
 *
 * `deltaMode` 是浏览器按平台挑的单位，**同一台机器上不同设备可能不同**：
 * - `0`（`DOM_DELTA_PIXEL`）：像素，Chromium 绝大多数情况；
 * - `1`（`DOM_DELTA_LINE`）：行，Firefox / 部分外接鼠标驱动；
 * - `2`（`DOM_DELTA_PAGE`）：页。
 *
 * 不归一化就直接判定的话，行模式下一格只有 3，既够不上离散刻度（90）
 * 也永远攒不满累计阈值（60）—— 表现是「滚轮完全不能切歌」。
 *
 * @param deltaY 原始 `deltaY`
 * @param deltaMode 原始 `deltaMode`（未知值按像素处理）
 * @returns 像素位移
 */
export function normalizeWheelDelta(deltaY: number, deltaMode = 0): number {
    if (deltaMode === 1) {
        return deltaY * WHEEL_LINE_HEIGHT_PX;
    }
    if (deltaMode === 2) {
        return deltaY * WHEEL_PAGE_HEIGHT_PX;
    }
    return deltaY;
}

/**
 * 创建滚轮切歌状态机。
 *
 * @param options 阈值 / 冷却 / 停顿 / 刻度判据 / 时钟
 * @returns 状态机实例
 */
export function createWheelSwitch(options: IWheelSwitchOptions = {}): IWheelSwitch {
    const threshold = options.threshold ?? DEFAULT_WHEEL_THRESHOLD;
    const cooldownMs = options.cooldownMs ?? DEFAULT_WHEEL_COOLDOWN_MS;
    const settleMs = options.settleMs ?? DEFAULT_WHEEL_SETTLE_MS;
    const notchMagnitude = options.notchMagnitude ?? NOTCH_MAGNITUDE;
    const notchGapMs = options.notchGapMs ?? NOTCH_GAP_MS;
    const now = options.now ?? (() => Date.now());

    /** 惯性流的累计位移（与 `deltaY` 同号） */
    let accumulated = 0;
    /** 当前手势的方向（`0` = 还没有有效事件） */
    let direction: WheelSwitchAction = 0;
    /** 上次触发的时间（`-Infinity` = 从未触发，冷却 / 间隔检查不生效） */
    let lastTriggerAt = Number.NEGATIVE_INFINITY;
    /** 上一个被惯性流接受的正常事件的时间（算「停顿」用） */
    let lastEventAt = Number.NEGATIVE_INFINITY;

    const reset = () => {
        accumulated = 0;
        direction = 0;
        lastTriggerAt = Number.NEGATIVE_INFINITY;
        lastEventAt = Number.NEGATIVE_INFINITY;
    };

    const push = (deltaY: number, at?: number): WheelSwitchAction => {
        // `deltaY` 可能是 0（横向滚动）/ NaN（某些合成事件），直接忽略
        if (!Number.isFinite(deltaY) || deltaY === 0) {
            return 0;
        }

        const time = at ?? now();
        const deltaDirection: WheelSwitchAction = deltaY > 0 ? 1 : -1;

        // ── ① 离散刻度：一次满量程 = 一个独立动作，不受累计与冷却约束 ──
        if (Math.abs(deltaY) >= notchMagnitude) {
            if (time - lastTriggerAt < notchGapMs) {
                // 同一个刻度被拆成多个事件，或自由滚轮飞快空转：
                // 丢弃且**不累计** —— 让它进累计的话，两格就会凑出三次切歌
                return 0;
            }
            // 清了惯性流的累计：上一段（可能是没滚完的半格）到此为止
            accumulated = 0;
            direction = deltaDirection;
            lastTriggerAt = time;
            lastEventAt = time;
            return deltaDirection;
        }

        // ── ② 惯性流：累计阈值 + 冷却窗 ──
        // 冷却窗内整段丢弃：**不累计、不更新时间戳**，残余惯性不该被算进下一次手势
        if (time - lastTriggerAt < cooldownMs) {
            return 0;
        }

        // 新手势：方向反转，或距上一个事件已停顿够久 → 累计值必须归零重新攒
        const isNewGesture =
            direction === 0 ||
            deltaDirection !== direction ||
            time - lastEventAt >= settleMs;

        if (isNewGesture) {
            accumulated = 0;
            direction = deltaDirection;
        }

        accumulated += deltaY;
        lastEventAt = time;

        const reached =
            direction > 0 ? accumulated >= threshold : accumulated <= -threshold;
        if (!reached) {
            return 0;
        }

        // 触发后清零：冷却结束后即使同方向继续滚，也要重新攒满一个阈值
        accumulated = 0;
        lastTriggerAt = time;
        return direction > 0 ? 1 : -1;
    };

    return { push, reset };
}

/* ------------------------------------------------------------- 是否放行滚轮 */

/**
 * 浮层（模式菜单 / 更多菜单 / 评论 / 播放队列）的命中判据。
 *
 * 与 `tsx` 里这些弹层的**类名逐字一致**：滚轮落在它们身上时，原生滚动归弹层，
 * 切歌手势必须让路。放在这里是为了「DOM 判据」与「状态判据」同一个来源，
 * 以后加弹层只改一处。
 */
export const SHUFFLE_WHEEL_OVERLAY_SELECTOR =
    ".shuffle-view--menu, .shuffle-view--menu-mask, .shuffle-more, .shuffle-more--mask, " +
    ".shuffle-comment-sheet, .shuffle-comment-sheet--mask, " +
    ".shuffle-queue-sheet, .shuffle-queue-sheet--mask";

/** {@link shouldIgnoreShuffleWheel} 的入参 */
export interface IWheelSwitchGuardInput {
    /** 当前页面：1 = 封面 / 2 = 全屏歌词（页面二整块让给歌词滚动） */
    page: 1 | 2;
    /** 菜单里的「滚轮切歌」开关 */
    wheelEnabled: boolean;
    /** 有弹层处于打开状态（React 状态，可能比 DOM 慢一帧） */
    overlayOpen?: boolean;
    /** 事件的 `target` 命中了弹层（DOM 判据，即时生效） */
    overlayHit?: boolean;
}

/**
 * 这一记滚轮**是否整段忽略**（不切歌、不喂状态机）。
 *
 * ## 为什么需要它
 *
 * 真机报障：打开「平台模式 / 场景」菜单后滚轮**不滚菜单反而切歌**。
 * 原因很直接 —— 整个刷歌页根节点挂着 `onWheel`，菜单里的滚轮事件一路上冒到根节点，
 * 被当成「换一首」；而菜单里只有场景列表是可滚的，滚在模式区就等于什么都没滚、歌却换了。
 *
 * 判据用**两个来源**（任一命中就让路）：
 * - `overlayOpen`：React 状态，菜单刚点开的那一帧就已经是 true；
 * - `overlayHit`：事件目标的 DOM 祖先命中弹层，不依赖状态更新时序。
 *
 * @param input 页面 / 开关 / 弹层状态
 * @returns `true` = 忽略这记滚轮（让弹层自己滚）
 */
export function shouldIgnoreShuffleWheel(input: IWheelSwitchGuardInput): boolean {
    if (input.page === 2) {
        return true;
    }
    if (!input.wheelEnabled) {
        return true;
    }
    return Boolean(input.overlayOpen || input.overlayHit);
}
