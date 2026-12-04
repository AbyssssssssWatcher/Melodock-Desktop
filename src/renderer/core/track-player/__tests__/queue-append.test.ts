/**
 * @file renderer/core/track-player/__tests__/queue-append.test.ts
 * @description
 * 队列「只追加」逻辑的单测（**纯离线**）：脏数据过滤、去重口径、返回条数，
 * 以及最关键的 —— 追加**不改变已有元素的位置**（`currentIndex` 因此不变）。
 *
 * 为什么不直接 new 一个 `TrackPlayer` 来测：`track-player/index.ts` 一 import
 * 就会拉 `window` 上的 preload 模块 + `hls.js` + `HTMLAudioElement`，
 * 在 Node 里根本起不来。所以真正的逻辑放在 `queue-append.ts`（纯函数），
 * 这里测的就是 `appendMusicQueue` 内部那一步。
 *
 * 运行：`npx tsx --test src/renderer/core/track-player/__tests__/queue-append.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import { createIndexMap } from "@/common/index-map";
import { mergeQueueForAppend } from "../queue-append";

/**
 * 造歌。
 *
 * @param platform 平台
 * @param id id
 * @returns 歌曲
 */
function track(platform: string, id: string): IMusic.IMusicItem {
    return { platform, id, title: `${platform}-${id}`, artist: "甲", duration: 200 };
}

/**
 * 复现 `TrackPlayer.setMusicQueue` 里对下标的重算方式。
 *
 * `setMusicQueue` 的末尾是 `this.currentIndex = this.findMusicIndex(this.currentMusic)`，
 * 而 `findMusicIndex` 就是 `indexMap.indexOf(当前歌曲)`。所以「追加前后下标是否一致」
 * 可以用真实的 `createIndexMap` 精确复现，不必把播放器拉起来。
 *
 * @param queue 队列
 * @param currentMusic 当前播放
 * @returns 下标（-1 = 不在队列里）
 */
function indexOfInQueue(queue: IMusic.IMusicItem[], currentMusic: IMusic.IMusicItem): number {
    const indexMap = createIndexMap(queue);
    return indexMap.indexOf(currentMusic);
}

test("追加：新歌接在尾部，原队列顺序一字不动", () => {
    const queue = [track("wy", "1"), track("wy", "2")];
    const result = mergeQueueForAppend(queue, [track("kw", "a"), track("kw", "b")]);

    assert.equal(result.appendedItems.length, 2);
    assert.deepEqual(
        result.queue.map((item) => item.id),
        ["1", "2", "a", "b"],
    );
    assert.deepEqual(
        result.appendedItems.map((item) => item.id),
        ["a", "b"],
    );
});

test("追加：队列里已有的歌不重复追加（刷歌下一批可能拉回同一首）", () => {
    const queue = [track("wy", "1"), track("wy", "2")];
    const result = mergeQueueForAppend(queue, [
        track("wy", "2"),
        track("kw", "a"),
        track("wy", "1"),
    ]);

    assert.equal(result.appendedItems.length, 1);
    assert.equal(result.appendedItems[0].id, "a");
    assert.equal(result.queue.length, 3);
});

test("追加：全部重复 → 一条都不加（调用方据此跳过写盘）", () => {
    const queue = [track("wy", "1")];
    const result = mergeQueueForAppend(queue, [track("wy", "1"), track("wy", "1")]);

    assert.equal(result.appendedItems.length, 0);
    assert.deepEqual(
        result.queue.map((item) => item.id),
        ["1"],
    );
});

test("追加：缺 platform / id 的脏数据挡在外面", () => {
    const queue = [track("wy", "1")];
    const dirty: IMusic.IMusicItem[] = [
        { platform: "", id: "no-platform", title: "脏1", artist: "甲" },
        { platform: "wy", id: "", title: "脏2", artist: "甲" },
        { platform: "wy", id: "ok", title: "干净", artist: "甲" },
    ];
    const result = mergeQueueForAppend(queue, dirty);

    assert.equal(result.appendedItems.length, 1);
    assert.equal(result.appendedItems[0].id, "ok");
});

test("追加：同一批内部重复只留第一条（池子是跨歌单拼的，天然会重）", () => {
    const result = mergeQueueForAppend([], [
        track("kw", "a"),
        track("kw", "a"),
        track("kw", "b"),
    ]);

    assert.deepEqual(
        result.queue.map((item) => item.id),
        ["a", "b"],
    );
    assert.equal(result.appendedItems.length, 2);
});

test("追加：空批次 / 空队列都不炸，且返回的是新数组", () => {
    const queue = [track("wy", "1")];
    const emptyAppend = mergeQueueForAppend(queue, []);
    assert.equal(emptyAppend.appendedItems.length, 0);
    assert.notEqual(emptyAppend.queue, queue);

    const emptyQueue = mergeQueueForAppend([], []);
    assert.deepEqual(emptyQueue.queue, []);
    assert.deepEqual(emptyQueue.appendedItems, []);

    const noArgs = mergeQueueForAppend(undefined, undefined);
    assert.deepEqual(noArgs.queue, []);
    assert.deepEqual(noArgs.appendedItems, []);
});

test("追加：currentIndex 不变（当前歌曲位置在追加前后一致）", () => {
    const queue = [track("wy", "1"), track("wy", "2"), track("wy", "3")];
    const currentMusic = queue[1];
    const before = indexOfInQueue(queue, currentMusic);
    assert.equal(before, 1);

    const result = mergeQueueForAppend(queue, [track("kw", "a"), track("kw", "b")]);
    const after = indexOfInQueue(result.queue, currentMusic);

    assert.equal(after, before);
    // 队列长度变了，但下标没变 —— 追加才能做到「不打断当前播放」
    assert.equal(result.queue.length, 5);
});

test("追加：不可变（不修改入参队列）", () => {
    const queue = [track("wy", "1")];
    const incoming = [track("kw", "a")];
    mergeQueueForAppend(queue, incoming);

    assert.equal(queue.length, 1);
    assert.equal(incoming.length, 1);
});
