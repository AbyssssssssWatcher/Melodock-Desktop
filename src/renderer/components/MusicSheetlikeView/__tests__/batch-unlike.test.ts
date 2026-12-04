/**
 * @file components/MusicSheetlikeView/__tests__/batch-unlike.test.ts
 * @description 「批量取消喜欢」三按钮 / 闸门 / 两条链路的纯逻辑单测（`../batch-unlike.ts`）。
 *
 * ## 守的四条硬判据（删掉被测分支就一定变红）
 *
 * 1. **三颗按钮各调各的**：`sync` → `removeFromFavorite`；`local` → `removeLocal`；
 *    `cancel` → 两条都不调；
 * 2. **仅本地那条不产生平台请求**：`local` 分支里 `removeFromFavorite` 调用次数必须为 0
 *    （平台写入只可能发生在那条链路上）；
 * 3. **闸门超限整批跳过**：> 200 首时 `plan.platformSync === false`，且 `sync` 分支
 *    两个依赖都不调用（既不动平台、也不动本地）；
 * 4. **异常不被吞**：本地写库失败时 `runBatchUnlike` 要 reject 给调用方去提示，
 *    而且绝不调用另一条链路（没有「失败回滚 / 换个 API 重试」的隐藏路径）。
 *
 * 运行：`npx tsx --test src/renderer/components/MusicSheetlikeView/__tests__/batch-unlike.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    BATCH_UNLIKE_PLATFORM_LIMIT,
    resolveBatchUnlikePlan,
    runBatchUnlike,
    type IBatchUnlikeDeps,
} from "../batch-unlike";
import { MAX_PLATFORM_UNSYNC_BATCH } from "@renderer/core/like-sync";

/** 造几首歌（只用到 platform/id，其余字段对被删逻辑无意义） */
function makeSongs(count: number): IMusic.IMusicItem[] {
    return Array.from({ length: count }, (_, index) => ({
        platform: "wy",
        id: `song-${index}`,
        title: `歌 ${index}`,
    })) as IMusic.IMusicItem[];
}

/** 依赖调用记录 */
interface ICallLog {
    favoriteCalls: IMusic.IMusicItem[][];
    localCalls: Array<{ songs: IMusic.IMusicItem[]; sheetId: string }>;
}

/**
 * 造假依赖（记录调用参数）。
 *
 * @param onLocal 可选：`removeLocal` 的自定义实现（用于制造失败）
 * @returns 依赖 + 调用记录
 */
function makeDeps(onLocal?: () => Promise<unknown>): { deps: IBatchUnlikeDeps; log: ICallLog } {
    const log: ICallLog = { favoriteCalls: [], localCalls: [] };
    return {
        log,
        deps: {
            removeFromFavorite: async (songs) => {
                log.favoriteCalls.push(songs);
            },
            removeLocal: async (songs, sheetId) => {
                if (onLocal) {
                    return onLocal();
                }
                log.localCalls.push({ songs, sheetId });
            },
        },
    };
}

test("[limit] 取消方向的批量上限就是 like-sync 的 200（两边不许各写一份）", () => {
    assert.equal(BATCH_UNLIKE_PLATFORM_LIMIT, MAX_PLATFORM_UNSYNC_BATCH);
    assert.equal(BATCH_UNLIKE_PLATFORM_LIMIT, 200);
});

test("[plan] 200 首以内可同步平台；201 首起整批跳过", () => {
    for (const [count, platformSync, overLimit] of [
        [0, false, false],
        [1, true, false],
        [199, true, false],
        [200, true, false],
        [201, false, true],
        [5000, false, true],
    ] as const) {
        const plan = resolveBatchUnlikePlan(count);
        assert.equal(plan.count, count, `count=${count}`);
        assert.equal(plan.limit, BATCH_UNLIKE_PLATFORM_LIMIT, `count=${count} 的 limit`);
        assert.equal(plan.platformSync, platformSync, `count=${count} 的 platformSync`);
        assert.equal(plan.overLimit, overLimit, `count=${count} 的 overLimit`);
    }
});

test("[plan] 非法 count 一律按 0 处理（不发请求、不显示同步可用）", () => {
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
        const plan = resolveBatchUnlikePlan(bad);
        assert.equal(plan.count, 0);
        assert.equal(plan.platformSync, false);
        assert.equal(plan.overLimit, false);
    }
});

test("[sync] 「确认取消并同步到平台」只调会写平台的那条链路", async () => {
    const songs = makeSongs(3);
    const { deps, log } = makeDeps();

    const result = await runBatchUnlike("sync", songs, "favorite", deps);

    assert.deepEqual(result, { executed: true, target: "favorite", skipped: null });
    assert.equal(log.favoriteCalls.length, 1, "平台链路必须被调用一次");
    assert.equal(log.favoriteCalls[0], songs, "传进去的就是选中集（同一个引用）");
    assert.equal(log.localCalls.length, 0, "同步那条不许再调纯本地删除（会变成两份不同的删除）");
});

test("[local] 「确认取消仅本地生效」不产生任何平台请求", async () => {
    const songs = makeSongs(4);
    const { deps, log } = makeDeps();

    const result = await runBatchUnlike("local", songs, "favorite", deps);

    assert.deepEqual(result, { executed: true, target: "sheet", skipped: null });
    assert.equal(log.favoriteCalls.length, 0, "仅本地分支绝不能走会写平台的 API");
    assert.equal(log.localCalls.length, 1, "纯本地删除调用一次");
    assert.equal(log.localCalls[0].songs, songs);
    assert.equal(log.localCalls[0].sheetId, "favorite", "删的是当前歌单（我喜欢）");
});

test("[cancel] 「取消」两条链路都不调用，也不删任何东西", async () => {
    const { deps, log } = makeDeps();

    const result = await runBatchUnlike("cancel", makeSongs(5), "favorite", deps);

    assert.deepEqual(result, { executed: false, target: "none", skipped: "cancel" });
    assert.equal(log.favoriteCalls.length, 0);
    assert.equal(log.localCalls.length, 0);
});

test("[闸门] 201 首点「同步」→ 整批跳过：不写平台也不写本地", async () => {
    const songs = makeSongs(201);
    const { deps, log } = makeDeps();

    const result = await runBatchUnlike("sync", songs, "favorite", deps);

    assert.deepEqual(result, { executed: false, target: "none", skipped: "over_limit" });
    assert.equal(log.favoriteCalls.length, 0, "超过上限不许把请求发出去（既有实现也会整批跳过）");
    assert.equal(log.localCalls.length, 0, "也不许偷偷改走仅本地——那会让用户以为已同步");
});

test("[闸门] 恰好 200 首仍然执行同步（边界值不误伤）", async () => {
    const { deps, log } = makeDeps();

    const result = await runBatchUnlike("sync", makeSongs(200), "favorite", deps);

    assert.deepEqual(result, { executed: true, target: "favorite", skipped: null });
    assert.equal(log.favoriteCalls.length, 1);
});

test("[空选] 没有选中任何歌时不调任何链路", async () => {
    const { deps, log } = makeDeps();

    const result = await runBatchUnlike("sync", [], "favorite", deps);

    assert.deepEqual(result, { executed: false, target: "none", skipped: "empty" });
    assert.equal(log.favoriteCalls.length, 0);
    assert.equal(log.localCalls.length, 0);
});

test("[防御] 仅本地但没给 sheetId → 不执行（避免删错歌单）", async () => {
    const { deps, log } = makeDeps();

    const result = await runBatchUnlike("local", makeSongs(2), "", deps);

    assert.deepEqual(result, { executed: false, target: "none", skipped: "empty" });
    assert.equal(log.localCalls.length, 0);
    assert.equal(log.favoriteCalls.length, 0);
});

test("[异常] 本地写库失败时向上抛出，且绝不改走平台链路（没有隐藏的回滚路径）", async () => {
    const songs = makeSongs(2);
    const { deps, log } = makeDeps(async () => {
        throw new Error("indexeddb-down");
    });

    await assert.rejects(
        () => runBatchUnlike("local", songs, "favorite", deps),
        /indexeddb-down/,
        "本地失败必须抛给调用方（由它 toast），不能静默",
    );
    assert.equal(log.favoriteCalls.length, 0, "失败后不许换成会写平台的 API 再试一次");
});

test("[异常] 平台链路的同步阶段失败同样不改走仅本地（本地已由该链路写好）", async () => {
    const songs = makeSongs(2);
    const log: ICallLog = { favoriteCalls: [], localCalls: [] };
    const deps: IBatchUnlikeDeps = {
        removeFromFavorite: async () => {
            // 模拟「本地删除成功、平台写失败」：`removeMusicFromFavorite` 是 fire-and-forget，
            // 平台失败不会 reject；这里构造 reject 只为证明本模块不会偷偷再做点什么。
            throw new Error("local-write-failed");
        },
        removeLocal: async (items, sheetId) => {
            log.localCalls.push({ songs: items, sheetId });
        },
    };

    await assert.rejects(() => runBatchUnlike("sync", songs, "favorite", deps), /local-write-failed/);
    assert.equal(
        log.localCalls.length,
        0,
        "同步链路失败后不许再调纯本地删除（那是另一条语义，会重复删一次）",
    );
});