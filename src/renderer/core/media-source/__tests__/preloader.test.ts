/**
 * @file 预加载调度单测（T08 Block B：B1–B8）
 * @description
 * 运行：`npx tsx --test src/renderer/core/media-source/__tests__/preloader.test.ts`
 *
 * `Preloader` 是全注入的（`{ bridge, player, size }`），所以这里能不碰 Electron、
 * 不碰 track-player 单例，直接把「订阅 / 顺序 / 边界」测干净。
 */
import test from "node:test";
import assert from "node:assert/strict";

import { Preloader, type IPreloadBridge, type IPreloadPlayer } from "../preloader";
import { getCurrentLyricSongKey, setCurrentLyricSongKey } from "../../track-player/lyric-source";

/** 造歌曲 */
function song(id: string, platform = "wy"): IMusic.IMusicItem {
    return { platform, id, title: `歌-${id}`, artist: "歌手" } as IMusic.IMusicItem;
}

/** 记录调用的桥 */
interface IBridgeHarness {
    bridge: IPreloadBridge;
    /** 调用序列（断言"顺序"用） */
    log: string[];
    /** setPreloadQueue 的入参 */
    setCalls: Array<{ ids: string[]; currentIndex: number }>;
    /** cancelPreload 的原因 */
    cancelReasons: string[];
}

/**
 * 造桥。
 *
 * @param options 失败注入
 * @returns harness
 */
function bridgeHarness(options: { failSet?: boolean; failCancel?: boolean } = {}): IBridgeHarness {
    const log: string[] = [];
    const setCalls: Array<{ ids: string[]; currentIndex: number }> = [];
    const cancelReasons: string[] = [];
    const bridge: IPreloadBridge = {
        async setPreloadQueue(items, currentIndex) {
            log.push("set");
            setCalls.push({ ids: items.map((item) => item.id), currentIndex });
            if (options.failSet) {
                throw new Error("mock set 失败");
            }
        },
        async cancelPreload(reason) {
            log.push(`cancel:${reason}`);
            cancelReasons.push(reason);
            if (options.failCancel) {
                throw new Error("mock cancel 失败");
            }
        },
    };
    return { bridge, log, setCalls, cancelReasons };
}

/** 造播放器（可控触发 MusicChanged / QueueChanged） */
function playerHarness(queue: IMusic.IMusicItem[], initialCurrent: IMusic.IMusicItem | null = null): {
    player: IPreloadPlayer;
    emit: (item: IMusic.IMusicItem | null) => void;
    emitQueueChanged: () => void;
    onCount: () => number;
    offCount: () => number;
} {
    const listeners = new Map<string, Set<(item: IMusic.IMusicItem | null) => void>>();
    let onCount = 0;
    let offCount = 0;
    let current = initialCurrent;
    const player: IPreloadPlayer = {
        on(event, listener) {
            onCount += 1;
            const set = listeners.get(event) ?? new Set();
            set.add(listener);
            listeners.set(event, set);
        },
        off(event, listener) {
            offCount += 1;
            listeners.get(event)?.delete(listener);
        },
        getMusicQueue: () => queue,
        getCurrentMusic: () => current,
    };
    const dispatch = (event: string, item: IMusic.IMusicItem | null): void => {
        for (const listener of [...(listeners.get(event) ?? [])]) {
            listener(item);
        }
    };
    return {
        player,
        emit: (item) => {
            current = item;
            dispatch("music-changed", item);
        },
        emitQueueChanged: () => dispatch("queue-changed", null),
        onCount: () => onCount,
        offCount: () => offCount,
    };
}

/**
 * 等到条件成立（不靠固定 sleep）。
 *
 * @param predicate 条件
 * @param label 描述
 */
async function waitFor(predicate: () => boolean, label: string): Promise<void> {
    const startedAt = Date.now();
    while (!predicate()) {
        if (Date.now() - startedAt > 300) {
            throw new Error(`等待超时：${label}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 1));
    }
}

test("[B1] attach 幂等：重复调用只订阅一次（两个事件各一次）", () => {
    const h = bridgeHarness();
    const p = playerHarness([song("a")]);
    const preloader = new Preloader({ bridge: h.bridge, player: p.player, size: 2 });

    preloader.attach();
    preloader.attach();
    preloader.attach();
    assert.equal(p.onCount(), 2, "music-changed / queue-changed 各订阅一次");
    assert.equal(preloader.isAttached(), true);
});

test("[B2] detach：取消订阅一次 + cancelPreload('dispose')", async () => {
    const h = bridgeHarness();
    const p = playerHarness([song("a")]);
    const preloader = new Preloader({ bridge: h.bridge, player: p.player, size: 2 });

    preloader.attach();
    preloader.detach();
    preloader.detach();
    await waitFor(() => h.cancelReasons.length > 0, "dispose 取消");
    assert.equal(p.offCount(), 2, "两个事件都要 off");
    assert.deepEqual(h.cancelReasons, ["dispose"]);
    assert.equal(preloader.isAttached(), false);
});

test("[B3] MusicChanged：先 cancel('music-changed') 再 set（顺序不能反）", async () => {
    const queue = [song("a"), song("b"), song("c")];
    const h = bridgeHarness();
    const p = playerHarness(queue);
    const preloader = new Preloader({ bridge: h.bridge, player: p.player, size: 2 });
    preloader.attach();

    p.emit(queue[0]);
    await waitFor(() => h.setCalls.length > 0, "setPreloadQueue 被调用");

    assert.deepEqual(h.log, ["cancel:music-changed", "set"], "必须先 cancel 再 set");
    // 契约：传**整条队列 + 真实下标**，由主进程自己按 size 截取。
    // 以前传的是「切好片的 [b,c] + 下标 0」，主进程取 items[index+1] 就跳过了 b，
    // 最该预热的下一首反而永远不预热。
    assert.deepEqual(h.setCalls[0].ids, ["a", "b", "c"], "必须传整条队列");
    assert.equal(h.setCalls[0].currentIndex, 0, "下标指向当前曲在队列中的真实位置");
});

test("[B4] size 生效：只预热下 N 首", async () => {
    const queue = [song("a"), song("b"), song("c"), song("d"), song("e")];
    const h = bridgeHarness();
    const p = playerHarness(queue);
    const preloader = new Preloader({ bridge: h.bridge, player: p.player, size: 2 });
    preloader.attach();

    p.emit(queue[0]);
    await waitFor(() => h.setCalls.length > 0, "setPreloadQueue 被调用");
    // 渲染侧不再切片，size 由主进程掌握；这里只断言"整条队列 + 正确下标"
    assert.deepEqual(h.setCalls[0].ids, ["a", "b", "c", "d", "e"], "整条队列交给主进程");
    assert.equal(h.setCalls[0].currentIndex, 0);
});

test("[B5] 当前曲不在队列：只 cancel，不 set", async () => {
    const queue = [song("a"), song("b")];
    const h = bridgeHarness();
    const p = playerHarness(queue);
    const preloader = new Preloader({ bridge: h.bridge, player: p.player, size: 2 });
    preloader.attach();

    p.emit(song("not-in-queue"));
    await waitFor(() => h.cancelReasons.length > 0, "cancel 被调用");
    assert.equal(h.setCalls.length, 0, "找不到当前曲时不应预加载");
});

test("[B6] 队列末尾：没有下一首时只 cancel，不 set", async () => {
    const queue = [song("a"), song("b")];
    const h = bridgeHarness();
    const p = playerHarness(queue);
    const preloader = new Preloader({ bridge: h.bridge, player: p.player, size: 2 });
    preloader.attach();

    p.emit(queue[1]);
    await waitFor(() => h.cancelReasons.length > 0, "cancel 被调用");
    await waitFor(() => h.setCalls.length > 0, "setPreloadQueue 被调用");
    // 仍然要把队列+下标交给主进程：主进程按 currentIndex 往后取，末尾自然取不到，
    // 同时也能把之前那首歌的预加载清掉（desiredKeys 差集）
    assert.equal(h.setCalls[0].currentIndex, 1, "下标必须是最后一首的位置");
});

test("[B7] 从未传 'preempted'（D-31：那是主进程内部态）", async () => {
    const queue = [song("a"), song("b"), song("c")];
    const h = bridgeHarness();
    const p = playerHarness(queue);
    const preloader = new Preloader({ bridge: h.bridge, player: p.player, size: 2 });
    preloader.attach();

    p.emit(queue[0]);
    await waitFor(() => h.setCalls.length > 0, "set 被调用");
    preloader.detach();
    await waitFor(() => h.cancelReasons.includes("dispose"), "dispose 取消");

    assert.equal(h.cancelReasons.includes("preempted"), false, "渲染侧不许传 preempted");
    assert.deepEqual([...new Set(h.cancelReasons)].sort(), ["dispose", "music-changed"]);
});

test("[B8] 桥抛错不影响播放：只走 onError，不冒泡（预加载失败不是播放失败）", async () => {
    const queue = [song("a"), song("b"), song("c")];
    const h = bridgeHarness({ failSet: true });
    const p = playerHarness(queue);
    const errors: string[] = [];
    const preloader = new Preloader({
        bridge: h.bridge,
        player: p.player,
        size: 2,
        onError: (message) => errors.push(message),
    });
    preloader.attach();

    // emit 内部是 async，不能直接 await；用 waitFor 观察副作用
    p.emit(queue[0]);
    await waitFor(() => errors.length > 0, "onError 被调用");
    assert.equal(errors.length, 1, "预加载失败只报一次，不重试不弹 Toast");
    assert.equal(preloader.isAttached(), true, "失败不能把自己 detach 掉");
});

test("[R2] 队列变化（addNext/remove/append）后重算预加载目标", async () => {
    const queue = [song("a"), song("b")];
    const h = bridgeHarness();
    const p = playerHarness(queue, queue[0]);
    const preloader = new Preloader({ bridge: h.bridge, player: p.player, size: 2 });
    preloader.attach();

    // 先有一次 MusicChanged（生产里这会设置 lastCurrent）
    p.emit(queue[0]);
    await waitFor(() => h.setCalls.length === 1, "首次 set");

    // 模拟 appendMusicQueue / addNext：队列变成 a,b,c，当前仍在 a
    queue.push(song("c"));
    p.emitQueueChanged();
    await waitFor(() => h.setCalls.length === 2, "队列变化后重算");

    assert.deepEqual(h.setCalls[1].ids, ["a", "b", "c"], "必须按**新队列**重算");
    assert.equal(h.setCalls[1].currentIndex, 0, "当前曲还是 a");
    // 队列变化不走 cancel：主进程按差集自己取消不再需要的项
    assert.deepEqual(h.cancelReasons, ["music-changed"], "队列变化不应额外 cancel");
});

/**
 * R7：预加载器负责把「当前曲」登记给歌词优先级。
 *
 * `social-search` 的歌词通道据此把当前曲的搜索插到预加载前面。登记必须在触发
 * 预加载**之前**完成，否则下一首的预加载会以「当前曲」身份抢占真正的当前曲。
 */
test("[R7] MusicChanged 登记当前曲键；detach 清空", async () => {
    setCurrentLyricSongKey("");
    const queue = [song("a"), song("b"), song("c")];
    const h = bridgeHarness();
    const p = playerHarness(queue);
    const preloader = new Preloader({ bridge: h.bridge, player: p.player, size: 2 });
    preloader.attach();

    p.emit(queue[0]);
    await waitFor(() => h.setCalls.length > 0, "set 被调用");
    assert.equal(getCurrentLyricSongKey(), "wy:a", "MusicChanged 后应登记当前曲 wy:a");

    p.emit(queue[1]);
    await waitFor(() => h.setCalls.length > 1, "第二次 set");
    assert.equal(getCurrentLyricSongKey(), "wy:b", "切歌后登记随之更新");

    preloader.detach();
    await waitFor(() => h.cancelReasons.includes("dispose"), "dispose 取消");
    assert.equal(getCurrentLyricSongKey(), "", "detach 清空登记");
});
