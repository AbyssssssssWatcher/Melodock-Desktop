/**
 * @file 同名音源版本去重单测（W6）
 * @description
 * 运行：`npx tsx --test src/shared/source-registry/main/__tests__/same-name-version.test.ts`
 *
 * 覆盖 plan W6 §7 的七种场景：
 * 1. 同名 v1.2.0 已装 → 导入 v1.2.1：旧文件/注册/meta 被删，只剩 1 个，`replaced.length===1`；
 * 2. 同名 v1.2.1 已装 → 导入 v1.2.0：不落盘、旧保留、`keptNewer`；
 * 3. 同名同版本不同内容：跳过、旧保留；
 * 4. 旧有版本 / 新无 → 保留旧；旧无 / 新有 → 替换；都无 → 替换；
 * 5. 新脚本注册失败 + 旧存在：旧保留、新文件被清理、`keptExistingOnError`；
 * 6. 同名内容但不同 name：并存（证明只看 name）；
 * 7. hash 完全相同：仍 `duplicated`，不触发替换。
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { SourceRegistry } from "../index";
import { SourceStorage } from "../storage";
import type { IRegistryMetaStore, IRuntimeScriptInfoLike, IScriptRuntimeLike } from "../installer";

/**
 * 构造一个带 JSDoc `@name` / `@version` 的测试脚本。
 *
 * `tail` 用来在同一 name/version 下制造不同源码（用于验证「同版本不同内容」）。
 */
function makeVersionedCode(
    name: string,
    version: string | undefined,
    sourceKeys: string[] = ["tx"],
    tail = "",
): string {
    const versionLine = version ? ` * @version ${version}\n` : "";
    return [
        "/**",
        ` * @name ${name}`,
        versionLine.trimEnd(),
        " */",
        `// registry-test: sources=${sourceKeys.join(",")} state=ok`,
        `module.exports = { name: "${name}", platform: "${sourceKeys[0] ?? "tx"}" };`,
        tail,
        "",
    ]
        .filter((line) => line.length > 0)
        .join("\n");
}

/** 假运行时：按源码标记产源，支持「注册即失败」 */
class FakeRuntime implements IScriptRuntimeLike {
    public scripts = new Map<string, IRuntimeScriptInfoLike>();
    public registerCalls: string[] = [];
    /** 置 true 后下一次 registerScript 抛错（模拟沙箱/语法问题） */
    public throwOnRegister = false;

    async registerScript(params: {
        scriptId?: string;
        name: string;
        code: string;
        author?: string;
        version?: string;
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
            author: params.author,
            version: params.version,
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
        return [...this.scripts.values()];
    }
}

/** 内存元数据存储 */
class MemoryMetaStore implements IRegistryMetaStore {
    public scriptMeta: ISource.IScriptMeta = {};
    public sourceMeta: ISource.ISourceMeta = {};

    getScriptMeta(): ISource.IScriptMeta {
        return JSON.parse(JSON.stringify(this.scriptMeta));
    }
    setScriptMeta(meta: ISource.IScriptMeta): void {
        this.scriptMeta = JSON.parse(JSON.stringify(meta));
    }
    getSourceMeta(): ISource.ISourceMeta {
        return JSON.parse(JSON.stringify(this.sourceMeta));
    }
    setSourceMeta(meta: ISource.ISourceMeta): void {
        this.sourceMeta = JSON.parse(JSON.stringify(meta));
    }
}

/** 每个用例一套独立依赖（模拟一次安装） */
async function createEnv() {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wj-same-"));
    const storage = new SourceStorage(path.join(dir, "wujie-sources"));
    const runtime = new FakeRuntime();
    const meta = new MemoryMetaStore();
    const registry = new SourceRegistry({ storage, runtime, meta });
    await registry.setup();
    return { dir, storage, runtime, meta, registry };
}

async function cleanup(dir: string): Promise<void> {
    await fs.rm(dir, { recursive: true, force: true });
}

test("1. 同名 v1.2.0 → 导入 v1.2.1：替换成功，旧文件/注册/meta 全删，只剩新的一份", async () => {
    const env = await createEnv();
    try {
        const old = await env.registry.installFromRawCode(
            makeVersionedCode("星海音源", "1.2.0", ["tx"]),
        );
        assert.equal((await env.storage.listScriptFiles()).length, 1);

        const next = await env.registry.installFromRawCode(
            makeVersionedCode("星海音源", "1.2.1", ["tx"], "// v1.2.1"),
        );

        assert.equal(next.duplicated, false);
        assert.equal(next.state, "ok");
        assert.ok(next.replaced, "必须回报被替换的旧版");
        assert.equal(next.replaced?.length, 1);
        assert.equal(next.replaced?.[0].scriptId, old.scriptId);
        assert.equal(next.replaced?.[0].version, "1.2.0");

        const scripts = env.registry.getAllScripts();
        assert.equal(scripts.length, 1, "同名只保留一份");
        assert.equal(scripts[0].scriptId, next.scriptId);
        assert.equal(scripts[0].version, "1.2.1");

        const files = await env.storage.listScriptFiles();
        assert.equal(files.length, 1);
        assert.equal(files[0].scriptId, next.scriptId, "旧脚本文件必须被删除");

        const runtimeIds = [...env.runtime.scripts.keys()];
        assert.deepEqual(runtimeIds, [next.scriptId], "旧运行时实例必须被移除");

        assert.deepEqual(
            Object.keys(env.meta.scriptMeta),
            [next.scriptId],
            "旧 scriptMeta 必须被清理",
        );
        assert.ok(env.meta.scriptMeta[next.scriptId]);
        console.log("  ✓ [1] v1.2.0 → v1.2.1 替换成功");
    } finally {
        await cleanup(env.dir);
    }
});

test("2. 同名 v1.2.1 → 导入 v1.2.0：保留旧版，不落盘，返回 keptNewer", async () => {
    const env = await createEnv();
    try {
        const old = await env.registry.installFromRawCode(
            makeVersionedCode("星海音源", "1.2.1", ["tx"]),
        );
        const next = await env.registry.installFromRawCode(
            makeVersionedCode("星海音源", "1.2.0", ["tx"], "// older"),
        );

        assert.equal(next.duplicated, false);
        assert.ok(next.keptNewer, "必须回报 keptNewer");
        assert.equal(next.keptNewer?.scriptId, old.scriptId);
        assert.equal(next.keptNewer?.version, "1.2.1");
        assert.equal(next.replaced, undefined);

        const files = await env.storage.listScriptFiles();
        assert.equal(files.length, 1, "更低版本不得落盘");
        assert.equal(files[0].scriptId, old.scriptId);
        assert.equal(env.runtime.registerCalls.length, 1, "更低版本不得注册");
        assert.deepEqual(Object.keys(env.meta.scriptMeta), [old.scriptId]);
        console.log("  ✓ [2] v1.2.1 已装 + 导入 v1.2.0 → keptNewer");
    } finally {
        await cleanup(env.dir);
    }
});

test("3. 同名同版本不同内容：跳过安装、保留旧版", async () => {
    const env = await createEnv();
    try {
        const old = await env.registry.installFromRawCode(
            makeVersionedCode("星海音源", "2.0.0", ["tx"]),
        );
        const next = await env.registry.installFromRawCode(
            makeVersionedCode("星海音源", "2.0.0", ["tx"], "// different content"),
        );

        assert.ok(next.keptNewer);
        assert.equal(next.keptNewer?.scriptId, old.scriptId);
        const files = await env.storage.listScriptFiles();
        assert.equal(files.length, 1);
        assert.equal(files[0].scriptId, old.scriptId, "同版本不静默覆盖");
        console.log("  ✓ [3] 同版本不同内容 → 保留旧版");
    } finally {
        await cleanup(env.dir);
    }
});

test("4a. 旧有版本 / 新无版本：保留旧版", async () => {
    const env = await createEnv();
    try {
        const old = await env.registry.installFromRawCode(
            makeVersionedCode("无版本音源", "1.0.0", ["tx"]),
        );
        const next = await env.registry.installFromRawCode(
            makeVersionedCode("无版本音源", undefined, ["tx"], "// no version"),
        );
        assert.ok(next.keptNewer);
        assert.equal(next.keptNewer?.scriptId, old.scriptId);
        assert.equal((await env.storage.listScriptFiles()).length, 1);
        console.log("  ✓ [4a] 旧有版本 / 新无 → 保留旧");
    } finally {
        await cleanup(env.dir);
    }
});

test("4b. 旧无版本 / 新有版本：替换", async () => {
    const env = await createEnv();
    try {
        const old = await env.registry.installFromRawCode(
            makeVersionedCode("无版本音源", undefined, ["tx"]),
        );
        const next = await env.registry.installFromRawCode(
            makeVersionedCode("无版本音源", "1.0.0", ["tx"]),
        );
        assert.equal(next.replaced?.length, 1);
        assert.equal(next.replaced?.[0].scriptId, old.scriptId);
        assert.deepEqual(Object.keys(env.meta.scriptMeta), [next.scriptId]);
        console.log("  ✓ [4b] 旧无 / 新有 → 替换");
    } finally {
        await cleanup(env.dir);
    }
});

test("4c. 两者都无版本：替换（无 version 用最新导入）", async () => {
    const env = await createEnv();
    try {
        const old = await env.registry.installFromRawCode(
            makeVersionedCode("无版本音源", undefined, ["tx"]),
        );
        const next = await env.registry.installFromRawCode(
            makeVersionedCode("无版本音源", undefined, ["tx"], "// newer drop"),
        );
        assert.equal(next.replaced?.length, 1);
        assert.equal(next.replaced?.[0].scriptId, old.scriptId);
        assert.equal((await env.storage.listScriptFiles()).length, 1);
        console.log("  ✓ [4c] 都无版本 → 替换");
    } finally {
        await cleanup(env.dir);
    }
});

test("5. 新脚本注册失败 + 旧存在：旧保留、新文件被清理、keptExistingOnError", async () => {
    const env = await createEnv();
    try {
        const old = await env.registry.installFromRawCode(
            makeVersionedCode("升级音源", "1.0.0", ["tx"]),
        );
        env.runtime.throwOnRegister = true;
        const next = await env.registry.installFromRawCode(
            makeVersionedCode("升级音源", "1.1.0", ["tx"], "// broken build"),
        );

        assert.equal(next.state, "error");
        assert.equal(next.keptExistingOnError, true);
        assert.equal(next.replaced, undefined);
        assert.ok(next.errorMessage && next.errorMessage.includes("模拟注册失败"));

        const files = await env.storage.listScriptFiles();
        assert.equal(files.length, 1, "新文件必须被回滚清理");
        assert.equal(files[0].scriptId, old.scriptId);

        const scripts = env.registry.getAllScripts();
        assert.equal(scripts.length, 1);
        assert.equal(scripts[0].scriptId, old.scriptId, "旧版必须保留");
        assert.equal(scripts[0].version, "1.0.0");

        assert.deepEqual(Object.keys(env.meta.scriptMeta), [old.scriptId], "不得写入新 meta");
        console.log("  ✓ [5] 注册失败 → 回滚新文件、保留旧版");
    } finally {
        await cleanup(env.dir);
    }
});

test("6. 同名不同内容但不同 name：并存（证明只看 name）", async () => {
    const env = await createEnv();
    try {
        const first = await env.registry.installFromRawCode(
            makeVersionedCode("音源甲", "1.0.0", ["tx"]),
        );
        const second = await env.registry.installFromRawCode(
            makeVersionedCode("音源乙", "1.0.0", ["tx"]),
        );

        assert.equal(second.duplicated, false);
        assert.equal(second.replaced, undefined);
        assert.equal(second.keptNewer, undefined);
        assert.notEqual(second.scriptId, first.scriptId);
        assert.equal(env.registry.getAllScripts().length, 2, "不同 name 必须并存");
        assert.equal((await env.storage.listScriptFiles()).length, 2);
        console.log("  ✓ [6] 不同 name 并存");
    } finally {
        await cleanup(env.dir);
    }
});

test("7. 源码 hash 完全相同：仍判 duplicated，不触发替换", async () => {
    const env = await createEnv();
    try {
        const code = makeVersionedCode("重复音源", "1.0.0", ["tx"]);
        const first = await env.registry.installFromRawCode(code);
        const second = await env.registry.installFromRawCode(code);

        assert.equal(second.duplicated, true);
        assert.equal(second.scriptId, first.scriptId);
        assert.equal(second.replaced, undefined);
        assert.equal(second.keptNewer, undefined);
        assert.equal(env.registry.getAllScripts().length, 1);
        assert.equal((await env.storage.listScriptFiles()).length, 1);
        console.log("  ✓ [7] hash 相同 → duplicated，不触发同名替换");
    } finally {
        await cleanup(env.dir);
    }
});