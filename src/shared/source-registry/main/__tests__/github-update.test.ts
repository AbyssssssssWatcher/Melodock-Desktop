/**
 * @file P7 音源「一键更新（GitHub）」单测
 * @description
 * 运行：`npx tsx --test src/shared/source-registry/main/__tests__/github-update.test.ts`
 *
 * 覆盖 team-lead 点名的五条验收：
 * ① 标准 GitHub URL → 调 release API 并下载 .js；
 * ② 无 release / 多个 .js / 限流 → 回退浏览器（fallback，不覆盖）；
 * ③ 非 GitHub → 回退浏览器；
 * ④ 下载失败不破坏原脚本；
 * ⑤ 批量严格串行。
 *
 * 另覆盖：`.user.js` 优先、解析规则、已是最新不覆盖、元信息保留、注册失败回滚。
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { SourceRegistry } from "../index";
import { SourceStorage } from "../storage";
import type { IRegistryMetaStore, IRuntimeScriptInfoLike, IScriptRuntimeLike } from "../installer";
import {
    parseGitHubRepoUrl,
    resolveGitHubUpdate,
    runSerialUpdates,
    selectReleaseJsAsset,
    type GitHubFetchLike,
    type IGitHubFetchResponse,
} from "../github-update";

/** 构造一个最小的假 HTTP 响应 */
function makeResponse(
    status: number,
    body: string,
    headers: Record<string, string> = {},
): IGitHubFetchResponse {
    const lower: Record<string, string> = {};
    for (const [key, value] of Object.entries(headers)) {
        lower[key.toLowerCase()] = value;
    }
    return {
        ok: status >= 200 && status < 300,
        status,
        headers: { get: (name: string) => lower[name.toLowerCase()] ?? null },
        text: async () => body,
    };
}

/** 构造一个会记录调用顺序的假 fetch */
function createFetch(handler: (url: string) => IGitHubFetchResponse): {
    fn: GitHubFetchLike;
    calls: string[];
} {
    const calls: string[] = [];
    const fn: GitHubFetchLike = async (url) => {
        calls.push(url);
        return handler(url);
    };
    return { fn, calls };
}

const API_URL = "https://api.github.com/repos/acme/music-src/releases/latest";

/** 脚本源码构造器（带 @name / @version / @updateUrl，且能被假 runtime 解析出源） */
function makeCode(opts: {
    name: string;
    sourceKeys: string[];
    version: string;
    updateUrl?: string;
    state?: "ok" | "error";
}): string {
    const { name, sourceKeys, version, updateUrl, state = "ok" } = opts;
    const updateLine = updateUrl ? ` * @updateUrl ${updateUrl}\n` : "";
    return `/**\n * @name ${name}\n * @version ${version}\n${updateLine} */\n// registry-test: sources=${sourceKeys.join(",")} state=${state}\nmodule.exports = { name: "${name}", platform: "${sourceKeys[0] ?? "tx"}" };\n`;
}

/** 假运行时：按源码里的 marker 生成源，支持注册抛错 */
class FakeRuntime implements IScriptRuntimeLike {
    public scripts = new Map<string, IRuntimeScriptInfoLike>();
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
        if (this.throwOnRegister) {
            this.throwOnRegister = false;
            throw new Error("模拟注册失败");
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
            errorMessage: state === "error" ? "脚本语法错误" : undefined,
            sources: keys.map((key, index) => ({
                sourceId: `${scriptId}::${key}`,
                scriptId,
                sourceKey: key,
                displayName: key.toUpperCase(),
                actions: ["musicUrl"],
                qualities: ["128k", "320k"],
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
            sources: info.sources.map((source) => ({ ...source })),
        }));
    }

    enableSource(): boolean {
        return true;
    }

    setSourceOrder(): void {
        /* noop */
    }
}

/** 内存元数据 */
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

/** 建一套独立环境（临时目录 + 假 runtime + 假 fetch） */
async function createEnv(githubFetch?: GitHubFetchLike) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wj-gh-"));
    const storage = new SourceStorage(path.join(dir, "wujie-sources"));
    const runtime = new FakeRuntime();
    const meta = new MemoryMetaStore();
    const registry = new SourceRegistry({ storage, runtime, meta, githubFetch });
    return { dir, storage, runtime, meta, registry };
}

async function cleanup(dir: string): Promise<void> {
    await fs.rm(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// 解析规则
// ---------------------------------------------------------------------------

test("1. parseGitHubRepoUrl：标准仓库（含 .git / 尾部斜杠 / http / www）认可，深路径/非 GitHub 拒绝", () => {
    assert.deepEqual(parseGitHubRepoUrl("https://github.com/acme/music-src"), {
        owner: "acme",
        repo: "music-src",
    });
    assert.deepEqual(parseGitHubRepoUrl("https://github.com/acme/music-src.git"), {
        owner: "acme",
        repo: "music-src",
    });
    assert.deepEqual(parseGitHubRepoUrl("https://github.com/acme/music-src/"), {
        owner: "acme",
        repo: "music-src",
    });
    assert.deepEqual(parseGitHubRepoUrl("https://github.com/acme/music-src.git/"), {
        owner: "acme",
        repo: "music-src",
    });
    assert.deepEqual(parseGitHubRepoUrl("http://www.github.com/acme/music-src"), {
        owner: "acme",
        repo: "music-src",
    });
    assert.deepEqual(parseGitHubRepoUrl("  https://github.com/acme/music-src?tab=readme  "), {
        owner: "acme",
        repo: "music-src",
    });

    // 深路径 / 非仓库页 / 非 GitHub → 一律 null（交给浏览器）
    assert.equal(parseGitHubRepoUrl("https://github.com/acme/music-src/releases"), null);
    assert.equal(parseGitHubRepoUrl("https://github.com/acme/music-src/blob/main/x.js"), null);
    assert.equal(parseGitHubRepoUrl("https://gist.github.com/acme/abcdef"), null);
    assert.equal(parseGitHubRepoUrl("https://example.com/acme/music-src"), null);
    assert.equal(parseGitHubRepoUrl("https://github.com/acme"), null);
    assert.equal(parseGitHubRepoUrl(""), null);
    console.log("  \u2713 [1] 仓库地址识别规则正确");
});

test("2. selectReleaseJsAsset：.user.js 优先；多个普通 .js 视为无法确定；无 .js 报 no-asset", () => {
    const userPreferred = selectReleaseJsAsset([
        { name: "source.js", browser_download_url: "https://dl/source.js" },
        { name: "source.user.js", browser_download_url: "https://dl/source.user.js" },
    ]);
    assert.equal(userPreferred.ok, true);
    if (userPreferred.ok) {
        assert.equal(userPreferred.asset.name, "source.user.js");
    }

    const singlePlain = selectReleaseJsAsset([
        { name: "source.js", browser_download_url: "https://dl/source.js" },
        { name: "readme.md", browser_download_url: "https://dl/readme.md" },
    ]);
    assert.equal(singlePlain.ok, true);
    if (singlePlain.ok) {
        assert.equal(singlePlain.asset.name, "source.js");
    }

    const ambiguous = selectReleaseJsAsset([
        { name: "a.js", browser_download_url: "https://dl/a.js" },
        { name: "b.js", browser_download_url: "https://dl/b.js" },
    ]);
    assert.deepEqual(ambiguous, { ok: false, reason: "ambiguous-asset" });

    const none = selectReleaseJsAsset([{ name: "readme.md", browser_download_url: "https://dl/r.md" }]);
    assert.deepEqual(none, { ok: false, reason: "no-asset" });
    console.log("  \u2713 [2] asset 选择规则正确");
});

// ---------------------------------------------------------------------------
// ① 标准 GitHub URL → 调 release API 并下载 .js
// ---------------------------------------------------------------------------

test("3. 标准 GitHub URL → 先调 release API 再下载 .js，返回可写盘源码", async () => {
    const release = {
        tag_name: "v2.0.0",
        assets: [{ name: "source.user.js", browser_download_url: "https://dl/source.user.js" }],
    };
    const { fn, calls } = createFetch((url) => {
        if (url === API_URL) {
            return makeResponse(200, JSON.stringify(release));
        }
        if (url === "https://dl/source.user.js") {
            return makeResponse(200, "module.exports = { name: 'new-src' };\n");
        }
        return makeResponse(404, "not found");
    });

    const outcome = await resolveGitHubUpdate({
        updateUrl: "https://github.com/acme/music-src",
        currentVersion: "1.0.0",
        fetch: fn,
    });

    assert.equal(outcome.status, "resolved");
    if (outcome.status === "resolved") {
        assert.equal(outcome.assetName, "source.user.js");
        assert.equal(outcome.version, "v2.0.0");
        assert.equal(outcome.updateAvailable, true);
        assert.ok(outcome.code.includes("new-src"));
    }
    // 顺序：先 API，后 asset 下载
    assert.deepEqual(calls, [API_URL, "https://dl/source.user.js"]);
    console.log("  \u2713 [3] GitHub URL → release API + 下载 .js");
});

test("4. 已是最新版本：仍完成 API + 下载，但 updateAvailable=false（调用方不覆盖）", async () => {
    const release = {
        tag_name: "v1.5.0",
        assets: [{ name: "source.js", browser_download_url: "https://dl/source.js" }],
    };
    const { fn } = createFetch((url) =>
        url === API_URL
            ? makeResponse(200, JSON.stringify(release))
            : makeResponse(200, "module.exports = {};\n"),
    );
    const outcome = await resolveGitHubUpdate({
        updateUrl: "https://github.com/acme/music-src",
        currentVersion: "1.5.0",
        fetch: fn,
    });
    assert.equal(outcome.status, "resolved");
    if (outcome.status === "resolved") {
        assert.equal(outcome.updateAvailable, false);
    }
    console.log("  \u2713 [4] 同版本 → updateAvailable=false");
});

// ---------------------------------------------------------------------------
// ② 无 release / 多 js / 限流 → 回退浏览器
// ---------------------------------------------------------------------------

test("5. 404（无 Release）→ fallback no-release，且不下载 asset", async () => {
    const { fn, calls } = createFetch(() => makeResponse(404, "{\"message\":\"Not Found\"}"));
    const outcome = await resolveGitHubUpdate({
        updateUrl: "https://github.com/acme/music-src",
        fetch: fn,
    });
    assert.equal(outcome.status, "fallback");
    if (outcome.status === "fallback") {
        assert.equal(outcome.reason, "no-release");
    }
    assert.deepEqual(calls, [API_URL], "只应请求 API，不得下载 asset");
    console.log("  \u2713 [5] 无 Release → fallback no-release");
});

test("6. Release 里有多个 .js → fallback ambiguous-asset，且不下载", async () => {
    const release = {
        tag_name: "v2.0.0",
        assets: [
            { name: "a.js", browser_download_url: "https://dl/a.js" },
            { name: "b.js", browser_download_url: "https://dl/b.js" },
        ],
    };
    const { fn, calls } = createFetch((url) =>
        url === API_URL ? makeResponse(200, JSON.stringify(release)) : makeResponse(200, "x"),
    );
    const outcome = await resolveGitHubUpdate({
        updateUrl: "https://github.com/acme/music-src",
        fetch: fn,
    });
    assert.equal(outcome.status, "fallback");
    if (outcome.status === "fallback") {
        assert.equal(outcome.reason, "ambiguous-asset");
    }
    assert.deepEqual(calls, [API_URL]);
    console.log("  \u2713 [6] 多个 .js → fallback ambiguous-asset");
});

test("7. 403(限流) / 429(限流) / 401 / 404 全部 fallback，不抛异常", async () => {
    const cases: Array<{ status: number; headers?: Record<string, string>; reason: string }> = [
        { status: 403, headers: { "x-ratelimit-remaining": "0" }, reason: "rate-limited" },
        { status: 403, headers: { "x-ratelimit-remaining": "12" }, reason: "forbidden" },
        { status: 429, reason: "rate-limited" },
        { status: 401, reason: "unauthorized" },
        { status: 404, reason: "no-release" },
    ];
    for (const item of cases) {
        const { fn } = createFetch(() => makeResponse(item.status, "err", item.headers));
        const outcome = await resolveGitHubUpdate({
            updateUrl: "https://github.com/acme/music-src",
            fetch: fn,
        });
        assert.equal(outcome.status, "fallback", `HTTP ${item.status} 应 fallback`);
        if (outcome.status === "fallback") {
            assert.equal(outcome.reason, item.reason, `HTTP ${item.status} reason 应为 ${item.reason}`);
        }
    }
    console.log("  \u2713 [7] 401/403/404/429 全部安全回退");
});

test("8. 网络异常 / 空下载 / 非法脚本 → fallback，不崩溃", async () => {
    // 网络异常
    const throwingFetch: GitHubFetchLike = async () => {
        throw new Error("connect ECONNREFUSED");
    };
    const netOutcome = await resolveGitHubUpdate({
        updateUrl: "https://github.com/acme/music-src",
        fetch: throwingFetch,
    });
    assert.equal(netOutcome.status, "fallback");
    if (netOutcome.status === "fallback") {
        assert.equal(netOutcome.reason, "network");
    }

    const release = {
        tag_name: "v2.0.0",
        assets: [{ name: "source.js", browser_download_url: "https://dl/source.js" }],
    };
    // 空内容
    const { fn: emptyFetch } = createFetch((url) =>
        url === API_URL ? makeResponse(200, JSON.stringify(release)) : makeResponse(200, "   "),
    );
    const emptyOutcome = await resolveGitHubUpdate({
        updateUrl: "https://github.com/acme/music-src",
        fetch: emptyFetch,
    });
    assert.equal(emptyOutcome.status, "fallback");
    if (emptyOutcome.status === "fallback") {
        assert.equal(emptyOutcome.reason, "empty-download");
    }

    // 非法脚本（HTML 错误页）
    const { fn: htmlFetch } = createFetch((url) =>
        url === API_URL
            ? makeResponse(200, JSON.stringify(release))
            : makeResponse(200, "<!DOCTYPE html><html>bad</html>"),
    );
    const htmlOutcome = await resolveGitHubUpdate({
        updateUrl: "https://github.com/acme/music-src",
        fetch: htmlFetch,
    });
    assert.equal(htmlOutcome.status, "fallback");
    if (htmlOutcome.status === "fallback") {
        assert.equal(htmlOutcome.reason, "invalid-script");
    }
    console.log("  \u2713 [8] 网络/空/非法内容全部安全回退");
});

// ---------------------------------------------------------------------------
// ③ 非 GitHub → 浏览器（连 API 都不请求）
// ---------------------------------------------------------------------------

test("9. 非 GitHub 链接 → fallback not-github，且完全不发请求", async () => {
    const { fn, calls } = createFetch(() => makeResponse(200, "should-not-be-called"));
    const outcome = await resolveGitHubUpdate({
        updateUrl: "https://example.com/some/script.js",
        fetch: fn,
    });
    assert.equal(outcome.status, "fallback");
    if (outcome.status === "fallback") {
        assert.equal(outcome.reason, "not-github");
    }
    assert.deepEqual(calls, [], "非 GitHub 不应发出任何请求");
    console.log("  \u2713 [9] 非 GitHub → fallback not-github（零请求）");
});

// ---------------------------------------------------------------------------
// 注册表端到端：覆盖 + 保留元信息 / 下载失败不破坏原脚本
// ---------------------------------------------------------------------------

test("10. 端到端：GitHub 有新版本 → 原地覆盖、scriptId 不变、order/installedAt 保留、版本更新", async () => {
    const release = {
        tag_name: "v2.0.0",
        assets: [{ name: "source.js", browser_download_url: "https://dl/source.js" }],
    };
    const newCode = makeCode({
        name: "源更新后",
        sourceKeys: ["tx", "wy"],
        version: "2.0.0",
        updateUrl: "https://github.com/acme/music-src",
    });
    const { fn } = createFetch((url) =>
        url === API_URL ? makeResponse(200, JSON.stringify(release)) : makeResponse(200, newCode),
    );
    const env = await createEnv(fn);
    try {
        await env.registry.setup();
        const installed = await env.registry.installFromRawCode(
            makeCode({
                name: "源旧版",
                sourceKeys: ["tx", "wy"],
                version: "1.0.0",
                updateUrl: "https://github.com/acme/music-src",
            }),
        );
        const before = env.registry.getAllScripts().find((s) => s.scriptId === installed.scriptId);
        assert.ok(before);
        const beforeOrder = env.meta.scriptMeta[installed.scriptId]?.order;
        const beforeInstalledAt = env.meta.scriptMeta[installed.scriptId]?.installedAt;

        const outcome = await env.registry.updateScriptFromGitHub(installed.scriptId);
        assert.equal(outcome.status, "resolved");
        if (outcome.status === "resolved") {
            assert.equal(outcome.updateAvailable, true);
            assert.equal(outcome.applyResult?.state, "ok");
        }

        const after = env.registry.getAllScripts().find((s) => s.scriptId === installed.scriptId);
        assert.ok(after, "scriptId 必须保持不变（原地覆盖，不是新装一个）");
        assert.equal(after?.version, "2.0.0", "版本应更新");
        assert.deepEqual(
            after?.sources.map((s) => s.sourceKey).sort(),
            ["tx", "wy"],
            "源应保留",
        );
        assert.equal(env.meta.scriptMeta[installed.scriptId]?.order, beforeOrder, "order 必须保留");
        assert.equal(
            env.meta.scriptMeta[installed.scriptId]?.installedAt,
            beforeInstalledAt,
            "installedAt 必须保留",
        );
        assert.equal(env.registry.getAllScripts().length, 1, "不应多出脚本");
        console.log("  \u2713 [10] 原地覆盖 + 元信息保留");
    } finally {
        await cleanup(env.dir);
    }
});

test("11. 下载失败（asset 500）→ fallback，原脚本内容与状态完全不变", async () => {
    const release = {
        tag_name: "v2.0.0",
        assets: [{ name: "source.js", browser_download_url: "https://dl/source.js" }],
    };
    const { fn } = createFetch((url) =>
        url === API_URL ? makeResponse(200, JSON.stringify(release)) : makeResponse(500, "boom"),
    );
    const env = await createEnv(fn);
    try {
        await env.registry.setup();
        const originalCode = makeCode({
            name: "原脚本",
            sourceKeys: ["kg"],
            version: "1.0.0",
            updateUrl: "https://github.com/acme/music-src",
        });
        const installed = await env.registry.installFromRawCode(originalCode);
        const fileBefore = await env.storage.readScript(installed.scriptId);

        const outcome = await env.registry.updateScriptFromGitHub(installed.scriptId);
        assert.equal(outcome.status, "fallback");
        if (outcome.status === "fallback") {
            assert.equal(outcome.reason, "http-error");
        }

        const fileAfter = await env.storage.readScript(installed.scriptId);
        assert.equal(fileAfter, fileBefore, "下载失败时原脚本文件必须一字不改");
        const script = env.registry.getAllScripts().find((s) => s.scriptId === installed.scriptId);
        assert.equal(script?.version, "1.0.0", "版本不应变化");
        assert.equal(script?.state, "ok", "脚本仍应可用");
        console.log("  \u2713 [11] 下载失败不破坏原脚本");
    } finally {
        await cleanup(env.dir);
    }
});

test("12. 注册阶段抛错 → 回滚旧源码，原脚本仍可用（且不留 error 脚本）", async () => {
    const release = {
        tag_name: "v2.0.0",
        assets: [{ name: "source.js", browser_download_url: "https://dl/source.js" }],
    };
    const newCode = makeCode({
        name: "会注册失败的新版",
        sourceKeys: ["tx"],
        version: "2.0.0",
        updateUrl: "https://github.com/acme/music-src",
    });
    const { fn } = createFetch((url) =>
        url === API_URL ? makeResponse(200, JSON.stringify(release)) : makeResponse(200, newCode),
    );
    const env = await createEnv(fn);
    try {
        await env.registry.setup();
        const originalCode = makeCode({
            name: "稳定旧版",
            sourceKeys: ["tx"],
            version: "1.0.0",
            updateUrl: "https://github.com/acme/music-src",
        });
        const installed = await env.registry.installFromRawCode(originalCode);

        // 让下一次 registerScript（即更新时的新代码注册）抛错
        env.runtime.throwOnRegister = true;

        const outcome = await env.registry.updateScriptFromGitHub(installed.scriptId);
        assert.equal(outcome.status, "error", "注册失败应返回 error（不打开浏览器）");

        const fileAfter = await env.storage.readScript(installed.scriptId);
        assert.equal(fileAfter, originalCode, "应回滚到旧源码");
        const script = env.registry.getAllScripts().find((s) => s.scriptId === installed.scriptId);
        assert.ok(script, "脚本不应消失");
        assert.equal(script?.version, "1.0.0", "版本回滚到旧值");
        console.log("  \u2713 [12] 注册失败 → 回滚旧脚本");
    } finally {
        await cleanup(env.dir);
    }
});

test("13. 非 GitHub 更新地址走注册表 → fallback not-github，脚本不受影响", async () => {
    const { fn, calls } = createFetch(() => makeResponse(200, "nope"));
    const env = await createEnv(fn);
    try {
        await env.registry.setup();
        const installed = await env.registry.installFromRawCode(
            makeCode({
                name: "网页脚本",
                sourceKeys: ["tx"],
                version: "1.0.0",
                updateUrl: "https://example.com/author-page",
            }),
        );
        const outcome = await env.registry.updateScriptFromGitHub(installed.scriptId);
        assert.equal(outcome.status, "fallback");
        if (outcome.status === "fallback") {
            assert.equal(outcome.reason, "not-github");
        }
        assert.deepEqual(calls, [], "非 GitHub 不应请求");
        assert.equal(env.registry.getAllScripts().length, 1);
        console.log("  \u2713 [13] 注册表非 GitHub → fallback");
    } finally {
        await cleanup(env.dir);
    }
});

// ---------------------------------------------------------------------------
// ⑤ 批量串行
// ---------------------------------------------------------------------------

test("14. runSerialUpdates：严格串行（最大并发=1）、顺序保持", async () => {
    const order: number[] = [];
    let active = 0;
    let maxActive = 0;
    await runSerialUpdates(
        [10, 20, 30],
        async (item) => {
            active++;
            maxActive = Math.max(maxActive, active);
            order.push(item);
            await new Promise((resolve) => setTimeout(resolve, 5));
            active--;
        },
        { delayMs: 0 },
    );
    assert.equal(maxActive, 1, "同一时刻最多只有一个任务在跑（不得并发）");
    assert.deepEqual(order, [10, 20, 30], "顺序必须保持");
    console.log("  \u2713 [14] 批量严格串行");
});
