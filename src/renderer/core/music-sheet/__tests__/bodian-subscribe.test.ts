/**
 * @file 波点歌单「订阅」链路单测（按钮判据 / 落库 / 已订阅状态 / 其它平台不变 / 同步）
 * @description
 * 运行：`npx tsx --test src/renderer/core/music-sheet/__tests__/bodian-subscribe.test.ts`
 *
 * ## 这组测试要守住的四件事
 * 1. **按钮必须出现**：波点没有可解析的公开歌单链接，订阅源只能是
 *    `melodock://sheet/bodian/<id>` 伪协议 —— 判据返回 null 时页面连按钮都不渲染；
 * 2. **点了必须真落库**：`saveSongsAsSubscribedSheet` 要把伪协议源、`bodian` 去重键
 *    与曲目一起交给 `upsertSubscribedSheet`（不是画个按钮不做事）；
 * 3. **已订阅状态要对**：判据与 `upsertSubscribedSheet` 的去重键同口径
 *    （`type === "subscribed"` + `sourcePlatform` + `sourceListId`），重启后读同一份库仍然命中；
 * 4. **其它平台一个字节都不变**：wy / tx / kg / kw / qishui 仍走 `buildSheetUrl`，
 *    mg / hw / 未知平台仍然不显示订阅按钮。
 *
 * 这里的依赖全部是纯函数 / 注入桩，不碰 Dexie / React / 网络。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    buildSheetUrl,
    findSubscribedSheet,
    parseDirectSheetSourceUrl,
    resolveSheetSubscribeSource,
} from "../sheet-url";
import { saveSongsAsSubscribedSheet, type ISaveAsApi } from "../save-as";
import {
    syncSubscribedSheet,
    type ISubscribedSyncDeps,
    type ISubscribedSyncSheetLike,
} from "../sync/subscribed-sync";
import type {
    IReplaceSheetMusicListResult,
    ISheetSyncStatePatch,
} from "../backend/write-service";

/** 固定「现在」 */
const NOW = 1_700_000_000_000;

/**
 * 一条波点歌单路由：`/main/musicsheet/bodian/8002`。
 *
 * 用与页面完全相同的两个入参（`platform` / `listId`）走判据，
 * 这样「按钮显示条件」与真机页面用的是同一条代码路径。
 */
const BODIAN_SHEET = { platform: "bodian", listId: "8002" } as const;

/** 造一首歌 */
function song(id: string, platform = "bodian"): IMusic.IMusicItem {
    return {
        platform,
        id,
        title: `歌曲 ${id}`,
        artist: "测试歌手",
        album: "测试专辑",
        duration: 200,
    } as IMusic.IMusicItem;
}

/** 一次成功的差集写入结果 */
const OK_REPLACE: IReplaceSheetMusicListResult = {
    ok: true,
    changed: true,
    orderChanged: false,
    added: 2,
    removed: 0,
    kept: 0,
    deduped: 0,
    total: 2,
};

/** `upsertSubscribedSheet` 入参形状（断言用） */
interface IUpsertPayload {
    sourceUrl?: string;
    sourcePlatform?: string;
    sourceListId?: string;
    title?: string;
    cover?: string;
    description?: string;
    songCount?: number;
    musicList?: IMusic.IMusicItem[];
    allowEmpty?: boolean;
    syncedAt?: number;
}

/**************************** ① 按钮显示判据（波点歌单详情） ****************************/

test("[bodian] 歌单详情：订阅按钮判据非 null（真实 id 与 discover 虚拟 id 都要有）", () => {
    const sourceUrl = resolveSheetSubscribeSource(BODIAN_SHEET);
    assert.equal(sourceUrl, "melodock://sheet/bodian/8002");
    // 页面里 `showSubscribe = Boolean(sourceUrl)` —— 这里就是「按钮会不会渲染」
    assert.equal(Boolean(sourceUrl), true, "波点歌单详情必须渲染订阅按钮");

    // 「为你推荐」卡片是虚拟 id，同样要能订阅（适配器 getSheetDetail 认 discover- 前缀）
    const virtualUrl = resolveSheetSubscribeSource({
        platform: "bodian",
        listId: "discover-3",
    });
    assert.equal(Boolean(virtualUrl), true, "波点推荐歌单（discover-<index>）也要有订阅按钮");
    assert.deepEqual(parseDirectSheetSourceUrl(virtualUrl as string), {
        platform: "bodian",
        id: "discover-3",
    });
});

test("[bodian] 即使卡片带了不可解析的 sourceUrl，也优先用直取伪协议", () => {
    const sourceUrl = resolveSheetSubscribeSource({
        ...BODIAN_SHEET,
        // 假设某个卡片历史字段里塞了一条波点分享链接：`parseSheet` 会抛 WJ-2004
        sourceUrl: "https://www.bodian.com/share/playlist?id=8002",
    });
    assert.equal(
        sourceUrl,
        "melodock://sheet/bodian/8002",
        "直取平台必须以伪协议为准，否则订阅会「能点但永远同步失败」",
    );
});

test("[bodian] 伪协议是 URI 编码的（id 带特殊字符也不会拼坏）", () => {
    const url = resolveSheetSubscribeSource({ platform: "bodian", listId: "a/b c" });
    assert.equal(url, `melodock://sheet/bodian/${encodeURIComponent("a/b c")}`);
    assert.deepEqual(parseDirectSheetSourceUrl(url as string), { platform: "bodian", id: "a/b c" });
});

/**************************** ② 点击订阅：真的落库 ****************************/

test("[bodian] 点击订阅：调用 upsertSubscribedSheet 并写入伪协议源 + bodian 去重键", async () => {
    const upsertCalls: IUpsertPayload[] = [];
    const api: ISaveAsApi = {
        addSheet: async () => ({ id: "unused" }),
        updateSheet: async () => true,
        replaceSheetMusicList: async () => OK_REPLACE,
        upsertSubscribedSheet: async (input: unknown) => {
            upsertCalls.push(input as IUpsertPayload);
            return { sheetId: "sheet-bodian", created: true, replace: OK_REPLACE };
        },
    } as unknown as ISaveAsApi;

    const sourceUrl = resolveSheetSubscribeSource(BODIAN_SHEET);
    assert.ok(sourceUrl, "按钮判据必须是可落库的串");

    const result = await saveSongsAsSubscribedSheet(
        {
            sourceUrl,
            sourcePlatform: BODIAN_SHEET.platform,
            sourceListId: BODIAN_SHEET.listId,
            title: "波点歌单",
            cover: "https://img.example.com/cover.jpg",
            description: "波点简介",
            songs: [song("1"), song("2")],
        },
        api,
    );

    assert.equal(result.created, true);
    assert.equal(upsertCalls.length, 1);
    const payload = upsertCalls[0];
    assert.equal(payload.sourceUrl, "melodock://sheet/bodian/8002");
    assert.equal(payload.sourcePlatform, "bodian");
    assert.equal(payload.sourceListId, "8002");
    assert.equal(payload.songCount, 2);
    assert.equal(payload.allowEmpty, false, "订阅不允许空内容（与既有口径一致）");
    assert.deepEqual(
        (payload.musicList ?? []).map((item) => item.id),
        ["1", "2"],
    );
});

/**************************** ③ 已订阅状态（重启后仍一致） ****************************/

test("[bodian] 已订阅状态：与本地订阅列表同口径，重启后读同一份库仍命中", () => {
    /** 落库后的行（就是 DB 里持久化的字段） */
    const storedSubscribedSheet = {
        id: "sheet-bodian",
        title: "波点歌单",
        type: "subscribed",
        sourcePlatform: "bodian",
        sourceListId: "8002",
        sourceUrl: "melodock://sheet/bodian/8002",
    };
    /** 模拟「重启后」：从库里读出来的还是这些字段，没有额外内存态 */
    const sheetsAfterRestart = [storedSubscribedSheet];

    const matched = findSubscribedSheet(sheetsAfterRestart, "bodian", "8002");
    assert.equal(matched?.id, "sheet-bodian", "已订阅状态必须靠库里的行判定，重启后保持");
});

test("[bodian] 已订阅判据不许串平台 / 不许串 id / 不认非订阅行", () => {
    const rows = [
        { id: "a", type: "subscribed", sourcePlatform: "wy", sourceListId: "8002" },
        { id: "b", type: "subscribed", sourcePlatform: "bodian", sourceListId: "8003" },
        { id: "c", type: "local", sourcePlatform: "bodian", sourceListId: "8002" },
    ];
    assert.equal(findSubscribedSheet(rows, "bodian", "8002"), undefined);
    assert.equal(findSubscribedSheet([], "bodian", "8002"), undefined);
    assert.equal(findSubscribedSheet(rows, "bodian", ""), undefined);
    assert.equal(findSubscribedSheet(rows, "", "8002"), undefined);
});

/**************************** ④ 其它平台不变 ****************************/

test("[其它平台] 订阅源地址与改造前完全一致（仍走 buildSheetUrl）", () => {
    const ids: Record<string, string> = {
        wy: "65330810",
        tx: "8768409528",
        kg: "709458",
        kw: "1234567",
        qishui: "7288999999999999999",
    };
    for (const [platform, id] of Object.entries(ids)) {
        assert.equal(
            resolveSheetSubscribeSource({ platform, listId: id }),
            buildSheetUrl(platform, id),
            `${platform} 的订阅源必须仍走标准公开链接`,
        );
    }
    // 卡片自带 sourceUrl 的优先级也不变（旧实现是 `??`）
    assert.equal(
        resolveSheetSubscribeSource({
            platform: "wy",
            listId: "65330810",
            sourceUrl: "https://music.163.com/playlist?id=999",
        }),
        "https://music.163.com/playlist?id=999",
    );
});

test("[其它平台] 拼不出可同步地址的平台仍然没有订阅按钮（波点没被放宽成万能）", () => {
    for (const platform of ["mg", "hw", "am", "unknown", ""]) {
        assert.equal(
            resolveSheetSubscribeSource({ platform, listId: "123" }),
            null,
            `${platform || "(空平台)"} 不应渲染订阅按钮`,
        );
    }
});

/**************************** ⑤ 同步：伪协议走 getSheetDetail，不走 parseSheet ****************************/

/** 测试夹具：记录依赖调用 */
function createSyncHarness(overrides: Partial<ISubscribedSyncDeps> = {}) {
    const parsedUrls: string[] = [];
    const detailCalls: Array<{ platform: string; id: string }> = [];
    const upsertCalls: IUpsertPayload[] = [];
    const syncStateCalls: Array<{ sheetId: string; patch: ISheetSyncStatePatch }> = [];

    const deps: ISubscribedSyncDeps = {
        parseSheet: async (url: string) => {
            parsedUrls.push(url);
            throw new Error("波点订阅不允许走 parseSheet");
        },
        fetchSheetDetail: async (input) => {
            detailCalls.push(input);
            return {
                platform: "bodian",
                id: input.id,
                title: "远端波点歌单",
                artwork: "https://img.example.com/remote.jpg",
                description: "远端简介",
                songCount: 2,
                songs: [song("1"), song("2")],
            };
        },
        upsertSubscribedSheet: async (input) => {
            upsertCalls.push(input as IUpsertPayload);
            return { sheetId: "sheet-bodian", created: false, replace: OK_REPLACE };
        },
        updateSyncState: async (sheetId, patch) => {
            syncStateCalls.push({ sheetId, patch });
            return true;
        },
        now: () => NOW,
        ...overrides,
    };

    return { deps, parsedUrls, detailCalls, upsertCalls, syncStateCalls };
}

/** 造一个「波点直取源」订阅行 */
function makeBodianSubscribedSheet(
    overrides: Partial<ISubscribedSyncSheetLike> = {},
): ISubscribedSyncSheetLike {
    return {
        id: "sheet-bodian",
        type: "subscribed",
        sourceUrl: "melodock://sheet/bodian/8002",
        sourcePlatform: "bodian",
        sourceListId: "8002",
        title: "波点歌单",
        ...overrides,
    };
}

test("[bodian] 同步：走 fetchSheetDetail（不走 parseSheet）并写回曲目与元信息", async () => {
    const harness = createSyncHarness();

    const outcome = await syncSubscribedSheet(makeBodianSubscribedSheet(), harness.deps);

    assert.equal(outcome.kind, "ok");
    assert.deepEqual(harness.detailCalls, [{ platform: "bodian", id: "8002" }]);
    assert.equal(harness.parsedUrls.length, 0, "波点伪协议绝不能被拿去 parseSheet");

    const payload = harness.upsertCalls[0];
    assert.equal(payload.sourceUrl, "melodock://sheet/bodian/8002");
    assert.equal(payload.sourcePlatform, "bodian", "去重键不能漂移");
    assert.equal(payload.sourceListId, "8002");
    assert.equal(payload.title, "远端波点歌单");
    assert.equal(payload.cover, "https://img.example.com/remote.jpg");
    assert.equal(payload.songCount, 2);
    assert.equal(payload.allowEmpty, false);
    assert.equal(payload.syncedAt, NOW, "成功同步才写 syncedAt");
});

test("[bodian] 同步：远端返回空时保留原内容（empty，不写 syncedAt 之外的清空）", async () => {
    const emptyUpserts: IUpsertPayload[] = [];
    const harness = createSyncHarness({
        fetchSheetDetail: async () => ({
            platform: "bodian",
            id: "8002",
            title: "远端波点歌单",
            songs: [],
        }),
        upsertSubscribedSheet: async (input) => {
            emptyUpserts.push(input as IUpsertPayload);
            return {
                sheetId: "sheet-bodian",
                created: false,
                replace: { ...OK_REPLACE, ok: false, reason: "emptyBlocked", total: 0, added: 0 },
            };
        },
    });

    const outcome = await syncSubscribedSheet(makeBodianSubscribedSheet(), harness.deps);

    assert.equal(outcome.kind, "empty");
    assert.equal(outcome.errorKind, "emptyResult");
    const payload = emptyUpserts[0];
    assert.equal(payload.allowEmpty, false, "空结果必须交给 emptyBlocked 保护，不许清空歌单");
    assert.equal(
        payload.songCount,
        undefined,
        "空结果不许把 0 写进 worksNum（角标会显示 0 首，看着像被清空）",
    );
    const patch = harness.syncStateCalls[0];
    assert.equal(patch.patch.errorKind, "emptyResult");
    assert.equal("syncedAt" in patch.patch, false, "失败 / 空结果不许写 syncedAt");
});

test("[bodian] 同步：接线缺失 / 脏地址都要落失败态而不是静默", async () => {
    // ① 没传 fetchSheetDetail
    const missingDep = createSyncHarness({ fetchSheetDetail: undefined });
    const noDep = await syncSubscribedSheet(makeBodianSubscribedSheet(), missingDep.deps);
    assert.equal(noDep.kind, "failed");
    assert.equal(noDep.errorKind, "unknown");
    assert.match(noDep.error ?? "", /未配置/);
    assert.equal(missingDep.upsertCalls.length, 0);

    // ② 地址里平台不在白名单（手改 / 脏数据）
    const dirty = createSyncHarness();
    const bad = await syncSubscribedSheet(
        makeBodianSubscribedSheet({ sourceUrl: "melodock://sheet/unknown/8002" }),
        dirty.deps,
    );
    assert.equal(bad.kind, "failed");
    assert.equal(bad.errorKind, "parseFailed");
    assert.equal(dirty.detailCalls.length, 0);
    assert.equal(dirty.upsertCalls.length, 0);
});

test("[其它平台] 同步：wy 常规链接仍走 parseSheet（直取分支不抢路）", async () => {
    const parsedUrls: string[] = [];
    const detailCalls: Array<{ platform: string; id: string }> = [];
    const deps: ISubscribedSyncDeps = {
        parseSheet: async (url: string) => {
            parsedUrls.push(url);
            return {
                kind: "sheet",
                sheet: {
                    platform: "wy",
                    id: "123",
                    title: "网易云歌单",
                    songs: [song("9", "wy")],
                },
            };
        },
        fetchSheetDetail: async (input) => {
            detailCalls.push(input);
            return null;
        },
        upsertSubscribedSheet: async () => ({
            sheetId: "sheet-wy",
            created: false,
            replace: OK_REPLACE,
        }),
        updateSyncState: async () => true,
        now: () => NOW,
    };

    const outcome = await syncSubscribedSheet(
        {
            id: "sheet-wy",
            type: "subscribed",
            sourceUrl: "https://music.163.com/playlist?id=123",
            sourcePlatform: "wy",
            sourceListId: "123",
            title: "网易云歌单",
        },
        deps,
    );

    assert.equal(outcome.kind, "ok");
    assert.deepEqual(parsedUrls, ["https://music.163.com/playlist?id=123"]);
    assert.equal(detailCalls.length, 0, "常规平台不许走直取分支");
});