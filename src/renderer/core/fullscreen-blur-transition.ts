/**
 * @file renderer/core/fullscreen-blur-transition
 * @description
 * 全应用级的「整个 UI 高模糊 → 等新页面就绪 → 渐变清晰」过渡调度器。
 *
 * ## 命名由来
 * `data-folia-blur` 这个属性名沿用自最初只服务 MD ↔ Folia 切换的
 * `components/FoliaTransitionOverlay`，CSS（同目录 index.scss）也一起沿用：
 * 它对任何普通 DOM 都有效，不局限于 Folia。此处不改名是为了不动已经
 * **真机验收通过**的样式表。
 *
 * ## 为什么是模块级单例，而不是 React 组件内部状态
 * 退出刷歌模式的**窗口还原动画是异步的**（主进程逐帧 380ms），从点击
 * 「返回首页」到 `shuffleActiveStore.setValue(false)`（整壳硬切）之间有一段
 * 清晰画面。要盖住这段，非 React 的 `controller.ts` 必须能在最开头就把 UI
 * 糊住 —— 所以调度器要能被任意模块直接调用，不能藏在组件闭包里。
 *
 * ## 两个触发源（都由常驻组件订阅，互不干扰）
 * - `foliaActiveStore`：MD ↔ F；
 * - `shuffleActiveStore`：常规主页 ↔ 刷歌。
 *
 * 从刷歌页进 F 时 `shuffleActiveStore` 保持 true 不变，退出 F 回刷歌也不变，
 * 两个订阅天然不会同时触发。快速连点由 `token` 仲裁：新过渡接管属性，
 * 旧过渡的所有 timer 会被清空且不再写 DOM。
 *
 * ## 时序
 * ```
 * start ──(同步)──> in      260ms 渐入 blur(56px)
 *   │                  │
 *  260ms            hold     等 ready + minHold（进）/ 固定短 hold（出）
 *   │                  │
 *  ready / release   clear   620ms 渐变清晰
 *   │                  │
 *  620ms            idle     移除属性
 * ```
 *
 * 视觉层全部在 CSS：本模块只写 `<html>` 属性，不渲染任何 DOM。
 */

import type Store from "@/common/store";

/** 渐入高模糊时长（与 SCSS `[data-folia-blur="in"]` 的 transition 对齐） */
const BLUR_IN_MS = 260;
/** 渐变清晰时长（与 SCSS `body` 默认 transition 对齐） */
const CLEAR_MS = 620;
/** 等 ready 的轮询间隔 */
const READY_POLL_MS = 100;
/** 出模式 / release 后的默认短 hold（目标页同步渲染，无加载信号可等） */
const DEFAULT_EXIT_HOLD_MS = 220;
/** 最长保持高模糊：加载失败也不能让界面永久糊住 */
const DEFAULT_MAX_HOLD_MS = 8000;

type Phase = "idle" | "in" | "hold" | "clear";

export interface IBlurTransitionOptions {
    /**
     * 进入新页面时轮询的就绪信号（如 `foliaStageReadyStore` /
     * `shuffleStageReadyStore`）。给了就等它为 true 才清晰；
     * 不给表示「目标页同步渲染」，用 `exitHoldMs` 固定短 hold。
     */
    readyStore?: Store<boolean>;
    /** 进页面时至少保持高模糊这么久（用于覆盖主进程窗口变形动画） */
    minHoldMs?: number;
    /** 最长保持，ready 一直不来也要放行，默认 8s */
    maxHoldMs?: number;
    /** 不给 readyStore 时的固定 hold，默认 220ms */
    exitHoldMs?: number;
    /**
     * 不自动结束，等 `releaseBlurTransition()`。
     * 用于「切换意图已发生、但整壳硬切要等异步窗口动画」的场景（退出刷歌）。
     */
    holdUntilRelease?: boolean;
}

export interface IBlurReleaseOptions {
    /** release 后再保持这么久才清晰，默认 220ms */
    holdMs?: number;
}

let phase: Phase = "idle";
let token = 0;
let timers: ReturnType<typeof setTimeout>[] = [];

/** 统一写 `<html>` 属性：CSS 是唯一真相 */
function applyPhase(next: Phase): void {
    phase = next;
    // Node 单测环境可能没有 document；生产环境（渲染层）一定有
    const root = typeof document === "undefined" ? null : document.documentElement;
    if (!root) {
        return;
    }
    if (next === "idle") {
        delete root.dataset.foliaBlur;
    } else {
        root.dataset.foliaBlur = next;
    }
}

function clearTimers(): void {
    timers.forEach((id) => clearTimeout(id));
    timers = [];
}

/** 每个 timer 都带 token：旧过渡的回调即使没被清掉，也不会再写 DOM */
function later(fn: () => void, ms: number, currentToken: number): void {
    const id = setTimeout(() => {
        if (currentToken !== token) {
            return;
        }
        fn();
    }, ms);
    timers.push(id);
}

/** 进入渐变清晰；幂等（轮询、兜底、release 都可能调它） */
function finish(currentToken: number): void {
    if (currentToken !== token || phase === "clear" || phase === "idle") {
        return;
    }
    clearTimers();
    applyPhase("clear");
    later(() => applyPhase("idle"), CLEAR_MS, currentToken);
}

/**
 * 开始一次整页模糊过渡。任何一次调用都会抢占当前过渡（token 仲裁）。
 *
 * ⚠️ 必须同步调用：`Store.setValue()` 的 `onValueChange` 早于 React 整壳硬切
 * render，浏览器绘制第一帧时属性已经在 `<html>` 上，用户看不到未模糊的硬切。
 */
export function startBlurTransition(options: IBlurTransitionOptions = {}): void {
    const currentToken = ++token;
    clearTimers();
    applyPhase("in");

    later(() => {
        applyPhase("hold");

        // 意图已发生、硬切未到：只留一个兜底，等 release
        if (options.holdUntilRelease) {
            later(
                () => finish(currentToken),
                options.maxHoldMs ?? DEFAULT_MAX_HOLD_MS,
                currentToken,
            );
            return;
        }

        // 目标页同步渲染：固定短 hold 后清晰
        if (!options.readyStore) {
            later(
                () => finish(currentToken),
                options.exitHoldMs ?? DEFAULT_EXIT_HOLD_MS,
                currentToken,
            );
            return;
        }

        // 目标页要等加载：轮询 ready，同时满足最小 hold
        const holdSince = Date.now();
        const minHoldMs = options.minHoldMs ?? 0;
        const poll = () => {
            const ready = options.readyStore?.getValue() ?? false;
            const heldLongEnough = Date.now() - holdSince >= minHoldMs;
            if (ready && heldLongEnough) {
                finish(currentToken);
                return;
            }
            later(poll, READY_POLL_MS, currentToken);
        };
        later(poll, READY_POLL_MS, currentToken);
        later(
            () => finish(currentToken),
            options.maxHoldMs ?? DEFAULT_MAX_HOLD_MS,
            currentToken,
        );
    }, BLUR_IN_MS, currentToken);
}

/**
 * 放行一个 `holdUntilRelease` 的过渡（整壳硬切已经发生）。
 *
 * 若当前没有进行中的过渡，退化成一次普通的短过渡，保证「进刷歌失败回滚」
 * 等边界路径也能正常收尾，不会出现「切了页面却没过渡」或「永久糊住」。
 */
export function releaseBlurTransition(options: IBlurReleaseOptions = {}): void {
    if (phase === "clear") {
        return;
    }
    if (phase === "idle") {
        startBlurTransition({ exitHoldMs: options.holdMs ?? DEFAULT_EXIT_HOLD_MS });
        return;
    }

    const currentToken = token;
    clearTimers();
    // 渐入还没走完时先让它走完，避免 in → clear 把高模糊直接跳掉
    if (phase === "in") {
        applyPhase("hold");
    }
    later(
        () => finish(currentToken),
        options.holdMs ?? DEFAULT_EXIT_HOLD_MS,
        currentToken,
    );
    later(() => finish(currentToken), DEFAULT_MAX_HOLD_MS, currentToken);
}

/** 立即取消（组件卸载 / HMR / 应用退出） */
export function cancelBlurTransition(): void {
    ++token;
    clearTimers();
    applyPhase("idle");
}

/** 供诊断 / 单测：当前是否处于过渡中 */
export function isBlurTransitionActive(): boolean {
    return phase !== "idle";
}
