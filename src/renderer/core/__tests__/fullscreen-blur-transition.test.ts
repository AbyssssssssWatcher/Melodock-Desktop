/**
 * @file renderer/core/__tests__/fullscreen-blur-transition.test.ts
 * @description
 * 「整个 UI 高模糊 → 等新页面就绪 → 渐变清晰」调度器的契约测试。
 *
 * 这里能离线锁住的是**状态机与 DOM 属性**：阶段顺序、ready 轮询、
 * minHold、token 仲裁、release / cancel。真实观感（blur 是否盖住 webview、
 * 窗口变形时是否糊住）只能真机验收，测不了。
 *
 * 用普通对象冒充 `<html>` 的 dataset，避免单测依赖 DOM / jsdom。
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import Store from "@/common/store";
import {
    cancelBlurTransition,
    isBlurTransitionActive,
    releaseBlurTransition,
    startBlurTransition,
} from "../fullscreen-blur-transition";

/** 冒充 document.documentElement.dataset */
const dataset: Record<string, string | undefined> = {};

const wait = (ms: number): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, ms));

describe("整页模糊过渡调度器", () => {
    beforeEach(() => {
        Object.keys(dataset).forEach((key) => delete dataset[key]);
        (globalThis as any).document = { documentElement: { dataset } };
        // 模块级单例：用例之间必须复位，否则顺序一变就互相污染
        cancelBlurTransition();
    });

    afterEach(() => {
        cancelBlurTransition();
        delete (globalThis as any).document;
    });

    it("start 同步写 in；cancel 立即清空", () => {
        startBlurTransition({ holdUntilRelease: true });
        assert.equal(dataset.foliaBlur, "in");
        assert.equal(isBlurTransitionActive(), true);

        cancelBlurTransition();
        assert.equal(dataset.foliaBlur, undefined);
        assert.equal(isBlurTransitionActive(), false);
    });

    it("固定短 hold：in → hold → clear → idle", async () => {
        // hold 给足 150ms，让检查点避开定时器精度漂移
        startBlurTransition({ exitHoldMs: 150 });
        assert.equal(dataset.foliaBlur, "in");

        await wait(300); // 260 渐入 + 40ms hold，尚未到 150ms
        assert.equal(dataset.foliaBlur, "hold");

        await wait(180); // 总 480ms > 260+150，已进入 clear
        assert.equal(dataset.foliaBlur, "clear");

        await wait(680); // 620ms 渐清晰结束
        assert.equal(dataset.foliaBlur, undefined);
        assert.equal(isBlurTransitionActive(), false);
    });

    it("等 ready：信号为 false 时保持 hold，置 true 后才 clear", async () => {
        const ready = new Store<boolean>(false);
        startBlurTransition({ readyStore: ready, minHoldMs: 0, maxHoldMs: 2000 });

        await wait(420); // 260 渐入 + 一次轮询
        assert.equal(dataset.foliaBlur, "hold");

        ready.setValue(true);
        await wait(150);
        assert.equal(dataset.foliaBlur, "clear");
    });

    it("minHoldMs：ready 已为 true 也要至少保持到最小 hold", async () => {
        const ready = new Store<boolean>(true);
        startBlurTransition({ readyStore: ready, minHoldMs: 300, maxHoldMs: 2000 });

        await wait(400); // 260 渐入 + 140ms hold，还没到 300ms
        assert.equal(dataset.foliaBlur, "hold");

        await wait(250); // hold 超过 300ms
        assert.equal(dataset.foliaBlur, "clear");
    });

    it("holdUntilRelease 不会自己结束，必须 release 放行", async () => {
        startBlurTransition({ holdUntilRelease: true, maxHoldMs: 3000 });

        await wait(320);
        assert.equal(dataset.foliaBlur, "hold");

        releaseBlurTransition({ holdMs: 20 });
        await wait(60);
        assert.equal(dataset.foliaBlur, "clear");
    });

    it("新过渡抢占旧过渡（token 仲裁）", async () => {
        startBlurTransition({ exitHoldMs: 20 });
        // 立刻起第二次：第一次的 20ms timer 不能把属性改成 clear
        const neverReady = new Store<boolean>(false);
        startBlurTransition({ readyStore: neverReady, maxHoldMs: 2000 });

        await wait(320);
        assert.equal(dataset.foliaBlur, "hold");
    });

    it("idle 时 release 退化为一次普通短过渡，不会静默丢过渡", () => {
        releaseBlurTransition({ holdMs: 20 });
        assert.equal(dataset.foliaBlur, "in");
        assert.equal(isBlurTransitionActive(), true);
    });
});
