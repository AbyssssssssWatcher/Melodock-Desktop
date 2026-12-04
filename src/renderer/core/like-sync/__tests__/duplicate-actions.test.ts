/**
 * @file __tests__/duplicate-actions.test.ts
 * @description
 * 「清理重复项」弹窗里**两种删除语义分流**（`runLikedDuplicateRemove`）的单测。
 *
 * ## 每一条守的是哪一类事故
 *
 * 1. **垃圾桶只删本地**：走 `removeMusicFromSheet`，`removeFavorite`（= 平台取消同步）
 *    调用次数必须是 **0**。这条一旦破，用户清个重复就会把平台账号里的收藏一起删掉；
 * 2. **♥️ 走取消喜欢**：走 `removeMusicFromFavorite`（它内部先删本地、再
 *    fire-and-forget 把「取消收藏」同步到歌曲自身平台，见 `frontend/index.old.ts`），
 *    且**不能**顺带再调 `removeMusicFromSheet`（同一首歌被删两次）；
 * 3. **空输入不调依赖**：不发「删 0 首」的无效请求；
 * 4. **依赖抛异常不向外抛**：调用点是按钮 `onClick`，抛出去就是无人接管的 rejection。
 *
 * ⚠️ 这里断言的是**分流**：`removeFavorite` 的实现（通知平台）由
 * `core/music-sheet/frontend/index.old.ts` 负责，并在那边有独立用例；
 * 本文件不重复验证平台网络行为（那需要真的登录取 cookie）。
 *
 * 运行：`npx tsx --test src/renderer/core/like-sync/__tests__/duplicate-actions.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    runLikedDuplicateRemove,
    type ILikedDuplicateRemoveDeps,
} from "../duplicate-actions";

/** 造一条歌 */
function song(platform: string, id: string, title: string): IMusic.IMusicItem {
    return { platform, id, title, artist: "周杰伦" } as IMusic.IMusicItem;
}

/**
 * 造一个记账用的依赖实现。
 *
 * @returns `{ deps, calls }`，`calls` 记录每次调用的入参
 */
function createSpyDeps() {
    const calls = {
        locally: [] as { songs: IMusic.IMusicItem[]; sheetId: string }[],
        favorite: [] as IMusic.IMusicItem[][],
    };
    const deps: ILikedDuplicateRemoveDeps = {
        removeLocally: async (songs, sheetId) => {
            calls.locally.push({ songs, sheetId });
        },
        removeFavorite: async (songs) => {
            calls.favorite.push(songs);
        },
    };
    return { deps, calls };
}

/* ------------------------------------------------------------------ */
/* 1. 垃圾桶：只删本地                                                   */
/* ------------------------------------------------------------------ */

test("[actions] 垃圾桶（local）只调 removeMusicFromSheet，绝不触发平台取消收藏", async () => {
    const { deps, calls } = createSpyDeps();
    const target = song("wy", "1", "晴天");

    const result = await runLikedDuplicateRemove("local", [target], "favorite", deps);

    assert.deepEqual(result, { ok: true, mode: "local", removed: 1 });
    assert.equal(calls.locally.length, 1);
    assert.equal(calls.locally[0].sheetId, "favorite");
    assert.equal(calls.locally[0].songs.length, 1);
    assert.equal(calls.locally[0].songs[0], target);
    // 核心断言：平台取消同步一次都没有发生
    assert.equal(calls.favorite.length, 0);
});

/* ------------------------------------------------------------------ */
/* 2. ♥️：取消喜欢（本地 + 平台同步）                                     */
/* ------------------------------------------------------------------ */

test("[actions] ♥️（unfavorite）走 removeMusicFromFavorite，且不重复走本地删除", async () => {
    const { deps, calls } = createSpyDeps();
    const target = song("tx", "a", "夜曲");

    const result = await runLikedDuplicateRemove("unfavorite", [target], "favorite", deps);

    assert.deepEqual(result, { ok: true, mode: "unfavorite", removed: 1 });
    assert.equal(calls.favorite.length, 1);
    assert.equal(calls.favorite[0].length, 1);
    assert.equal(calls.favorite[0][0], target);
    // 同一条不能被删两次：本地删除路径不应被调用
    assert.equal(calls.locally.length, 0);
});

/* ------------------------------------------------------------------ */
/* 3. 空输入：不发任何调用                                               */
/* ------------------------------------------------------------------ */

test("[actions] 空数组 / null / 全脏值 → 不调用任何依赖，removed = 0", async () => {
    const { deps, calls } = createSpyDeps();

    /** 四种空 / 脏输入（显式标注类型，避免联合推断成 any[]） */
    const inputs: (readonly IMusic.IMusicItem[] | null | undefined)[] = [
        [],
        null,
        undefined,
        [null as never, undefined as never],
    ];

    for (const input of inputs) {
        const result = await runLikedDuplicateRemove("local", input, "favorite", deps);
        assert.deepEqual(result, { ok: true, mode: "local", removed: 0 });
    }

    assert.equal(calls.locally.length, 0);
    assert.equal(calls.favorite.length, 0);
});

/* ------------------------------------------------------------------ */
/* 4. 依赖抛异常：收敛成 ok: false，不向外抛                              */
/* ------------------------------------------------------------------ */

test("[actions] 依赖抛异常 → ok=false，且不向外抛（按钮 onClick 不能产生 unhandled rejection）", async () => {
    const boom: ILikedDuplicateRemoveDeps = {
        removeLocally: async () => {
            throw new Error("boom-local");
        },
        removeFavorite: async () => {
            throw new Error("boom-favorite");
        },
    };

    const local = await runLikedDuplicateRemove("local", [song("wy", "1", "晴天")], "favorite", boom);
    assert.deepEqual(local, { ok: false, mode: "local", removed: 0 });

    const favorite = await runLikedDuplicateRemove(
        "unfavorite",
        [song("wy", "1", "晴天")],
        "favorite",
        boom,
    );
    assert.deepEqual(favorite, { ok: false, mode: "unfavorite", removed: 0 });
});

/* ------------------------------------------------------------------ */
/* 5. 多条一次提交：两种语义都把整批交给同一个 API                        */
/* ------------------------------------------------------------------ */

test("[actions] 多条输入：整批一次提交（不逐条循环调用）", async () => {
    const { deps, calls } = createSpyDeps();
    const items = [song("wy", "1", "晴天"), song("tx", "a", "晴天")];

    const result = await runLikedDuplicateRemove("local", items, "favorite", deps);

    assert.deepEqual(result, { ok: true, mode: "local", removed: 2 });
    assert.equal(calls.locally.length, 1);
    assert.equal(calls.locally[0].songs.length, 2);
});