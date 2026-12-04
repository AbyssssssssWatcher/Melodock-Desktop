/**
 * @file __tests__/auth-failure.test.ts
 * @description
 * 判定表单测（T23 验收 7：wy/tx 各 ≥3 个错误码用例）。
 *
 * 运行：`npx tsx --test src/shared/platform-auth/main/__tests__/auth-failure.test.ts`
 *
 * 用例来源：T03 实测（`docs/spike-auth-findings.md` §4）。
 * 特别注意最后两条「顺序保护」用例 —— 它们锁住的是判定函数的**优先级**，
 * 而不是单个错误码；否则将来有人重排 if 分支会静默改变行为。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { VERDICT_ACTION, classifyResponse, isAuthFailure } from "../auth-failure";

// ---------------------------------------------------------------------------
// 网易云（≥3 个用例）
// ---------------------------------------------------------------------------

test("wy: 账号接口 code 200 但 account=null → authFailed（最强判据）", () => {
    assert.equal(classifyResponse("wy", { status: 200, code: 200, account: null, profile: null }), "authFailed");
});

test("wy: code 301「获取用户信息失败」→ authFailed", () => {
    assert.equal(classifyResponse("wy", { status: 200, code: 301 }), "authFailed");
});

test("wy: code -460 请求频繁 → rateLimited（不是 authFailed！）", () => {
    assert.equal(classifyResponse("wy", { status: 200, code: -460 }), "rateLimited");
    assert.equal(isAuthFailure("wy", { status: 200, code: -460 }), false);
});

test("wy: code 405 操作频繁 → rateLimited（与 -460 同级，不能当成接口异常）", () => {
    // 实测：`/api/search/get/web` 连打 12 次就回 `code:405 "操作频繁，请稍候再试"`，
    // **HTTP 状态仍是 200**；以前落到 `unknown`，上层会抛「接口异常，稍后再试」，
    // 与「接口真的坏了」无法区分（曾让一次应用内排查误判半小时）。
    assert.equal(classifyResponse("wy", { status: 200, code: 405 }), "rateLimited");
    assert.equal(isAuthFailure("wy", { status: 200, code: 405 }), false);
});

test("wy: code 404 资源不存在 → headerOrParam（不是鉴权失败）", () => {
    assert.equal(classifyResponse("wy", { status: 200, code: 404 }), "headerOrParam");
});

test("wy: code 200 正常 → ok", () => {
    assert.equal(classifyResponse("wy", { status: 200, code: 200 }), "ok");
});

test("wy: -462 / 401 / -447 → authFailed", () => {
    assert.equal(classifyResponse("wy", { status: 200, code: -462 }), "authFailed");
    assert.equal(classifyResponse("wy", { status: 200, code: 401 }), "authFailed");
    assert.equal(classifyResponse("wy", { status: 200, code: -447 }), "authFailed");
});

test("wy: 未识别码 → unknown（不误判为失败）", () => {
    assert.equal(classifyResponse("wy", { status: 200, code: 12345 }), "unknown");
});

// ---------------------------------------------------------------------------
// QQ 音乐（≥3 个用例）
// ---------------------------------------------------------------------------

test("tx: code 0 + subcode 1（invalid referer）→ headerOrParam，绝不能判 authFailed", () => {
    const verdict = classifyResponse("tx", { status: 200, code: 0, subcode: 1 });
    assert.equal(verdict, "headerOrParam");
    assert.equal(isAuthFailure("tx", { status: 200, code: 0, subcode: 1 }), false);
});

test("tx: req_0.code 500003（未登录）→ authFailed", () => {
    assert.equal(classifyResponse("tx", { status: 200, code: 0, req_0: { code: 500003, subcode: 860100001 } }), "authFailed");
});

test("tx: req_0.code 1000（资产/收藏未登录）→ authFailed", () => {
    assert.equal(classifyResponse("tx", { status: 200, req_0: { code: 1000 } }), "authFailed");
});

test("tx: req_0.code 10004（日推歌单无权限）→ authFailed", () => {
    assert.equal(classifyResponse("tx", { req_0: { code: 10004 } }), "authFailed");
});

test("tx: 10006 / 40000 → headerOrParam（参数或 method 错）", () => {
    assert.equal(classifyResponse("tx", { req_0: { code: 10006 } }), "headerOrParam");
    assert.equal(classifyResponse("tx", { req_0: { code: 40000 } }), "headerOrParam");
});

test("tx: 500001 → rateLimited（频控，不是登录异常）", () => {
    assert.equal(classifyResponse("tx", { status: 200, req_0: { code: 500001 } }), "rateLimited");
});

test("tx: 1101「para error!」→ headerOrParam（参数错，不是接口异常）", () => {
    // 实测：传错 albummid 时返回 `code:1101 subcode:1101 message:"para error!"`（顶层，不在 req_0）。
    // 以前落到 `unknown`，日志里「参数写错」与「接口改版」无法区分。
    assert.equal(classifyResponse("tx", { status: 200, code: 1101, subcode: 1101 }), "headerOrParam");
    assert.equal(isAuthFailure("tx", { status: 200, code: 1101 }), false);
});

test("tx: 正常 code 0 → ok", () => {
    assert.equal(classifyResponse("tx", { status: 200, code: 0 }), "ok");
});

// ---------------------------------------------------------------------------
// HTTP 层
// ---------------------------------------------------------------------------

test("HTTP 429 → rateLimited（走 status，不依赖 body）", () => {
    assert.equal(classifyResponse("wy", { status: 429 }), "rateLimited");
    assert.equal(classifyResponse("tx", { status: 429 }), "rateLimited");
    // 即使 body 看起来是成功的，429 也要优先
    assert.equal(classifyResponse("wy", { status: 429, code: 200 }), "rateLimited");
});

test("空响应 / null → unknown（不崩）", () => {
    assert.equal(classifyResponse("wy", null), "unknown");
    assert.equal(classifyResponse("tx", undefined), "unknown");
});

// ---------------------------------------------------------------------------
// 顺序保护（锁住优先级，防止后续重构静默改变行为）
// ---------------------------------------------------------------------------

test("顺序保护①：wy 同时满足 rateLimited 与 authFailed 条件时，必须判 rateLimited", () => {
    // -460（频率风控）+ account=null（未登录特征）同时出现
    // 若把 authFailed 分支挪到前面，这条会变成 authFailed → 用户被误踢下线
    const verdict = classifyResponse("wy", { status: 200, code: -460, account: null, profile: null });
    assert.equal(verdict, "rateLimited", "rateLimited 必须优先于 authFailed");
});

test("顺序保护②：tx 同时给出 500001（频控）与未登录 subcode 时，频控优先", () => {
    // 500001 若被 authFailed 分支吞掉，用户会莫名被下线，
    // 且退避逻辑永不执行（越重试越糟）
    const verdict = classifyResponse("tx", { status: 200, req_0: { code: 500001, subcode: 860100001 } });
    assert.equal(verdict, "rateLimited");
});

test("顺序保护③：429 优先于一切 body 判定", () => {
    assert.equal(classifyResponse("tx", { status: 429, req_0: { code: 500003 } }), "rateLimited");
});

// ---------------------------------------------------------------------------
// 映射表完整性
// ---------------------------------------------------------------------------

test("VERDICT_ACTION 覆盖全部五态（新增档位会在此报错）", () => {
    assert.deepEqual(Object.keys(VERDICT_ACTION).sort(), [
        "authFailed",
        "headerOrParam",
        "ok",
        "rateLimited",
        "unknown",
    ]);
    assert.equal(VERDICT_ACTION.authFailed, "markExpired");
    assert.equal(VERDICT_ACTION.rateLimited, "backoff");
    assert.equal(VERDICT_ACTION.headerOrParam, "warn");
    assert.equal(VERDICT_ACTION.ok, "none");
    assert.equal(VERDICT_ACTION.unknown, "none");
});

/** 一个**永远不会成为真实平台**的哨兵值：用来验证「不认识的平台不会被误判」 */
const UNREGISTERED_PLATFORM = "no-such-platform";

test("未注册平台 → unknown（不误判）", () => {
    // ⚠️ 这里**不要**用 `kw` / `mg` 这类真实平台名当"未注册"样本。
    // 踩过两次：R4 给 kw 加了 `classifyResponse` 分支后，本断言从 unknown 变成 ok；
    // 换成 `mg` 只是把同样的雷埋到咪咕加分支那天。
    // 哨兵值不可能被注册，这个用例就永远只测它该测的东西。
    assert.equal(classifyResponse(UNREGISTERED_PLATFORM, { status: 200, code: 200 }), "unknown");
    assert.equal(classifyResponse(UNREGISTERED_PLATFORM, { status: 200, code: 0 }), "unknown");
    // 汽水：已识别但刻意不给 verdict 分支（它走 WJ-2004 的「不支持」出口）
    assert.equal(classifyResponse("qishui", { status: 200, code: 0 }), "unknown");
});
