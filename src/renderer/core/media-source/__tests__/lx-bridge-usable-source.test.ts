/**
 * @file `lx-bridge.hasUsableMusicSource()` 单测（fail-open 契约）
 * @description
 * 运行：`npx tsx --test src/renderer/core/media-source/__tests__/lx-bridge-usable-source.test.ts`
 *
 * ## 为什么这条要单独测
 * ①.5 守卫的判据在**渲染进程**这一层还有一次收口：`lx-bridge.ts` 把主进程的答复
 * 归一成布尔，并且规定「查询失败一律按**有源**处理」。
 *
 * 这条规则是整个修复的安全网：它把「提示文案」和「能不能播」彻底解耦 ——
 * 主进程没起、通道没注册、preload 版本旧，任何一种都不许让用户重新掉回
 * 「什么都播不了」。反之，如果哪天有人把 `catch` 改成 `return false`，
 * 一次 IPC 抖动就会退化成一模一样的回归，而这种代码在类型检查里完全看不出来
 * （`Promise<boolean>` 两种写法都对）。
 *
 * ## 覆盖矩阵
 * | 场景 | 期望 | 用户看到什么 |
 * | --- | --- | --- |
 * | 主进程说「有源」 | `true` | 正常播放 |
 * | 主进程说「没源」 | `false` | 「未导入可用音源」（唯一该拦的情况） |
 * | IPC 同步抛错（无 handler） | `true` | 放行 → 走 WJ-1005/1013 的既有提示 |
 * | IPC 异步 reject（未就绪） | `true` | 同上 |
 * | preload 旧版没这个方法 | `true` | 同上 |
 * | 返回非布尔（协议漂移） | `true` | 同上（只有明确的 `false` 才拦） |
 */
import test from "node:test";
import assert from "node:assert/strict";

// ⚠️ 顺序不可调：桩必须在 `../lx-bridge` 之前求值（见 helpers 文件头部的说明）
import { stub } from "./helpers/lx-bridge-window-stub";
import { hasUsableMusicSource } from "../lx-bridge";

test("[usable][bridge] 主进程说**有源** → true（导入音源之后必须放行）", async () => {
    stub.reset("has-source");

    assert.equal(await hasUsableMusicSource(), true);
    assert.equal(stub.calls, 1, "一次 fetch 只该问一次主进程");
});

test("[usable][bridge] 主进程说**一个可用源都没有** → false（唯一该弹「未导入」的情况）", async () => {
    stub.reset("no-source");

    assert.equal(await hasUsableMusicSource(), false);
    assert.equal(stub.calls, 1);
});

test("[usable][bridge] IPC 同步抛错（通道没注册）→ **true**（fail-open，不许变成新的阻断点）", async () => {
    stub.reset("throw");

    assert.equal(
        await hasUsableMusicSource(),
        true,
        "查询失败必须按「有源」放行：否则一次 IPC 抖动就复现「什么都播不了」",
    );
});

test("[usable][bridge] IPC 异步 reject（主进程还没就绪）→ **true**（fail-open）", async () => {
    stub.reset("reject");

    assert.equal(await hasUsableMusicSource(), true, "主进程还没初始化完时，不能让用户以为没导入音源");
});

test("[usable][bridge] preload 旧版没有这个方法（TypeError）→ **true**（fail-open）", async () => {
    stub.reset("missing-method");

    assert.equal(
        await hasUsableMusicSource(),
        true,
        "主进程与 preload 版本不齐时，宁可放行让真实链路给出 WJ-1005，也不能拦住播放",
    );
});

test("[usable][bridge] 返回非布尔（undefined）→ **true**（只有明确的 false 才判「没源」）", async () => {
    /**
     * 这条钉的是 `lx-bridge.ts` 的 `!== false` 语义。
     *
     * 早期实现写的是 `=== true`，只有**抛错**才 fail-open；协议漂移
     * （handler 返回 `undefined` / `1` / `"true"`）会被判成「没源」→ 拦播放，
     * 与 fail-open 的设计意图不一致（QA 曾把那个现状钉在这里，R3 修完后同步改成期望 `true`）。
     *
     * 现在：**只有主进程明确回答 `false`** 才拦；其余一律放行，让真实链路给出
     * `WJ-1005` / `WJ-1013` 与对应的既有提示。真实风险很低（当前 handler 直接返回
     * `runtime.hasUsableMusicSource(): boolean`），但这类漂移在类型层面完全看不出来，
     * 所以行为契约必须由用例兜住。
     */
    stub.reset("non-boolean");

    assert.equal(
        await hasUsableMusicSource(),
        true,
        "非布尔返回值必须按「有源」放行：按 false 处理会变成「导入了音源却提示未导入」",
    );
});
