/**
 * @file __tests__/wy-set-song-liked.test.ts
 * @description
 * wy 适配器的 `setSongLiked`（点♥️ → 网易云「我喜欢」）离线单测。
 *
 * ## 为什么必须测
 *
 * 这条链路错一个参数的表现全是**静默**的：
 * - 端点写成明文 `/api/like` → 已下线（实测 `{"code":404,"message":"接口未找到"}`）；
 * - `csrf_token` 与 cookie 里的 `__csrf` 不一致 → `code:301/403`（看起来像「没登录」）；
 * - `userid` 用错（不是当前账号）→ 写进别人的列表或直接失败；
 * - `like` 传 `"true"` 字符串 → 平台按 falsy 处理，取消变成了「取消了也没加」。
 *
 * 所以这里注入一个**可观测的加密替身**（`wyWeapiEncryptor`），把「发出去的四个明文
 * 参数」原样记下来断言 —— 真实 weapi 密文不可逆，不这么做就只能断言「发了请求」。
 *
 * 运行：`npx tsx --test src/shared/platform-adapter/main/__tests__/wy-set-song-liked.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import { createWyAdapter } from "../adapters/wy";
import type { IAdapterRequestOptions, IAdapterResponse } from "../types";

/** 真机 cookie 形态：`MUSIC_U` + `__csrf` 都在 */
const COOKIE_WITH_CSRF = "MUSIC_U=00ABCDEF0123456789; __csrf=8f2a1c9d7e6b5a43; NMTID=xyz";

/**
 * 造一个按脚本返回的假 request（并记录每次请求的 url / options）。
 *
 * @param replies 依次返回的响应（超出长度后重复最后一个）
 * @returns `{ request, calls }`
 */
function createFakeRequest(
    replies: Array<{ data?: unknown; verdict?: string; status?: number }>,
): {
        request: (options: IAdapterRequestOptions) => Promise<IAdapterResponse<unknown>>;
        calls: IAdapterRequestOptions[];
    } {
    const calls: IAdapterRequestOptions[] = [];
    let index = 0;
    const request = async (options: IAdapterRequestOptions): Promise<IAdapterResponse<unknown>> => {
        calls.push(options);
        const reply = replies[Math.min(index, replies.length - 1)] ?? {};
        index += 1;
        return {
            data: reply.data,
            status: reply.status ?? 200,
            url: options.url,
            rawText: "",
            verdict: reply.verdict ?? "ok",
            elapsedMs: 1,
            authed: true,
        };
    };
    return { request, calls };
}

/** `w/nuser/account/get` 的成功响应（uid = 66550001） */
const ACCOUNT_OK = { code: 200, account: { id: 66550001 }, profile: { userId: 66550001 } };

/** 记录「明文参数」的加密替身：不真加密，只把 payload 抄进数组 */
function createEncryptorSpy(): {
    encrypt: (payload: Record<string, unknown>) => { params: string; encSecKey: string };
    payloads: Array<Record<string, unknown>>;
} {
    const payloads: Array<Record<string, unknown>> = [];
    return {
        encrypt: (payload) => {
            payloads.push(payload);
            return { params: "stub-params", encSecKey: "stub-enc-sec-key" };
        },
        payloads,
    };
}

test("[wy:like] 收藏：走 /weapi/song/like，trackId/like/userid/csrf_token 四个参数都对", async () => {
    const { request, calls } = createFakeRequest([{ data: ACCOUNT_OK }, { data: { code: 200 } }]);
    const spy = createEncryptorSpy();
    const adapter = createWyAdapter({
        request,
        cookieProvider: async () => COOKIE_WITH_CSRF,
        wyWeapiEncryptor: spy.encrypt,
    });

    const result = await adapter.setSongLiked?.({ platform: "wy", id: "1901371647" }, true);

    assert.deepEqual(result, { ok: true, reason: "ok" });
    // 第 1 跳取 uid、第 2 跳才是写
    assert.equal(calls.length, 2);
    assert.match(calls[0].url, /\/weapi\/w\/nuser\/account\/get$/);
    assert.match(calls[1].url, /\/weapi\/song\/like$/);
    assert.equal(calls[1].method, "POST");
    // 写请求不许被「请求合并」吃掉（否则连点两次只写一次）
    assert.equal(calls[1].skipDedupe, true);
    assert.deepEqual(spy.payloads.at(-1), {
        trackId: "1901371647",
        like: true,
        userid: "66550001",
        csrf_token: "8f2a1c9d7e6b5a43",
    });
});

test("[wy:like] 取消收藏：like = false（双向同步）", async () => {
    const { request, calls } = createFakeRequest([{ data: ACCOUNT_OK }, { data: { code: 200 } }]);
    const spy = createEncryptorSpy();
    const adapter = createWyAdapter({
        request,
        cookieProvider: async () => COOKIE_WITH_CSRF,
        wyWeapiEncryptor: spy.encrypt,
    });

    const result = await adapter.setSongLiked?.({ platform: "wy", id: "1901371647" }, false);

    assert.deepEqual(result, { ok: true, reason: "ok" });
    assert.equal(calls.length, 2);
    assert.equal(spy.payloads.at(-1)?.like, false);
});

test("[wy:like] cookie 里没有 __csrf：不发任何请求，直接回 not_logged_in", async () => {
    const { request, calls } = createFakeRequest([{ data: ACCOUNT_OK }, { data: { code: 200 } }]);
    const adapter = createWyAdapter({
        request,
        // 有 MUSIC_U 但没有 __csrf —— 这种 cookie 只能读，不能写
        cookieProvider: async () => "MUSIC_U=00ABCDEF0123456789",
    });

    const result = await adapter.setSongLiked?.({ platform: "wy", id: "1901371647" }, true);

    assert.deepEqual(result, { ok: false, reason: "not_logged_in", detail: "missing_csrf" });
    assert.equal(calls.length, 0, "没有 csrf 时一个请求都不该发（连 uid 都不取）");
});

test("[wy:like] 完全没登录（cookieProvider 返回 null）：不发请求", async () => {
    const { request, calls } = createFakeRequest([{ data: ACCOUNT_OK }]);
    const adapter = createWyAdapter({ request, cookieProvider: async () => null });

    const result = await adapter.setSongLiked?.({ platform: "wy", id: "1901371647" }, true);

    assert.equal(result?.reason, "not_logged_in");
    assert.equal(calls.length, 0);
});

test("[wy:like] 有 csrf 但拿不到 uid：回 not_logged_in（凭证半失效）", async () => {
    const { request, calls } = createFakeRequest([{ data: { code: 301 } }]);
    const adapter = createWyAdapter({
        request,
        cookieProvider: async () => COOKIE_WITH_CSRF,
    });

    const result = await adapter.setSongLiked?.({ platform: "wy", id: "1901371647" }, true);

    assert.deepEqual(result, { ok: false, reason: "not_logged_in", detail: "missing_uid" });
    // 只发了取 uid 的那一跳，写请求没发
    assert.equal(calls.length, 1);
});

test("[wy:like] 业务码非 200（风控 / 未登录）：归为 failed，且 detail 只带业务码", async () => {
    const { request } = createFakeRequest([{ data: ACCOUNT_OK }, { data: { code: 403 } }]);
    const adapter = createWyAdapter({
        request,
        cookieProvider: async () => COOKIE_WITH_CSRF,
    });

    const result = await adapter.setSongLiked?.({ platform: "wy", id: "1901371647" }, true);

    assert.deepEqual(result, { ok: false, reason: "failed", detail: "code=403" });
});

test("[wy:like] 网络异常：归为 failed，不抛", async () => {
    const request = async (): Promise<IAdapterResponse<unknown>> => {
        throw new Error("socket hang up");
    };
    const adapter = createWyAdapter({
        request,
        cookieProvider: async () => COOKIE_WITH_CSRF,
    });

    const result = await adapter.setSongLiked?.({ platform: "wy", id: "1901371647" }, true);

    // 取 uid 的那一跳就失败了 → 拿不到 uid，按未登录处理（不谎报成功）
    assert.equal(result?.ok, false);
    assert.equal(result?.reason, "not_logged_in");
});

test("[wy:like] 非数字 id / 跨平台调用：不发请求", async () => {
    const { request, calls } = createFakeRequest([{ data: ACCOUNT_OK }, { data: { code: 200 } }]);
    const adapter = createWyAdapter({
        request,
        cookieProvider: async () => COOKIE_WITH_CSRF,
    });

    const badId = await adapter.setSongLiked?.({ platform: "wy", id: "003OUlho2HcRHC" }, true);
    assert.deepEqual(badId, { ok: false, reason: "failed", detail: "invalid_song_id" });

    const wrongPlatform = await adapter.setSongLiked?.({ platform: "tx", id: "1901371647" }, true);
    assert.deepEqual(wrongPlatform, {
        ok: false,
        reason: "unsupported",
        detail: "platform_mismatch",
    });

    assert.equal(calls.length, 0);
});
