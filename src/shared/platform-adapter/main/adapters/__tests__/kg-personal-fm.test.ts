/**
 * @file adapters/__tests__/kg-personal-fm.test.ts
 * @description
 * 运行：`npx tsx --test src/shared/platform-adapter/main/adapters/__tests__/kg-personal-fm.test.ts`
 *
 * 只测**私人 FM 的响应解析**（请求桥全量 mock，不出网）。
 *
 * 为什么单独一个文件：`shuffle-fm-channel.test.ts` 把适配器整个 mock 掉了，
 * 抓不到「上游有歌 → 适配器 0 首」这类**解析层**缺陷。本文件喂**真机抓到的响应形状**
 * （`{ status:1, data: { song_list:[...] } }`）给真实 `createKgAdapter().getPersonalFm()`。
 *
 * 覆盖：
 * - 顶层 `song_list`（历史形态，不能回归）；
 * - 嵌套 `data.song_list`（真机形态，2026-12 修复）；
 * - 嵌套 `data.result.info`（少数端点统一包装）；
 * - 封面 `trans_param.union_cover`；
 * - 空 / 异常响应不抛异常、回空数组。
 */
import test from "node:test";
import assert from "node:assert/strict";

import { createKgAdapter, normalizeKgFmMode, normalizeKgFmPoolId } from "../kg";
import type { IRemoteBridgeLike, IRemoteBridgeResultLike } from "../../remote-bridge";

/** 造一个固定响应的假桥（记录调用的操作名，便于断言） */
function createFakeBridge(result: IRemoteBridgeResultLike<unknown>): IRemoteBridgeLike & {
    readonly operations: string[];
} {
    const operations: string[] = [];
    return {
        operations,
        async request<T = unknown>(operation: string): Promise<IRemoteBridgeResultLike<T>> {
            operations.push(operation);
            return result as IRemoteBridgeResultLike<T>;
        },
    };
}

/** 真机私人 FM 单条：`trans_param.union_cover` 是封面模板（`{size}` 占位） */
function fmSong(index: number, over: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        hash: `FMHASH${String(index).padStart(4, "0")}`,
        filename: `歌手${index} - 歌名${index}`,
        songname: `歌名${index}`,
        singername: `歌手${index}`,
        album_name: `专辑${index}`,
        time_length: 200 + index,
        trans_param: {
            union_cover: `http://imge.kugou.com/stdmusic/{size}/20260101/fm${index}.jpg`,
        },
        ...over,
    };
}

/** 真机响应外层：`result.data` 就是整份响应体 */
const liveEnvelope = (rows: unknown[]) => ({
    ok: true,
    data: { status: 1, errcode: 0, data: { song_list: rows, song_list_size: rows.length } },
});

test("1. 真机形态 {data:{song_list}} → 返回对应歌曲（数量/字段对）", async () => {
    const rows = [fmSong(1), fmSong(2), fmSong(3), fmSong(4), fmSong(5)];
    const bridge = createFakeBridge(liveEnvelope(rows));
    const adapter = createKgAdapter({ remoteBridge: () => bridge, logger: { info() {}, warn() {} } });

    const songs = await adapter.getPersonalFm({ limit: 10 });

    assert.deepEqual(bridge.operations, ["personal_fm"]);
    assert.equal(songs.length, 5);
    assert.deepEqual(
        songs.map((song) => song.id),
        ["FMHASH0001", "FMHASH0002", "FMHASH0003", "FMHASH0004", "FMHASH0005"],
    );
    assert.equal(songs[0].platform, "kg");
    assert.equal(songs[0].title, "歌名1");
    assert.equal(songs[0].artist, "歌手1");
    assert.equal(songs[0].album, "专辑1");
    assert.equal(songs[0].duration, 201);
});

test("2. 封面取 trans_param.union_cover（https + {size}=240）", async () => {
    const bridge = createFakeBridge(liveEnvelope([fmSong(1)]));
    const adapter = createKgAdapter({ remoteBridge: () => bridge, logger: { info() {}, warn() {} } });

    const songs = await adapter.getPersonalFm({ limit: 10 });

    assert.equal(songs.length, 1);
    assert.equal(songs[0].artwork, "https://imge.kugou.com/stdmusic/240/20260101/fm1.jpg");
});

test("3. 顶层 song_list 与 data.result.info 两种历史形态都能解析", async () => {
    const topLevel = createFakeBridge({ ok: true, data: { status: 1, song_list: [fmSong(1), fmSong(2)] } });
    const topAdapter = createKgAdapter({ remoteBridge: () => topLevel, logger: { info() {}, warn() {} } });
    assert.deepEqual(
        (await topAdapter.getPersonalFm({ limit: 10 })).map((song) => song.id),
        ["FMHASH0001", "FMHASH0002"],
    );

    const wrapped = createFakeBridge({
        ok: true,
        data: { status: 1, data: { result: { info: [fmSong(3)] } } },
    });
    const wrappedAdapter = createKgAdapter({ remoteBridge: () => wrapped, logger: { info() {}, warn() {} } });
    assert.deepEqual(
        (await wrappedAdapter.getPersonalFm({ limit: 10 })).map((song) => song.id),
        ["FMHASH0003"],
    );
});

test("4. 空 / 异常响应不抛异常，回空数组", async () => {
    const cases: IRemoteBridgeResultLike<unknown>[] = [
        { ok: false, error: { code: "unavailable", message: "boom" } },
        { ok: true, data: null },
        { ok: true, data: { status: 1, data: {} } },
        { ok: true, data: { status: 0, data: { song_list: "not-an-array" } } },
        { ok: true, data: { status: 1, data: { song_list: [null, 42, "x"] } } },
    ];
    for (const result of cases) {
        const bridge = createFakeBridge(result);
        const adapter = createKgAdapter({ remoteBridge: () => bridge, logger: { info() {}, warn() {} } });
        assert.deepEqual(await adapter.getPersonalFm({ limit: 10 }), []);
    }
});

test("5. 桥不可用 → 空数组，零请求", async () => {
    const adapter = createKgAdapter({ remoteBridge: () => null, logger: { info() {}, warn() {} } });
    assert.deepEqual(await adapter.getPersonalFm({ limit: 10 }), []);
});

test("6. 模式 / 池 id 真透传：mode 与 song_pool_id 出现在请求参数里", async () => {
    const params: Array<Record<string, unknown>> = [];
    const bridge: IRemoteBridgeLike = {
        async request<T = unknown>(operation: string, payload?: Record<string, unknown>) {
            params.push({ operation, ...(payload ?? {}) });
            return liveEnvelope([fmSong(1)]) as IRemoteBridgeResultLike<T>;
        },
    };
    const adapter = createKgAdapter({ remoteBridge: () => bridge, logger: { info() {}, warn() {} } });

    await adapter.getPersonalFm({ mode: "small", scene: "1", limit: 5 });

    assert.equal(params.length, 1);
    assert.equal(params[0].operation, "personal_fm");
    assert.equal(params[0].mode, "small", "mode 必须透传（不再写死 normal）");
    assert.equal(params[0].song_pool_id, 1, "scene 作为 song_pool_id 透传（0/1/2）");
    assert.equal(params[0].action, "play");
    assert.equal(params[0].remain_songcnt, 0);
});

test("7. 非法 / 缺省的模式与池 id 不发送（让包用默认值，不塞脏参数）", async () => {
    const params: Array<Record<string, unknown>> = [];
    const bridge: IRemoteBridgeLike = {
        async request<T = unknown>(operation: string, payload?: Record<string, unknown>) {
            params.push({ operation, ...(payload ?? {}) });
            return liveEnvelope([fmSong(1)]) as IRemoteBridgeResultLike<T>;
        },
    };
    const adapter = createKgAdapter({ remoteBridge: () => bridge, logger: { info() {}, warn() {} } });

    await adapter.getPersonalFm({ mode: "nope", scene: "9", limit: 5 });

    assert.equal("mode" in params[0], false, "非法 mode 必须省略");
    assert.equal("song_pool_id" in params[0], false, "非法池 id 必须省略");
});

test("8. normalizeKgFmMode / normalizeKgFmPoolId：只认包内声明的值", () => {
    assert.equal(normalizeKgFmMode("normal"), "normal");
    assert.equal(normalizeKgFmMode(" small "), "small");
    assert.equal(normalizeKgFmMode("peak"), "peak");
    assert.equal(normalizeKgFmMode("30s"), undefined);
    assert.equal(normalizeKgFmMode(1), undefined);

    assert.equal(normalizeKgFmPoolId("0"), 0);
    assert.equal(normalizeKgFmPoolId("2"), 2);
    assert.equal(normalizeKgFmPoolId("3"), undefined);
    assert.equal(normalizeKgFmPoolId("-1"), undefined);
    assert.equal(normalizeKgFmPoolId(1), undefined);
});

/**
 * 场景能力已整组移除（2026-12-01 真机：酷狗场景内容与分类不符）。
 *
 * 以下三条是「不得回归」判据：一旦有人把 `scene_music` 场景分支加回来，会立刻变红。
 * 旧的 `mode:"SCENE"` 选择现在等同「非法模式」→ 走普通私人 FM，绝不发 `scene_music`。
 */
test("9. 场景模式已移除：mode=SCENE 不再走 scene_music（不得回归）", async () => {
    const operations: string[] = [];
    const bridge: IRemoteBridgeLike = {
        async request<T = unknown>(operation: string) {
            operations.push(operation);
            return liveEnvelope([fmSong(1)]) as IRemoteBridgeResultLike<T>;
        },
    };
    const adapter = createKgAdapter({ remoteBridge: () => bridge, logger: { info() {}, warn() {} } });

    await adapter.getPersonalFm({ mode: "SCENE", scene: "4242", limit: 10 });

    assert.deepEqual(operations, ["personal_fm"], "不得再走 scene_music");
    assert.equal(operations.includes("scene_music"), false);
});

test("10. 场景 id 不再被当作 scene_music 参数（不回归场景能力）", async () => {
    const params: Array<Record<string, unknown>> = [];
    const bridge: IRemoteBridgeLike = {
        async request<T = unknown>(operation: string, payload?: Record<string, unknown>) {
            params.push({ operation, ...(payload ?? {}) });
            return liveEnvelope([fmSong(1)]) as IRemoteBridgeResultLike<T>;
        },
    };
    const adapter = createKgAdapter({ remoteBridge: () => bridge, logger: { info() {}, warn() {} } });

    await adapter.getPersonalFm({ mode: "SCENE", scene: "1", limit: 5 });

    assert.equal(params.length, 1);
    assert.equal(params[0].operation, "personal_fm");
    // scene 退化为 FM 池 id（`normalizeKgFmPoolId("1")` → 1），不再是场景 id
    assert.equal(params[0].song_pool_id, 1);
    assert.equal("scene_id" in params[0], false);
    assert.equal("pagesize" in params[0], false, "不得再带场景分页参数");
});

test("11. 私人 FM 三模式仍可用（normal / small / peak 各走 personal_fm）", async () => {
    for (const mode of ["normal", "small", "peak"]) {
        const params: Array<Record<string, unknown>> = [];
        const bridge: IRemoteBridgeLike = {
            async request<T = unknown>(operation: string, payload?: Record<string, unknown>) {
                params.push({ operation, ...(payload ?? {}) });
                return liveEnvelope([fmSong(1)]) as IRemoteBridgeResultLike<T>;
            },
        };
        const adapter = createKgAdapter({ remoteBridge: () => bridge, logger: { info() {}, warn() {} } });
        const songs = await adapter.getPersonalFm({ mode, limit: 5 });
        assert.equal(songs.length, 1, `${mode} 模式应能取到歌`);
        assert.equal(params[0].operation, "personal_fm");
        assert.equal(params[0].mode, mode, `${mode} 模式必须透传`);
    }
});