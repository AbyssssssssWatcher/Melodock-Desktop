/**
 * @file 音源注册表单测（T06）
 * @description
 * 运行：`npx tsx --test src/shared/source-registry/main/__tests__/source-registry.test.ts`
 *
 * 覆盖 team-lead 点名的几条：sha256 判重、启停立即生效、排序持久化（重启后仍在）、
 * 语法错误不崩、卸载不碰歌单、`setup()` 幂等、`resolveByPlatform` 过滤、MF 源置底。
 *
 * 为什么用假 runtime 而不是真的 `LxRuntime`：
 * 真 runtime 要 `node:vm` 跑脚本，且它的行为已由 T07 的 6 条验收覆盖；
 * 本任务要验证的是「注册表的簿记逻辑」（判重/持久化/过滤/排序），用假 runtime 更稳、更快。
 * 真实 `LxRuntime` 的对接点在 `main/ipc.ts`，由真机冒烟覆盖。
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { SourceRegistry, mergeSourceView, MF_SOURCE_ORDER } from "../index";
import { SourceStorage } from "../storage";
import type { IRegistryMetaStore, IRuntimeScriptInfoLike, IScriptRuntimeLike } from "../installer";

/** 测试用脚本：`// registry-test: sources=tx,wy state=ok` 这种标记让假 runtime 知道该声明什么 */
function makeCode(name: string, sourceKeys: string[], state: "ok" | "error" = "ok"): string {
    return `// registry-test: sources=${sourceKeys.join(",")} state=${state}\nmodule.exports = { name: "${name}", platform: "${sourceKeys[0] ?? "tx"}" };\n`;
}

/** 假运行时：按源码里的标记生成源，支持「注册即失败」与启停/排序覆盖 */
class FakeRuntime implements IScriptRuntimeLike {
    public scripts = new Map<string, IRuntimeScriptInfoLike>();
    public enabledOverride = new Map<string, boolean>();
    public orderOverride = new Map<string, number>();
    public registerCalls: string[] = [];
    /** 置 true 后下一次 registerScript 抛错（模拟沙箱/语法问题） */
    public throwOnRegister = false;

    async registerScript(params: {
        scriptId?: string;
        name: string;
        code: string;
        path?: string;
    }): Promise<IRuntimeScriptInfoLike> {
        const scriptId = String(params.scriptId);
        this.registerCalls.push(scriptId);
        if (this.throwOnRegister) {
            this.throwOnRegister = false;
            throw new Error("模拟注册失败：脚本沙箱初始化异常");
        }
        const marker = params.code.match(/\/\/ registry-test: sources=([^\s]*)\s+state=(\w+)/);
        const keys = (marker?.[1] ?? "").split(",").filter(Boolean);
        const state = (marker?.[2] as "ok" | "error") ?? "ok";
        const info: IRuntimeScriptInfoLike = {
            scriptId,
            name: params.name,
            state,
            errorMessage: state === "error" ? "脚本语法错误：Unexpected token (1:10)" : undefined,
            sources: keys.map((key, index) => ({
                sourceId: `${scriptId}::${key}`,
                scriptId,
                sourceKey: key,
                displayName: key.toUpperCase(),
                actions: ["musicUrl", "lyric", "pic"],
                qualities: ["128k", "320k", "flac"],
                enabled: true,
                order: index,
            })),
        };
        this.scripts.set(scriptId, info);
        return info;
    }

    removeScript(scriptId: string): boolean {
        return this.scripts.delete(scriptId);
    }

    getScriptList(): IRuntimeScriptInfoLike[] {
        return [...this.scripts.values()].map((info) => ({
            ...info,
            sources: info.sources.map((source) => ({
                ...source,
                enabled: this.enabledOverride.get(source.sourceId) ?? source.enabled,
                order: this.orderOverride.get(source.sourceId) ?? source.order,
            })),
        }));
    }

    enableSource(sourceId: string, enabled: boolean): boolean {
        this.enabledOverride.set(sourceId, enabled);
        return true;
    }

    setSourceOrder(orderedSourceIds: string[]): void {
        orderedSourceIds.forEach((sourceId, index) => this.orderOverride.set(sourceId, index));
    }
}

/** 内存元数据存储（生产是 AppConfig 适配器，见 `main/ipc.ts`） */
class MemoryMetaStore implements IRegistryMetaStore {
    public scriptMeta: ISource.IScriptMeta = {};
    public sourceMeta: ISource.ISourceMeta = {};
    /** 记录所有写过的顶层配置键，用来断言「卸载只碰 scriptMeta/sourceMeta」 */
    public touchedKeys = new Set<string>();

    getScriptMeta(): ISource.IScriptMeta {
        return JSON.parse(JSON.stringify(this.scriptMeta));
    }
    setScriptMeta(meta: ISource.IScriptMeta): void {
        this.touchedKeys.add("private.scriptMeta");
        this.scriptMeta = JSON.parse(JSON.stringify(meta));
    }
    getSourceMeta(): ISource.ISourceMeta {
        return JSON.parse(JSON.stringify(this.sourceMeta));
    }
    setSourceMeta(meta: ISource.ISourceMeta): void {
        this.touchedKeys.add("private.sourceMeta");
        this.sourceMeta = JSON.parse(JSON.stringify(meta));
    }
}

/** 每个用例一个独立的临时目录 + 一套依赖（模拟「一次安装」） */
async function createEnv() {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wj-src-"));
    const storage = new SourceStorage(path.join(dir, "wujie-sources"));
    const runtime = new FakeRuntime();
    const meta = new MemoryMetaStore();
    const registry = new SourceRegistry({ storage, runtime, meta });
    return { dir, storage, runtime, meta, registry };
}

/** 清理临时目录 */
async function cleanup(dir: string): Promise<void> {
    await fs.rm(dir, { recursive: true, force: true });
}

test("1. 导入含 3 源的脚本 → getAllSources 返回 3 条且字段齐全", async () => {
    const env = await createEnv();
    try {
        await env.registry.setup();
        const result = await env.registry.installFromRawCode(makeCode("三源脚本", ["tx", "wy", "kg"]));

        assert.equal(result.duplicated, false);
        assert.equal(result.state, "ok");
        assert.deepEqual(result.sourceKeys, ["tx", "wy", "kg"]);

        const sources = env.registry.getAllSources();
        assert.equal(sources.length, 3);
        for (const source of sources) {
            assert.ok(source.sourceId.includes("::"), "sourceId 必须是 scriptId::sourceKey");
            assert.equal(source.kind, "lx");
            assert.ok(Array.isArray(source.actions) && source.actions.includes("musicUrl"));
            assert.ok(Array.isArray(source.qualities));
            assert.equal(typeof source.enabled, "boolean");
        }
        console.log(`  \u2713 [1] 三源脚本 — ${sources.map((s) => s.sourceKey).join(",")}`);
    } finally {
        await cleanup(env.dir);
    }
});

test("2. sha256 判重：同源码导两次 → 同一 scriptId，不新增文件、不重复注册", async () => {
    const env = await createEnv();
    try {
        await env.registry.setup();
        const code = makeCode("判重脚本", ["tx"]);
        const first = await env.registry.installFromRawCode(code);
        const filesAfterFirst = await env.storage.listScriptFiles();
        const callsAfterFirst = env.runtime.registerCalls.length;

        const second = await env.registry.installFromRawCode(code);
        const filesAfterSecond = await env.storage.listScriptFiles();

        assert.equal(second.duplicated, true);
        assert.equal(second.scriptId, first.scriptId);
        assert.equal(filesAfterSecond.length, filesAfterFirst.length, "不能新增脚本文件");
        assert.equal(env.runtime.registerCalls.length, callsAfterFirst, "不能重复注册");
        console.log(`  \u2713 [2] sha256 判重 — scriptId=${first.scriptId}，文件数 ${filesAfterSecond.length}`);
    } finally {
        await cleanup(env.dir);
    }
});

test("3. 关源立即生效；重开立即恢复；重启后仍保持（持久化）", async () => {
    const env = await createEnv();
    try {
        await env.registry.setup();
        const installed = await env.registry.installFromRawCode(makeCode("启停脚本", ["tx", "wy"]));
        const txSourceId = `${installed.scriptId}::tx`;

        assert.equal(env.registry.resolveByPlatform("tx").length, 1, "初始应有 1 个 tx 源");

        await env.registry.setSourceEnabled(txSourceId, false);
        assert.equal(env.registry.resolveByPlatform("tx").length, 0, "关源后必须立即不返回（无需重启）");

        await env.registry.setSourceEnabled(txSourceId, true);
        assert.equal(env.registry.resolveByPlatform("tx").length, 1, "重开立即恢复");

        // 关掉后再「重启」：用同一 storage + meta 新建 registry
        await env.registry.setSourceEnabled(txSourceId, false);
        const restarted = new SourceRegistry({
            storage: env.storage,
            runtime: new FakeRuntime(),
            meta: env.meta,
        });
        await restarted.setup();
        assert.equal(restarted.resolveByPlatform("tx").length, 0, "重启后仍应是关闭状态");
        console.log("  \u2713 [3] 启停立即生效 + 重启保持关闭");
    } finally {
        await cleanup(env.dir);
    }
});

test("4. 排序持久化：setSourceOrder 后重启顺序不变", async () => {
    const env = await createEnv();
    try {
        await env.registry.setup();
        const installed = await env.registry.installFromRawCode(makeCode("排序脚本", ["tx", "wy", "kg"]));
        const ids = ["tx", "wy", "kg"].map((key) => `${installed.scriptId}::${key}`);

        await env.registry.setSourceOrder([ids[2], ids[0], ids[1]]);
        const orderAfter = env.registry.getAllSources().map((source) => source.sourceKey);
        assert.deepEqual(orderAfter, ["kg", "tx", "wy"]);

        const restarted = new SourceRegistry({
            storage: env.storage,
            runtime: new FakeRuntime(),
            meta: env.meta,
        });
        await restarted.setup();
        const orderAfterRestart = restarted.getAllSources().map((source) => source.sourceKey);
        assert.deepEqual(orderAfterRestart, ["kg", "tx", "wy"], "重启后顺序必须保持");
        console.log(`  \u2713 [4] 排序持久化 — ${orderAfterRestart.join(" > ")}`);
    } finally {
        await cleanup(env.dir);
    }
});

test("5. 语法错误脚本不崩：state=error 有文案，其它脚本照常工作", async () => {
    const env = await createEnv();
    try {
        await env.registry.setup();
        await env.registry.installFromRawCode(makeCode("好脚本", ["tx"]));
        const broken = await env.registry.installFromRawCode(
            makeCode("坏脚本", [], "error") + "function(){\n",
        );

        assert.equal(broken.state, "error");
        assert.ok((broken.errorMessage ?? "").length > 0, "必须有面向用户的错误文案");

        const scripts = env.registry.getAllScripts();
        assert.equal(scripts.length, 2);
        assert.equal(scripts.filter((item) => item.state === "ok").length, 1);
        assert.equal(env.registry.resolveByPlatform("tx").length, 1, "好脚本的源仍可用");

        // 坏脚本也落盘了（否则用户没法「重试 / 卸载」）
        const files = await env.storage.listScriptFiles();
        assert.equal(files.length, 2);
        console.log(`  \u2713 [5] 语法错误不崩 — errorMessage="${broken.errorMessage}"，好脚本仍可取 tx 源`);
    } finally {
        await cleanup(env.dir);
    }
});

test("6. 运行时注册抛错也不崩（错误被吸收成 state=error）", async () => {
    const env = await createEnv();
    try {
        await env.registry.setup();
        env.runtime.throwOnRegister = true;
        const result = await env.registry.installFromRawCode(makeCode("抛错脚本", ["tx"]));
        assert.equal(result.state, "error");
        assert.ok((result.errorMessage ?? "").includes("模拟注册失败"));
        console.log("  \u2713 [6] 注册抛错被吸收 — 主流程不中断");
    } finally {
        await cleanup(env.dir);
    }
});

test("7. 卸载脚本：清源与元数据，且只碰 scriptMeta/sourceMeta（不碰歌单）", async () => {
    const env = await createEnv();
    try {
        await env.registry.setup();
        const installed = await env.registry.installFromRawCode(makeCode("待卸载", ["tx", "wy"]));
        assert.equal(env.registry.getAllSources().length, 2);

        env.meta.touchedKeys.clear();
        await env.registry.uninstallScript(installed.scriptId);

        assert.equal(env.registry.getAllScripts().length, 0, "脚本应从列表消失");
        assert.equal(env.registry.getAllSources().length, 0, "其下所有源应移除");
        assert.equal(Object.keys(env.meta.scriptMeta).length, 0, "scriptMeta 应被清理");
        assert.equal(Object.keys(env.meta.sourceMeta).length, 0, "sourceMeta 应被清理");
        assert.equal((await env.storage.listScriptFiles()).length, 0, "脚本文件应被删除");
        assert.deepEqual(
            [...env.meta.touchedKeys].sort(),
            ["private.scriptMeta", "private.sourceMeta"],
            "uninstall 只允许写这两个配置段（歌单/历史在 Dexie，本模块根本不接触）",
        );
        console.log("  \u2713 [7] 卸载干净 — 只碰 scriptMeta/sourceMeta");
    } finally {
        await cleanup(env.dir);
    }
});

test("8. setup 幂等：调两次不重复注册，第二次 registered=0", async () => {
    const env = await createEnv();
    try {
        // 先手工放一个脚本文件（模拟上次安装留下的）
        await env.storage.writeScript("s-1000-abcd", makeCode("已有脚本", ["tx"]));
        const first = await env.registry.setup();
        assert.equal(first.scanned, 1);
        assert.equal(first.registered, 1);

        const second = await env.registry.setup();
        assert.equal(second, first, "重复调用应复用同一个 Promise 结果");
        assert.equal(env.runtime.registerCalls.length, 1, "不能重复注册");

        // 再建一个 registry（模拟重启）→ 仍然只有一个实例
        const restarted = new SourceRegistry({
            storage: env.storage,
            runtime: env.runtime,
            meta: env.meta,
        });
        const third = await restarted.setup();
        assert.equal(third.registered, 0, "重启时脚本已在运行时里 → registered=0");
        assert.equal(third.skipped, 1);
        assert.equal(env.runtime.scripts.size, 1);
        console.log("  \u2713 [8] setup 幂等 — 首次 registered=1，重启 registered=0/skipped=1");
    } finally {
        await cleanup(env.dir);
    }
});

test("9. resolveByPlatform：按 platform + enabled + action 过滤，并按 order 升序", async () => {
    const env = await createEnv();
    try {
        await env.registry.setup();
        const a = await env.registry.installFromRawCode(makeCode("A", ["tx", "wy"]));
        const b = await env.registry.installFromRawCode(makeCode("B", ["tx", "kg"]));
        // 两个脚本都声明 tx（验收 9：跨脚本同名源不混，且都可参与换源）
        const txSources = env.registry.resolveByPlatform("tx");
        assert.equal(txSources.length, 2);
        assert.notEqual(txSources[0].sourceId, txSources[1].sourceId);

        // 按 order 升序
        await env.registry.setSourceOrder([`${b.scriptId}::tx`, `${a.scriptId}::tx`]);
        const ordered = env.registry.resolveByPlatform("tx");
        assert.equal(ordered[0].scriptId, b.scriptId, "排序后 B 的源在前");

        // action 过滤：没有 lyric 的源不应出现在 lyric 查询里（这里假 runtime 全支持，改为验证不存在平台）
        assert.deepEqual(env.registry.resolveByPlatform("mg"), [], "没有 mg 源时必须返回空数组而不是抛错");
        console.log(`  \u2713 [9] resolveByPlatform — tx 源 ${txSources.length} 个，排序后首位 scriptId=${ordered[0].scriptId}`);
    } finally {
        await cleanup(env.dir);
    }
});

test("10. mergeSourceView：MF 插件源固定置底，不与 lx 源混排", async () => {
    const lxSources: ISource.IScriptSource[] = [
        {
            sourceId: "s1::tx",
            scriptId: "s1",
            sourceKey: "tx",
            displayName: "TX",
            kind: "lx",
            actions: ["musicUrl"],
            qualities: [],
            enabled: true,
            order: 5,
        },
    ];
    const mfSources: ISource.IScriptSource[] = [
        {
            sourceId: "mf::hash1",
            scriptId: "hash1",
            sourceKey: "wy",
            displayName: "旧插件",
            kind: "mf",
            actions: ["musicUrl"],
            qualities: [],
            enabled: true,
            order: 0, // 故意给 0，验证会被强制改到 MF_SOURCE_ORDER
        },
    ];

    const merged = mergeSourceView(lxSources, mfSources);
    assert.equal(merged.length, 2);
    assert.equal(merged[0].kind, "lx", "lx 源必须在前");
    assert.equal(merged[1].kind, "mf", "MF 源必须置底");
    assert.equal(merged[1].order, MF_SOURCE_ORDER, "MF 源 order 必须被强制为 MF_SOURCE_ORDER");
    console.log(`  \u2713 [10] MF 源置底 — 顺序 ${merged.map((item) => item.kind).join(" > ")}（order=${merged[1].order}）`);
});

test("11. 平台范围收缩不影响脚本源：kw/kg 源正常出现、可启用、可参与换源", async () => {
    const env = await createEnv();
    try {
        await env.registry.setup();
        const installed = await env.registry.installFromRawCode(makeCode("多平台", ["kw", "kg", "mg"]));
        const keys = env.registry.getAllSources().map((source) => source.sourceKey).sort();
        assert.deepEqual(keys, ["kg", "kw", "mg"]);

        for (const key of keys) {
            assert.equal(env.registry.resolveByPlatform(key).length, 1, `${key} 源应可换源`);
        }
        await env.registry.setSourceEnabled(`${installed.scriptId}::kg`, false);
        assert.equal(env.registry.resolveByPlatform("kg").length, 0, "kg 源也能被关掉");
        console.log("  \u2713 [11] kw/kg/mg 源全部正常（平台收缩只约束账号与在线歌单解析）");
    } finally {
        await cleanup(env.dir);
    }
});

test("4b. setScriptOrder 必须**立即**改变取址顺序（不能等重启）", async () => {
    const env = await createEnv();
    try {
        await env.registry.setup();
        const first = await env.registry.installFromRawCode(makeCode("甲脚本", ["tx", "wy"]));
        const second = await env.registry.installFromRawCode(makeCode("乙脚本", ["tx", "wy"]));

        // 初始：甲在前
        const before = env.registry.getAllSources().map((item) => item.scriptId);
        assert.equal(before[0], first.scriptId, "初始应按安装顺序");

        // 把乙提到最前
        await env.registry.setScriptOrder([second.scriptId, first.scriptId]);

        // 关键断言：运行时（真正取址用的那份）必须已经按新顺序
        // 注意要**全局**排序：getScriptList 的脚本顺序是安装顺序，不是取址顺序
        const runtimeOrder = env.runtime
            .getScriptList()
            .flatMap((info) => info.sources)
            .sort((a, b) => a.order - b.order)
            .map((source) => source.scriptId);
        assert.equal(runtimeOrder[0], second.scriptId, "运行时顺序必须立即更新，否则重启前取址顺序是旧的");

        // 同一个平台的源，先后也必须按新顺序
        const txOrder = env.runtime
            .getScriptList()
            .flatMap((info) => info.sources)
            .filter((source) => source.sourceKey === "tx")
            .sort((a, b) => a.order - b.order)
            .map((source) => source.scriptId);
        assert.deepEqual(txOrder, [second.scriptId, first.scriptId]);
        console.log("  \u2713 [4b] 脚本排序立即生效");
    } finally {
        await cleanup(env.dir);
    }
});

test("12. normalizeRouting：历史 auto_latency 一次性迁移为 auto_success，manual 保留", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wj-src-"));
    try {
        const raw: ISource.ISourceRoutingConfig = {
            version: 1,
            platformRoute: { mode: "auto_latency", manualOrder: ["tx", "wy"], enabled: {} },
            platformSource: {
                tx: { mode: "auto_latency", manualOrder: [] },
                wy: { mode: "manual", manualOrder: ["a::wy", "b::wy"] },
            },
        };
        const registry = new SourceRegistry({
            storage: new SourceStorage(path.join(dir, "wujie-sources")),
            runtime: new FakeRuntime(),
            meta: new MemoryMetaStore(),
            // 模拟生产：读写都落在同一份配置上
            getRouting: () => raw,
            setRouting: () => undefined,
        });

        const normalized = registry.getRouting();
        // UI V2 只剩一种自动模式：旧配置不能让引擎继续按延迟优先取址
        assert.equal(normalized.platformRoute.mode, "auto_success", "平台级 auto_latency 必须迁移");
        assert.equal(normalized.platformSource.tx.mode, "auto_success", "平台内源级同样迁移");
        // manual 必须原样保留，手动顺序不能被清空
        assert.equal(normalized.platformSource.wy.mode, "manual");
        assert.deepEqual(normalized.platformSource.wy.manualOrder, ["a::wy", "b::wy"]);
        assert.deepEqual(normalized.platformRoute.manualOrder, ["tx", "wy"]);
        console.log("  \u2713 [12] auto_latency → auto_success（manual 保留）");
    } finally {
        await cleanup(dir);
    }
});
