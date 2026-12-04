/**
 * @file 音源脚本「文件夹导入」单测
 * @description
 * 运行：`npx tsx --test src/shared/source-registry/main/__tests__/folder-import.test.ts`
 *
 * 覆盖团队要求：
 * 1. 递归收集 `.js` / `.json`（含多层子目录），非音源文件只计数不导入；
 * 2. 扫描结果稳定有序（同目录多次扫描顺序一致）；
 * 3. 深度上限 / 文件数上限生效且不抛错；
 * 4. **单个脚本失败不中断**（空脚本 + 正常脚本混合时，正常脚本仍入库）。
 *
 * 依赖真实文件系统（临时目录），因此每例结束都会 `rm -rf`。
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { SourceRegistry } from "../index";
import { SourceStorage } from "../storage";
import type {
    IRegistryMetaStore,
    IRuntimeScriptInfoLike,
    IScriptRuntimeLike,
} from "../installer";
import {
    MAX_FOLDER_DEPTH,
    MAX_FOLDER_FILES,
    collectSourceScriptsFromFolder,
    isSourceScriptFileName,
} from "../batch-import";

/** 测试用脚本内容（带标记，假 runtime 据此声明源） */
function makeCode(name: string, sourceKeys: string[]): string {
    return `// registry-test: sources=${sourceKeys.join(",")} state=ok\nmodule.exports = { name: "${name}" };\n`;
}

/** 与 batch-import.test.ts 同构的假运行时 */
class FakeRuntime implements IScriptRuntimeLike {
    public scripts = new Map<string, IRuntimeScriptInfoLike>();

    async registerScript(params: {
        scriptId?: string;
        name: string;
        code: string;
        path?: string;
    }): Promise<IRuntimeScriptInfoLike> {
        const scriptId = String(params.scriptId);
        const marker = params.code.match(/\/\/ registry-test: sources=([^\s]*)\s+state=(\w+)/);
        const keys = (marker?.[1] ?? "").split(",").filter(Boolean);
        const info: IRuntimeScriptInfoLike = {
            scriptId,
            name: params.name,
            state: "ok",
            sources: keys.map((key, index) => ({
                sourceId: `${scriptId}::${key}`,
                scriptId,
                sourceKey: key,
                displayName: key.toUpperCase(),
                actions: ["musicUrl"],
                qualities: ["128k"],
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

    enableSource(): boolean {
        return true;
    }

    setSourceOrder(): void {
        /* noop */
    }
}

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

async function createEnv() {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wj-src-folder-"));
    const storage = new SourceStorage(path.join(dir, "wujie-sources"));
    const runtime = new FakeRuntime();
    const meta = new MemoryMetaStore();
    const registry = new SourceRegistry({ storage, runtime, meta });
    await registry.setup();
    return { dir, registry, runtime };
}

/** 在 <root>/<rel> 写文件，自动建目录 */
async function writeFile(root: string, rel: string, content: string): Promise<string> {
    const full = path.join(root, rel);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, content, "utf8");
    return full;
}

// ---------------------------------------------------------------------------
// 1) 递归收集
// ---------------------------------------------------------------------------

test("[folder] 递归找出多层目录里的 .js / .json，非音源只计数", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wj-scan-"));
    try {
        await writeFile(dir, "a.js", makeCode("A", ["tx"]));
        await writeFile(dir, "b.json", "{\"name\":\"B\"}");
        await writeFile(dir, "readme.md", "# docs");
        await writeFile(dir, "sub/c.js", makeCode("C", ["wy"]));
        await writeFile(dir, "sub/deep/d.JS", makeCode("D", ["kg"]));
        await writeFile(dir, "sub/e.txt", "nope");

        const scan = await collectSourceScriptsFromFolder(dir);
        const names = scan.files.map((file) => path.relative(dir, file).replace(/\\/g, "/"));
        assert.deepEqual(names.sort(), ["a.js", "b.json", "sub/c.js", "sub/deep/d.JS"]);
        assert.equal(scan.scanned, 6, "6 个文件都被访问到");
        assert.equal(scan.skippedNonSource, 2, "readme.md / e.txt 被跳过");
        assert.equal(scan.truncated, false);
        assert.equal(scan.depthLimited, false);
        assert.deepEqual(scan.unreadableDirs, []);
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});

test("[folder] 扫描顺序稳定（同一目录两次结果一致）", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wj-scan-order-"));
    try {
        await writeFile(dir, "z.js", makeCode("Z", ["tx"]));
        await writeFile(dir, "a.js", makeCode("A", ["wy"]));
        await writeFile(dir, "m/b.js", makeCode("B", ["kg"]));
        await writeFile(dir, "m/a.js", makeCode("A2", ["kw"]));

        const first = await collectSourceScriptsFromFolder(dir);
        const second = await collectSourceScriptsFromFolder(dir);
        assert.deepEqual(first.files, second.files, "两次扫描必须完全同序");
        const names = first.files.map((file) => path.relative(dir, file).replace(/\\/g, "/"));
        assert.deepEqual(names, ["a.js", "z.js", "m/a.js", "m/b.js"], "同层按名字排序、子目录按层展开");
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});

test("[folder] 文件数上限：超限后截断标记为 true，其余不再收集", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wj-scan-cap-"));
    try {
        for (let index = 0; index < 5; index += 1) {
            await writeFile(dir, `s${index}.js`, makeCode(`S${index}`, ["tx"]));
        }
        const scan = await collectSourceScriptsFromFolder(dir, { maxFiles: 3 });
        assert.equal(scan.files.length, 3);
        assert.equal(scan.truncated, true);
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});

test("[folder] 深度上限生效：更深目录不再扫描但整体不抛错", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wj-scan-depth-"));
    try {
        await writeFile(dir, "top.js", makeCode("Top", ["tx"]));
        // 第 1 层与第 2 层各放一个，maxDepth=1 时第二层应被跳过
        await writeFile(dir, "d1/one.js", makeCode("One", ["wy"]));
        await writeFile(dir, "d1/d2/two.js", makeCode("Two", ["kg"]));

        const scan = await collectSourceScriptsFromFolder(dir, { maxDepth: 1 });
        const names = scan.files.map((file) => path.relative(dir, file).replace(/\\/g, "/"));
        assert.deepEqual(names.sort(), ["d1/one.js", "top.js"]);
        assert.equal(scan.depthLimited, true, "必须如实告诉用户有目录被深度限制");
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});

test("[folder] 根路径不是目录 / 不存在时明确报错", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wj-scan-bad-"));
    try {
        const filePath = await writeFile(dir, "a.js", makeCode("A", ["tx"]));
        await assert.rejects(
            () => collectSourceScriptsFromFolder(filePath),
            /不是文件夹/,
            "选了文件而不是文件夹要报错",
        );
        await assert.rejects(
            () => collectSourceScriptsFromFolder(path.join(dir, "nope")),
            /ENOENT|no such file/i,
        );
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});

test("[folder] 扩展名判定仍只认 .js / .json", () => {
    assert.equal(isSourceScriptFileName("a.js"), true);
    assert.equal(isSourceScriptFileName("a.JSON"), true);
    assert.equal(isSourceScriptFileName("a.zip"), false);
    // 常量口径锁定：这俩上限是「防误选超大目录」的护栏，不许悄悄调没
    assert.equal(MAX_FOLDER_FILES, 2000);
    assert.equal(MAX_FOLDER_DEPTH, 8);
});

// ---------------------------------------------------------------------------
// 2) 端到端：文件夹 → 逐个入库
// ---------------------------------------------------------------------------

test("[folder] installFromFolder 批量入库并汇总，单个失败不中断", async () => {
    const env = await createEnv();
    const sourceDir = await fs.mkdtemp(path.join(os.tmpdir(), "wj-folder-e2e-"));
    try {
        await writeFile(sourceDir, "good1.js", makeCode("好脚本一", ["tx"]));
        await writeFile(sourceDir, "empty.js", ""); // 空内容 → installCode 抛「脚本内容为空」
        await writeFile(sourceDir, "note.txt", "not a script");
        await writeFile(
            sourceDir,
            "nested/good2.json",
            `${JSON.stringify({ name: "好脚本二" })}\n// registry-test: sources=wy state=ok\n`,
        );

        const summary = await env.registry.installFromFolder(sourceDir);

        assert.equal(summary.total, 3, "三个音源文件参与导入（note.txt 不计）");
        assert.equal(summary.succeeded, 2, "good1 与嵌套 good2 都要成功（中间失败不中断）");
        assert.equal(summary.failed, 1, "空脚本算一次失败");
        assert.ok(summary.folder, "必须带出文件夹扫描统计");
        assert.equal(summary.folder?.scanned, 4);
        assert.equal(summary.folder?.skippedNonSource, 1);
        assert.equal(summary.folder?.truncated, false);

        const keys = env.registry.getAllSources().map((source) => source.sourceKey).sort();
        assert.deepEqual(keys, ["tx", "wy"].sort(), "两个成功脚本声明的源都要进注册表");
    } finally {
        await fs.rm(sourceDir, { recursive: true, force: true });
        await fs.rm(env.dir, { recursive: true, force: true });
    }
});

test("[folder] 空文件夹：不报错，汇总为 0 且带扫描统计", async () => {
    const env = await createEnv();
    const sourceDir = await fs.mkdtemp(path.join(os.tmpdir(), "wj-folder-empty-"));
    try {
        await writeFile(sourceDir, "readme.md", "# nothing here");
        const summary = await env.registry.installFromFolder(sourceDir);
        assert.equal(summary.total, 0);
        assert.equal(summary.failed, 0);
        assert.equal(summary.folder?.scanned, 1);
        assert.equal(summary.folder?.skippedNonSource, 1);
    } finally {
        await fs.rm(sourceDir, { recursive: true, force: true });
        await fs.rm(env.dir, { recursive: true, force: true });
    }
});