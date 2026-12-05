/**
 * @file 波点「潮趣日推」接入每日推荐（`getAccountDailyRecommend` + `pickChaoquDailyIndex`）
 * @description
 * 运行：`npx tsx --test src/shared/platform-adapter/main/adapters/__tests__/bodian-daily.test.ts`
 *
 * ## 口径（U6 调研文档）
 * 1. 「潮趣日推」= `home_module { moduleId:1 }` 的 `songList` 里标题含「潮趣日推」的那张卡；
 *    **不写死 index 0**；
 * 2. 优先 `card.title` 命中（零额外详情请求）；否则逐张 `ai_playlist_detail` 比对 `detail.title`；
 * 3. 命中后取该详情 `musicList` → `mapBodianSong` → `slice(0, limit)`；
 * 4. 失败 / 找不到 → `[]`（不编数据、永不抛异常）；
 * 5. 只读 `home_module` / `ai_playlist_detail`（已在白名单，不新增操作）。
 *
 * 每条用例都断言 `bridge.calls` 的操作序列，避免遗漏「多打了请求」。
 */

import test from "node:test";
import assert from "node:assert/strict";

import type { IRemoteBridgeLike, IRemoteBridgeResultLike } from "../../remote-bridge";
import { createBodianAdapter, pickChaoquDailyIndex } from "../bodian";

/** 记录型假桥 */
interface IRecordingBridge extends IRemoteBridgeLike {
    readonly calls: Array<{ operation: string; params: Record<string, unknown> }>;
    readonly operations: string[];
}

/**
 * 造一个假桥：按 operation 给固定响应，未登记的操作一律 `unsupported`。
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

/** 构造一个返回固定桥的解析器 */
function resolverOf(bridge: IRemoteBridgeLike | null) {
    return () => bridge;
}

/** 造一首波点歌（`mapBodianSong` 只认数字 id + songName） */
function bodianSong(id: string, name = `歌曲 ${id}`) {
    return { id, songName: name, duration: 200 };
}

/* ------------------------------------------------------------------ */
/* 纯函数：pickChaoquDailyIndex                                         */
/* ------------------------------------------------------------------ */

test("[daily][bodian] pickChaoquDailyIndex：card.title 命中（不写死 index 0，忽略空白）", () => {
    const cards = [
        { id: 0, title: "新歌大赏" },
        { id: 3, title: " 潮趣 日推 " },
    ];
    assert.equal(pickChaoquDailyIndex(cards, new Map()), 3);
});

test("[daily][bodian] pickChaoquDailyIndex：card.title 不含 → 回退 detail.title", () => {
    const cards = [{ id: 5 }, { id: 6 }];
    const detailsMap = new Map<number, Record<string, unknown> | null>([
        [5, { title: "新歌大赏" }],
        [6, { title: "潮趣日推·你的专属" }],
    ]);
    assert.equal(pickChaoquDailyIndex(cards, detailsMap), 6);
});

test("[daily][bodian] pickChaoquDailyIndex：都找不到 → null", () => {
    const cards = [{ id: 1, title: "新歌大赏" }, { id: 2 }];
    const detailsMap = new Map<number, Record<string, unknown> | null>([
        [2, { title: "华文流行极致" }],
    ]);
    assert.equal(pickChaoquDailyIndex(cards, detailsMap), null);
});

/* ------------------------------------------------------------------ */
/* 适配器：getAccountDailyRecommend                                     */
/* ------------------------------------------------------------------ */

test("[daily][bodian] 潮趣日推按 card.title 命中：只打 home_module + 命中那卡的详情", async () => {
    const bridge = createFakeBridge({
        home_module: () => ({
            ok: true,
            data: {
                songList: [
                    { id: 0, title: "新歌大赏" },
                    { id: 2, title: "潮趣日推" },
                ],
            },
        }),
        ai_playlist_detail: (params) => ({
            ok: true,
            data: { title: "潮趣日推", musicList: [bodianSong("5001"), bodianSong("5002")] },
        }),
    });
    const adapter = createBodianAdapter({ remoteBridge: resolverOf(bridge) });

    const songs = await adapter.getAccountDailyRecommend!(30);

    assert.equal(songs.length, 2);
    assert.deepEqual(songs.map((song) => song.id), ["5001", "5002"]);
    assert.deepEqual(bridge.operations, ["home_module", "ai_playlist_detail"]);
    // 命中卡是 index 2（不是 0）
    assert.equal(bridge.calls[1]?.params.index, 2);
});

test("[daily][bodian] card.title 不命中 → 逐张详情回退按 detail.title，命中后取音乐并截断", async () => {
    const bridge = createFakeBridge({
        home_module: () => ({
            ok: true,
            data: { songList: [{ id: 0 }, { id: 1 }] },
        }),
        ai_playlist_detail: (params) => {
            const index = Number(params.index);
            if (index === 1) {
                const musicList = Array.from({ length: 10 }, (_, i) => bodianSong(`60${i}`));
                return { ok: true, data: { title: "潮趣日推", musicList } };
            }
            return { ok: true, data: { title: "新歌大赏", musicList: [bodianSong("1")] } };
        },
    });
    const adapter = createBodianAdapter({ remoteBridge: resolverOf(bridge) });

    const songs = await adapter.getAccountDailyRecommend!(3);

    assert.equal(songs.length, 3); // limit 截断
    assert.deepEqual(bridge.operations, ["home_module", "ai_playlist_detail", "ai_playlist_detail"]);
    // 详情按 home_module 给的 index 拉取
    assert.deepEqual(
        bridge.calls.filter((call) => call.operation === "ai_playlist_detail").map((call) => call.params.index),
        [0, 1],
    );
});

test("[daily][bodian] 找不到潮趣日推 → 返回 []（不编数据）", async () => {
    const bridge = createFakeBridge({
        home_module: () => ({ ok: true, data: { songList: [{ id: 0 }, { id: 1 }] } }),
        ai_playlist_detail: () => ({ ok: true, data: { title: "华文流行极致", musicList: [] } }),
    });
    const adapter = createBodianAdapter({ remoteBridge: resolverOf(bridge) });

    const songs = await adapter.getAccountDailyRecommend!(30);

    assert.deepEqual(songs, []);
});

test("[daily][bodian] home_module 失败 → 返回 []，不继续打详情", async () => {
    const bridge = createFakeBridge({
        home_module: () => ({ ok: false, error: { code: "network", message: "boom" } }),
    });
    const adapter = createBodianAdapter({ remoteBridge: resolverOf(bridge) });

    const songs = await adapter.getAccountDailyRecommend!(30);

    assert.deepEqual(songs, []);
    assert.deepEqual(bridge.operations, ["home_module"]);
});

test("[daily][bodian] 请求桥不可用 → 返回 []，一个请求都不发", async () => {
    const adapter = createBodianAdapter({ remoteBridge: () => null });

    const songs = await adapter.getAccountDailyRecommend!(30);

    assert.deepEqual(songs, []);
});
