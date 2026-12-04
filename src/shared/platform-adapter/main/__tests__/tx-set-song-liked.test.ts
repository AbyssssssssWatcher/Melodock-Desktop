/**
 * @file __tests__/tx-set-song-liked.test.ts
 * @description
 * tx 适配器的 `setSongLiked`（点♥️ → QQ 音乐「我喜欢」）离线单测。
 *
 * ## 断言的是「发给写入端口的东西」
 *
 * 真正的写请求在内置 `qq-api` 子进程里（`POST /user/song/like`），本层只负责把
 * 「mid → 数字 songid」换算好、再交给端口。所以这里注入
 * {@link ITxSongLikeWriter} 的假实现，断言：
 * - body 需要的 `{ id, mid, type: 0 }` 三个值都到位（`type` 由 `data.ts` 固定为 0）；
 * - `liked` 原样透传（`false` = 取消收藏，双向同步）；
 * - **缺 mid / 换算不出数字 id 时不调端口**（不猜）。
 *
 * 运行：`npx tsx --test src/shared/platform-adapter/main/__tests__/tx-set-song-liked.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import { createTxAdapter } from "../adapters/tx";
import type { IAdapterRequestOptions, IAdapterResponse, ITxSongLikeWriter } from "../types";

/** 真机抓到的 songmid（晴天） */
const MID = "0039MnYb0qxYhV";

/**
 * 造一个按脚本返回的假 request。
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

/** `fcg_play_single_song.fcg` 的成功响应（mid → 数字 songid） */
const SONG_ID_OK = { code: 0, data: [{ id: 97773, mid: MID }] };

/** 记录端口调用的假 writer */
function createWriterSpy(result: { ok: boolean; needLogin?: boolean; error?: string } = { ok: true }): {
    writer: ITxSongLikeWriter;
    calls: Array<{ id: number; mid: string; liked: boolean }>;
} {
    const calls: Array<{ id: number; mid: string; liked: boolean }> = [];
    return {
        writer: async (input) => {
            calls.push(input);
            return result;
        },
        calls,
    };
}

test("[tx:like] 收藏：把 { id, mid } 交给写入端口，liked 原样透传", async () => {
    const { request } = createFakeRequest([{ data: SONG_ID_OK }]);
    const spy = createWriterSpy();
    const adapter = createTxAdapter({ request, txSongLikeWriter: spy.writer });

    const result = await adapter.setSongLiked?.({ platform: "tx", id: MID }, true);

    assert.deepEqual(result, { ok: true, reason: "ok" });
    // 端口入参就是 data.ts 组 body 需要的三样（type: 0 在 data.ts 里写死）
    assert.deepEqual(spy.calls, [{ id: 97773, mid: MID, liked: true }]);
});

test("[tx:like] 取消收藏：liked = false", async () => {
    const { request } = createFakeRequest([{ data: SONG_ID_OK }]);
    const spy = createWriterSpy();
    const adapter = createTxAdapter({ request, txSongLikeWriter: spy.writer });

    const result = await adapter.setSongLiked?.({ platform: "tx", id: MID }, false);

    assert.deepEqual(result, { ok: true, reason: "ok" });
    assert.deepEqual(spy.calls, [{ id: 97773, mid: MID, liked: false }]);
});

test("[tx:like] 缺 mid：一个请求都不发，也不调端口", async () => {
    const { request, calls } = createFakeRequest([{ data: SONG_ID_OK }]);
    const spy = createWriterSpy();
    const adapter = createTxAdapter({ request, txSongLikeWriter: spy.writer });

    const empty = await adapter.setSongLiked?.({ platform: "tx", id: "" }, true);
    assert.deepEqual(empty, { ok: false, reason: "failed", detail: "missing_mid" });

    const blank = await adapter.setSongLiked?.({ platform: "tx", id: "   " }, true);
    assert.equal(blank?.ok, false);

    assert.equal(calls.length, 0);
    assert.equal(spy.calls.length, 0);
});

test("[tx:like] mid 换算不出数字 songid：不发写入，回 failed", async () => {
    // 接口对不存在的 mid 回 `{ code: 0, data: [] }`（查无此歌，不是错误）
    const { request } = createFakeRequest([{ data: { code: 0, data: [] } }]);
    const spy = createWriterSpy();
    const adapter = createTxAdapter({ request, txSongLikeWriter: spy.writer });

    const result = await adapter.setSongLiked?.({ platform: "tx", id: MID }, true);

    assert.deepEqual(result, { ok: false, reason: "failed", detail: "missing_song_id" });
    assert.equal(spy.calls.length, 0);
});

test("[tx:like] 端口回 needLogin → not_logged_in；端口回错误 → failed", async () => {
    const { request } = createFakeRequest([{ data: SONG_ID_OK }]);

    const needLoginSpy = createWriterSpy({ ok: false, needLogin: true });
    const notLoggedIn = await createTxAdapter({
        request,
        txSongLikeWriter: needLoginSpy.writer,
    }).setSongLiked?.({ platform: "tx", id: MID }, true);
    assert.deepEqual(notLoggedIn, {
        ok: false,
        reason: "not_logged_in",
        detail: "session_missing",
    });

    const failedSpy = createWriterSpy({ ok: false, error: "upstream" });
    const failed = await createTxAdapter({
        request,
        txSongLikeWriter: failedSpy.writer,
    }).setSongLiked?.({ platform: "tx", id: MID }, true);
    assert.deepEqual(failed, { ok: false, reason: "failed", detail: "upstream_failed" });
});

test("[tx:like] 端口抛异常：归一成 failed，不向上抛", async () => {
    const { request } = createFakeRequest([{ data: SONG_ID_OK }]);
    const adapter = createTxAdapter({
        request,
        txSongLikeWriter: async () => {
            throw new Error("qq-api 子进程未就绪");
        },
    });

    const result = await adapter.setSongLiked?.({ platform: "tx", id: MID }, true);

    assert.deepEqual(result, { ok: false, reason: "failed", detail: "writer_exception" });
});

test("[tx:like] 跨平台调用：直接 unsupported（不做跨平台匹配）", async () => {
    const { request, calls } = createFakeRequest([{ data: SONG_ID_OK }]);
    const spy = createWriterSpy();
    const adapter = createTxAdapter({ request, txSongLikeWriter: spy.writer });

    const result = await adapter.setSongLiked?.({ platform: "wy", id: MID }, true);

    assert.deepEqual(result, { ok: false, reason: "unsupported", detail: "platform_mismatch" });
    assert.equal(calls.length, 0);
    assert.equal(spy.calls.length, 0);
});
