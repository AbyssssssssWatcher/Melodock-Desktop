/**
 * @file 音源脚本「批量导入 / 压缩包导入」单测
 * @description
 * 运行：`npx tsx --test src/shared/source-registry/main/__tests__/batch-import.test.ts`
 *
 * 覆盖 team 点名要求：
 * 1. 多文件批量导入（含部分失败，且失败不中断后续）；
 * 2. zip 提取只取 `.js` / `.json`；
 * 3. zip slip（路径穿越）被拒绝；
 * 4. 单个失败不中断（`runBatchImport` / `installFromLocalFiles` 两层都验）。
 *
 * 说明：仓库没有 zip **创建**库（只有解压用的 `unzipper`），所以这里手写了一个
 * 极简「store 不压缩」ZIP 生成器（约 60 行），用于产出可被 `unzipper` 正常解析的压缩包，
 * 避免为测试再引入新依赖。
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
    isSafeEntryPath,
    isSourceScriptFileName,
    readSourceScriptsFromZip,
    runBatchImport,
    summarizeBatch,
    type IBatchImportItem,
    type ISourceScriptCandidate,
} from "../batch-import";

/** 测试用脚本内容（带标记，假 runtime 据此声明源） */
function makeCode(name: string, sourceKeys: string[]): string {
    return `// registry-test: sources=${sourceKeys.join(",")} state=ok\nmodule.exports = { name: "${name}" };\n`;
}

// ---------------------------------------------------------------------------
// 极简 ZIP 生成器（store 模式，不压缩）
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
        let c = n;
        for (let k = 0; k < 8; k += 1) {
            c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        }
        table[n] = c >>> 0;
    }
    return table;
})();

/** 计算 crc32 */
function crc32(buf: Buffer): number {
    let crc = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) {
        crc = (CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8)) >>> 0;
    }
    return (crc ^ 0xffffffff) >>> 0;
}

/** 生成一个 store 模式 ZIP */
function buildZip(entries: Array<{ name: string; data?: string }>): Buffer {
    const locals: Buffer[] = [];
    const centrals: Buffer[] = [];
    let offset = 0;

    for (const entry of entries) {
        const nameBuf = Buffer.from(entry.name, "utf8");
        const dataBuf = Buffer.from(entry.data ?? "", "utf8");
        const crc = crc32(dataBuf);

        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt16LE(0, 6);
        local.writeUInt16LE(0, 8);
        local.writeUInt16LE(0, 10);
        local.writeUInt16LE(0, 12);
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(dataBuf.length, 18);
        local.writeUInt32LE(dataBuf.length, 22);
        local.writeUInt16LE(nameBuf.length, 26);
        local.writeUInt16LE(0, 28);
        locals.push(local, nameBuf, dataBuf);

        const central = Buffer.alloc(46);
        central.writeUInt32LE(0x02014b50, 0);
        central.writeUInt16LE(20, 4);
        central.writeUInt16LE(20, 6);
        central.writeUInt16LE(0, 8);
        central.writeUInt16LE(0, 10);
        central.writeUInt16LE(0, 12);
        central.writeUInt16LE(0, 14);
        central.writeUInt32LE(crc, 16);
        central.writeUInt32LE(dataBuf.length, 20);
        central.writeUInt32LE(dataBuf.length, 24);
        central.writeUInt16LE(nameBuf.length, 28);
        central.writeUInt16LE(0, 30);
        central.writeUInt16LE(0, 32);
        central.writeUInt16LE(0, 34);
        central.writeUInt16LE(0, 36);
        central.writeUInt32LE(0, 38);
        central.writeUInt32LE(offset, 42);
        centrals.push(central, nameBuf);

        offset += local.length + nameBuf.length + dataBuf.length;
    }

    const localBuf = Buffer.concat(locals);
    const centralBuf = Buffer.concat(centrals);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(0, 4);
    end.writeUInt16LE(0, 6);
    end.writeUInt16LE(entries.length, 8);
    end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(centralBuf.length, 12);
    end.writeUInt32LE(localBuf.length, 16);
    end.writeUInt16LE(0, 20);
    return Buffer.concat([localBuf, centralBuf, end]);
}

// ---------------------------------------------------------------------------
// 导入链路的假依赖（与 source-registry.test.ts 同构）
// ---------------------------------------------------------------------------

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
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wj-src-batch-"));
    const storage = new SourceStorage(path.join(dir, "wujie-sources"));
    const runtime = new FakeRuntime();
    const meta = new MemoryMetaStore();
    const registry = new SourceRegistry({ storage, runtime, meta });
    await registry.setup();
    return { dir, registry, runtime };
}

async function cleanup(dir: string): Promise<void> {
    await fs.rm(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// 1) 纯函数：路径安全 / 扩展名 / 汇总
// ---------------------------------------------------------------------------

test("[pure] isSafeEntryPath 拒绝绝对路径、盘符、.. 与 NUL", () => {
    assert.equal(isSafeEntryPath("a.js"), true);
    assert.equal(isSafeEntryPath("sub/dir/a.js"), true);
    assert.equal(isSafeEntryPath("../evil.js"), false);
    assert.equal(isSafeEntryPath("a/../../evil.js"), false);
    assert.equal(isSafeEntryPath("/abs.js"), false);
    assert.equal(isSafeEntryPath("C:/windows/evil.js"), false);
    assert.equal(isSafeEntryPath("C:\\windows\\evil.js"), false);
    assert.equal(isSafeEntryPath("bad\0name.js"), false);
    assert.equal(isSafeEntryPath(""), false);
    console.log("  ✓ [pure] zip slip 路径判定正确");
});

test("[pure] isSourceScriptFileName 只认 .js / .json", () => {
    assert.equal(isSourceScriptFileName("a.js"), true);
    assert.equal(isSourceScriptFileName("A.JS"), true);
    assert.equal(isSourceScriptFileName("b.json"), true);
    assert.equal(isSourceScriptFileName("b.JSON"), true);
    assert.equal(isSourceScriptFileName("c.txt"), false);
    assert.equal(isSourceScriptFileName("readme.md"), false);
    assert.equal(isSourceScriptFileName("folder/"), false);
    console.log("  ✓ [pure] 扩展名白名单正确");
});

test("[pure] summarizeBatch 正确区分成功 / 重复 / 失败", () => {
    const items: IBatchImportItem[] = [
        { name: "a.js", ok: true, duplicated: false, state: "ok" },
        { name: "b.js", ok: true, duplicated: true, state: "ok" },
        { name: "c.js", ok: false, duplicated: false, state: "error", errorMessage: "坏脚本" },
    ];
    const summary = summarizeBatch(items);
    assert.equal(summary.total, 3);
    assert.equal(summary.succeeded, 1);
    assert.equal(summary.duplicated, 1);
    assert.equal(summary.failed, 1);
    assert.equal(summary.replaced, 0);
    assert.equal(summary.keptNewer, 0);
    console.log("  ✓ [pure] summarizeBatch 计数正确");
});

test("[pure] summarizeBatch（W6）先判 keptNewer、再判 duplicated，并累计 replaced", () => {
    const items: IBatchImportItem[] = [
        // 同名替换成功：算成功，并额外记一次替换
        { name: "a.js", ok: true, duplicated: false, state: "ok", replaced: 2 },
        // 同名旧版更高：跳过安装，既不算成功也不算重复
        { name: "b.js", ok: true, duplicated: false, state: "ok", keptNewer: true },
        // 已是同一份源码：重复
        { name: "c.js", ok: true, duplicated: true, state: "ok" },
        // 注册失败
        { name: "d.js", ok: false, duplicated: false, state: "error" },
    ];
    const summary = summarizeBatch(items);
    assert.equal(summary.total, 4);
    assert.equal(summary.succeeded, 1, "替换成功只算一次成功");
    assert.equal(summary.duplicated, 1);
    assert.equal(summary.failed, 1);
    assert.equal(summary.keptNewer, 1, "keptNewer 不能计入成功/重复");
    assert.equal(summary.replaced, 2, "一条导入可替换多个同名旧版");
    console.log("  ✓ [pure] summarizeBatch 的 keptNewer / replaced 口径正确");
});

// ---------------------------------------------------------------------------
// 2) runBatchImport：单个失败不中断
// ---------------------------------------------------------------------------

test("[batch] runBatchImport 单个抛异常不中断，后续仍导入", async () => {
    const files: ISourceScriptCandidate[] = [
        { name: "one.js", content: "1", source: "file" },
        { name: "boom.js", content: "2", source: "file" },
        { name: "three.js", content: "3", source: "file" },
    ];
    const order: string[] = [];
    const summary = await runBatchImport(files, async (file) => {
        order.push(file.name);
        if (file.name === "boom.js") {
            throw new Error("模拟入库失败");
        }
        return {
            scriptId: `id-${file.name}`,
            duplicated: false,
            state: "ok" as const,
            sourceKeys: ["tx"],
        };
    });

    assert.deepEqual(order, ["one.js", "boom.js", "three.js"], "失败后必须继续处理后续文件");
    assert.equal(summary.total, 3);
    assert.equal(summary.succeeded, 2);
    assert.equal(summary.failed, 1);
    assert.equal(summary.items.find((item) => item.name === "boom.js")?.errorMessage, "模拟入库失败");
    console.log("  ✓ [batch] 单条异常不中断，成功 2 / 失败 1");
});

// ---------------------------------------------------------------------------
// 3) 多文件批量导入（真实写入 + 部分失败）
// ---------------------------------------------------------------------------

test("[files] 多选批量导入：部分失败不中断，后续文件仍入库", async () => {
    const env = await createEnv();
    try {
        const good1 = path.join(env.dir, "good1.js");
        const bad = path.join(env.dir, "bad.js");
        const note = path.join(env.dir, "note.txt");
        const good2 = path.join(env.dir, "good2.js");
        await fs.writeFile(good1, makeCode("好脚本一", ["tx"]), "utf8");
        await fs.writeFile(bad, "", "utf8"); // 空内容 → installCode 抛「脚本内容为空」
        await fs.writeFile(note, "not a script", "utf8"); // 扩展名不支持
        await fs.writeFile(good2, makeCode("好脚本二", ["wy"]), "utf8");

        const summary = await env.registry.installFromLocalFiles([good1, bad, note, good2]);

        assert.equal(summary.total, 4);
        assert.equal(summary.succeeded, 2, "两个合法脚本都要入库（失败不中断）");
        assert.equal(summary.failed, 2, "空脚本 + 非音源文件各算一次失败");
        assert.equal(summary.duplicated, 0);

        // 失败在中间（bad / note），但 good2 仍然被导入了 —— 关键断言
        const scripts = env.registry.getAllScripts();
        assert.equal(scripts.length, 2, "good1 与 good2 都必须落库");
        const keys = env.registry.getAllSources().map((source) => source.sourceKey).sort();
        assert.deepEqual(keys, ["tx", "wy"]);

        const noteItem = summary.items.find((item) => item.name === "note.txt");
        assert.equal(noteItem?.ok, false);
        assert.match(noteItem?.errorMessage ?? "", /仅支持/);
        console.log("  ✓ [files] 成功 2 / 失败 2，good2 未被中间失败打断");
    } finally {
        await cleanup(env.dir);
    }
});

// ---------------------------------------------------------------------------
// 4) zip 提取：只取 .js / .json
// ---------------------------------------------------------------------------

test("[zip] 只解出 .js / .json，其它扩展名被跳过", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wj-zip-"));
    try {
        const zipPath = path.join(dir, "pack.zip");
        const zip = buildZip([
            { name: "a.js", data: makeCode("A", ["tx"]) },
            { name: "b.json", data: "{\"name\":\"B\"}" },
            { name: "c.txt", data: "ignore me" },
            { name: "readme.md", data: "# docs" },
            { name: "dir/" }, // 目录 entry
            { name: "sub/d.js", data: makeCode("D", ["kg"]) },
        ]);
        await fs.writeFile(zipPath, zip);

        const result = await readSourceScriptsFromZip(zipPath);
        const names = result.files.map((file) => file.name).sort();
        assert.deepEqual(names, ["a.js", "b.json", "d.js"], "只解出 .js / .json");
        assert.equal(result.skippedByExtension, 2, "c.txt 与 readme.md 应被跳过");
        assert.ok(result.directories >= 1, "目录 entry 只计数");
        assert.equal(result.rejectedUnsafe.length, 0);
        console.log(`  ✓ [zip] 解出 ${names.join(",")}，跳过非音源 ${result.skippedByExtension} 个`);
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});

// ---------------------------------------------------------------------------
// 5) zip slip：路径穿越被拒绝
// ---------------------------------------------------------------------------

test("[zip] zip slip：.. 与绝对路径条目被拒绝，合法条目照常解出", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wj-zipslip-"));
    try {
        const zipPath = path.join(dir, "evil.zip");
        const zip = buildZip([
            { name: "../evil.js", data: makeCode("Evil", ["tx"]) },
            { name: "..\\evil2.js", data: makeCode("Evil2", ["tx"]) },
            { name: "good.js", data: makeCode("Good", ["wy"]) },
        ]);
        await fs.writeFile(zipPath, zip);

        const result = await readSourceScriptsFromZip(zipPath);
        assert.deepEqual(result.files.map((file) => file.name), ["good.js"], "只解出安全条目");
        assert.equal(result.rejectedUnsafe.length, 2, "两条穿越条目都要被拒绝");
        assert.ok(
            result.rejectedUnsafe.some((name) => name.includes("evil.js")),
            "被拒列表要能看出是哪条",
        );
        console.log(`  ✓ [zip] 拒绝 zip slip ${result.rejectedUnsafe.length} 条，仅解出 good.js`);
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});

// ---------------------------------------------------------------------------
// 6) 端到端：从 zip 解出后真正入库
// ---------------------------------------------------------------------------

test("[zip] installFromZipFile 解出后逐个入库并汇总", async () => {
    const env = await createEnv();
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wj-zip-e2e-"));
    try {
        const zipPath = path.join(dir, "bundle.zip");
        const zip = buildZip([
            { name: "one.js", data: makeCode("脚本一", ["tx"]) },
            { name: "two.js", data: makeCode("脚本二", ["wy"]) },
            { name: "skip.txt", data: "nope" },
        ]);
        await fs.writeFile(zipPath, zip);

        const summary = await env.registry.installFromZipFile(zipPath);
        assert.equal(summary.total, 2, "两个 .js 都要参与");
        assert.equal(summary.succeeded, 2);
        assert.equal(summary.failed, 0);
        assert.ok(summary.extract, "应带出解压统计");
        assert.equal(summary.extract?.skippedByExtension, 1);

        const keys = env.registry.getAllSources().map((source) => source.sourceKey).sort();
        assert.deepEqual(keys, ["tx", "wy"]);
        console.log("  ✓ [zip] 端到端：解出 2 个脚本全部入库，跳过 1 个非音源");
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
        await cleanup(env.dir);
    }
});
