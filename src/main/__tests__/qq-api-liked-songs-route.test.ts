/**
 * @file __tests__/qq-api-liked-songs-route.test.ts
 * @description
 * QQ「我喜欢」读取的**主路由 / 回落**单测（`data.ts` 的 `getLikedSongs`）。
 *
 * ## 背景（用户「拉取平台我喜欢时 QQ 没过来」的根因）
 *
 * 旧实现只打 `/user/liked-songs`，而该路由在真机上实测 **500（不存在/不可用）**。
 * 现在改为：先试旧路由（可用时优先），失败后回落到「`/user/playlist` 找 dirName 命中
 * 「我喜欢」→ `/user/playlist-detail` 读曲目」。这三条用例守的就是回落语义：
 *
 * 1. **主路由 500 → 自动回落并成功**（删掉回落分支就会变空 → 变红）；
 * 2. **未登录 → needLogin，且不再发第二次请求**；
 * 3. **有歌单但曲目为空 = available:true 的空列表**（不是 error）。
 *
 * 运行：`npx tsx --test src/main/__tests__/qq-api-liked-songs-route.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import { createTxAdapter } from "@shared/platform-adapter/main/adapters/tx";

import { NeedLoginError, QqApiError } from "../qq-api/client";
import { MeloPlatformData, type IQqDataDeps } from "../qq-api/data";

/**
 * 造一个按路由分发的假 GET，并记录调用顺序。
 *
 * @param handler 路由 → 返回值（抛异常即模拟该路由失败）
 * @returns 假 GET + 调用记录
 */
function createFakeGet(
    handler: (pathname: string, query: Record<string, unknown>) => unknown,
): { get: IQqDataDeps["get"]; calls: string[] } {
    const calls: string[] = [];
    const get = (async (pathname: string, query?: Record<string, unknown>) => {
        calls.push(pathname);
        return handler(pathname, query ?? {});
    }) as unknown as IQqDataDeps["get"];
    return { get, calls };
}

/**
 * 造一条 QQ 上游歌曲（`/user/playlist-detail` 的 `songs[]` 形态）。
 *
 * @param index 序号
 * @returns 原始歌曲对象
 */
function rawSong(index: number): Record<string, unknown> {
    return {
        mid: `mid-${index}`,
        name: `歌${index}`,
        singer: [{ name: "歌手" }],
        interval: 200,
        album: { mid: "alb", name: "专辑" },
    };
}

test("[liked-route] 主路由 /user/liked-songs 返回 500 → 自动回落 playlist 路径并成功归一 15 首", async () => {
    const { get, calls } = createFakeGet((pathname) => {
        if (pathname === "/user/liked-songs") {
            throw new QqApiError("上游返回 500", 500);
        }
        if (pathname === "/user/playlist") {
            return { playlist: [{ dirName: "我喜欢", tid: 8768409528 }] };
        }
        if (pathname === "/user/playlist-detail") {
            return {
                songs: Array.from({ length: 15 }, (_, index) => rawSong(index)),
                more: false,
                total: 15,
            };
        }
        throw new Error(`unexpected route: ${pathname}`);
    });
    const data = new MeloPlatformData({ get });

    const page = await data.getLikedSongs(1, 100);

    assert.equal(
        page.items.length,
        15,
        "主路由 500 后必须回落真歌单读到 15 首（删掉回落分支这里会变成 0 → 用例变红）",
    );
    assert.equal(page.items[0].platform, "tx");
    assert.equal(page.items[0].id, "mid-0");
    assert.equal(page.items[0].name, "歌0");
    assert.equal(page.error, undefined, "回落成功时不得带 error");
    assert.equal(page.needLogin, undefined);
    assert.deepEqual(
        calls,
        ["/user/liked-songs", "/user/playlist", "/user/playlist-detail"],
        "必须先试主路由，失败后再走 playlist 两条",
    );
});

test("[liked-route] 未登录 → needLogin:true，且不再发第二次请求", async () => {
    const { get, calls } = createFakeGet((pathname) => {
        if (pathname === "/user/liked-songs") {
            throw new NeedLoginError();
        }
        throw new Error(`未登录时不该再请求：${pathname}`);
    });
    const data = new MeloPlatformData({ get });

    const page = await data.getLikedSongs(1, 100);

    assert.equal(page.needLogin, true);
    assert.deepEqual(page.items, []);
    assert.deepEqual(calls, ["/user/liked-songs"], "未登录时不允许再打第二次请求（否则掩盖登录问题）");
});

test("[liked-route] 有「我喜欢」歌单但曲目为空 → 返回空，但经适配器归一为 available:true（不得报 error）", async () => {
    const { get } = createFakeGet((pathname) => {
        if (pathname === "/user/liked-songs") {
            throw new QqApiError("上游返回 500", 500);
        }
        if (pathname === "/user/playlist") {
            return { playlist: [{ dirName: "我喜欢的音乐", tid: "123" }] };
        }
        if (pathname === "/user/playlist-detail") {
            return { songs: [], more: false, total: 0 };
        }
        throw new Error(`unexpected route: ${pathname}`);
    });
    const data = new MeloPlatformData({ get });
    // 通过 tx 适配器验证上层归一：无 error / 无 needLogin → available:true 的空列表
    const adapter = createTxAdapter({ txLikedReader: (p, l) => data.getLikedSongs(p, l) });

    const page = await adapter.getLikedSongs?.({ limit: 100 });

    assert.equal(page?.available, true, "空歌单 = 支持但为空，不是失败");
    assert.equal(page?.needLogin, false);
    assert.deepEqual(page?.songs, []);
});
