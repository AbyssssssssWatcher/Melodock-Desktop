/**
 * @file T37 · 导入服务层单测（纯离线，`npx tsx --test`）
 * @description
 * 运行：`npx tsx --test src/renderer/core/music-sheet/__tests__/importer-decide.test.ts`
 *
 * 不 import `backend/*`（Dexie 在 Node 里加载即炸），写库能力用内存替身注入。
 */
import test from "node:test";
import assert from "node:assert/strict";

import { computeBoundary, decideLanding, findDuplicatedSheet } from "../importer-decide";
import { createImporter, type IImporterBackend, type IImportSyncStatePatch } from "../importer";
import type { IParseSheetResult, IRemoteSheet, IRemoteSong } from "@shared/platform-adapter/main/types";

/** 造一首远端歌 */
function remoteSong(id: string, title = "歌"): IRemoteSong {
    return { platform: "kg", id, title, artist: "某人", duration: 200 };
}

/** 造一张远端歌单（`songCount=187` / `declaredTotal=191` 是 spike 7871573 的真实样本） */
function remoteSheet(overrides: Partial<IRemoteSheet> = {}): IRemoteSheet {
    const songs = Array.from({ length: 187 }, (_item, index) => remoteSong(`s${index}`));
    return {
        platform: "kg",
        id: "7871573",
        title: "酷狗歌单",
        artwork: "https://img.example/cover.jpg",
        description: "测试",
        declaredTotal: 191,
        songCount: 187,
        degraded: false,
        songs,
        ...overrides,
    };
}

/** 内存写库替身（行数 = `sheets.length`） */
function fakeBackend(): IImporterBackend & {
    sheets: Array<Record<string, unknown>>;
    upsertCalls: number;
    localCalls: number;
    syncStateCalls: Array<{ sheetId: string; patch: IImportSyncStatePatch }>;
} {
    let seq = 0;
    const sheets: Array<Record<string, unknown>> = [];
    const state = { upsertCalls: 0, localCalls: 0 };
    const syncStateCalls: Array<{ sheetId: string; patch: IImportSyncStatePatch }> = [];
    return {
        sheets,
        get upsertCalls() {
            return state.upsertCalls;
        },
        get localCalls() {
            return state.localCalls;
        },
        syncStateCalls,
        listSubscribedSheets: () => sheets as unknown as IMusic.IDBMusicSheetItem[],
        upsertSubscribedSheet: async (input) => {
            state.upsertCalls += 1;
            const existing = sheets.find(
                (sheet) =>
                    sheet.type === "subscribed" &&
                    sheet.sourcePlatform === input.sourcePlatform &&
                    sheet.sourceListId === input.sourceListId,
            );
            if (existing) {
                return { sheetId: String(existing.id), created: false };
            }
            seq += 1;
            const id = `sheet-${seq}`;
            sheets.push({
                id,
                title: input.title,
                platform: "本地",
                type: "subscribed",
                sourcePlatform: input.sourcePlatform,
                sourceListId: input.sourceListId,
                musicList: input.musicList,
                $$sortIndex: seq,
            });
            return { sheetId: id, created: true };
        },
        createLocalSheet: async (input) => {
            state.localCalls += 1;
            seq += 1;
            const id = `local-${seq}`;
            sheets.push({
                id,
                title: input.title,
                platform: "本地",
                type: "local",
                musicList: input.musicList,
                $$sortIndex: seq,
            });
            return { sheetId: id };
        },
        updateSyncState: async (sheetId, patch) => {
            syncStateCalls.push({ sheetId, patch });
            return true;
        },
    };
}

/** 造 importer + 计数 */
function makeImporter(sheet: IRemoteSheet = remoteSheet()) {
    const backend = fakeBackend();
    const counters = { parseSheetLike: 0, resolveUrlLike: 0 };
    const importer = createImporter({
        resolveUrlLike: async (text) => {
            counters.resolveUrlLike += 1;
            return text;
        },
        parseSheetLike: async (): Promise<IParseSheetResult> => {
            counters.parseSheetLike += 1;
            return { kind: "sheet", sheet };
        },
        backend,
        now: () => 1_700_000_000_000,
    });
    return { importer, backend, counters };
}

// ---------------------------------------------------------------------------
// 验收 1 / 5：边界数字
// ---------------------------------------------------------------------------

test("[T37-1] computeBoundary：declaredTotal=191 / songCount=187 → truncated=4", () => {
    const boundary = computeBoundary({ declaredTotal: 191, songCount: 187 });
    assert.equal(boundary.declaredTotal, 191);
    assert.equal(boundary.songCount, 187);
    assert.equal(boundary.truncated, 4, "truncated 必须正好是 4（191-187）");
    assert.equal(boundary.declaredTotal, boundary.songCount + boundary.truncated, "三个数字必须对得上");
    assert.ok(boundary.truncatedText?.includes("4"), "要给出「另有 4 首」文案");
});

test("[T37-5] computeBoundary：truncated=12 + skipped{video:3,nonTrack:5} 数值与文案", () => {
    const boundary = computeBoundary({ declaredTotal: 112, songCount: 100 }, { skipped: { video: 3, nonTrack: 5 } });
    assert.equal(boundary.truncated, 12);
    assert.deepEqual(boundary.skippedNonTrack, { video: 3, nonTrack: 5 });
    assert.ok(boundary.truncatedText?.includes("12"));
    assert.ok(boundary.skippedText?.includes("5") && boundary.skippedText?.includes("3"));
});

test("[T37-1] computeBoundary：declaredTotal 缺失/负数时不出现负数 truncated", () => {
    assert.equal(computeBoundary({ declaredTotal: 0, songCount: 0 }).truncated, 0);
    assert.equal(computeBoundary({ songCount: 10 }).truncated, 0);
});

test("[T37-1 / qishui] 跳过视频不算截断：declaredTotal=9 / songCount=9 / skipped{video:2}", () => {
    // 汽水实测歌单 7595856871446577158：11 条 media = 9 首歌 + 2 个视频。
    // 适配器报的 declaredTotal 已经是「歌曲口径」(11-2=9)，所以这里必须没有 truncated。
    const boundary = computeBoundary({ declaredTotal: 9, songCount: 9 }, { skipped: { video: 2 } });
    assert.equal(boundary.truncated, 0, "跳过视频不许算进 truncated");
    assert.equal(boundary.truncatedText, undefined, "不许出现「另有 N 首超出平台返回上限」");
    assert.deepEqual(boundary.skippedNonTrack, { video: 2, nonTrack: 0 });
    assert.ok(boundary.skippedText?.includes("2"), "要能说明跳过了 2 个视频");
});

test("[T37-1 / qishui] 防御：差额能被跳过项解释时，文案不许说「超出平台返回上限」", () => {
    // 万一哪个适配器没扣干净（declaredTotal 仍是 media 口径），文案也不能误导用户
    const boundary = computeBoundary({ declaredTotal: 11, songCount: 9 }, { skipped: { video: 2 } });
    assert.equal(boundary.truncated, 2);
    assert.ok(boundary.truncatedText, "要有文案");
    assert.ok(
        !/超出平台返回上限/.test(boundary.truncatedText ?? ""),
        `差额来自视频时不许说「超出平台返回上限」，实际：${boundary.truncatedText}`,
    );
    assert.ok(/视频|非歌曲/.test(boundary.truncatedText ?? ""));
});

// ---------------------------------------------------------------------------
// 验收 2：三落点
// ---------------------------------------------------------------------------

test("[T37-2] subscribed 落库：type=subscribed 且 sourceListId 有值", async () => {
    const { importer, backend } = makeImporter();
    const preview = await importer.importSheetFromText("https://www.kugou.com/yy/special/single/7871573.html");
    const result = await importer.commitImport(preview, "subscribed");

    assert.equal(result.ok, true);
    assert.equal(result.written, true);
    assert.equal(backend.sheets.length, 1);
    assert.equal(backend.sheets[0].type, "subscribed");
    assert.equal(backend.sheets[0].sourceListId, "7871573");
    assert.equal(backend.sheets[0].sourcePlatform, "kg");
    assert.equal(result.sheetId, "sheet-1");
});

test("[T37-2] snapshot 落库：type=local 且 **无** sourceListId", async () => {
    const { importer, backend } = makeImporter();
    const preview = await importer.importSheetFromText("https://www.kugou.com/yy/special/single/7871573.html");
    const result = await importer.commitImport(preview, "snapshot");

    assert.equal(result.ok, true);
    assert.equal(backend.sheets.length, 1);
    assert.equal(backend.sheets[0].type, "local");
    assert.equal(backend.sheets[0].sourceListId, undefined, "快照不许带 sourceListId");
    assert.equal((backend.sheets[0].musicList as unknown[]).length, 187);
});

test("[T37-2] readonly：不写库，sheets 行数不变", async () => {
    const { importer, backend } = makeImporter();
    const preview = await importer.importSheetFromText("https://www.kugou.com/yy/special/single/7871573.html");
    const before = backend.sheets.length;
    const result = await importer.commitImport(preview, "readonly");

    assert.equal(result.ok, true);
    assert.equal(result.written, false);
    assert.equal(backend.sheets.length, before, "readonly 不许写库");
});

test("[T37] decideLanding：subscribed 带 sourceListId / snapshot 深拷贝 / readonly 不写", () => {
    const preview: ISheet.IImportPreview = {
        state: "OK",
        platform: "kg",
        listId: "7871573",
        sourceUrl: "https://www.kugou.com/yy/special/single/7871573.html",
        title: "酷狗歌单",
        songs: [remoteSong("s1") as unknown as IMusic.IMusicItem],
        boundary: computeBoundary({ declaredTotal: 1, songCount: 1 }),
        duplicated: false,
    };

    const subscribed = decideLanding(preview, "subscribed");
    assert.equal(subscribed.landing, "subscribed");
    if (subscribed.landing === "subscribed") {
        assert.equal(subscribed.write.sourceListId, "7871573");
    }

    const snapshot = decideLanding(preview, "snapshot");
    assert.equal(snapshot.landing, "snapshot");
    if (snapshot.landing === "snapshot") {
        assert.notEqual(snapshot.write.musicList[0], preview.songs[0], "snapshot 必须深拷贝");
    }

    const readonly = decideLanding(preview, "readonly");
    assert.equal(readonly.write, null);
});

// ---------------------------------------------------------------------------
// 验收 3：IMPORT_ONLY / UNKNOWN 前置短路，parseSheetLike 调用计数 0
// （汽水已从 IMPORT_ONLY 摘除 —— 它有真实适配器了，见下面那条「结论反转」用例）
// ---------------------------------------------------------------------------

test("[T37-3] IMPORT_ONLY（咪咕）：WJ-2004，parseSheetLike 调用计数 0", async () => {
    const { importer, counters } = makeImporter();
    await assert.rejects(
        () => importer.importSheetFromText("https://music.migu.cn/v3/music/playlist/150789474"),
        (error: unknown) => {
            assert.equal((error as { code?: string }).code, "WJ-2004");
            assert.ok(
                /咪咕/.test((error as { message: string }).message),
                "IMPORT_ONLY 的文案必须按平台给，不能写死某一家",
            );
            return true;
        },
    );
    assert.equal(counters.parseSheetLike, 0, "IMPORT_ONLY 绝不许进入 parseSheetLike");
    console.log(`  ✓ IMPORT_ONLY — parseSheetLike=${counters.parseSheetLike}`);
});

test("[T37-3 反转] 汽水链接不再 IMPORT_ONLY：会进入 parseSheetLike，并产出 qishui 预览", async () => {
    const sheet = remoteSheet({
        platform: "qishui",
        id: "7434476168507637799",
        title: "旅行者必听",
        songs: Array.from({ length: 3 }, (_item, index) => ({
            platform: "qishui" as const,
            id: `q${index}`,
            title: `汽水歌${index}`,
            artist: "某人",
            duration: 200,
        })),
        declaredTotal: 3,
        songCount: 3,
    });
    const { importer, counters } = makeImporter(sheet);

    const preview = await importer.importSheetFromText("https://qishui.douyin.com/s/abc");
    assert.equal(counters.parseSheetLike, 1, "汽水必须真的走适配器（短链由适配器跟一跳）");
    assert.equal(preview.platform, "qishui");
    assert.equal(preview.listId, "7434476168507637799");
    assert.equal(preview.state, "SHORT_LINK", "短链态要原样透传给 UI");
    assert.equal(preview.songs.length, 3);
    // 短链落库要换成 canonical 长链（订阅同步将来靠它复活，短链会失效）
    assert.equal(
        preview.sourceUrl,
        "https://music.douyin.com/qishui/share/playlist?playlist_id=7434476168507637799",
        "汽水短链导入后 sourceUrl 必须是长链",
    );
    console.log(`  ✓ 汽水 — parseSheetLike=${counters.parseSheetLike} / state=${preview.state}`);
});

test("[T37-3] UNKNOWN：WJ-2001，parseSheetLike 调用计数 0", async () => {
    const { importer, counters } = makeImporter();
    await assert.rejects(
        () => importer.importSheetFromText("https://example.com/whatever"),
        (error: unknown) => {
            assert.equal((error as { code?: string }).code, "WJ-2001");
            return true;
        },
    );
    assert.equal(counters.parseSheetLike, 0, "未识别链接不许进入 parseSheetLike");
    console.log(`  ✓ UNKNOWN — parseSheetLike=${counters.parseSheetLike}`);
});

// ---------------------------------------------------------------------------
// 验收 4：重复导入
// ---------------------------------------------------------------------------

test("[T37-4] 同一 sourcePlatform+sourceListId 导入两次 → 只 1 行，第二次 duplicated:true", async () => {
    const { importer, backend } = makeImporter();
    const url = "https://www.kugou.com/yy/special/single/7871573.html";

    const first = await importer.importSheetFromText(url);
    assert.equal(first.duplicated, false);
    const firstResult = await importer.commitImport(first, "subscribed");
    assert.equal(firstResult.ok, true);
    assert.equal(backend.sheets.length, 1);

    const second = await importer.importSheetFromText(url);
    assert.equal(second.duplicated, true, "第二次必须命中重复");
    assert.equal(second.sheetId, firstResult.sheetId);
    const secondResult = await importer.commitImport(second, "subscribed");
    assert.equal(secondResult.duplicated, true);
    assert.equal(secondResult.written, false);
    assert.equal(backend.sheets.length, 1, "表里仍只有 1 行");

    console.log(`  ✓ 重复导入 — sheets=${backend.sheets.length} / duplicated=${secondResult.duplicated}`);
});

test("[T37] findDuplicatedSheet：只认 subscribed，snapshot(local) 不算重复", () => {
    const sheets = [
        { id: "a", type: "local", sourcePlatform: "kg", sourceListId: "1" },
        { id: "b", type: "subscribed", sourcePlatform: "kg", sourceListId: "1" },
    ] as unknown as IMusic.IDBMusicSheetItem[];
    assert.equal(findDuplicatedSheet("kg", "1", sheets)?.id, "b");
    assert.equal(findDuplicatedSheet("kg", "2", sheets), null);
});

// ---------------------------------------------------------------------------
// 失败分支：只 updateSyncState，不清空内容
// ---------------------------------------------------------------------------

test("[T37-6] 写库失败：只调 updateSyncState，绝不 replaceSheetMusicList", async () => {
    const backend = fakeBackend();
    // 预置一条已存在的订阅行（模拟「刷新已有订阅时失败」）
    backend.sheets.push({
        id: "existing-1",
        type: "subscribed",
        sourcePlatform: "kg",
        sourceListId: "7871573",
        musicList: [{ id: "x" }, { id: "y" }],
    });
    backend.upsertSubscribedSheet = async () => {
        throw new Error("mock 写库失败");
    };

    const importer = createImporter({
        resolveUrlLike: async (text) => text,
        parseSheetLike: async (): Promise<IParseSheetResult> => ({ kind: "sheet", sheet: remoteSheet() }),
        backend,
    });

    const preview = await importer.importSheetFromText("https://www.kugou.com/yy/special/single/7871573.html");
    assert.equal(preview.duplicated, true, "预置行应命中重复");
    // 强制走写库分支：清掉 duplicated 让它真的尝试写
    const result = await importer.commitImport({ ...preview, duplicated: false }, "subscribed");

    assert.equal(result.ok, false);
    assert.equal(result.error?.code, "WJ-2002");
    assert.equal(backend.syncStateCalls.length, 1, "失败分支必须调用 updateSyncState");
    assert.equal(backend.syncStateCalls[0].patch.status, "failed");
    // 端口里根本没有 replaceSheetMusicList 这个方法 → 失败分支不可能清空内容（结构保证）
    assert.equal("replaceSheetMusicList" in backend, false);
});

// ---------------------------------------------------------------------------
// 验收 6：离线 / 无 axios
// ---------------------------------------------------------------------------

test("[T37-6] importer.ts 不依赖 axios、不依赖 backend", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const source = fs.readFileSync(
        path.join(process.cwd(), "src/renderer/core/music-sheet/importer.ts"),
        "utf-8",
    );
    assert.equal((source.match(/from\s+["']axios["']/g) ?? []).length, 0, "importer.ts 不许 import axios");
    assert.equal(
        (source.match(/from\s+["']\.\/backend["']/g) ?? []).length,
        0,
        "importer.ts 不许 import backend（Dexie）",
    );
});
