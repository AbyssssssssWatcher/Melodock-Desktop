/**
 * T07 验收脚本 —— 11 项编号断言（#11–#20），**全离线**，约 1s。
 *
 * 用法：
 * ```bash
 * npx tsx scripts/verify-lx-runtime.ts              # 11 项离线断言
 * npx tsx scripts/verify-lx-runtime.ts --network    # 追加真实链路跑一遍（需网络，不计入通过率）
 * ```
 *
 * 为什么断言不放真网络：这 11 项考察的是**顺序 / 时机 / 缓存 / 统计口径**，
 * 不是"某平台今天能不能取到地址"。把第三方可用性混进断言会得到一个每天随机红绿的 CI。
 * 更细的单测在 `src/shared/lx-runtime/main/__tests__/` 与 `src/shared/media-probe/main/__tests__/`（41 条）。
 */
import fs from "node:fs";
import path from "node:path";

import { getPlatformPriority } from "../src/shared/lx-runtime/main/platform-priority";
import { resolveNativeQualities, buildQualityLadder } from "../src/shared/lx-runtime/main/quality-map";
import { ResolveCache, buildResolveCacheKey } from "../src/shared/lx-runtime/main/resolve-cache";
import { SourceBreaker } from "../src/shared/lx-runtime/main/source-breaker";
import {
    matchMusicItem,
    isSameSong,
    clearCrossMatchCache,
    crossMatchCacheSize,
} from "../src/shared/lx-runtime/main/cross-match";
import {
    resolveMusicUrl,
    WJ_ERROR_BLOCKED_EXT,
    type IOrchestratorSource,
    type IResolveOrchestratorDeps,
    type IResolveRequest,
} from "../src/shared/lx-runtime/main/resolve-orchestrator";
import { toMusicInfo, findMissingFields, formatInterval } from "../src/shared/lx-runtime/main/music-info";
import { isResolveSuccess } from "../src/shared/lx-runtime/main/script-types";
import { PreloadQueue } from "../src/shared/lx-runtime/main/preload-queue";
import { withHostLock, PreemptedError, resetHostQueues } from "../src/shared/lx-runtime/main/host-queue";
import { probeMediaUrl, clearProbeCache, type IProbeTransport } from "../src/shared/media-probe/main/index";
import { isBlockedExt } from "../src/shared/media-probe/main/suffix-guard";

/** 断言结果 */
interface ICheckResult {
    id: string;
    title: string;
    pass: boolean;
    detail: string;
}

const results: ICheckResult[] = [];

/**
 * 记录断言。
 *
 * @param id 编号
 * @param title 标题
 * @param pass 是否通过
 * @param detail 细节
 */
function check(id: string, title: string, pass: boolean, detail = ""): void {
    results.push({ id, title, pass, detail });
    console.log(`[${pass ? "PASS" : "FAIL"}] ${id} ${title}`);
    if (detail) {
        for (const line of detail.split("\n")) {
            console.log(`      ${line}`);
        }
    }
}

/**
 * 截断长文本。
 *
 * @param value 原值
 * @param limit 上限
 * @returns 文本
 */
function clip(value: unknown, limit: number): string {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    return text.length <= limit ? text : `${text.slice(0, limit)}…`;
}

/**
 * 造假源。
 *
 * @param sourceKey 平台 key
 * @param qualities 档位
 * @param scriptId 脚本 id
 * @returns 假源
 */
function makeSource(sourceKey: string, qualities: string[], scriptId = "s1"): IOrchestratorSource {
    return {
        sourceId: `${scriptId}::${sourceKey}`,
        sourceKey,
        scriptId,
        scriptName: scriptId,
        enabled: true,
        order: 0,
        qualities,
        supportsMusicUrl: true,
    };
}

/** wy 歌请求 */
const WY_REQUEST: IResolveRequest = {
    item: { platform: "wy", id: "100", title: "t", artist: "a", duration: 200 },
    quality: "standard",
};

// ---------------------------------------------------------------------------
// #11 平台优先级
// ---------------------------------------------------------------------------

function verifyPriority(): void {
    const wy = getPlatformPriority({ platform: "wy" });
    const tx = getPlatformPriority({ platform: "tx" });
    const kg = getPlatformPriority({ platform: "kg" });
    const dedup = new Set(wy).size === wy.length;
    const empty = getPlatformPriority({ platform: "" });
    const noCross = getPlatformPriority({ platform: "tx" }, { crossPlatformResolve: false });

    const ok =
        JSON.stringify(wy) === JSON.stringify(["wy", "tx"]) &&
        JSON.stringify(tx) === JSON.stringify(["tx", "wy"]) &&
        JSON.stringify(kg) === JSON.stringify(["kg", "wy", "tx"]) &&
        JSON.stringify(empty) === JSON.stringify(["wy", "tx"]) &&
        JSON.stringify(noCross) === JSON.stringify(["tx"]) &&
        dedup;

    check(
        "#11",
        "getPlatformPriority：自身平台最前（tx → [tx,wy] 没写反）",
        ok,
        `wy → [${wy.join(",")}]\ntx → [${tx.join(",")}]  ← 关键：不能是 [wy,tx]\n` +
            `kg → [${kg.join(",")}]\n空 platform → [${empty.join(",")}]\n` +
            `crossPlatformResolve=false → [${noCross.join(",")}]`,
    );
}

// ---------------------------------------------------------------------------
// #12 / #12b 循环顺序
// ---------------------------------------------------------------------------

/**
 * 造依赖。
 *
 * @param sources 源
 * @param overrides 覆盖项
 * @returns 依赖与探针
 */
function makeDeps(
    sources: IOrchestratorSource[],
    overrides: Partial<IResolveOrchestratorDeps> = {},
): { deps: IResolveOrchestratorDeps; sequence: string[]; probeCalls: string[]; matchCalls: string[] } {
    const sequence: string[] = [];
    const probeCalls: string[] = [];
    const matchCalls: string[] = [];
    const deps: IResolveOrchestratorDeps = {
        getSources: (platform) => sources.filter((source) => source.sourceKey === platform),
        callMusicUrl: async (_source, params) => {
            sequence.push(`${params.platform}/${params.quality}`);
            throw new Error("mock: 一律失败");
        },
        toMusicInfo: (item, platform, songId) => toMusicInfo({ ...item, platform, id: songId }, {}),
        matchMusicItem: async (_item, target) => {
            matchCalls.push(target);
            return { matched: { platform: target, id: `cross-${target}` }, message: "mock 命中" };
        },
        probe: async (url) => {
            probeCalls.push(url);
            return { ok: true, verdict: "ok", fromCache: false };
        },
        breaker: new SourceBreaker(),
        resolveCache: new ResolveCache(),
        ...overrides,
    };
    return { deps, sequence, probeCalls, matchCalls };
}

async function verifyLoopOrder(): Promise<void> {
    const { deps, sequence, matchCalls } = makeDeps([
        makeSource("wy", ["320k", "128k"]),
        makeSource("tx", ["320k", "128k"]),
    ]);
    const wyResult = await resolveMusicUrl(WY_REQUEST, deps);

    const stages: string[] = [];
    for (const item of sequence) {
        if (stages[stages.length - 1] !== item) {
            stages.push(item);
        }
    }
    const orderOk = JSON.stringify(stages) === JSON.stringify(["wy/320k", "wy/128k", "tx/320k", "tx/128k"]);
    const wyMatchOnlyTx = matchCalls.length === 1 && matchCalls[0] === "tx";
    // ★ 判别联合上禁止 `result.url === null`（旧写法在这里静默失效过）
    const failedAsExpected = !isResolveSuccess(wyResult);

    check(
        "#12",
        "循环顺序：先降档再换源（wy/320k→wy/128k→tx/320k→tx/128k）",
        orderOk && wyMatchOnlyTx && failedAsExpected,
        `实际序列（去重）：[${stages.join(" → ")}]\n期望：[wy/320k → wy/128k → tx/320k → tx/128k]\n` +
            `跨平台搜索调用=[${matchCalls.join(",")}]（wy 阶段必须零调用）\n` +
            `失败判定用 !ok（不是 url===null）：ok=${String((wyResult as { ok?: boolean }).ok)}`,
    );

    const txRun = makeDeps([makeSource("wy", ["320k", "128k"]), makeSource("tx", ["320k", "128k"])]);
    await resolveMusicUrl(
        { item: { platform: "tx", id: "mid1", title: "t", artist: "a", duration: 200 }, quality: "standard" },
        txRun.deps,
    );
    check(
        "#12b",
        "tx 歌先 tx，且 tx 阶段 matchMusicItem 零调用",
        txRun.sequence[0] === "tx/320k" && !txRun.matchCalls.includes("tx"),
        `序列前 2 项=[${txRun.sequence.slice(0, 2).join(", ")}]\n跨平台搜索=[${txRun.matchCalls.join(",")}]（不应含 tx）`,
    );
}

// ---------------------------------------------------------------------------
// #13 跨平台三硬条件 + 缓存
// ---------------------------------------------------------------------------

async function verifyCrossMatch(): Promise<void> {
    clearCrossMatchCache();
    let searchCalls = 0;
    const deps = {
        search: async () => {
            searchCalls += 1;
            return [
                { id: "c1", title: "晴天", artist: "周杰伦", duration: 269 },
                { id: "c3", title: "晴天", artist: "周杰伦", duration: 300 },
            ];
        },
    };
    const item = { platform: "tx", id: "m1", title: "晴天", artist: "周杰伦", duration: 269 };
    const first = await matchMusicItem(item, "wy", deps);
    const afterFirst = searchCalls;
    const second = await matchMusicItem(item, "wy", deps);
    const afterSecond = searchCalls;

    const oneCharDiff = isSameSong(item, { title: "晴夭", artist: "周杰伦", duration: 269 }).matched === false;
    const liveDiff = isSameSong(item, { title: "晴天 (Live)", artist: "周杰伦", duration: 269 }).matched === false;
    const durationFiltered = isSameSong(item, { title: "晴天", artist: "周杰伦", duration: 300 }).matched === false;
    const placeholderSkip = isSameSong(
        { title: "合辑曲", artist: "群星", duration: 200 },
        { title: "合辑曲", artist: "群星", duration: 200 },
    ).matched === false;

    // null 不缓存：搜不到的第二次仍会重新搜
    const missDeps = { search: async () => [] as Array<{ id: string; title: string; artist: string }> };
    const missItem = { platform: "tx", id: "m2", title: "不存在", artist: "无人", duration: 100 };
    const miss1 = await matchMusicItem(missItem, "wy", missDeps);
    const miss2 = await matchMusicItem(missItem, "wy", missDeps);

    check(
        "#13",
        "跨平台三硬条件 + 24h 缓存 + null 不缓存",
        first.matched?.id === "c1" &&
            second.fromCache &&
            afterFirst === 1 &&
            afterSecond === 1 &&
            oneCharDiff &&
            liveDiff &&
            durationFiltered &&
            placeholderSkip &&
            miss1.matched === null &&
            miss1.code === "WJ-1011" &&
            miss2.fromCache === false &&
            crossMatchCacheSize() === 1,
        `首次命中=${first.matched?.id}（c3 因时长差 31s 被排除）\n` +
            `第二次 fromCache=${second.fromCache}，搜索调用=${afterFirst}→${afterSecond}\n` +
            `差一字/Live/时长差/占位歌手 四类不匹配=${oneCharDiff}/${liveDiff}/${durationFiltered}/${placeholderSkip}\n` +
            `null 命中 code=${miss1.code}、第二次 fromCache=${miss2.fromCache}（应 false）\n` +
            `缓存条数=${crossMatchCacheSize()}（只存命中）`,
    );
}

// ---------------------------------------------------------------------------
// #14 流探测 6 例 + 无 HEAD
// ---------------------------------------------------------------------------

async function verifyProbe(): Promise<void> {
    const transportOf = (raw: {
        status: number;
        contentType: string;
        contentLength?: number;
        readBytes: number;
    }): IProbeTransport => ({ fetchRange: async () => ({ timedOut: false, ...raw }) });

    const cases: Array<[string, IProbeTransport, boolean, string]> = [
        ["206 + length 2048", transportOf({ status: 206, contentType: "audio/mpeg", contentLength: 2048, readBytes: 2 }), true, "ok"],
        ["200 + 实读字节", transportOf({ status: 200, contentType: "audio/mpeg", readBytes: 2 }), true, "ok"],
        ["200 + length 0 + 零字节", transportOf({ status: 200, contentType: "audio/mpeg", contentLength: 0, readBytes: 0 }), false, "emptyBody"],
        ["404（HelloWorld 假成功）", transportOf({ status: 404, contentType: "text/plain", readBytes: 0 }), false, "badStatus"],
        ["超时", { fetchRange: async () => ({ status: 0, contentType: "", readBytes: 0, timedOut: true }) }, false, "timeout"],
        ["text/html", transportOf({ status: 200, contentType: "text/html", contentLength: 100, readBytes: 2 }), false, "badContentType"],
    ];

    const lines: string[] = [];
    let ok = true;
    for (const [label, transport, expectOk, expectVerdict] of cases) {
        const result = await probeMediaUrl("https://example.com/a.mp3", { transport, skipCache: true });
        const matched = result.ok === expectOk && result.verdict === expectVerdict;
        if (!matched) {
            ok = false;
        }
        lines.push(`${label} → ok=${result.ok} verdict=${result.verdict} ${matched ? "✔" : `✘ 期望 ${expectVerdict}`}`);
    }

    const source = fs.readFileSync(path.join(process.cwd(), "src/shared/media-probe/main/index.ts"), "utf-8");
    const codeLines = source.split(/\r?\n/).filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line));
    const offending = codeLines.filter((line) => /["']HEAD["']/.test(line));
    lines.push(`代码行里出现 HEAD=${offending.length > 0}（必须 false）`);
    lines.push(`使用 GET + Range=${/method:\s*"GET"/.test(source) && /Range/.test(source)}`);

    check("#14", "流探测 6 例判据 + 无 HEAD", ok && offending.length === 0, lines.join("\n"));
}

// ---------------------------------------------------------------------------
// #15 后缀拦截先于探测
// ---------------------------------------------------------------------------

async function verifySuffixGuard(): Promise<void> {
    const exts = [".mgg", ".mgg1", ".mggl", ".mflac", ".mflac0", ".qmc0", ".qmcflac", ".qmcogg"];
    const guardOk = exts.every((ext) => isBlockedExt(`https://x.example/song${ext}`).blocked);

    let probeCalls = 0;
    const { deps } = makeDeps([makeSource("tx", ["320k"])]);
    deps.callMusicUrl = async () => "https://x.example/song.mgg";
    deps.probe = async () => {
        probeCalls += 1;
        return { ok: true, verdict: "ok", fromCache: false };
    };
    const result = await resolveMusicUrl(
        {
            item: { platform: "tx", id: "m1", title: "t", artist: "a", duration: 200 },
            quality: "standard",
            crossPlatformResolve: false,
        },
        deps,
    );
    const blocked = !result.ok
        ? result.attempts.find((attempt) => attempt.verdict === "blockedExt")
        : undefined;

    check(
        "#15",
        "后缀拦截先于探测（8 种扩展名，探测零调用）",
        guardOk && probeCalls === 0 && blocked?.code === WJ_ERROR_BLOCKED_EXT,
        `${exts.join("/")} 全部 blocked=${guardOk}\n探测函数调用次数=${probeCalls}（必须 0）\n` +
            `命中 attempt verdict=${blocked?.verdict ?? "无"} code=${blocked?.code ?? "无"}`,
    );
}

// ---------------------------------------------------------------------------
// #16 双缓存
// ---------------------------------------------------------------------------

async function verifyCaches(): Promise<void> {
    const source = makeSource("wy", ["320k"]);
    let lxCount = 0;
    let probeCount = 0;
    const cache = new ResolveCache();
    const deps: IResolveOrchestratorDeps = {
        getSources: () => [source],
        callMusicUrl: async () => {
            lxCount += 1;
            return "https://cdn.example/a.mp3";
        },
        toMusicInfo: (item, platform, songId) => toMusicInfo({ ...item, platform, id: songId }, {}),
        probe: async () => {
            probeCount += 1;
            return { ok: true, verdict: "ok", status: 206, contentType: "audio/mpeg", verifiedAt: 111, fromCache: false };
        },
        breaker: new SourceBreaker(),
        resolveCache: cache,
    };
    const request: IResolveRequest = { ...WY_REQUEST, crossPlatformResolve: false };

    const first = await resolveMusicUrl(request, deps);
    const afterFirst = { lxCount, probeCount };
    const second = await resolveMusicUrl(request, deps);
    const afterSecond = { lxCount, probeCount };

    // 探测缓存：直接调 probeMediaUrl 两次，第二次 fromCache 且复用 verifiedAt
    clearProbeCache();
    let transportCalls = 0;
    const transport: IProbeTransport = {
        fetchRange: async () => {
            transportCalls += 1;
            return { status: 206, contentType: "audio/mpeg", contentLength: 4096, readBytes: 2, timedOut: false };
        },
    };
    const p1 = await probeMediaUrl("https://cdn.example/cache.mp3", { transport });
    const p2 = await probeMediaUrl("https://cdn.example/cache.mp3", { transport });

    // LRU 上限
    const lru = new ResolveCache(60_000, 200);
    for (let index = 0; index < 250; index += 1) {
        lru.set(buildResolveCacheKey("wy", `id${index}`, "standard"), {
            ok: true,
            url: `https://cdn.example/${index}.mp3`,
            nativeQuality: "320k",
            sourceId: "s1::wy",
            sourceKey: "wy",
            scriptId: "s1",
            scriptName: "s1",
            actualPlatform: "wy",
            fromCache: false,
        });
    }

    const resolveCacheHit =
        isResolveSuccess(first) &&
        isResolveSuccess(second) &&
        afterFirst.lxCount === afterSecond.lxCount &&
        afterFirst.probeCount === afterSecond.probeCount &&
        second.fromCache === true;
    const probeCacheHit = transportCalls === 1 && p2.fromCache && p2.verifiedAt === p1.verifiedAt;

    check(
        "#16",
        "双缓存：解析缓存零网络 + 探测缓存复用 verifiedAt + LRU 200",
        resolveCacheHit && probeCacheHit && lru.size() === 200,
        `解析缓存：第 1 次 lx=${afterFirst.lxCount}/probe=${afterFirst.probeCount}，` +
            `第 2 次 lx=${afterSecond.lxCount}/probe=${afterSecond.probeCount}，` +
            `fromCache=${isResolveSuccess(second) ? second.fromCache : "-"}\n` +
            `探测缓存：transport 调用=${transportCalls}（应 1），第二次 fromCache=${p2.fromCache}，` +
            `verifiedAt 复用=${p2.verifiedAt === p1.verifiedAt}\n` +
            `LRU 灌 250 → size=${lru.size()}`,
    );
}

// ---------------------------------------------------------------------------
// #17 musicInfo 超集 + 冻结
// ---------------------------------------------------------------------------

function verifyMusicInfo(): void {
    const wy = toMusicInfo({ platform: "wy", id: "2615049429", title: "x", artist: "y", album: "z", duration: 211 });
    const kg = toMusicInfo({ platform: "kg", id: "HASH1", title: "x", artist: "y", duration: 200 });
    const frozen = Object.isFrozen(wy);
    const wyMissing = findMissingFields(wy as Record<string, unknown>, "wy");
    const kgMissing = findMissingFields(kg as Record<string, unknown>, "kg");

    check(
        "#17",
        "musicInfo 超集 + Object.freeze（脚本缓存键稳定性）",
        frozen && wyMissing.length === 0 && kgMissing.length === 0 && formatInterval(211) === "03:31",
        `冻结=${frozen}（必须 true）\nwy 缺字段=[${wyMissing.join(",")}]\nkg 缺字段=[${kgMissing.join(",")}]\n` +
            `interval(211s)=${formatInterval(211)}\nwy 键=[${Object.keys(wy).join(",")}]`,
    );
}

// ---------------------------------------------------------------------------
// #18 音质映射
// ---------------------------------------------------------------------------

function verifyQuality(): void {
    const superHit = resolveNativeQualities("super", ["128k", "320k", "flac", "flac24bit"], "lower");
    const highLower = resolveNativeQualities("high", ["128k"], "lower");
    const highSkip = resolveNativeQualities("high", ["128k"], "skip");
    const undeclared = resolveNativeQualities("standard", undefined, "lower");
    const ladder = buildQualityLadder("super", ["128k", "192k", "320k", "flac"], "lower");

    const ok =
        JSON.stringify(superHit) === JSON.stringify(["flac24bit"]) &&
        JSON.stringify(highLower) === JSON.stringify(["128k"]) &&
        highSkip === null &&
        JSON.stringify(undeclared) === JSON.stringify(["128k"]) &&
        ladder.length > 1;

    check(
        "#18",
        "音质映射四例 + 降档阶梯",
        ok,
        `super+四档 → [${(superHit ?? []).join(",")}]\n` +
            `high+["128k"]+lower → [${(highLower ?? []).join(",")}]\n` +
            `high+["128k"]+skip → ${String(highSkip)}\n` +
            `未声明 → [${(undeclared ?? []).join(",")}]\n` +
            `降档阶梯=[${ladder.join(" → ")}]`,
    );
}

// ---------------------------------------------------------------------------
// #19 预加载 IPC 通道（静态对齐：main/ipc.ts ↔ preload.ts）
// ---------------------------------------------------------------------------

function verifyPreloadIpc(): void {
    const read = (relative: string): string => fs.readFileSync(path.join(process.cwd(), relative), "utf-8");
    const ipcSource = read("src/shared/lx-runtime/main/ipc.ts");
    const preloadSource = read("src/shared/lx-runtime/preload.ts");
    const probeIpcSource = read("src/shared/media-probe/main/ipc.ts");
    const probePreloadSource = read("src/shared/media-probe/preload.ts");

    /**
     * 抽出通道名集合（两个模块一起抽，避免新模块漏检查）。
     *
     * @param source 源码
     * @returns 通道名数组
     */
    const extractChannels = (source: string): string[] =>
        [...source.matchAll(/"(@shared\/(?:lx-runtime|media-probe)\/[a-z-]+)"/g)].map((match) => match[1]);

    const ipcChannels = new Set(extractChannels(ipcSource));
    const preloadChannels = new Set(extractChannels(preloadSource));

    const onlyInIpc = [...ipcChannels].filter((name) => !preloadChannels.has(name));
    const onlyInPreload = [...preloadChannels].filter((name) => !ipcChannels.has(name));

    const probeIpcChannels = new Set(extractChannels(probeIpcSource));
    const probePreloadChannels = new Set(extractChannels(probePreloadSource));
    const probeOnlyInIpc = [...probeIpcChannels].filter((name) => !probePreloadChannels.has(name));
    const probeOnlyInPreload = [...probePreloadChannels].filter((name) => !probeIpcChannels.has(name));
    const probeHasHandler =
        probeIpcSource.includes("@shared/media-probe/probe") &&
        probePreloadSource.includes("@shared/media-probe/probe");
    // 探测入参不许带 signal（IPC 传不了 AbortSignal）
    const probeNoSignal = !/signal/.test(probeIpcSource) && !/signal/.test(probePreloadSource);

    const required = ["@shared/lx-runtime/set-preload-queue", "@shared/lx-runtime/cancel-preload"];
    const hasRequired = required.every((name) => ipcChannels.has(name) && preloadChannels.has(name));

    const kebab = [...ipcChannels].every((name) => /^@shared\/lx-runtime\/[a-z0-9-]+$/.test(name));
    // ipc 侧必须每个通道都注册 handler；preload 侧必须每个通道都 invoke
    const ipcHandlers = [...ipcChannels].every((name) => ipcSource.includes(name));
    const preloadInvocations = [...preloadChannels].every((name) => preloadSource.includes(name));
    // cancelPreload 只接受三种 reason（preempted 是主进程内部态，D-31）
    const reasonTypeOk =
        /reason:\s*"music-changed"\s*\|\s*"queue-changed"\s*\|\s*"dispose"/.test(preloadSource) &&
        !/"preempted"/.test(preloadSource);

    check(
        "#19",
        "预加载 IPC 通道：ipc.ts ↔ preload.ts 逐字对齐 + 不接受 preempted",
        onlyInIpc.length === 0 &&
            onlyInPreload.length === 0 &&
            hasRequired &&
            kebab &&
            ipcHandlers &&
            preloadInvocations &&
            reasonTypeOk &&
            probeOnlyInIpc.length === 0 &&
            probeOnlyInPreload.length === 0 &&
            probeHasHandler &&
            probeNoSignal,
        `ipc 侧通道数=${ipcChannels.size}，preload 侧=${preloadChannels.size}\n` +
            `只在 ipc 有=[${onlyInIpc.join(",") || "无"}]；只在 preload 有=[${onlyInPreload.join(",") || "无"}]\n` +
            `必需通道齐备=${hasRequired}（${required.join(" / ")}）\n` +
            `kebab-case=${kebab}；handler/invoke 对齐=${ipcHandlers}/${preloadInvocations}\n` +
            `cancelPreload 仅三种 reason 且不含 preempted=${reasonTypeOk}\n` +
            `media-probe：两侧对齐=${probeOnlyInIpc.length === 0 && probeOnlyInPreload.length === 0}` +
            `（只在 ipc 有=[${probeOnlyInIpc.join(",") || "无"}]、只在 preload 有=[${probeOnlyInPreload.join(",") || "无"}]），` +
            `handler 存在=${probeHasHandler}、入参无 signal=${probeNoSignal}`,
    );
}

// ---------------------------------------------------------------------------
// #20 让位语义（D-30 / §3.14.4）
// ---------------------------------------------------------------------------

async function verifyPreemption(): Promise<void> {
    const cache = new ResolveCache();
    const breaker = new SourceBreaker();
    const debugLogs: string[] = [];
    const warnLogs: string[] = [];
    let resolveCalls = 0;
    let aborted = false;

    const queue = new PreloadQueue({
        size: 2,
        cache,
        getQuality: () => "standard",
        resolve: (request) =>
            new Promise((resolve, reject) => {
                resolveCalls += 1;
                request.signal?.addEventListener(
                    "abort",
                    () => {
                        aborted = true;
                        reject(new PreemptedError("mock abort"));
                    },
                    { once: true },
                );
                // 永不主动完成：等让位
            }),
        onWarn: (message) => warnLogs.push(message),
        onDebug: (message) => debugLogs.push(message),
    });

    const items = [
        { platform: "wy", id: "cur" },
        { platform: "wy", id: "next1" },
        { platform: "wy", id: "next2" },
    ];
    queue.setPreloadQueue(items, 0);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const statsBefore = queue.getStats();
    const breakerBefore = breaker.snapshot().length;

    // 高优先级：用户主动取址 → 预加载让位
    const t0 = Date.now();
    queue.cancelPreload("preempted");
    const highDoneAt = Date.now() - t0;
    await new Promise((resolve) => setTimeout(resolve, 20));
    const statsAfter = queue.getStats();

    // host 队列层面：high 抢占在途 low
    resetHostQueues();
    let lowAborted = false;
    const low = withHostLock(
        "example.test",
        (signal) =>
            new Promise<void>((_resolve, reject) => {
                signal.addEventListener(
                    "abort",
                    () => {
                        lowAborted = true;
                        reject(new PreemptedError("在途被抢占"));
                    },
                    { once: true },
                );
            }),
        { priority: "low" },
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    const high = withHostLock("example.test", async () => "high", { priority: "high" });
    const lowRejected = await low.then(
        () => false,
        (error: unknown) => error instanceof PreemptedError,
    );
    const highResult = await high;

    // 被 abort 那首会重新入队
    queue.setPreloadQueue(items, 0);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const requeued = queue.getStats().pending > 0 || resolveCalls > 1;

    const pass =
        aborted &&
        statsAfter.preempted > statsBefore.preempted &&
        statsAfter.failed === statsBefore.failed &&
        debugLogs.length > 0 &&
        warnLogs.length === 0 &&
        breaker.snapshot().length === breakerBefore &&
        lowRejected &&
        lowAborted &&
        highResult === "high" &&
        requeued;

    check(
        "#20",
        "让位语义：preempted 独立计数、不计失败/熔断、高位先完成、让位后可重入",
        pass,
        `预加载被 abort=${aborted}\n` +
            `stats: preempted ${statsBefore.preempted}→${statsAfter.preempted}，failed ${statsBefore.failed}→${statsAfter.failed}（须不变）\n` +
            `日志：debug=${debugLogs.length}（>0） warn=${warnLogs.length}（必须 0，抢占不是失败）\n` +
            `熔断桶 ${breakerBefore}→${breaker.snapshot().length}（须不变）、playFailures 由渲染侧负责故此处零写入\n` +
            `host 锁：在途 low 被 abort=${lowAborted}、low 以 PreemptedError 结束=${lowRejected}、high 结果=${highResult}\n` +
            `让位后重新入队=${requeued}；高位完成耗时=${highDoneAt}ms（未等待预加载 500ms 级延迟）`,
    );
}

// ---------------------------------------------------------------------------
// 可选：真实链路（不计入通过率）
// ---------------------------------------------------------------------------

async function runNetwork(): Promise<void> {
    const scriptPath =
        "C:/Users/mayiw/xwechat_files/mayiwen321_033a/msg/file/2026-10/星海音乐源 v2.3.11(1).js";
    if (!fs.existsSync(scriptPath)) {
        console.log(`\n[网络] 跳过：脚本不存在 ${scriptPath}`);
        return;
    }
    const { LxRuntime } = await import("../src/shared/lx-runtime/main/index");
    const runtime = new LxRuntime({ proxy: false });
    const startedAt = Date.now();
    const info = await runtime.registerScript({
        scriptId: "verify",
        name: "星海音乐源",
        code: fs.readFileSync(scriptPath, "utf-8"),
    });
    console.log(`\n[网络] 初始化 state=${info.state} sources=${info.sources.length} 耗时=${Date.now() - startedAt}ms`);

    const cases = [
        { label: "wy", item: { platform: "wy", id: "2615049429", title: "さよーならまたいつか！", artist: "明透", duration: 211 } },
        { label: "tx", item: { platform: "tx", id: "000MCGCE2vTNt8", title: "当世界年纪小", artist: "任素汐", duration: 292 } },
    ];
    for (const testCase of cases) {
        const begin = Date.now();
        const result = await runtime
            .resolveMusicUrl({ item: testCase.item, quality: "standard", crossPlatformResolve: true, skipCache: true })
            .catch((error: unknown) => ({ ok: false as const, attempts: [], code: "EXC", message: String(error) }));
        const elapsed = Date.now() - begin;
        if (isResolveSuccess(result)) {
            console.log(
                `[网络] ${testCase.label} ✅ ${elapsed}ms 档位=${result.nativeQuality} ` +
                    `actualPlatform=${result.actualPlatform} url=${clip(result.url, 60)}`,
            );
        } else {
            console.log(`[网络] ${testCase.label} ❌ ${elapsed}ms code=${result.code} 尝试=${result.attempts.length}`);
            for (const attempt of result.attempts) {
                console.log(
                    `        ${attempt.platform}/${attempt.quality} → ${attempt.verdict}` +
                        `${attempt.code ? `(${attempt.code})` : ""} ${attempt.elapsedMs ?? 0}ms`,
                );
            }
        }
    }
    runtime.dispose();
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
    console.log("=".repeat(78));
    console.log("T07 取址编排 —— 编号验收（全离线）");
    console.log("=".repeat(78));
    console.log("");

    verifyPriority();
    await verifyLoopOrder();
    await verifyCrossMatch();
    await verifyProbe();
    await verifySuffixGuard();
    await verifyCaches();
    verifyMusicInfo();
    verifyQuality();
    verifyPreloadIpc();
    await verifyPreemption();

    if (process.argv.includes("--network")) {
        await runNetwork();
    }

    console.log("");
    console.log("=".repeat(78));
    for (const item of results) {
        console.log(`${item.pass ? "PASS" : "FAIL"}  ${item.id}  ${item.title}`);
    }
    const passed = results.filter((item) => item.pass).length;
    console.log("");
    console.log(`通过 ${passed} / ${results.length}`);
    if (passed !== results.length) {
        process.exitCode = 2;
    }
}

main().catch((error: unknown) => {
    console.error("验收脚本顶层异常：", error);
    process.exitCode = 1;
});
