/**
 * @file T38 · 导入页的「行前分流」与耗时验证
 * @description
 * 运行：`npx tsx --test src/renderer/pages/main-page/views/import-sheet-view/__tests__/import-flow.test.ts`
 *
 * 页面本身是 React 组件，这里验证的是它依赖的那条**服务层路径**：
 * 1. 未识别（UNKNOWN）与「只导入不解析」（IMPORT_ONLY：咪咕 / 华为 / Apple）在
 *    `importSheetFromText` 里被前置短路，`parseSheetLike` 调用计数为 0；
 * 2. **汽水（qishui）已反转**：它现在有真实适配器，链接会**真的**走到 `parseSheetLike`，
 *    不再是「零请求 + WJ-2004」。
 */
import test from "node:test";
import assert from "node:assert/strict";

import { createImporter, type IImporterBackend } from "../../../../../core/music-sheet/importer";
import type { IParseSheetResult } from "@shared/platform-adapter/main/types";

/** 空后端（这些分支根本不会写库） */
function emptyBackend(): IImporterBackend {
    return {
        listSubscribedSheets: () => [],
        upsertSubscribedSheet: async () => {
            throw new Error("不该写库");
        },
        createLocalSheet: async () => {
            throw new Error("不该写库");
        },
        updateSyncState: async () => true,
    };
}

/**
 * 造 importer：`resolveUrlLike` 用恒等实现，
 * `parseSheetLike` 一旦被调用就计数并按 `result` 返回（不传则抛错）。
 *
 * @param counter 计数对象
 * @param result 需要「真的解析成功」时传一个结果
 * @returns importer
 */
function makeImporter(counter: { parseSheetLike: number }, result?: IParseSheetResult) {
    return createImporter({
        resolveUrlLike: async (text) => text,
        parseSheetLike: async () => {
            counter.parseSheetLike += 1;
            if (!result) {
                throw new Error("这条分支绝不该调用 parseSheetLike");
            }
            return result;
        },
        backend: emptyBackend(),
    });
}

test("[T38-3 反转] 汽水短链：会走适配器（parseSheetLike=1），不再抛 WJ-2004", async () => {
    const counter = { parseSheetLike: 0 };
    const importer = makeImporter(counter, {
        kind: "sheet",
        sheet: {
            platform: "qishui",
            id: "7434476168507637799",
            title: "旅行者必听",
            declaredTotal: 2,
            songCount: 2,
            degraded: false,
            songs: [
                { platform: "qishui", id: "q1", title: "经过", artist: "张杰", duration: 215 },
                { platform: "qishui", id: "q2", title: "空月", artist: "HOYO-MiX", duration: 180 },
            ],
        },
    });

    const preview = await importer.importSheetFromText("https://qishui.douyin.com/s/abc");
    assert.equal(counter.parseSheetLike, 1, "汽水现在必须真的进 parseSheetLike");
    assert.equal(preview.platform, "qishui");
    assert.equal(preview.listId, "7434476168507637799");
    assert.equal(preview.songs.length, 2);
    console.log(`  ✓ 汽水 — parseSheetLike=${counter.parseSheetLike} / songs=${preview.songs.length}`);
});

test("[T38-3] 未识别链接：WJ-2001、parseSheetLike=0", async () => {
    const counter = { parseSheetLike: 0 };
    const importer = makeImporter(counter);

    await assert.rejects(
        () => importer.importSheetFromText("https://example.com/not-a-sheet"),
        (error: unknown) => {
            assert.equal((error as { code?: string }).code, "WJ-2001");
            return true;
        },
    );
    assert.equal(counter.parseSheetLike, 0);
    console.log("  ✓ 未识别 — parseSheetLike=0");
});

test("[R4-3] 华为 / Apple / 咪咕：IMPORT_ONLY，parseSheetLike=0（platformRequest 随之为 0）", async () => {
    const urls = [
        "https://music.cloud.huawei.com/share/list?listid=abc123",
        "https://music.apple.com/cn/playlist/pl.f4d106fed2bd41149aaacabb233eb5eb",
        "https://music.migu.cn/v3/music/playlist/150789474",
    ];
    for (const url of urls) {
        const counter = { parseSheetLike: 0 };
        const importer = makeImporter(counter);
        await assert.rejects(
            () => importer.importSheetFromText(url),
            (error: unknown) => {
                assert.equal((error as { code?: string }).code, "WJ-2004", `${url} 应报 WJ-2004`);
                return true;
            },
        );
        assert.equal(counter.parseSheetLike, 0, `${url} 不该进入 parseSheetLike`);
    }
    console.log("  ✓ 华为/Apple/咪咕 — parseSheetLike=0");
});
