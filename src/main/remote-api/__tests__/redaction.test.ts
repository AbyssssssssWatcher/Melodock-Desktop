/**
 * @file 日志脱敏：上游异常里的凭证绝不能落进日志
 * @description
 * 运行：`npx tsx --test src/main/remote-api/__tests__/redaction.test.ts`
 *
 * ## 为什么这条用例是硬要求而不是「nice to have」
 *
 * 汽水 / 波点的 fetch 异常 `cause` 里可能带**完整 URL**（ticket-guard 的查询参数
 * 就是凭证）；酷狗模块失败时 `throw` 的裸对象里直接有 `cookie`（含 token）。
 * 一旦这些字段进了 `main.log`，等于用户登录一次就在磁盘上留一份明文凭证。
 *
 * 所以断言两件事：
 * 1. 日志里 **grep 不到**任何一个诱饵串；
 * 2. 日志里 **仍然有** 排障必需的三件套（`operation` / `status` / `error_code`）——
 *    只断言「没有凭证」是测不出「日志还有没有用」的。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

import type { BodianSession } from "bodian-music-api";
import type { QishuiSession } from "qishui-music-api";

import { BridgeSessionCache } from "../session-cache";
import { createBodianBridge } from "../bodian-bridge";
import { createKugouBridge } from "../kugou-bridge";
import { createQishuiBridge } from "../qishui-bridge";
import type { BridgeRequestFactory } from "../http-fetch";
import {
    createFakeKugouModule,
    createMemoryDeviceStore,
    createRecordingLogger,
    createStaticSessionPort,
} from "./helpers";

/** 诱饵：任何一条日志里出现它就算失败 */
const SECRET = "SECRET_ACCESS_TOKEN_9f8e7d6c5b4a";

/** 汽水的合法设备 id */
function qishuiDeviceId(): string {
    const module = require("qishui-music-api") as { createQishuiDeviceId: () => string };
    return module.createQishuiDeviceId();
}

test("[redaction][kugou] 模块抛出的裸对象里有 cookie/token，日志里一个都不能出现", async () => {
    const logger = createRecordingLogger();
    const fake = createFakeKugouModule();
    const bridge = createKugouBridge({
        deviceStore: createMemoryDeviceStore({ dfid: "kugou-dfid-0001" }),
        session: createStaticSessionPort({ token: SECRET, userid: "42" }),
        logger,
        loadModule: () => fake.module,
    });

    // 包真实的失败形态：裸对象（不是 Error），带 status / body / cookie
    fake.setThrow({
        status: 500,
        body: { error_code: 20010, msg: `请求失败 token=${SECRET}` },
        cookie: [`token=${SECRET}; Path=/`],
        headers: { "set-cookie": `token=${SECRET}` },
    });

    const result = await bridge.request("playlist_detail", { id: "1" });
    assert.equal(result.ok, false);
    if (!result.ok) {
        assert.equal(result.error.code, "network");
        // 跨层的 message 也必须是固定文案
        assert.equal(result.error.message, "The platform could not be reached");
    }

    const text = logger.text();
    assert.ok(!text.includes(SECRET), `日志泄漏了凭证：\n${text}`);
    assert.ok(!text.includes("cookie"), `日志里不该出现 cookie 字段：\n${text}`);
    // 排障三件套仍然在
    assert.ok(text.includes("playlist_detail"), "日志必须带 operation");
    assert.ok(text.includes("500"), "日志必须带 status");
    assert.ok(text.includes("20010"), "日志必须带 error_code");
});

test("[redaction][qishui] fetch 抛的异常里带凭证 URL，日志只留 kind", async () => {
    const logger = createRecordingLogger();
    const deviceId = qishuiDeviceId();
    const session: QishuiSession = {
        version: 1,
        deviceId,
        userId: "1",
        user: { id: "1", nickname: "n", isVip: false },
        ticket: SECRET,
        guardKey: SECRET,
        guardCert: SECRET,
        guardTsSign: SECRET,
        accessCode: SECRET,
        openId: SECRET,
        expiresAt: Date.now() + 3_600_000,
    };
    const bridge = createQishuiBridge({
        sessions: new BridgeSessionCache<QishuiSession>({ deviceId, initial: session }),
        // 模拟真实的异常形态：message 里带完整 URL（含凭证）
        fetch: async () => {
            throw new Error(`connect ECONNREFUSED https://open.douyin.com/x?ticket=${SECRET}`);
        },
        logger,
    });
    const result = await bridge.request("search", { query: "x" });
    assert.equal(result.ok, false);

    const text = logger.text();
    assert.ok(!text.includes(SECRET), `日志泄漏了凭证：\n${text}`);
    assert.ok(!text.includes("https://"), `日志里不该出现 URL：\n${text}`);
    assert.ok(text.includes("search"), "日志必须带 operation");
});

test("[redaction][bodian] requestFactory 失败时同样不泄漏", async () => {
    const logger = createRecordingLogger();
    const session: BodianSession = {
        uid: "1",
        token: SECRET,
        user: { id: "1", nickname: "n", avatarUrl: "" },
    };
    const factory = ((_init: unknown, _onResponse: unknown) => {
        const request = new EventEmitter() as EventEmitter & {
            setHeader(name: string, value: string): void;
            end(body?: string): void;
            destroy(): void;
        };
        request.setHeader = () => undefined;
        request.destroy = () => undefined;
        request.end = () => {
            setImmediate(() =>
                request.emit("error", new Error(`failed https://bd-api.kuwo.cn/x?token=${SECRET}`)),
            );
        };
        return request;
    }) as unknown as BridgeRequestFactory;

    const bridge = createBodianBridge({
        sessions: new BridgeSessionCache<BodianSession>({
            deviceId: "0123456789abcdef0123456789abcdef",
            initial: session,
        }),
        requestFactory: factory,
        logger,
    });

    const result = await bridge.request("liked_songs", {});
    assert.equal(result.ok, false);
    if (!result.ok) {
        assert.equal(result.error.code, "network");
    }

    const text = logger.text();
    assert.ok(!text.includes(SECRET), `日志泄漏了凭证：\n${text}`);
    assert.ok(!text.includes("https://"), `日志里不该出现 URL：\n${text}`);
});
