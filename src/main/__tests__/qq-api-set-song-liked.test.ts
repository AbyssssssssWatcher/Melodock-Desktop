/**
 * @file __tests__/qq-api-set-song-liked.test.ts
 * @description
 * QQ 音乐数据层的 `setSongLiked` 单测：**逐字锁死发给 `/user/song/like` 的 body**。
 *
 * ## 为什么必须单独测这一层
 *
 * 上游是内置 `qq-api` 子进程，路由 `services/user/songLike.js` 用两次
 * `exactObjectOf` **严格校验字段集合**：
 *
 * ```js
 * const input = exactObjectOf(raw, ['song', 'liked']);          // 顶层只能有这两个键
 * const song  = exactObjectOf(input.song, ['id', 'mid', 'type']); // song 只能有这三个键
 * ```
 *
 * 也就是说：**少一个 `type`、多塞一个 `title`，都会被直接打回 `input` 错误**，
 * 而且表现是「收藏永远失败」而不带任何线索。适配器那层的单测只断言到
 * 「写入端口收到 `{ id, mid, liked }`」，`{ song: { id, mid, type: 0 }, liked }`
 * 这个 body 是在本层拼的 —— 不在这里断言就没有任何自动化保护。
 *
 * 另外三条边界也一起锁死：
 * - `liked` 原样透传（`false` = 取消收藏，双向同步）；
 * - 缺数字 id / 缺 mid 时**不发请求**（省一次必然失败的往返）；
 * - 写请求**不重试**（`retryOnRateLimit:false` + `restartOnNetworkError:false`，
 *   重放写请求会把一次点击放大成两笔写）。
 *
 * 运行：`npx tsx --test src/main/__tests__/qq-api-set-song-liked.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import { MeloPlatformData, type IQqDataDeps } from "../qq-api/data";
import { NeedLoginError, QqApiError } from "../qq-api/client";

/** 真机抓到的 mid（晴天）与数字 songid */
const MID = "0039MnYb0qxYhV";
const SONG_ID = 97773;
/**
 * 取消收藏用例用的**另一个**数字 id。
 *
 * 故意与 {@link SONG_ID} 不同：如果哪天实现把 `id` 写死 / 串了缓存，
 * 这两个用例会立刻分叉。
 */
const CANCEL_SONG_ID = 742708761;

/**
 * 造一个记录调用的假 POST。
 *
 * @param reply 依次返回的响应（超出长度后重复最后一个）；`Error` 实例会被 throw
 * @returns `{ post, calls }`
 */
function createPostSpy(reply: unknown[] = [{ code: 200, liked: true }]): {
    post: NonNullable<IQqDataDeps["post"]>;
    calls: Array<{ pathname: string; body: unknown; options: unknown }>;
} {
    const calls: Array<{ pathname: string; body: unknown; options: unknown }> = [];
    let index = 0;
    const post: NonNullable<IQqDataDeps["post"]> = async (pathname, body, options) => {
        calls.push({ pathname, body, options });
        const item = reply[Math.min(index, reply.length - 1)];
        index += 1;
        if (item instanceof Error) {
            throw item;
        }
        return item;
    };
    return { post, calls };
}

test("[qq-api:like] 收藏：body 逐字等于 { song: { id, mid, type: 0 }, liked: true }", async () => {
    const { post, calls } = createPostSpy([{ code: 200, liked: true }]);
    const data = new MeloPlatformData({ post });

    const result = await data.setSongLiked({ id: SONG_ID, mid: MID, liked: true });

    assert.deepEqual(result, { ok: true });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].pathname, "/user/song/like");
    // deepEqual 同时锁死「键集合」与「值」：多一个字段 / 少一个字段都会 red
    assert.deepEqual(calls[0].body, { song: { id: SONG_ID, mid: MID, type: 0 }, liked: true });
    // 顶层键集合单独再断言一次（防止有人把 deepEqual 改成「包含」语义）
    assert.deepEqual(Object.keys(calls[0].body as object).sort(), ["liked", "song"]);
    assert.deepEqual(
        Object.keys((calls[0].body as { song: object }).song).sort(),
        ["id", "mid", "type"],
    );
    // `type` 必须是数字 0（上游 `song.type !== 0` 直接判 input 错，字符串 "0" 也不行）
    assert.equal((calls[0].body as { song: { type: unknown } }).song.type, 0);
    // 写请求不重试
    assert.deepEqual(calls[0].options, {
        retryOnRateLimit: false,
        restartOnNetworkError: false,
    });
});

test("[qq-api:like] 取消收藏：liked = false（双向同步，body 其余部分不变）", async () => {
    const { post, calls } = createPostSpy([{ code: 200, liked: false }]);
    const data = new MeloPlatformData({ post });

    const result = await data.setSongLiked({ id: CANCEL_SONG_ID, mid: MID, liked: false });

    assert.deepEqual(result, { ok: true });
    assert.deepEqual(calls[0].body, {
        song: { id: CANCEL_SONG_ID, mid: MID, type: 0 },
        liked: false,
    });
});

test("[qq-api:like] 缺数字 id / 缺 mid：不发请求（省一次必然失败的往返）", async () => {
    const { post, calls } = createPostSpy();
    const data = new MeloPlatformData({ post });

    const noId = await data.setSongLiked({ id: 0, mid: MID, liked: true });
    assert.equal(noId.ok, false);
    assert.match(String(noId.error), /songid/);

    const negative = await data.setSongLiked({ id: -5, mid: MID, liked: true });
    assert.equal(negative.ok, false);

    const noMid = await data.setSongLiked({ id: SONG_ID, mid: "", liked: true });
    assert.equal(noMid.ok, false);
    assert.match(String(noMid.error), /mid/);

    // 含非法字符的 mid（上游 `^[A-Za-z0-9]{1,64}$` 会拒）
    const badMid = await data.setSongLiked({ id: SONG_ID, mid: "0039-MnYb", liked: true });
    assert.equal(badMid.ok, false);

    assert.equal(calls.length, 0);
});

test("[qq-api:like] 上游 401 → needLogin；其它业务码 → 失败；异常不外抛", async () => {
    const needLogin = new MeloPlatformData({
        post: createPostSpy([new NeedLoginError("QQ 音乐需要登录")]).post,
    });
    const loginResult = await needLogin.setSongLiked({ id: SONG_ID, mid: MID, liked: true });
    assert.equal(loginResult.ok, false);
    assert.equal(loginResult.needLogin, true);

    const businessError = new MeloPlatformData({
        post: createPostSpy([{ code: 500, message: "upstream" }]).post,
    });
    const failed = await businessError.setSongLiked({ id: SONG_ID, mid: MID, liked: true });
    assert.equal(failed.ok, false);
    assert.match(String(failed.error), /code=500/);

    const thrown = new MeloPlatformData({
        post: createPostSpy([new QqApiError("QQ API 请求失败（500）", 500)]).post,
    });
    const thrownResult = await thrown.setSongLiked({ id: SONG_ID, mid: MID, liked: true });
    assert.equal(thrownResult.ok, false);
    assert.match(String(thrownResult.error), /500/);
});

test("[qq-api:like] 上游成功形状 { code: 200 } 之外不给 code 字段时也按成功（兼容老包）", async () => {
    const { post } = createPostSpy([{}]);
    const data = new MeloPlatformData({ post });
    const result = await data.setSongLiked({ id: SONG_ID, mid: MID, liked: true });
    assert.deepEqual(result, { ok: true });
});
