/**
 * @file __tests__/kg-set-song-liked.test.ts
 * @description
 * kg 适配器的 `setSongLiked`（酷狗「我喜欢」写入，1.2.0 T03）。
 *
 * ## 历史与现状（务必先读）
 *
 * 1.1.x 时这里守的是「**恒 unsupported、零请求**」—— 因为当时云列表写端点没通过探针判定。
 * T03 之后 kg 已改成**真写入**：
 * - 加收藏走 `playlist_tracks_add`，`data = "${title}|${HASH}|${albumId|0}|${mixSongId|0}"`；
 * - 取消走 `playlist_tracks_del`，`fileids` 必须取「我喜欢」歌单内**那一行**的 `fileid`
 *   （不是歌曲自身的 hash / id —— 拿错会删掉那个位置上的另一首歌，Folia 事故复盘）。
 *
 * 所以旧断言「expected unsupported」是历史遗留，**不是**实现缺陷。但「保守上线」那批
 * **前置校验护栏**必须原样保留（甚至更严）：非法输入要在发请求之前挡掉、请求桥不可用不能崩。
 *
 * ## 本文件逐条守的事故
 *
 * - ① 非法 hash（非 32 位 hex）→ `failed` 且**零请求**；
 * - ② `platform !== 'kg'` → `unsupported` 且零请求；
 * - ③ 请求桥不可用 → `failed` 且零请求（连登录态都不读）；
 * - ④ 未登录 → `not_logged_in`（只发一次会话探测）；
 * - ⑤ 加收藏的 `data` 逐字等于 `${title}|${HASH}|${albumId|0}|${mixSongId|0}`
 *      （title 里的 `|` 与换行压成空格；缺字段 / 非数字退化成 0）；
 * - ⑥ 取消用的是「我喜欢」歌单内**那一行**的 `fileid`，两首歌都占位时只删目标那首；
 *   歌单里本来没有这首歌时按幂等成功返回、不发删除。
 *
 * 运行：`npx tsx --test src/shared/platform-adapter/main/__tests__/kg-set-song-liked.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import { createKgAdapter } from "../adapters/kg";
import type { IRemoteBridgeLike, IRemoteBridgeResultLike } from "../remote-bridge";

/** 未登录响应（`auth-required` 会被适配器归一成 `needLogin`） */
const NEED_LOGIN: IRemoteBridgeResultLike<unknown> = {
    ok: false,
    error: { code: "auth-required", message: "Sign in first" },
};

/** 记录型假桥 */
interface IRecordingBridge extends IRemoteBridgeLike {
    /** 按顺序记录的操作 + 参数 */
    readonly calls: Array<{ operation: string; params: Record<string, unknown> }>;
    /** 只取操作名序列 */
    readonly operations: string[];
}

/**
 * 造一个「只要被调用就失败」的桥：专门断言**零请求**。
 *
 * @returns 记录型假桥（`request` 一被调用就抛错，配合 `calls.length === 0` 双保险）
 */
function createTrapBridge(): IRecordingBridge {
    const calls: Array<{ operation: string; params: Record<string, unknown> }> = [];
    return {
        calls,
        get operations() {
            return calls.map((call) => call.operation);
        },
        async request<T = unknown>(): Promise<IRemoteBridgeResultLike<T>> {
            // 先记账再抛：万一有人绕过前置校验，`calls.length` 会先露馅
            calls.push({ operation: "unexpected", params: {} });
            throw new Error("kg 收藏写入在校验失败时不该发出任何请求");
        },
    };
}

/**
 * 造一个按 operation 给固定响应的假桥，未登记的操作一律 `unsupported`。
 *
 * @param handlers 操作 → 响应工厂
 * @returns 记录型假桥
 */
function createFakeBridge(
    handlers: Record<string, (params: Record<string, unknown>) => IRemoteBridgeResultLike<unknown>>,
): IRecordingBridge {
    const calls: Array<{ operation: string; params: Record<string, unknown> }> = [];
    return {
        calls,
        get operations() {
            return calls.map((call) => call.operation);
        },
        async request<T = unknown>(
            operation: string,
            params: Record<string, unknown> = {},
        ): Promise<IRemoteBridgeResultLike<T>> {
            calls.push({ operation, params });
            const handler = handlers[operation];
            if (!handler) {
                return { ok: false, error: { code: "unsupported", message: "unsupported" } };
            }
            return handler(params) as IRemoteBridgeResultLike<T>;
        },
    };
}

/**
 * 造一个「我喜欢」歌单 + 若干曲目的假桥。
 *
 * @param rows 「我喜欢」歌单里的行（`hash` + `fileid` + 展示名）
 * @returns 记录型假桥
 */
function createKgLikedBridge(
    rows: Array<{ hash: string; fileid: number; filename: string }>,
): IRecordingBridge {
    return createFakeBridge({
        user_playlist: () => ({
            ok: true,
            data: {
                info: [
                    { listid: 900, name: "别的歌单", global_collection_id: "collection_1_1_0_0" },
                    {
                        listid: 12345,
                        name: "我喜欢",
                        global_collection_id: "collection_3_42_2_0",
                    },
                ],
            },
        }),
        playlist_track_all: () => ({
            ok: true,
            data: { info: rows, total: rows.length },
        }),
        playlist_tracks_del: () => ({ ok: true, data: { status: 1 } }),
        playlist_tracks_add: () => ({ ok: true, data: { status: 1 } }),
    });
}

/* ------------------------------------------------------------------ */
/* ① 非法 hash → failed 且零请求                                       */
/* ------------------------------------------------------------------ */

test("[kg:like] 非法 hash（非 32 位 hex）→ failed 且零请求", async () => {
    const bridge = createTrapBridge();
    const adapter = createKgAdapter({ remoteBridge: () => bridge });

    const badIds = [
        "", // 空
        "   ", // 全空格
        "not-a-hash", // 非 hex
        "a1b2c3d4e5f6", // 长度不足
        "A".repeat(31), // 少一位
        "A".repeat(33), // 多一位
        "Z".repeat(32), // 32 位但含非 hex 字符
        "A".repeat(31) + "-", // 32 位但末位不是 hex
    ];
    for (const id of badIds) {
        const result = await adapter.setSongLiked?.({ platform: "kg", id }, true);
        assert.deepEqual(
            result,
            { ok: false, reason: "failed", detail: "invalid_hash" },
            `id=${JSON.stringify(id)} 应判非法 hash`,
        );
    }
    assert.equal(bridge.calls.length, 0, "非法 hash 必须在发请求之前被挡掉（零请求）");
});

/* ------------------------------------------------------------------ */
/* ② 平台不匹配 → unsupported 且零请求                                 */
/* ------------------------------------------------------------------ */

test("[kg:like] platform !== 'kg' → unsupported 且零请求", async () => {
    const bridge = createTrapBridge();
    const adapter = createKgAdapter({ remoteBridge: () => bridge });
    const validHash = "A".repeat(32);

    for (const platform of ["wy", "tx", "qishui", "bodian", "kw", ""]) {
        const result = await adapter.setSongLiked?.({ platform, id: validHash }, true);
        assert.deepEqual(
            result,
            { ok: false, reason: "unsupported", detail: "platform_mismatch" },
            `platform=${JSON.stringify(platform)} 应判 unsupported`,
        );
    }
    assert.equal(bridge.calls.length, 0, "跨平台调用不该发出任何请求");
});

/* ------------------------------------------------------------------ */
/* ③ 请求桥不可用 → failed 且零请求（连登录态都不读）                    */
/* ------------------------------------------------------------------ */

test("[kg:like] 请求桥不可用 → failed 且零请求", async () => {
    // remoteBridge 解析器返回 null = 请求桥未就绪（单测 / 应用未 ready）
    const adapter = createKgAdapter({ remoteBridge: () => null });
    const result = await adapter.setSongLiked?.({ platform: "kg", id: "A".repeat(32) }, true);
    assert.deepEqual(result, { ok: false, reason: "failed", detail: "bridge_unavailable" });
});

/* ------------------------------------------------------------------ */
/* ④ 未登录 → not_logged_in                                            */
/* ------------------------------------------------------------------ */

test("[kg:like] 未登录 → not_logged_in（只发一次会话探测）", async () => {
    const bridge = createFakeBridge({ user_playlist: () => NEED_LOGIN });
    const adapter = createKgAdapter({ remoteBridge: () => bridge });

    const result = await adapter.setSongLiked?.({ platform: "kg", id: "A".repeat(32) }, true);
    assert.deepEqual(result, { ok: false, reason: "not_logged_in", detail: "session_missing" });
    assert.deepEqual(bridge.operations, ["user_playlist"], "未登录只允许发一次会话探测，不去读曲目");
});

/* ------------------------------------------------------------------ */
/* ⑤ 加收藏的 data 四段逐字正确                                        */
/* ------------------------------------------------------------------ */

test("[kg:like] 加收藏：data = title|HASH|albumId|mixSongId（| 与换行压成空格）", async () => {
    const hash = "D".repeat(32);
    const bridge = createKgLikedBridge([]);
    const adapter = createKgAdapter({ remoteBridge: () => bridge });

    const result = await adapter.setSongLiked?.(
        {
            platform: "kg",
            id: hash,
            // title 里带 `|`、`\n`、`\r\n` —— 必须全部压成空格，否则会破坏四段 `split('|')`
            meta: { title: "晴|天\nLive\r\n版", albumId: "123", mixSongId: "456" },
        },
        true,
    );
    assert.equal(result?.ok, true);

    const addCall = bridge.calls.find((call) => call.operation === "playlist_tracks_add");
    assert.ok(addCall, "必须调用 playlist_tracks_add");
    assert.equal(addCall?.params.data, `晴 天 Live  版|${hash}|123|456`);
    assert.equal(addCall?.params.listid, "12345", "listid 必须是「我喜欢」歌单");
    // 断言「只有一处 `playlist_tracks_add`，且没有误触删除」
    assert.equal(
        bridge.calls.filter((call) => call.operation === "playlist_tracks_add").length,
        1,
    );
    assert.equal(
        bridge.operations.includes("playlist_tracks_del"),
        false,
        "加收藏不该调用删除接口",
    );
});

test("[kg:like] 加收藏：缺 meta / 非数字 albumId 与 mixSongId → 0 兜底，格式仍四段", async () => {
    const hash = "E".repeat(32);

    // (a) 完全不给 meta → `|HASH|0|0`
    const bridgeA = createKgLikedBridge([]);
    await createKgAdapter({ remoteBridge: () => bridgeA }).setSongLiked?.(
        { platform: "kg", id: hash },
        true,
    );
    const addA = bridgeA.calls.find((call) => call.operation === "playlist_tracks_add");
    assert.equal(addA?.params.data, `|${hash}|0|0`);

    // (b) 非数字 / 空串 → 都退化成 0
    const bridgeB = createKgLikedBridge([]);
    await createKgAdapter({ remoteBridge: () => bridgeB }).setSongLiked?.(
        { platform: "kg", id: hash, meta: { title: "歌名", albumId: "abc", mixSongId: "" } },
        true,
    );
    const addB = bridgeB.calls.find((call) => call.operation === "playlist_tracks_add");
    assert.equal(addB?.params.data, `歌名|${hash}|0|0`);
});

/* ------------------------------------------------------------------ */
/* ⑥ 取消：用「我喜欢」歌单内那一行的 fileid                            */
/* ------------------------------------------------------------------ */

test("[kg:like] 取消收藏用「我喜欢」歌单内的 fileid，不是歌曲自身 id", async () => {
    const hash = "A".repeat(32);
    const bridge = createKgLikedBridge([{ hash, fileid: 777, filename: "歌手A - 歌A" }]);
    const adapter = createKgAdapter({ remoteBridge: () => bridge });

    const result = await adapter.setSongLiked?.({ platform: "kg", id: hash }, false);
    assert.equal(result?.ok, true);

    const delCall = bridge.calls.find((call) => call.operation === "playlist_tracks_del");
    assert.ok(delCall, "必须调用 playlist_tracks_del");
    assert.equal(delCall?.params.fileids, "777", "fileids 必须是歌单行 id，不是 hash");
    assert.equal(
        String(delCall?.params.fileids).toUpperCase().includes(hash),
        false,
        "绝不能把歌曲 hash 当 fileid 传出去",
    );
    assert.equal(delCall?.params.listid, "12345", "listid 必须是「我喜欢」歌单");
});

test("[kg:like] 两首歌同时存在时只删目标那首（不碰同位置另一首）", async () => {
    const bridge = createKgLikedBridge([
        { hash: "B".repeat(32), fileid: 1001, filename: "歌手B - 歌B" },
        { hash: "C".repeat(32), fileid: 1002, filename: "歌手C - 歌C" },
    ]);
    const adapter = createKgAdapter({ remoteBridge: () => bridge });

    const result = await adapter.setSongLiked?.({ platform: "kg", id: "C".repeat(32) }, false);
    assert.equal(result?.ok, true);

    const delCall = bridge.calls.find((call) => call.operation === "playlist_tracks_del");
    assert.equal(delCall?.params.fileids, "1002", "只允许删目标那一行的 fileid（1002），不能删 1001");
});

test("[kg:like] 取消一首歌单里没有的歌 → 幂等成功，且不发删除", async () => {
    const bridge = createKgLikedBridge([
        { hash: "B".repeat(32), fileid: 1001, filename: "歌手B - 歌B" },
    ]);
    const adapter = createKgAdapter({ remoteBridge: () => bridge });

    const result = await adapter.setSongLiked?.({ platform: "kg", id: "C".repeat(32) }, false);
    assert.equal(result?.ok, true, "目标状态已达成（本来就没收藏），按成功返回");
    assert.equal(
        bridge.operations.includes("playlist_tracks_del"),
        false,
        "歌单里没有这首歌就不要去调删除接口",
    );
});

/* ------------------------------------------------------------------ */
/* 额外：读能力仍在（防止「修 bug」时把适配器整体删掉）                 */
/* ------------------------------------------------------------------ */

test("[kg:like] 写能力与读能力无关：getAccountFeed / getAccountAlbums / setSongLiked 都在", () => {
    const adapter = createKgAdapter();
    assert.equal(typeof adapter.getAccountFeed, "function");
    assert.equal(typeof adapter.getAccountAlbums, "function");
    assert.equal(typeof adapter.setSongLiked, "function");
});
