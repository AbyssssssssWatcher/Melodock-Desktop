/**
 * @file lx-runtime/main/__tests__/probe-cursor.test.ts
 * @description
 * T4 轮换探测游标单测（计划 §6.4）：
 * - 空候选 → null；
 * - 3 个源连续 `pickCold` 3 次，两两不同（覆盖全部源）；
 * - 达标（`attempts >= minSamples`）的源不再被选；全部达标 → null；
 * - `preferPlatform` 优先自身平台；该平台全暖时回落到全平台最冷；
 * - `attempts` 相同按「最久未调用」优先；
 * - `reset` 清空状态（序号也归零）。
 *
 * 运行：`npx tsx --test src/shared/lx-runtime/main/__tests__/probe-cursor.test.ts`
 */
import test from "node:test";
import assert from "node:assert/strict";

import { DEFAULT_MIN_SAMPLES, ProbeCursor, type IProbeCandidate } from "../probe-cursor";

/** 造一个候选 */
function candidate(sourceId: string, platform: string): IProbeCandidate {
    return { sourceId, platform };
}

const A = candidate("s1::a", "wy");
const B = candidate("s1::b", "tx");
const C = candidate("s1::c", "kg");

test("[T4] 空候选 → null（没有可探测的源）", () => {
    const cursor = new ProbeCursor();
    assert.equal(cursor.pickCold([]), null);
    assert.equal(cursor.pickCold(null as unknown as IProbeCandidate[]), null);
});

test("[T4] 3 个源各 attempts=0：连续 3 次 pickCold 覆盖全部源", () => {
    const cursor = new ProbeCursor();
    const picked: string[] = [];
    // 每次「探测成功 / 失败」都等价于一次 noteAttempt（调用后再挑下一次）
    for (let index = 0; index < 3; index += 1) {
        const target = cursor.pickCold([A, B, C]);
        assert.ok(target, `第 ${index + 1} 次必须挑到探测目标`);
        picked.push(target.sourceId);
        cursor.noteAttempt(target.sourceId);
    }
    assert.deepEqual(
        [...picked].sort(),
        [A.sourceId, B.sourceId, C.sourceId].sort(),
        "连续 3 次必须覆盖全部 3 个源（每个源各 1 次）",
    );
    // 第 4 次：全部 attempts=1，按「最久未调用」回到第一个
    assert.equal(cursor.pickCold([A, B, C])?.sourceId, A.sourceId);
});

test("[T4] attempts 相同按 lastAttemptSeq：最久未调用者优先", () => {
    const cursor = new ProbeCursor();
    // 先让 A、B 各调用一次：B 更新 → A 更冷
    cursor.noteAttempt(A.sourceId);
    cursor.noteAttempt(B.sourceId);
    assert.equal(cursor.pickCold([B, C, A])?.sourceId, C.sourceId, "attempts 少者最冷");
    cursor.noteAttempt(C.sourceId);
    // 三个源 attempts 都是 1；A 最早被调用（seq 最小）→ 应回到 A
    assert.equal(cursor.pickCold([B, C, A])?.sourceId, A.sourceId);
});

test("[T4] 已达标源不选；全部达标 → null（稳态零额外请求）", () => {
    const cursor = new ProbeCursor();
    for (let index = 0; index < DEFAULT_MIN_SAMPLES; index += 1) {
        cursor.noteAttempt(A.sourceId);
    }
    // A 已暖、B 未采样 → 选 B
    assert.equal(cursor.pickCold([A, B])?.sourceId, B.sourceId);

    for (let index = 0; index < DEFAULT_MIN_SAMPLES; index += 1) {
        cursor.noteAttempt(B.sourceId);
    }
    assert.equal(cursor.pickCold([A, B]), null, "全部达到 minSamples 后必须返回 null");
});

test("[T4] minSamples 可覆盖：达标线更低时提前停止探测", () => {
    const cursor = new ProbeCursor();
    cursor.noteAttempt(A.sourceId);
    assert.equal(cursor.pickCold([A, B], { minSamples: 1 })?.sourceId, B.sourceId);
    cursor.noteAttempt(B.sourceId);
    assert.equal(cursor.pickCold([A, B], { minSamples: 1 }), null);
});

test("[T4] preferPlatform 优先自身平台（即使候选顺序在后被选）", () => {
    const cursor = new ProbeCursor();
    // 候选顺序把 tx 放前面；优先平台 wy 的源仍在后，但必须被选中
    assert.equal(cursor.pickCold([B, A], { preferPlatform: "wy" })?.sourceId, A.sourceId);
    // 优先平台没有候选 → 回落全平台最冷
    assert.equal(cursor.pickCold([B, C], { preferPlatform: "wy" })?.sourceId, B.sourceId);
});

test("[T4] preferPlatform 全暖 → 回落到全平台最冷（不空转）", () => {
    const cursor = new ProbeCursor();
    for (let index = 0; index < DEFAULT_MIN_SAMPLES; index += 1) {
        cursor.noteAttempt(A.sourceId);
    }
    cursor.noteAttempt(B.sourceId);
    // wy 平台只有 A 且已暖 → 必须去挑 tx 的 B（attempts=1 < 3），而不是返回 null
    assert.equal(cursor.pickCold([A, B], { preferPlatform: "wy" })?.sourceId, B.sourceId);
});

test("[T4] reset 清空状态（含序号）", () => {
    const cursor = new ProbeCursor();
    cursor.noteAttempt(A.sourceId);
    cursor.noteAttempt(B.sourceId);
    cursor.reset();
    assert.equal(cursor.getAttempts(A.sourceId), 0);
    assert.equal(cursor.getAttempts(B.sourceId), 0);
    assert.deepEqual(cursor.snapshot(), {});
    // 序号归零后仍按候选顺序稳定挑第一个
    assert.equal(cursor.pickCold([B, A])?.sourceId, B.sourceId);
});

test("[T4] 脏候选（空 sourceId / 空平台）被过滤，不参与选择也不抛错", () => {
    const cursor = new ProbeCursor();
    const dirtyId = candidate("   ", "wy");
    const dirtyPlatform = candidate("s1::x", "   ");
    assert.equal(cursor.pickCold([dirtyId]), null);
    assert.equal(cursor.pickCold([dirtyPlatform]), null);
    assert.equal(cursor.pickCold([dirtyId, dirtyPlatform, B])?.sourceId, B.sourceId);
});