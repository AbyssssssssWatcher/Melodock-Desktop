/**
 * @file 凭证 payload 的解码（`{ session: JSON.stringify(...) }`，**不扁平化**）
 * @description
 * 运行：`npx tsx --test src/main/remote-api/__tests__/decode.test.ts`
 *
 * ## 为什么形状必须钉死
 *
 * `IProviderCredential.payload` 是 `Record<string, string>` —— 一个天然的诱惑是
 * 「把会话字段摊平进去」（`payload.ticket` / `payload.userId` …）。一旦有人这么做，
 * 桥这边读 `payload.session` 就会永远拿到 null，症状是「登了但桥说未登录」。
 *
 * 所以解码器只认 `session` 这一个键，且对内容做**最小必要校验**：
 * 缺关键字段就当未登录（宁可让用户重登，也不要拿半个会话去发请求）。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { decodeBodianSession, decodeKugouSession, decodeQishuiSession } from "../index";

/** 汽水的合法设备 id */
function qishuiDeviceId(): string {
    const module = require("qishui-music-api") as { createQishuiDeviceId: () => string };
    return module.createQishuiDeviceId();
}

test("[decode][qishui] 正常会话能解出来，deviceId 缺失时回落设备存储的值", () => {
    const deviceId = qishuiDeviceId();
    const session = {
        version: 1,
        deviceId,
        userId: "123",
        user: { id: "123", nickname: "n", isVip: false },
        ticket: "t",
        guardKey: "k",
        guardCert: "c",
        guardTsSign: "s",
        accessCode: "a",
        openId: "o",
        expiresAt: 1_800_000_000_000,
    };
    const decoded = decodeQishuiSession({ session: JSON.stringify(session) }, "fallback-device");
    assert.equal(decoded?.userId, "123");
    assert.equal(decoded?.deviceId, deviceId);

    // 缺 deviceId → 回落
    const withoutDevice: Record<string, unknown> = { ...session, deviceId: undefined };
    const fallback = decodeQishuiSession(
        { session: JSON.stringify(withoutDevice) },
        "fallback-device",
    );
    assert.equal(fallback?.deviceId, "fallback-device");
});

test("[decode][qishui] 扁平化 / 缺字段 / 坏 JSON 一律按未登录处理", () => {
    // 扁平化（历史诱惑）：没有 session 键
    assert.equal(decodeQishuiSession({ ticket: "t", userId: "1" }, "d"), null);
    // 缺 ticket
    assert.equal(
        decodeQishuiSession({ session: JSON.stringify({ userId: "1", expiresAt: 1 }) }, "d"),
        null,
    );
    // 缺 userId
    assert.equal(
        decodeQishuiSession({ session: JSON.stringify({ ticket: "t", expiresAt: 1 }) }, "d"),
        null,
    );
    // expiresAt 不是数字
    assert.equal(
        decodeQishuiSession({ session: JSON.stringify({ ticket: "t", userId: "1" }) }, "d"),
        null,
    );
    assert.equal(decodeQishuiSession({ session: "}{" }, "d"), null);
    assert.equal(decodeQishuiSession(null, "d"), null);
});

test("[decode][bodian] 正常会话能解出来；uid 与 user.id 不一致时丢弃", () => {
    const session = { uid: "42", token: "t", user: { id: "42", nickname: "n", avatarUrl: "a" } };
    const decoded = decodeBodianSession({ session: JSON.stringify(session) });
    assert.equal(decoded?.uid, "42");
    assert.equal(decoded?.user.nickname, "n");

    // 身份不一致 = 半个会话，绝不能拿去发请求
    assert.equal(
        decodeBodianSession({
            session: JSON.stringify({ ...session, user: { id: "43" } }),
        }),
        null,
    );
    assert.equal(
        decodeBodianSession({ session: JSON.stringify({ uid: "0", token: "t", user: { id: "0" } }) }),
        null,
        "uid 必须是正整数",
    );
    assert.equal(decodeBodianSession({ session: JSON.stringify({ uid: "42" }) }), null);
    assert.equal(decodeBodianSession({}), null);
});

test("[decode][kugou] 保持既有 payload 形状（token / userid / cookie），不扁平化", () => {
    const decoded = decodeKugouSession({
        token: "t",
        userid: "42",
        cookie: "token=t; userid=42",
        nickname: "n",
        avatar: "a",
    });
    assert.equal(decoded?.token, "t");
    assert.equal(decoded?.userid, "42");
    assert.equal(decoded?.nickname, "n");

    // 没有 token = 未登录（哪怕有 userid）
    assert.equal(decodeKugouSession({ userid: "42" }), null);
    assert.equal(decodeKugouSession(null), null);
});
