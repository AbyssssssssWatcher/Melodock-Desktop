/**
 * @file artist-view · 请求竞态 / 卸载守卫单测
 * @description
 * 运行：`npx tsx --test src/renderer/pages/main-page/views/artist-view/hooks/__tests__/artist-request-guard.test.ts`
 *
 * 覆盖「数据层要求」的第 4、5 条：
 * - **卸载后不 setState**：`dispose()` 之后任何结果都不许落地；
 * - **竞态**：同一维度上晚到的旧响应必须丢弃。
 *
 * 为什么单独测这个纯对象而不是测 hook：上一版把 `seqRef` / `aliveRef` 埋在 effect 里，
 * 只能靠「跑起来快速切平台」来验证，而且**加平台页签之后原来那套直接失效**——
 * 三家平台的详情是并行预取的，一个全局自增的 seq 会让先回来的那家被后回来的作废。
 * 抽成按 key 发令牌之后，这个行为可以在 Node 里断言。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { createArtistRequestGuard } from "../artist-request-guard";

test("竞态：同一维度上晚到的旧响应被丢弃", () => {
    const guard = createArtistRequestGuard();

    const first = guard.claim("tx:hot");
    // 用户点了重试 / 又触发了一轮，同一维度上有了新令牌
    const second = guard.claim("tx:hot");

    assert.equal(guard.accept("tx:hot", first), false, "旧响应必须丢弃");
    assert.equal(guard.accept("tx:hot", second), true, "最新一轮的响应可以落地");
});

test("竞态：不同维度互不影响（三家平台并行预取不会互相作废）", () => {
    const guard = createArtistRequestGuard();

    const txToken = guard.claim("tx:hot");
    const kwToken = guard.claim("kw:hot");
    const wyToken = guard.claim("wy:hot");

    // kv/wy 的请求先回来，不能因此把 tx 那发在途请求判死
    assert.equal(guard.accept("kw:hot", kwToken), true);
    assert.equal(guard.accept("wy:hot", wyToken), true);
    assert.equal(guard.accept("tx:hot", txToken), true, "别的维度 claim 不该影响本维度");

    // 同一平台的不同分区也是独立维度
    const txAllToken = guard.claim("tx:all");
    assert.equal(guard.accept("tx:hot", txToken), true);
    assert.equal(guard.accept("tx:all", txAllToken), true);
});

test("竞态：伪造 / 过期的令牌一律拒绝", () => {
    const guard = createArtistRequestGuard();
    guard.claim("kw:all");

    assert.equal(guard.accept("kw:all", 0), false, "令牌从 1 开始，0 不是有效令牌");
    assert.equal(guard.accept("kw:all", 99), false, "没发过的令牌不能通过");
    assert.equal(guard.accept("wy:all", 1), false, "这个维度压根没 claim 过");
});

test("卸载：dispose 之后任何结果都不许落地", () => {
    const guard = createArtistRequestGuard();
    const token = guard.claim("tx:hot");
    guard.dispose();

    assert.equal(guard.disposed, true);
    assert.equal(guard.accept("tx:hot", token), false, "卸载后不能 setState");
    // 卸载后新 claim 出来的令牌也不能通过（组件已经没了）
    const afterDispose = guard.claim("tx:hot");
    assert.equal(guard.accept("tx:hot", afterDispose), false);
});

test("卸载：revive 之后恢复接受，且令牌号不回卷（不会和旧请求撞号）", () => {
    const guard = createArtistRequestGuard();
    const first = guard.claim("tx:hot");
    assert.equal(first, 1);

    // StrictMode / 热重载：挂载 → 卸载 → 再挂载
    guard.dispose();
    guard.revive();
    assert.equal(guard.disposed, false);
    assert.equal(guard.accept("tx:hot", first), false, "第一次挂载的在途请求仍然作废");

    const second = guard.claim("tx:hot");
    assert.ok(second > first, "令牌号必须继续递增，否则新旧请求会撞号");
    assert.equal(guard.accept("tx:hot", second), true);
});

test("换歌手：invalidate 作废在途请求，但守卫继续可用", () => {
    const guard = createArtistRequestGuard();
    const staleHot = guard.claim("tx:hot");
    const staleAll = guard.claim("tx:all");

    // 路由参数变了（同一个组件、同一批平台 key）→ 上一个歌手的在途请求必须作废
    guard.invalidate();

    assert.equal(guard.accept("tx:hot", staleHot), false, "上一个歌手的详情不许落进新切片");
    assert.equal(guard.accept("tx:all", staleAll), false);
    assert.equal(guard.disposed, false, "守卫本身还要能继续用");

    // 新歌手重新拉：正常通过
    const freshHot = guard.claim("tx:hot");
    assert.equal(guard.accept("tx:hot", freshHot), true);
});

test("切平台时序：旧平台的响应只落在它自己那一维度，不污染新平台", () => {
    const guard = createArtistRequestGuard();
    /** 模拟页面里「按 platform:section 记令牌」的结果盒子 */
    const landed: string[] = [];

    const txToken = guard.claim("tx:hot");
    // 用户切到 kw（kw 是另一个维度，tx 在途的请求不该被作废）
    const kwToken = guard.claim("kw:hot");

    // kw 先回来
    if (guard.accept("kw:hot", kwToken)) {
        landed.push("kw");
    }
    // tx 后回来：它能落地，但落到的是 tx 那一片，当前视图是 kw，不会串台
    if (guard.accept("tx:hot", txToken)) {
        landed.push("tx");
    }

    assert.deepEqual(landed, ["kw", "tx"], "两家的结果都保留（切回来不用重新拉）");
});
