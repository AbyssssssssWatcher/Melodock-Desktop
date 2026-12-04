/**
 * @file `lx-bridge.resolveMusicUrl` 的 `purpose` 透传单测（T7 / 计划 §3.7-O）
 * @description
 * 渲染层的取址调用一律经 `lx-bridge.resolveMusicUrl` 进主进程编排。计划指出
 * 该方法**缺失 `purpose` 透传**：所有渲染层调用都被编排层当成「用户主动」，
 * 预加载语义只能依赖主进程 `preload-queue.ts` 自行标注。
 *
 * 这里钉住两条契约：
 * | 调用形态 | 透传到主进程的 `purpose` | 编排层语义 |
 * | --- | --- | --- |
 * | 用户播放 / 切歌 / 重试（不传） | `undefined` | 用户主动：命中跨平台负缓存会 `forget` 后强制真搜索 |
 * | 预加载（显式传 `"preload"`） | `"preload"` | 命中负缓存跳过、失败不写负缓存 |
 *
 * ⚠️ 顺序不可调：桩必须在 `../lx-bridge` 之前求值（见桩文件头部说明）。
 *
 * 运行：`npx tsx --test src/renderer/core/media-source/__tests__/lx-bridge-purpose.test.ts`
 */
import test from "node:test";
import assert from "node:assert/strict";

import { resolveStub } from "./helpers/lx-bridge-resolve-stub";
import { resolveMusicUrl } from "../lx-bridge";

/** 造一条最小可取址的歌曲 */
function makeItem(): IMusic.IMusicItem {
    return {
        platform: "qishui",
        id: "abc",
        title: "托期卡纳的晚风",
        artist: "某人",
        album: "某专辑",
        duration: 200,
    } as IMusic.IMusicItem;
}

test("[T7] 用户播放 / 切歌不传 purpose → 透传为 undefined（按用户主动处理）", async () => {
    resolveStub.reset();
    await resolveMusicUrl(makeItem(), "standard", { skipCache: false });
    assert.equal(resolveStub.calls, 1);
    assert.equal(
        resolveStub.lastRequest?.purpose,
        undefined,
        "普通用户点播/切歌绝不能被打上 preload（否则命中负缓存会跳过，用户再点秒失败）",
    );
});

test("[T7] 显式传 purpose:'preload' → 原样透传到主进程请求", async () => {
    resolveStub.reset();
    await resolveMusicUrl(makeItem(), "standard", { purpose: "preload" });
    assert.equal(resolveStub.calls, 1);
    assert.equal(resolveStub.lastRequest?.purpose, "preload", "预加载语义必须能透传到编排层");
});
