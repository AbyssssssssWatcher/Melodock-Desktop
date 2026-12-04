/**
 * @file main/__tests__/folia-provider-bridge.test.ts
 * @description `/melo/provider/*` 主进程桥的**请求合并**单测（`src/main/folia/provider-bridge.ts`）。
 *
 * ## 守的是什么
 *
 * 缺陷 A 的第二个根因是「Folia 重试 → 每次都打一轮平台请求」，修法是按
 * `action + params` 合并**正在跑**的相同请求。这条改动的语义有三条不能错：
 *
 * 1. **只合并进行中的请求，绝不缓存结果** —— 缓存住的话 Folia 的「刷新」会变成
 *    假动作（拿到的是上一轮旧数据）；
 * 2. **两个并发请求的应答不能串台** —— 每次真正下发的请求有自己的 `id`，
 *    应答按 `id` 回给对应的那条 Promise；
 * 3. 合并结束后能立刻开新一轮（用户连点刷新，第二下必须是新数据）。
 *
 * ## 为什么这个文件要自己伪造 electron
 *
 * `provider-bridge.ts` 用 `BrowserWindow.getAllWindows()` 找主窗口。单测进程里没有
 * electron，所以这里在 `require` 之前劫持 `node:module` 的 `_load`，给 `electron`
 * 换成一个只有 `BrowserWindow.getAllWindows()` 的假实现 —— 这样被测的是**真实的**
 * 生产代码，不是它的副本或 mock 版。
 *
 * 运行：`npx tsx --test src/main/__tests__/folia-provider-bridge.test.ts`
 */
import test from "node:test";
import assert from "node:assert/strict";
// eslint-disable-next-line @typescript-eslint/no-var-requires -- 需要劫持模块解析后再 require 被测模块
import Module from "node:module";
// 单测日志只进内存 stub：不让假数据写进真机 main.log。
import { testLogs } from "./helpers/inMemoryLogger";

/** 一次下发给渲染层的 IPC 请求（形状与 `dispatch` 一致） */
interface ISentRequest {
    id: string;
    action: string;
    params: Record<string, unknown>;
}

/** 假 webContents：只记下 `send()` 的内容 */
class FakeWebContents {
    readonly sent: ISentRequest[] = [];
    constructor(private readonly url: string) {}
    getURL(): string {
        return this.url;
    }
    send(_channel: string, payload: ISentRequest): void {
        this.sent.push(payload);
    }
}

/** 假 BrowserWindow：只要 `isDestroyed()` 与 `webContents` */
class FakeBrowserWindow {
    readonly webContents: FakeWebContents;
    destroyed = false;
    constructor(url = "http://localhost:3000/main_window#/main/home") {
        this.webContents = new FakeWebContents(url);
    }
    isDestroyed(): boolean {
        return this.destroyed;
    }
}

/** 当前 `BrowserWindow.getAllWindows()` 返回的窗口列表（每个用例自己摆） */
let windows: FakeBrowserWindow[] = [];

/** 把 `electron` 换成假实现，返回被测模块 */
function loadBridge(): typeof import("../folia/provider-bridge") {
    const moduleHost = Module as unknown as {
        _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    const original = moduleHost._load;
    moduleHost._load = function patched(request: string, parent: unknown, isMain: boolean): unknown {
        if (request === "electron") {
            return {
                BrowserWindow: {
                    getAllWindows: () => windows,
                },
            };
        }
        return original.call(this, request, parent, isMain);
    };
    try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires -- 必须在劫持生效后同步加载
        return require("../folia/provider-bridge") as typeof import("../folia/provider-bridge");
    } finally {
        moduleHost._load = original;
    }
}

const { FoliaProviderBridge } = loadBridge();

/** 造一个带一个主窗口的 bridge，并把该窗口的 IPC 记录一并返回 */
function createBridge(): { bridge: InstanceType<typeof FoliaProviderBridge>; sent: ISentRequest[] } {
    const mainWindow = new FakeBrowserWindow();
    windows = [mainWindow];
    const bridge = new FoliaProviderBridge();
    return { bridge, sent: mainWindow.webContents.sent };
}

/** 等到当前微任务队列排空（合并 / 清理都发生在微任务里） */
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

test("并发相同请求只下发一次 IPC，两个调用方拿到同一份结果", async () => {
    const { bridge, sent } = createBridge();

    const first = bridge.request("daily", {});
    const second = bridge.request("daily", {});
    assert.equal(sent.length, 1, "同一时刻的相同请求必须只下发一次");
    assert.equal(sent[0].action, "daily");

    bridge.handleResponse({ id: sent[0].id, data: ["song-1"] });
    const [a, b] = await Promise.all([first, second]);
    assert.deepEqual(a, ["song-1"]);
    assert.deepEqual(b, ["song-1"]);
});

test("参数顺序不同视为同一次请求（可合并）", async () => {
    const { bridge, sent } = createBridge();

    const first = bridge.request("playlistTracks", { id: "sheet:1", offset: 0, limit: 200 });
    const second = bridge.request("playlistTracks", { limit: 200, offset: 0, id: "sheet:1" });
    assert.equal(sent.length, 1, "键序不同不该被当成两次请求");

    bridge.handleResponse({ id: sent[0].id, data: { items: [] } });
    await Promise.all([first, second]);
});

test("合并只在进行中成立：结算之后再请求是新的一轮（刷新必须拿到新数据）", async () => {
    const { bridge, sent } = createBridge();

    const first = bridge.request("daily", {});
    bridge.handleResponse({ id: sent[0].id, data: ["old"] });
    assert.deepEqual(await first, ["old"]);

    const second = bridge.request("daily", {});
    assert.equal(sent.length, 2, "上一轮结束后必须重新下发（不缓存结果）");
    bridge.handleResponse({ id: sent[1].id, data: ["new"] });
    assert.deepEqual(await second, ["new"], "刷新必须拿到新一轮的数据");
});

test("不同 action / 不同参数并发下发两条，应答乱序也不串台", async () => {
    const { bridge, sent } = createBridge();

    const daily = bridge.request("daily", {});
    const fm = bridge.request("personalFm", {});
    assert.equal(sent.length, 2, "不同 action 不能合并");
    const dailyId = sent[0].id;
    const fmId = sent[1].id;
    assert.notEqual(dailyId, fmId, "每次下发的 id 必须唯一");

    // 倒序应答：先回后发的那一条
    bridge.handleResponse({ id: fmId, data: ["fm"] });
    bridge.handleResponse({ id: dailyId, data: ["daily"] });

    assert.deepEqual(await daily, ["daily"], "daily 不能拿到 fm 的答案");
    assert.deepEqual(await fm, ["fm"], "fm 不能拿到 daily 的答案");
});

test("没有主窗口时直接返回 null，且不下发 IPC", async () => {
    windows = [];
    const bridge = new FoliaProviderBridge();
    assert.equal(await bridge.request("daily", {}), null);
});

test("非主窗口（URL 不含 main_window）不作为应答方", async () => {
    const other = new FakeBrowserWindow("http://localhost:3000/lyric_window");
    windows = [other];
    const bridge = new FoliaProviderBridge();

    assert.equal(await bridge.request("daily", {}), null);
    assert.equal(other.webContents.sent.length, 0);
});

test("不认识的 id 直接忽略（超时之后迟到的应答不能把别人的请求结掉）", async () => {
    const { bridge, sent } = createBridge();
    const pending = bridge.request("daily", {});

    bridge.handleResponse({ id: "p-not-exist", data: ["ghost"] });
    bridge.handleResponse(null);
    bridge.handleResponse({});
    assert.equal(sent.length, 1);

    bridge.handleResponse({ id: sent[0].id, data: ["real"] });
    assert.deepEqual(await pending, ["real"]);
});

test("应答为 undefined 时按 null 收口（不让调用方拿到 undefined）", async () => {
    const { bridge, sent } = createBridge();
    const pending = bridge.request("daily", {});
    bridge.handleResponse({ id: sent[0].id, data: undefined });
    assert.equal(await pending, null);
});

test("合并期间参数不同的请求各自独立（不能被同 action 吞掉）", async () => {
    const { bridge, sent } = createBridge();

    const page0 = bridge.request("playlistTracks", { id: "sheet:1", offset: 0 });
    const page1 = bridge.request("playlistTracks", { id: "sheet:1", offset: 20 });
    assert.equal(sent.length, 2, "offset 不同是两次取数");

    bridge.handleResponse({ id: sent[1].id, data: ["page1"] });
    bridge.handleResponse({ id: sent[0].id, data: ["page0"] });
    assert.deepEqual(await page0, ["page0"]);
    assert.deepEqual(await page1, ["page1"]);
});

test("合并状态的清理不会误删后登记的条目", async () => {
    const { bridge, sent } = createBridge();

    const first = bridge.request("daily", {});
    bridge.handleResponse({ id: sent[0].id, data: ["first"] });
    await first;
    await flush();

    // 新一轮：先发一条、再发一条相同请求，第二条必须合并到第一条上
    const second = bridge.request("daily", {});
    const third = bridge.request("daily", {});
    assert.equal(sent.length, 2, "新一轮的相同请求仍然合并");
    bridge.handleResponse({ id: sent[1].id, data: ["second"] });
    assert.deepEqual(await second, ["second"]);
    assert.deepEqual(await third, ["second"]);
});

/** 合并 / 超时这类日志只能进内存 stub，绝不能落到真机 main.log。 */
test("provider 桥的日志只被内存 stub 收集", () => {
    assert.ok(
        testLogs.infos.some(entry => entry.message.includes("[folia] provider")),
        "桥的日志应被内存 stub 收集，而不是写进磁盘",
    );
});
