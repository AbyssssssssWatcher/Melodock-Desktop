/**
 * @file renderer/core/downloader/__tests__/task-queue.test.ts
 * @description
 * 下载任务调度内核的行为验证。
 *
 * 重点不是「能跑」，而是这三条容易写错、写错了用户就直接感受到的语义：
 * 1. **并发只约束「同时在跑几个」**，不是「一批只准放几个」（老实现用 p-queue 的 addAll 就有这个毛病）；
 * 2. **暂停/取消一个正在跑的任务必须真的 abort**，且 abort 之后那次 `run` 的结算要被丢弃
 *    （否则用户刚点暂停，行立刻又变成「失败」）；
 * 3. **取消保留行、删除移除行**——这是两个不同意图，不能合并。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createDownloadTaskQueue } from "../task-queue";

type T = { name: string };

/** 让微任务队列跑干净（队列内部用 Promise.resolve().then 启动任务） */
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

interface IHarness {
    queue: ReturnType<typeof createDownloadTaskQueue<T>>;
    /** 已启动任务的 resolve 句柄 */
    pending: Map<string, () => void>;
    /** 已启动任务的 reject 句柄 */
    failers: Map<string, (error: Error) => void>;
    started: string[];
    aborted: string[];
    active: number;
    peak: number;
}

/**
 * 造一个可控的队列：`run` 不会自己结束，必须测试手动 resolve/reject。
 *
 * @param concurrency 并发上限
 * @param opts `autoResolve` 为 true 时 `run` 立即完成（用于验证「完成后移除」）
 */
function buildHarness(concurrency: number, opts?: { autoResolve?: boolean }): IHarness {
    const pending = new Map<string, () => void>();
    const failers = new Map<string, (error: Error) => void>();
    const started: string[] = [];
    const aborted: string[] = [];
    const harness: IHarness = {
        queue: null as never,
        pending,
        failers,
        started,
        aborted,
        active: 0,
        peak: 0,
    };

    harness.queue = createDownloadTaskQueue<T>({
        concurrency,
        run: (task) => {
            started.push(task.key);
            harness.active += 1;
            harness.peak = Math.max(harness.peak, harness.active);
            if (opts?.autoResolve) {
                harness.active -= 1;
                return Promise.resolve();
            }
            return new Promise<void>((resolve, reject) => {
                pending.set(task.key, () => {
                    harness.active -= 1;
                    resolve();
                });
                failers.set(task.key, (error) => {
                    harness.active -= 1;
                    reject(error);
                });
            });
        },
        abort: (key) => {
            aborted.push(key);
            // 真实实现里 abort 会让 run 结算；这里模拟同样的效果
            pending.get(key)?.();
        },
    });

    return harness;
}

test("1. 并发上限只约束「同时在跑几个」，不是「一批只准放几个」", async () => {
    const h = buildHarness(2);
    h.queue.add([
        { key: "a", payload: { name: "a" } },
        { key: "b", payload: { name: "b" } },
        { key: "c", payload: { name: "c" } },
        { key: "d", payload: { name: "d" } },
    ]);
    await flush();

    assert.deepEqual(h.started, ["a", "b"], "先启动前两个，其余排队");
    assert.equal(h.queue.getActiveCount(), 2);

    h.pending.get("a")?.();
    await flush();
    assert.deepEqual(h.started, ["a", "b", "c"], "完成一个就补一个");
    assert.equal(h.peak, 2, "并发峰值不超过上限");
});

test("2. 暂停「等待中」的任务：直接变 paused，不会被启动", async () => {
    const h = buildHarness(1);
    h.queue.add([
        { key: "a", payload: { name: "a" } },
        { key: "b", payload: { name: "b" } },
    ]);
    await flush();
    assert.deepEqual(h.started, ["a"]);

    h.queue.pause("b");
    assert.equal(h.queue.getTask("b")?.state, "paused");

    h.pending.get("a")?.();
    await flush();
    assert.deepEqual(h.started, ["a"], "已暂停的任务不该被 pump 启动");
});

test("3. 暂停「下载中」的任务：必须真的调 abort，状态立刻变 paused", async () => {
    const h = buildHarness(2);
    h.queue.add([{ key: "a", payload: { name: "a" } }]);
    await flush();
    assert.equal(h.queue.getTask("a")?.state, "downloading");

    h.queue.pause("a");

    assert.deepEqual(h.aborted, ["a"], "下载中的暂停必须掐断传输");
    assert.equal(h.queue.getTask("a")?.state, "paused");
    assert.equal(h.queue.getTask("a")?.downloaded, 0, "进度清零，继续时从零重下");

    // abort 让 run 结算，但这一代已被丢弃 → 不能变成 error / 完成移除
    await flush();
    assert.equal(h.queue.getTask("a")?.state, "paused");
});

test("4. 继续：paused / cancelled / error 都能重新排队", async () => {
    const h = buildHarness(2);
    h.queue.add([{ key: "a", payload: { name: "a" } }]);
    await flush();
    h.queue.pause("a");
    await flush();

    h.queue.resume("a");
    await flush();
    assert.equal(h.queue.getTask("a")?.state, "downloading");
    assert.equal(h.started.filter((key) => key === "a").length, 2, "第二次真正启动");
});

test("5. 取消：中止但保留行，状态是 cancelled", async () => {
    const h = buildHarness(2);
    h.queue.add([{ key: "a", payload: { name: "a" } }]);
    await flush();

    h.queue.cancel("a");

    assert.deepEqual(h.aborted, ["a"]);
    assert.equal(h.queue.getTask("a")?.state, "cancelled", "行必须还在");
    assert.equal(h.queue.getSnapshot().length, 1, "取消不等于删除");
    assert.equal(h.queue.getActiveCount(), 0, "并发额度要还回去");
});

test("6. 删除：中止并从列表移除", async () => {
    const h = buildHarness(2);
    h.queue.add([
        { key: "a", payload: { name: "a" } },
        { key: "b", payload: { name: "b" } },
    ]);
    await flush();

    h.queue.remove("a");

    assert.deepEqual(h.aborted, ["a"]);
    assert.equal(h.queue.getTask("a"), undefined);
    assert.deepEqual(
        h.queue.getSnapshot().map((task) => task.key),
        ["b"],
    );
});

test("7. 全部暂停：一个都不许再启动；全部继续后恢复", async () => {
    const h = buildHarness(2);
    h.queue.add([
        { key: "a", payload: { name: "a" } },
        { key: "b", payload: { name: "b" } },
        { key: "c", payload: { name: "c" } },
    ]);
    await flush();

    h.queue.pauseAll();
    assert.equal(h.queue.isGlobalPaused(), true);
    assert.deepEqual(h.aborted.sort(), ["a", "b"]);
    assert.equal(h.queue.getSnapshot().every((task) => task.state === "paused"), true);

    await flush();
    assert.deepEqual(h.started, ["a", "b"], "暂停后 c 不会被启动");

    h.queue.resumeAll();
    await flush();
    assert.equal(h.queue.isGlobalPaused(), false);
    assert.equal(
        h.queue.getSnapshot().every((task) => task.state === "downloading" || task.state === "waiting"),
        true,
    );
});

test("8. 全部取消 / 全部删除", async () => {
    const h = buildHarness(2);
    h.queue.add([
        { key: "a", payload: { name: "a" } },
        { key: "b", payload: { name: "b" } },
        { key: "c", payload: { name: "c" } },
    ]);
    await flush();

    h.queue.cancelAll();
    assert.equal(h.queue.getSnapshot().length, 3, "全部取消保留 3 行");
    assert.equal(
        h.queue.getSnapshot().every((task) => task.state === "cancelled"),
        true,
    );

    h.queue.removeAll();
    assert.equal(h.queue.getSnapshot().length, 0);
    assert.equal(h.queue.getActiveCount(), 0);
});

test("9. 重复加入同一个任务不会产生第二条", async () => {
    const h = buildHarness(2);
    h.queue.add([{ key: "a", payload: { name: "a" } }]);
    await flush();
    h.queue.add([{ key: "a", payload: { name: "a" } }]);
    await flush();

    assert.equal(h.queue.getSnapshot().length, 1);
    assert.equal(h.started.length, 1, "不会重复启动");

    // 但「已取消」的可以重新加入
    h.queue.cancel("a");
    h.queue.add([{ key: "a", payload: { name: "a" } }]);
    await flush();
    assert.equal(h.queue.getTask("a")?.state, "downloading");
});

test("10. 完成的任务从列表移除；失败的任务保留并可重试", async () => {
    const h = buildHarness(2);
    h.queue.add([{ key: "ok", payload: { name: "ok" } }, { key: "bad", payload: { name: "bad" } }]);
    await flush();

    h.pending.get("ok")?.();
    h.failers.get("bad")?.(new Error("网络断了"));
    await flush();

    assert.equal(h.queue.getTask("ok"), undefined, "完成即离场（交给已下载页）");
    assert.equal(h.queue.getTask("bad")?.state, "error");
    assert.equal(h.queue.getTask("bad")?.msg, "网络断了");

    h.queue.resume("bad");
    await flush();
    assert.equal(h.queue.getTask("bad")?.state, "downloading");
});

test("11. 调整并发后立刻补位", async () => {
    const h = buildHarness(1);
    h.queue.add([
        { key: "a", payload: { name: "a" } },
        { key: "b", payload: { name: "b" } },
        { key: "c", payload: { name: "c" } },
    ]);
    await flush();
    assert.deepEqual(h.started, ["a"]);

    h.queue.setConcurrency(3);
    await flush();
    assert.deepEqual(h.started, ["a", "b", "c"]);
    assert.equal(h.peak, 3);
});

test("12. 进度只上报给仍在跑的那一代（暂停后到达的进度被丢弃）", async () => {
    const progress: number[] = [];
    let emit: ((downloaded?: number) => void) | null = null;
    const queue = createDownloadTaskQueue<T>({
        concurrency: 1,
        run: (task, ctx) =>
            new Promise<void>((resolve) => {
                emit = (downloaded) => ctx.onProgress(downloaded, 100);
                void task;
                void resolve;
            }),
        abort: () => {
            // 不结算，专门验证「换代后进度失效」
        },
    });

    queue.add([{ key: "a", payload: { name: "a" } }]);
    await flush();
    emit?.(30);
    assert.equal(queue.getTask("a")?.downloaded, 30);
    progress.push(queue.getTask("a")?.downloaded ?? -1);

    queue.pause("a");
    emit?.(60);
    assert.equal(queue.getTask("a")?.downloaded, 0, "暂停后的进度不该再写进任务");
    assert.deepEqual(progress, [30]);
});

/**************************** 「全部暂停」不能把调度器卡死 ****************
 *
 * 这一组是回归测试。曾经有一个 `globalPaused` 全局开关：`pauseAll()` 置位之后
 * 只有 `resumeAll()` 能清，而 `pump()` 第一行就 `return` —— 用户点过一次
 * 「全部暂停」，之后**任何**新下载都静默卡在 `waiting`（界面无提示），排查成本极高。
 *
 * 修法不是「在每个入口记得清标记」，而是**把那个开关删掉**：每个任务本来就有自己的
 * `paused` 状态，再记一份全局状态必然对不上。现在调度只看 `state === "waiting"`，
 * 「是不是全都暂停了」是派生的（`isGlobalPaused`）。
 *
 * 语义定案：全部暂停之后新加一项下载 → 新任务照常开跑；先前被暂停的行保持 `paused`。
 */

test("13. 「全部暂停」后重新下载：新任务照常开跑，已暂停的行不被顺带恢复", async () => {
    const h = buildHarness(1);
    h.queue.add([{ key: "a", payload: { name: "a" } }]);
    await flush();
    assert.deepEqual(h.started, ["a"]);

    h.queue.pauseAll();
    assert.equal(h.queue.isGlobalPaused(), true);
    assert.equal(h.queue.getTask("a")?.state, "paused");

    h.queue.add([{ key: "b", payload: { name: "b" } }]);
    await flush();

    assert.equal(h.queue.getTask("b")?.state, "downloading", "新任务必须真的跑起来");
    assert.deepEqual(h.started, ["a", "b"]);
    assert.equal(h.queue.getTask("a")?.state, "paused", "用户暂停过的行不许被顺手恢复");
    assert.equal(h.queue.isGlobalPaused(), false, "有一条在跑就不是「全部暂停」");
});

test("14. 「全部删除」之后重新下载不会被残留状态卡住", async () => {
    const h = buildHarness(1);
    h.queue.add([
        { key: "a", payload: { name: "a" } },
        { key: "b", payload: { name: "b" } },
    ]);
    await flush();

    h.queue.pauseAll();
    h.queue.removeAll();
    assert.equal(h.queue.isGlobalPaused(), false, "空表不该报「全部暂停」");
    assert.equal(h.queue.getActiveCount(), 0);

    h.queue.add([{ key: "c", payload: { name: "c" } }]);
    await flush();
    assert.equal(h.queue.getTask("c")?.state, "downloading");
    assert.deepEqual(h.started, ["a", "c"]);
});

/**************************** 让出的并发额度必须立刻被用上 ****************
 *
 * `stopRunning()` 是在**用户点下去的那一刻**把 `active` 还回去的，
 * 所以暂停 / 取消 / 删除一个正在跑的任务之后必须马上 `pump()`：
 * 否则并发数是「3 个槽只用了 2 个」，要等到下一次任意事件才补位，
 * 用户看到的是「明明还有任务在排队，进度条却不动了」。
 */

test("15. 取消一个正在跑的任务后，等待中的任务立刻补位", async () => {
    const h = buildHarness(1);
    h.queue.add([
        { key: "a", payload: { name: "a" } },
        { key: "b", payload: { name: "b" } },
    ]);
    await flush();
    assert.deepEqual(h.started, ["a"]);

    h.queue.cancel("a");
    await flush();

    assert.equal(h.queue.getTask("a")?.state, "cancelled", "取消要保留行");
    assert.deepEqual(h.started, ["a", "b"], "让出来的额度必须马上给等待任务");
    assert.equal(h.queue.getActiveCount(), 1);
});

test("16. 删除一个正在跑的任务后，等待中的任务立刻补位", async () => {
    const h = buildHarness(1);
    h.queue.add([
        { key: "a", payload: { name: "a" } },
        { key: "b", payload: { name: "b" } },
    ]);
    await flush();

    h.queue.remove("a");
    await flush();

    assert.equal(h.queue.getTask("a"), undefined, "删除要把行去掉");
    assert.deepEqual(h.started, ["a", "b"]);
    assert.equal(h.queue.getActiveCount(), 1);
});

test("17. 暂停一个正在跑的任务后，等待中的任务立刻补位", async () => {
    const h = buildHarness(1);
    h.queue.add([
        { key: "a", payload: { name: "a" } },
        { key: "b", payload: { name: "b" } },
    ]);
    await flush();

    h.queue.pause("a");
    await flush();

    assert.equal(h.queue.getTask("a")?.state, "paused");
    assert.deepEqual(h.started, ["a", "b"], "暂停单条不该让整个队列少跑一个");
    assert.equal(h.queue.getActiveCount(), 1);
});

test("18. isGlobalPaused 是派生量：全都暂停才为 true，空表 / 有一条在跑都是 false", async () => {
    const h = buildHarness(2);
    assert.equal(h.queue.isGlobalPaused(), false, "空表不是「全部暂停」");

    h.queue.add([
        { key: "a", payload: { name: "a" } },
        { key: "b", payload: { name: "b" } },
        { key: "c", payload: { name: "c" } },
    ]);
    await flush();
    assert.equal(h.queue.isGlobalPaused(), false, "两条在跑一条等待，当然不是全暂停");

    h.queue.pauseAll();
    assert.equal(h.queue.isGlobalPaused(), true, "三条全 paused 才是");

    h.queue.resume("a");
    await flush();
    assert.equal(h.queue.isGlobalPaused(), false, "有一条在跑就不再是「全部暂停」");

    h.queue.pauseAll();
    assert.equal(h.queue.isGlobalPaused(), true);
    h.queue.cancel("b");
    assert.equal(
        h.queue.isGlobalPaused(),
        false,
        "已取消的行不算「暂停」，否则 UI 会把「全部继续」显示成激活态",
    );

    // 新 add 一条（新的会开跑）之后也不再是「全部暂停」
    h.queue.resume("b");
    h.queue.add([{ key: "d", payload: { name: "d" } }]);
    await flush();
    assert.equal(h.queue.isGlobalPaused(), false);
});

test("19. 全部暂停之后单行「继续」：那一行必须真的跑起来，不许卡在等待中", async () => {
    const h = buildHarness(2);
    h.queue.add([
        { key: "a", payload: { name: "a" } },
        { key: "b", payload: { name: "b" } },
        { key: "c", payload: { name: "c" } },
    ]);
    await flush();
    assert.deepEqual(h.started, ["a", "b"]);

    h.queue.pauseAll();
    assert.equal(
        h.queue.getSnapshot().every((task) => task.state === "paused"),
        true,
        "全部暂停之后每条都是 paused",
    );

    /**
     * 用户实际路径：批量下一个歌单 → 点「全部暂停」去干别的 → 回来只想单独继续一首。
     *
     * 曾经这里有第二个入口漏掉：`resume()` 把 state 改回 `waiting` 并 `pump()`，
     * 但 `pump()` 第一行 `if (globalPaused) return;` —— 于是那一行永远停在 waiting，
     * 界面上还显示「暂停」按钮，点「继续」毫无反应，只能再点一次「全部继续」才活过来。
     *
     * 断言必须落在 `downloading` 这个**行为**上：只断言 isGlobalPaused() === false
     * 是抓不住它的（卡在 waiting 时那个派生量同样是 false）。
     */
    h.queue.resume("b");
    await flush();

    assert.equal(h.queue.getTask("b")?.state, "downloading", "单行继续必须真的开跑");
    assert.deepEqual(h.started, ["a", "b", "b"], "b 第二次被真正启动");
    assert.equal(h.queue.getTask("a")?.state, "paused", "没点继续的行保持暂停");
    assert.equal(h.queue.getTask("c")?.state, "paused", "没点继续的行保持暂停");
    assert.equal(h.queue.isGlobalPaused(), false);
});
