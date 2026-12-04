/**
 * @file 两道闸门：白名单外恒 unsupported，未登录恒 auth-required —— **且零请求**
 * @description
 * 运行：`npx tsx --test src/main/remote-api/__tests__/request-guard.test.ts`
 *
 * ## 为什么「零请求」才是这条用例的核心
 *
 * 「返回了 unsupported」本身没有价值：包也可能会先发一次探测请求再拒。
 * 真正要证明的是**进程根本没有发出任何字节**。所以每条用例都断言
 * `fetch.calls === 0` / `factory.calls === 0` / 模块一次都没被调用。
 *
 * 另外每条闸门都配了一条**正对照**：同样的假件在放行 + 已登录时会真的产生请求。
 * 没有正对照，「零请求」可能只是因为假件根本没接上（测试自己骗自己）。
 */

import test from "node:test";
import assert from "node:assert/strict";

import type { BodianSession } from "bodian-music-api";
import type { QishuiSession } from "qishui-music-api";

import { BridgeSessionCache } from "../session-cache";
import { createBodianBridge } from "../bodian-bridge";
import { createKugouBridge } from "../kugou-bridge";
import { createQishuiBridge } from "../qishui-bridge";
import type { BridgeRequestFactory } from "../http-fetch";
import {
    createCountingFetch,
    createCountingRequestFactory,
    createFakeKugouModule,
    createMemoryDeviceStore,
    createRecordingLogger,
    createStaticSessionPort,
} from "./helpers";

/** 汽水的设备 id（用包自己生成的，保证过包内校验） */
function qishuiDeviceId(): string {
    const module = require("qishui-music-api") as { createQishuiDeviceId: () => string };
    return module.createQishuiDeviceId();
}

test("[guard][qishui] 白名单外的操作恒 unsupported，且一个请求都不发", async () => {
    const fetchImpl = createCountingFetch();
    const bridge = createQishuiBridge({
        sessions: new BridgeSessionCache({
            deviceId: qishuiDeviceId(),
            initial: null,
        }),
        fetch: fetchImpl,
        logger: createRecordingLogger(),
    });

    for (const operation of ["audio", "lyrics", "search_playlists", "playlist_add_tracks", "nope"]) {
        const result = await bridge.request(operation, { id: "1" });
        assert.equal(result.ok, false);
        if (!result.ok) {
            assert.equal(result.error.code, "unsupported");
            assert.equal(result.error.message, "This operation is not available for the platform");
        }
    }
    assert.equal(fetchImpl.calls, 0, "白名单外的操作不允许产生任何网络请求");
});

test("[guard][qishui] 未登录时 liked_songs 恒 auth-required，且一个请求都不发", async () => {
    const fetchImpl = createCountingFetch();
    const bridge = createQishuiBridge({
        sessions: new BridgeSessionCache({ deviceId: qishuiDeviceId(), initial: null }),
        fetch: fetchImpl,
        logger: createRecordingLogger(),
    });

    for (const operation of ["liked_songs", "user_playlists", "like_song"]) {
        const result = await bridge.request(operation, { id: "1", liked: true });
        assert.equal(result.ok, false);
        if (!result.ok) {
            assert.equal(result.error.code, "auth-required");
            assert.equal(result.error.message, "Sign in to the platform first");
        }
    }
    assert.equal(fetchImpl.calls, 0, "未登录的账号操作不允许产生任何网络请求");
});

test("[guard][qishui] 镜像为空但有 refreshSessions：先按需重建再复核（修「退出重登才读到」），且能真的发请求", async () => {
    const fetchImpl = createCountingFetch();
    const deviceId = qishuiDeviceId();
    const session: QishuiSession = {
        version: 1,
        deviceId,
        userId: "1",
        user: { id: "1", nickname: "n", isVip: false },
        ticket: "t",
        guardKey: "k",
        guardCert: "c",
        guardTsSign: "s",
        accessCode: "a",
        openId: "o",
        expiresAt: Date.now() + 3_600_000,
    };
    const sessions = new BridgeSessionCache<QishuiSession>({ deviceId, initial: null });
    let refreshed = 0;
    const bridge = createQishuiBridge({
        sessions,
        fetch: fetchImpl,
        logger: createRecordingLogger(),
        refreshSessions: async () => {
            refreshed += 1;
            // 模拟「登录广播晚一拍」：重建时才拿到会话
            sessions.replace(session);
        },
    });

    const result = await bridge.request("liked_songs", { id: "1" });
    assert.equal(refreshed, 1, "镜像为空时必须尝试重建一次会话镜像");
    assert.ok(sessions.get(), "重建后镜像里必须有会话（证明重建生效）");
    // 关键：不能被早退的 auth-required 拦在门口（真假 fetch 内容不一定合法，不强求 result.ok）
    if (!result.ok) {
        const failure = result as Extract<typeof result, { ok: false }>;
        assert.notEqual(failure.error.code, "auth-required");
    }
});

test("[guard][qishui] refreshSessions 重建后仍为空 → 仍然 auth-required 且零请求（不编数据）", async () => {
    const fetchImpl = createCountingFetch();
    let refreshed = 0;
    const bridge = createQishuiBridge({
        sessions: new BridgeSessionCache({ deviceId: qishuiDeviceId(), initial: null }),
        fetch: fetchImpl,
        logger: createRecordingLogger(),
        refreshSessions: async () => {
            refreshed += 1;
            // 重建后依旧未登录
        },
    });

    const result = await bridge.request("liked_songs", { id: "1" });
    assert.equal(refreshed, 1);
    assert.equal(result.ok, false);
    if (!result.ok) {
        const failure = result as Extract<typeof result, { ok: false }>;
        assert.equal(failure.error.code, "auth-required");
    }
    assert.equal(fetchImpl.calls, 0, "重建也拿不到会话时，一个字节都不能发");
});

test("[guard][qishui] 正对照：放行且带会话时真的会发请求", async () => {
    const fetchImpl = createCountingFetch();
    const deviceId = qishuiDeviceId();
    const session: QishuiSession = {
        version: 1,
        deviceId,
        userId: "1",
        user: { id: "1", nickname: "n", isVip: false },
        ticket: "t",
        guardKey: "k",
        guardCert: "c",
        guardTsSign: "s",
        accessCode: "a",
        openId: "o",
        expiresAt: Date.now() + 3_600_000,
    };
    const sessions = new BridgeSessionCache<QishuiSession>({ deviceId, initial: session });
    const bridge = createQishuiBridge({
        sessions,
        fetch: fetchImpl,
        logger: createRecordingLogger(),
    });

    const result = await bridge.request("search", { query: "x" });
    assert.equal(result.ok, false);
    assert.ok(fetchImpl.calls > 0, "正对照失败：假 fetch 根本没接上，前两条的「零请求」不可信");
});

test("[guard][bodian] 白名单外 / 未登录都是零请求", async () => {
    const factory = createCountingRequestFactory();
    const bridge = createBodianBridge({
        sessions: new BridgeSessionCache({
            deviceId: "0123456789abcdef0123456789abcdef",
            initial: null,
        }),
        requestFactory: factory as unknown as BridgeRequestFactory,
        logger: createRecordingLogger(),
    });

    for (const operation of ["audio", "lyrics", "search_playlists", "nope"]) {
        const result = await bridge.request(operation, { id: "1" });
        assert.equal(result.ok, false);
        if (!result.ok) {
            assert.equal(result.error.code, "unsupported", `${operation} 必须在白名单外`);
        }
    }
    for (const operation of ["liked_songs", "user_playlists", "like_song", "user_albums"]) {
        const result = await bridge.request(operation, { id: "1" });
        assert.equal(result.ok, false);
        if (!result.ok) {
            assert.equal(result.error.code, "auth-required");
        }
    }
    assert.equal(factory.calls, 0, "白名单外 / 未登录都不允许产生任何网络请求");
});

test("[guard][bodian] 正对照：放行 + 已登录会走 requestFactory", async () => {
    const factory = createCountingRequestFactory();
    const session: BodianSession = {
        uid: "1",
        token: "t",
        user: { id: "1", nickname: "n", avatarUrl: "" },
    };
    const bridge = createBodianBridge({
        sessions: new BridgeSessionCache<BodianSession>({
            deviceId: "0123456789abcdef0123456789abcdef",
            initial: session,
        }),
        requestFactory: factory as unknown as BridgeRequestFactory,
        logger: createRecordingLogger(),
    });

    const result = await bridge.request("search", { query: "x", limit: 1 });
    assert.equal(result.ok, false);
    assert.ok(factory.calls > 0, "正对照失败：requestFactory 没接上");
});

test("[guard][kugou] 白名单外不加载模块（连 require 都不发生），未登录账号操作零调用", async () => {
    const fake = createFakeKugouModule();
    let loaded = 0;
    const bridge = createKugouBridge({
        deviceStore: createMemoryDeviceStore(),
        session: createStaticSessionPort(null),
        logger: createRecordingLogger(),
        loadModule: () => {
            loaded += 1;
            return fake.module;
        },
    });

    const blocked = await bridge.request("audio", { hash: "x" });
    assert.equal(blocked.ok, false);
    if (!blocked.ok) {
        assert.equal(blocked.error.code, "unsupported");
    }
    assert.equal(loaded, 0, "白名单外不允许加载酷狗模块（那是 150 个文件的同步 IO）");

    const needLogin = await bridge.request("user_detail", {});
    assert.equal(needLogin.ok, false);
    if (!needLogin.ok) {
        assert.equal(needLogin.error.code, "auth-required");
    }
    assert.equal(loaded, 0, "未登录的账号操作同样不该加载模块");
    assert.equal(fake.calls.length, 0);
});

test("[guard][kugou] 正对照：放行的 search 会真的调到模块", async () => {
    const fake = createFakeKugouModule({ status: 200, body: { status: 1, data: { total: 0 } } });
    const bridge = createKugouBridge({
        deviceStore: createMemoryDeviceStore({ dfid: "kugou-dfid-0001" }),
        session: createStaticSessionPort(null),
        logger: createRecordingLogger(),
        loadModule: () => fake.module,
    });

    const result = await bridge.request("search", { keywords: "x" });
    assert.equal(result.ok, true);
    assert.ok(
        fake.calls.some((call) => call.name === "search"),
        "正对照失败：search 没被调到",
    );
});
