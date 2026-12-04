/**
 * @file __tests__/source-stats.test.ts
 * @description
 * P2 统计存储单测（V2 口径）：
 * - 成功 / 失败 / 超时样本入 `source:` 与 `platform:` 两个 key；
 * - 每 key 最多 {@link MAX_SAMPLES_PER_KEY}(=10) 条环形（第 11 条丢最旧）；
 * - 平台摘要 = 同平台**成功率最高源**的摘要（`platform:` 混算不参与）；
 * - 摘要缓存：命中后 `record` 失效，再读得到新值；
 * - 总 key ≤ 200（按最后样本时间淘汰最久未更新）；
 * - `IStatSummary` 派生（成功率 / 仅成功样本平均延迟 / sampled）；
 * - 持久化往返 + 重启加载（旧文件 100 条载入即裁到最新 10 条）；
 * - 写盘失败不抛错（不影响播放）。
 *
 * 运行：`node scripts/run-tests.mjs`（全量；**不要**用裸 `npx tsx --test` 单跑，
 * 那样会绕过内存 logger 往真机 main.log 写测试日志）。
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
    MAX_KEYS,
    MAX_SAMPLES_PER_KEY,
    SourceStatsStore,
    makePlatformStatKey,
    makeSourceStatKey,
    summarizeSamples,
    type ISourceStatsDeps,
} from "../index";

/**
 * 构造一个可控内存 store。
 *
 * @param options `read` 初始内容 / 自定义 write / 可控时钟
 */
function makeStore(options: {
    initial?: string | null;
    onWrite?: (text: string) => void;
} = {}): {
    store: SourceStatsStore;
    written: () => string | null;
    tick: (ms: number) => void;
} {
    let content = options.initial ?? null;
    let clock = 1_000_000;
    const deps: ISourceStatsDeps = {
        read: () => content,
        write: (text) => {
            if (options.onWrite) {
                options.onWrite(text);
                return;
            }
            content = text;
        },
        now: () => clock,
        // 单测里绝不能让去抖定时器在断言之间偷偷触发：用一个「永不自动执行」的调度器
        setTimeoutFn: () => 0,
        clearTimeoutFn: () => undefined,
    };
    const store = new SourceStatsStore(deps);
    store.load();
    return {
        store,
        written: () => content,
        tick: (ms) => {
            clock += ms;
        },
    };
}

test("[P2] 成功 / 失败 / 超时都落样本：同时写 source 与 platform 两个 key", () => {
    const { store, tick } = makeStore();
    tick(1);
    store.record({ sourceId: "s1", platform: "wy", ok: true, ms: 120 });
    tick(1);
    store.record({ sourceId: "s1", platform: "wy", ok: false, ms: 3000 });
    tick(1);
    store.record({ sourceId: "s1", platform: "wy", ok: false, ms: 10000 });

    const summaries = store.getSummaries();
    const sourceKey = makeSourceStatKey("s1", "wy");
    const platformKey = makePlatformStatKey("wy");
    assert.equal(summaries[sourceKey].requests, 3);
    assert.equal(summaries[sourceKey].successes, 1);
    assert.equal(summaries[platformKey].requests, 3);
    assert.equal(summaries[platformKey].successes, 1);
});

test("[V2] 统计窗口 = 最近 10 次：写第 11 条丢最旧、保留最新", () => {
    assert.equal(MAX_SAMPLES_PER_KEY, 10, "统计窗口必须是 10（音源管理与平台路由 V2 约束 1）");
    const { store, tick } = makeStore();
    for (let i = 0; i <= MAX_SAMPLES_PER_KEY; i += 1) {
        tick(1);
        store.record({ sourceId: "s1", platform: "wy", ok: true, ms: i });
    }
    const samples = store.buildFile().keys[makeSourceStatKey("s1", "wy")];
    assert.equal(samples.length, MAX_SAMPLES_PER_KEY);
    // 最旧的一条（ms=0）应被丢弃，首条现在是 ms=1
    assert.equal(samples[0][2], 1);
    assert.equal(samples[samples.length - 1][2], MAX_SAMPLES_PER_KEY);
    // platform: 维度同样收敛到 10 条
    const platformSamples = store.buildFile().keys[makePlatformStatKey("wy")];
    assert.equal(platformSamples.length, MAX_SAMPLES_PER_KEY);
    assert.equal(store.getSummaries()[makeSourceStatKey("s1", "wy")].requests, MAX_SAMPLES_PER_KEY);
});

test("[P2] 总 key ≤ 200：按最后样本时间淘汰最久未更新", () => {
    const { store, tick } = makeStore();
    // 250 个互不相同的 source+platform → 500 个 key，超上限
    for (let i = 0; i < 250; i += 1) {
        tick(1);
        store.record({ sourceId: `s${i}`, platform: `p${i}`, ok: true, ms: 10 });
    }
    assert.equal(store.getKeyCount(), MAX_KEYS);
    const keys = Object.keys(store.buildFile().keys);
    // 最旧的几个（s0 / p0）应被淘汰，最新的 s249 必须在
    assert.equal(keys.includes(makeSourceStatKey("s0", "p0")), false);
    assert.equal(keys.includes(makePlatformStatKey("p0")), false);
    assert.equal(keys.includes(makeSourceStatKey("s249", "p249")), true);
});

test("[P2] IStatSummary：成功率 + 仅成功样本平均延迟 + sampled", () => {
    const summary = summarizeSamples([
        [1, 1, 100],
        [2, 1, 200],
        [3, 0, 9000], // 失败（含超时）不计入均值
    ]);
    assert.equal(summary.requests, 3);
    assert.equal(summary.successes, 2);
    assert.equal(summary.successRate, 2 / 3);
    // 只对成功样本求均值：(100 + 200) / 2 = 150
    assert.equal(summary.avgLatencyMs, 150);
    assert.equal(summary.sampled, true);

    const notSampled = summarizeSamples([
        [1, 1, 100],
        [2, 0, 500],
    ]);
    assert.equal(notSampled.sampled, false);

    const empty = summarizeSamples([]);
    assert.deepEqual(empty, {
        requests: 0,
        successes: 0,
        successRate: 0,
        avgLatencyMs: 0,
        sampled: false,
    });
});

test("[P2] 持久化往返 + 重启加载", () => {
    const { store, written, tick } = makeStore();
    tick(1);
    store.record({ sourceId: "s1", platform: "wy", ok: true, ms: 88 });
    tick(1);
    store.record({ sourceId: "s1", platform: "wy", ok: false, ms: 1200 });
    store.flush();

    const raw = written();
    assert.ok(raw, "flush 后必须写盘");
    const parsed = JSON.parse(raw as string);
    assert.equal(parsed.version, 1);
    assert.ok(parsed.keys[makeSourceStatKey("s1", "wy")].length === 2);

    // 用同一份内容造一个「重启后」的 store
    const revived = makeStore({ initial: raw });
    const summary = revived.store.getSummaries()[makeSourceStatKey("s1", "wy")];
    assert.equal(summary.requests, 2);
    assert.equal(summary.successes, 1);
});

test("[P2] 坏文件 / 写盘失败不影响调用方（不抛错）", () => {
    // 坏 JSON 按空统计启动
    const bad = makeStore({ initial: "{ not json" });
    assert.equal(bad.store.getKeyCount(), 0);
    bad.store.record({ sourceId: "s1", platform: "wy", ok: true, ms: 1 });
    assert.equal(bad.store.getSummaries()[makeSourceStatKey("s1", "wy")].requests, 1);

    // write 抛错：record / flush 都不抛，数据仍在内存里可读
    const failing = makeStore({
        onWrite: () => {
            throw new Error("disk full");
        },
    });
    assert.doesNotThrow(() => {
        failing.store.record({ sourceId: "s1", platform: "wy", ok: true, ms: 5 });
        failing.store.flush();
    });
    assert.equal(failing.store.getSummaries()[makeSourceStatKey("s1", "wy")].requests, 1);
});

test("[P2] clear 清空并立即落盘；源 / 平台视图分别可用", () => {
    const { store, written, tick } = makeStore();
    tick(1);
    store.record({ sourceId: "s1", platform: "wy", ok: true, ms: 10 });
    tick(1);
    store.record({ sourceId: "s2", platform: "tx", ok: false, ms: 20 });

    assert.equal(Object.keys(store.getSourceSummaries()).length, 2);
    assert.equal(Object.keys(store.getPlatformSummaries()).length, 2);

    store.clear();
    assert.equal(store.getKeyCount(), 0);
    const parsed = JSON.parse(written() as string);
    assert.deepEqual(parsed.keys, {});
});

test("[V2] 平台摘要 = 同平台成功率最高源（platform: 混算不参与）", () => {
    const { store, tick } = makeStore();
    // s1@wy：1 成功 1 失败 → 0.5；s2@wy：2 成功 → 1.0
    tick(1);
    store.record({ sourceId: "s1", platform: "wy", ok: true, ms: 100 });
    tick(1);
    store.record({ sourceId: "s1", platform: "wy", ok: false, ms: 5000 });
    tick(1);
    store.record({ sourceId: "s2", platform: "wy", ok: true, ms: 300 });
    tick(1);
    store.record({ sourceId: "s2", platform: "wy", ok: true, ms: 500 });

    // platform:wy 的混算成功率 = 3/4 = 0.75，但平台摘要必须取 s2 的 1.0
    const mixed = store.getSummaries()[makePlatformStatKey("wy")];
    assert.equal(mixed.requests, 4);
    assert.equal(mixed.successRate, 0.75);

    const platform = store.getPlatformSummaries()["wy"];
    assert.equal(platform.successRate, 1);
    assert.equal(platform.requests, 2, "取的是 s2 自己的样本数，不是混算的 4");
    assert.equal(platform.avgLatencyMs, 400);

    // 源维度不受影响
    const sources = store.getSourceSummaries();
    assert.equal(sources["s1"].successRate, 0.5);
    assert.equal(sources["s2"].successRate, 1);
});

test("[V2] 摘要缓存：命中后 record 失效，再读得到新值", () => {
    const { store, tick } = makeStore();
    tick(1);
    store.record({ sourceId: "s1", platform: "wy", ok: true, ms: 100 });

    // 首次读取 → 建缓存；重复读取必须一致（命中缓存）
    const first = store.getPlatformSummaries()["wy"];
    const firstAgain = store.getPlatformSummaries()["wy"];
    assert.equal(first.requests, 1);
    assert.deepEqual(firstAgain, first);

    // 新样本进来后，缓存必须失效（否则永远读到旧值）
    tick(1);
    store.record({ sourceId: "s1", platform: "wy", ok: true, ms: 100 });
    assert.equal(store.getPlatformSummaries()["wy"].requests, 2);
    assert.equal(store.getSummaries()[makeSourceStatKey("s1", "wy")].requests, 2);
    assert.equal(store.getSourceSummaries()["s1"].requests, 2);

    // clear 之后同样失效
    store.clear();
    assert.deepEqual(store.getPlatformSummaries(), {});
    assert.deepEqual(store.getSummaries(), {});
});

test("[V2] 摘要缓存对外只读：改返回值影响不到缓存", () => {
    const { store, tick } = makeStore();
    tick(1);
    store.record({ sourceId: "s1", platform: "wy", ok: true, ms: 100 });

    const key = makeSourceStatKey("s1", "wy");
    const snapshot = store.getSummaries();
    const summary = snapshot[key];
    // 值对象被冻结：严格模式下写入抛 TypeError，非严格模式下静默失败 —— 两种都不得改到缓存
    try {
        (summary as { requests: number }).requests = 999;
    } catch {
        /* 冻结对象在严格模式下会抛，属预期 */
    }
    assert.notEqual(summary.requests, 999);
    assert.equal(store.getSummaries()[key].requests, 1);

    // 容器是浅拷贝：往返回对象里塞 key 不会污染缓存
    snapshot["source:injected@wy"] = { ...summary };
    assert.equal(store.getSummaries()["source:injected@wy"], undefined);
});

test("[V2] 升级兼容：旧文件每 key 100 条，载入即裁到最新 10 条", () => {
    // 模拟升级前落盘的 100 条样本（ms 依次 0..99）
    const legacySamples = Array.from({ length: 100 }, (_, i) => [1_000_000 + i, 1, i]);
    const legacy = JSON.stringify({
        version: 1,
        updatedAt: 1_000_099,
        keys: {
            [makeSourceStatKey("s1", "wy")]: legacySamples,
            [makePlatformStatKey("wy")]: legacySamples,
        },
    });
    const { store } = makeStore({ initial: legacy });
    const file = store.buildFile();
    const sourceSamples = file.keys[makeSourceStatKey("s1", "wy")];
    assert.equal(sourceSamples.length, MAX_SAMPLES_PER_KEY);
    // 保留的是最新 10 条（ms 90..99），最旧的 90 条被裁掉
    assert.equal(sourceSamples[0][2], 90);
    assert.equal(sourceSamples[sourceSamples.length - 1][2], 99);
    assert.equal(file.keys[makePlatformStatKey("wy")].length, MAX_SAMPLES_PER_KEY);
    assert.equal(store.getSummaries()[makeSourceStatKey("s1", "wy")].requests, MAX_SAMPLES_PER_KEY);
    assert.equal(store.getPlatformSummaries()["wy"].requests, MAX_SAMPLES_PER_KEY);
});
