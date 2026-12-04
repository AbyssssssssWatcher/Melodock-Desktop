/**
 * @file lx-runtime/main/__tests__/platform-alias-wiring.test.ts
 * @description
 * T5b：平台 key 别名归一在运行时里的接线（计划 §3.5-K）。
 *
 * 验收口径：
 * 1. 脚本声明 `qs` 的源，`resolveByPlatform("qishui")` 能取到（bug 根因）；
 * 2. 真正取址时脚本收到的仍是**原始** `sourceKey`（`qs`）——脚本内部按自己的 key 路由，
 *    改成 `qishui` 会让脚本报「不支持的音乐源」；
 * 3. `sourceId` 仍是 `${scriptId}::${sourceKey}`（历史 manualOrder / 统计 key 不迁移）；
 * 4. 自定义平台（白名单之外）行为不变，不会被归一到官方平台。
 *
 * 运行：`npx tsx --test src/shared/lx-runtime/main/__tests__/platform-alias-wiring.test.ts`
 */
import test from "node:test";
import assert from "node:assert/strict";

import { LxRuntime } from "../index";
import { ResolveCache } from "../resolve-cache";
import { SourceBreaker } from "../source-breaker";

/**
 * 造一个会真正响应 musicUrl 的最小脚本。
 *
 * 返回的地址里带上 `payload.source`（脚本收到的源 key），
 * 这样用例可以从 `result.url` 反证「脚本拿到的是原 key」。
 *
 * @param sources `inited.sources` 原始写法
 * @returns 脚本源码
 */
function makeScript(sources: Record<string, unknown>): string {
    return [
        `lx.on("request", function (payload) {`,
        `  return "https://cdn.example.com/" + payload.source + "/" + payload.info.type + ".mp3";`,
        `});`,
        `lx.send("inited", { status: true, sources: ${JSON.stringify(sources)} });`,
    ].join("\n");
}

/**
 * 造一个干净的运行时（隔离缓存 / 熔断，探测注入的 probe 固定成功）。
 *
 * @returns 运行时
 */
function makeRuntime(): LxRuntime {
    return new LxRuntime({
        proxy: false,
        resolveCache: new ResolveCache(),
        breaker: new SourceBreaker(),
        // 只验平台匹配与源 key 透传，不真发网络请求
        probe: async () => ({
            ok: true,
            verdict: "ok",
            fromCache: false,
            format: { codec: "mp3", bitrate: 320_000, duration: 200 },
        }),
    });
}

/** 汽水源：脚本把汽水声明成 `qs`（实测墨渊 / 星海脚本就是如此） */
const QS_SOURCE = {
    qs: { name: "汽水音乐", type: "music", actions: ["musicUrl"], qualitys: ["128k", "320k"] },
};

test("[T5b] 声明 qs 的源能被 resolveByPlatform('qishui') 取到", async () => {
    const runtime = makeRuntime();
    try {
        await runtime.registerScript({ scriptId: "s-qs", name: "汽水源", code: makeScript(QS_SOURCE) });

        const [source] = runtime.getAllSources();
        assert.ok(source, "脚本必须真的被加载出源");
        assert.equal(source.sourceKey, "qs", "sourceKey 必须保持脚本声明原值（脚本内部路由依赖它）");
        assert.equal(source.platform, "qishui", "归一字段必须把 qs 收敛成 qishui");
        assert.equal(source.sourceId, "s-qs::qs", "sourceId 不能因归一而改变（历史统计 / manualOrder 不迁移）");

        // 歌曲 platform 是 qishui：修好前这里恒为 0，也就是「平台 qishui 下没有音源」
        assert.equal(runtime.resolveByPlatform("qishui", "musicUrl").length, 1, "qishui 必须能取到汽水源");
        // 别名 key 也要能取到（两侧都归一）
        assert.equal(runtime.resolveByPlatform("qs", "musicUrl").length, 1, "用别名 qs 查询同样应命中");
        assert.equal(runtime.resolveByPlatform(" QS ", "musicUrl").length, 1, "大小写 / 空白也要归一");
        assert.equal(runtime.resolveByPlatform("wy", "musicUrl").length, 0, "不能误伤其它平台");
    } finally {
        runtime.dispose();
    }
});

test("[T5b] 真正取址：脚本 callMusicUrl 收到原始 'qs'，结果平台仍是 qishui", async () => {
    const runtime = makeRuntime();
    try {
        await runtime.registerScript({ scriptId: "s-qs", name: "汽水源", code: makeScript(QS_SOURCE) });

        const result = await runtime.resolveMusicUrl({
            item: { platform: "qishui", id: "7000000001", title: "托期卡纳的晚风", artist: "某歌手", duration: 200 },
            quality: "standard",
            // 只验自身平台 → 不引入跨平台匹配
            crossPlatformResolve: false,
            budgetMs: 3_000,
            samePlatformBudgetMs: 2_000,
        });

        assert.equal(result.ok, true, `取址必须成功，实际：${JSON.stringify(result)}`);
        if (!result.ok) {
            return;
        }
        // 脚本返回的地址由 payload.source 拼成 —— 出现 /qs/ 证明脚本收到的是原 key
        assert.ok(result.url.includes("/qs/"), `脚本必须收到原始 sourceKey='qs'，实际 url=${result.url}`);
        assert.equal(result.sourceKey, "qs", "结果里的 sourceKey 保持脚本声明值");
        assert.equal(result.actualPlatform, "qishui", "实际出地址的平台是归一后的 qishui");
    } finally {
        runtime.dispose();
    }
});

test("[T5b] 自定义平台（白名单之外）行为不变：不被归一到官方平台", async () => {
    const runtime = makeRuntime();
    try {
        await runtime.registerScript({
            scriptId: "s-mix",
            name: "混合源",
            code: makeScript({
                ...QS_SOURCE,
                mycustom: { name: "自制源", type: "music", actions: ["musicUrl"], qualitys: ["128k"] },
            }),
        });

        const custom = runtime.getAllSources().find((source) => source.sourceKey === "mycustom");
        assert.ok(custom, "自定义源必须存在");
        assert.equal(custom.platform, "mycustom", "未知 key 原样返回，绝不能猜测成官方平台");
        assert.equal(custom.sourceId, "s-mix::mycustom");

        assert.equal(runtime.resolveByPlatform("mycustom", "musicUrl").length, 1, "自定义平台仍能取到自己的源");
        assert.equal(
            runtime.resolveByPlatform("qishui", "musicUrl").length,
            1,
            "qishui 只能取到汽水源（qs），不能把自定义源算进来",
        );
        assert.equal(runtime.resolveByPlatform("qishui", "musicUrl")[0].sourceKey, "qs");
    } finally {
        runtime.dispose();
    }
});

test("[T5b] 归一后仍尊重源的启用状态（禁用 qs 源 → qishui 无源）", async () => {
    const runtime = makeRuntime();
    try {
        await runtime.registerScript({ scriptId: "s-qs", name: "汽水源", code: makeScript(QS_SOURCE) });
        const sourceId = runtime.getAllSources()[0].sourceId;

        assert.equal(runtime.enableSource(sourceId, false), true);
        assert.equal(runtime.resolveByPlatform("qishui", "musicUrl").length, 0, "禁用后 qishui 不该再有源");

        runtime.enableSource(sourceId, true);
        assert.equal(runtime.resolveByPlatform("qishui", "musicUrl").length, 1, "重新启用立即生效");
    } finally {
        runtime.dispose();
    }
});