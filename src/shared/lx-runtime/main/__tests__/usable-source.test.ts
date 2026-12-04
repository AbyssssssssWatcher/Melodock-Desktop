/**
 * @file `LxRuntime.hasUsableMusicSource()` 单测
 * @description
 * 运行：`npx tsx --test src/shared/lx-runtime/main/__tests__/usable-source.test.ts`
 *
 * ## 这条查询为什么值得单独测
 * 它是「点网络歌曲到底该不该被拦住」的**唯一事实来源**。渲染进程拿它决定
 * 是弹「未导入可用音源」还是放行去取址。
 *
 * 历史回归（`adbf257`）：判据错用了 legacy MusicFree 插件目录
 * （`userData/musicfree-plugins`），而用户从「音源管理」导入的脚本落在
 * `userData/wujie-sources` —— 两套注册表互不相干，于是导入完 5 个脚本之后
 * 守卫仍然恒为真，**所有网络歌曲都播不了**。
 *
 * 因此这里钉死三件事：
 * 1. 没有任何脚本 → `false`（该提示的场景）；
 * 2. 有一个启用中且声明了 musicUrl 的源 → `true`（导入之后必须放行）；
 * 3. 源被禁用 / 只声明 lyric 等非 musicUrl action → `false`
 *    （「有脚本但一个都不能取址」与「没脚本」对用户是同一件事）；
 * 4. 与 `resolveByPlatform` 的口径**完全一致**，避免「说有源却一个都不去试」。
 */
import test from "node:test";
import assert from "node:assert/strict";

import { LxRuntime } from "../index";
import { ResolveCache } from "../resolve-cache";
import { SourceBreaker } from "../source-breaker";

/**
 * 造一段最小可用的音源脚本源码。
 *
 * 只做一件事：`inited` 里声明给定的源。不联网、不注册任何 action 实现 ——
 * 本文件测的是「声明了什么」，不是「能不能取到地址」。
 *
 * @param sources `inited.sources` 的原始写法
 * @returns 脚本源码
 */
function makeScript(sources: Record<string, unknown>): string {
    return `lx.send("inited", ${JSON.stringify({ sources })});`;
}

/**
 * 造一个干净的运行时（隔离缓存 / 熔断，避免测试之间互相污染）。
 *
 * @returns 运行时
 */
function makeRuntime(): LxRuntime {
    return new LxRuntime({
        proxy: false,
        resolveCache: new ResolveCache(),
        breaker: new SourceBreaker(),
    });
}

test("[usable] 没有任何脚本：false（这套判据就是「未导入音源」提示的开关）", () => {
    const runtime = makeRuntime();
    try {
        assert.equal(runtime.getAllSources().length, 0);
        assert.equal(runtime.hasUsableMusicSource(), false);
    } finally {
        runtime.dispose();
    }
});

test("[usable] 有启用中且声明 musicUrl 的源：true（导入之后必须放行）", async () => {
    const runtime = makeRuntime();
    try {
        await runtime.registerScript({
            scriptId: "s1",
            name: "星海",
            code: makeScript({
                tx: { name: "QQ 音乐", type: "music", actions: ["musicUrl", "lyric"], qualitys: ["128k", "320k"] },
            }),
        });
        assert.equal(runtime.getAllSources().length, 1, "脚本必须真的被加载出源");
        assert.equal(runtime.hasUsableMusicSource(), true);

        // 与「换源/取址」的筛选口径一致：有源就有候选源
        assert.equal(runtime.resolveByPlatform("tx", "musicUrl").length, 1);
    } finally {
        runtime.dispose();
    }
});

test("[usable] 源被禁用：false（禁用一个都不剩 == 等于没导入）", async () => {
    const runtime = makeRuntime();
    try {
        await runtime.registerScript({
            scriptId: "s1",
            name: "星海",
            code: makeScript({
                tx: { name: "QQ 音乐", type: "music", actions: ["musicUrl"], qualitys: ["320k"] },
            }),
        });
        const sourceId = runtime.getAllSources()[0].sourceId;

        assert.equal(runtime.enableSource(sourceId, false), true, "源必须存在才能被禁用");
        assert.equal(runtime.hasUsableMusicSource(), false);
        assert.equal(runtime.resolveByPlatform("tx", "musicUrl").length, 0, "禁用后不该再被当成候选源");

        runtime.enableSource(sourceId, true);
        assert.equal(runtime.hasUsableMusicSource(), true, "重新启用要立刻生效（用户点完就得能播）");
    } finally {
        runtime.dispose();
    }
});

test("[usable] 只声明 lyric / pic、没有 musicUrl：false（有脚本但取不了地址）", async () => {
    const runtime = makeRuntime();
    try {
        await runtime.registerScript({
            scriptId: "s1",
            name: "只有歌词",
            code: makeScript({
                tx: { name: "歌词源", type: "music", actions: ["lyric", "pic"], qualitys: [] },
            }),
        });
        assert.equal(runtime.getAllSources().length, 1, "源本身是存在的");
        assert.equal(runtime.hasUsableMusicSource(), false, "没有 musicUrl 就不能取址");
        assert.equal(runtime.resolveByPlatform("tx", "musicUrl").length, 0);
    } finally {
        runtime.dispose();
    }
});

test("[usable] 跨脚本拍平：任一脚本有可用源就为 true（用户装了多个脚本很常见）", async () => {
    const runtime = makeRuntime();
    try {
        await runtime.registerScript({
            scriptId: "only-lyric",
            name: "只有歌词",
            code: makeScript({ tx: { name: "歌词源", type: "music", actions: ["lyric"] } }),
        });
        assert.equal(runtime.hasUsableMusicSource(), false);

        await runtime.registerScript({
            scriptId: "with-url",
            name: "有地址",
            code: makeScript({ wy: { name: "网易云", type: "music", actions: ["musicUrl"] } }),
        });
        assert.equal(runtime.hasUsableMusicSource(), true);

        // 卸载掉唯一能给地址的脚本 → 立刻回到「没有可用音源」
        assert.equal(runtime.removeScript("with-url"), true);
        assert.equal(runtime.hasUsableMusicSource(), false);
    } finally {
        runtime.dispose();
    }
});

test("[usable] 「有源但没有当前平台」仍为 true（这个判据**不**按平台收缩）", async () => {
    const runtime = makeRuntime();
    try {
        await runtime.registerScript({
            scriptId: "s1",
            name: "只有网易云",
            code: makeScript({ wy: { name: "网易云", type: "music", actions: ["musicUrl"] } }),
        });

        // 用户只装了网易云的源，去播 QQ 的歌：
        // 这里必须是 true —— 说「未导入可用音源」是假话，会把用户引去重复导入。
        // 真正该给的提示来自编排层的 WJ-1005（平台 tx 下没有启用中的源）。
        assert.equal(runtime.hasUsableMusicSource(), true);
        assert.equal(runtime.resolveByPlatform("tx", "musicUrl").length, 0, "tx 确实没有源可试");
    } finally {
        runtime.dispose();
    }
});
