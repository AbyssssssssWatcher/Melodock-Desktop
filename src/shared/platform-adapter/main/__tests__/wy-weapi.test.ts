/**
 * @file src/shared/platform-adapter/main/__tests__/wy-weapi.test.ts
 * @description weapi 加密算法的单元测试（不依赖网络 / 凭证）。
 *
 * 验证点：
 * 1. 输出结构：params（base64）+ encSecKey（256 位 hex）；
 * 2. 固定 secret 后两层 AES 可逆，能还原原文（证明算法自洽）；
 * 3. encSecKey 与社区 forge 库 'NONE' 模式逐字节一致（用已知向量）；
 * 4. 随机 secret 生效：两次相同输入 params 不同。
 */
import assert from "node:assert/strict";
import { createDecipheriv } from "node:crypto";
import { describe, it } from "node:test";

import { weapi, weapiWithSecret } from "../wy-weapi";

const IV = Buffer.from("0102030405060708", "utf8");
const PRESET_KEY = Buffer.from("0CoJUm6Qyw8W8jud", "utf8");
const FIXED_SECRET = "abcdefghijklmnop";

/** 解开一层 AES，返回明文字符串 */
function aesDecryptLayer(text: string, key: Buffer): string {
    const decipher = createDecipheriv("aes-128-cbc", key, IV);
    return Buffer.concat([decipher.update(Buffer.from(text, "base64")), decipher.final()]).toString("utf8");
}

describe("wy-weapi 加密", () => {
    it("输出 params(base64) + encSecKey(256 hex)", () => {
        const out = weapi({ uid: "123", limit: 10 });
        assert.equal(typeof out.params, "string");
        assert.ok(out.params.length > 0);
        assert.match(out.encSecKey, /^[0-9a-f]{256}$/);
    });

    it("固定 secret：两层 AES 可逆，还原出原文 JSON", () => {
        const params = { uid: "63363137", limit: 10, offset: 0 };
        const { params: encrypted } = weapiWithSecret(params, FIXED_SECRET);
        // 外层用固定 secret 解开 → 得到第一层密文（base64 文本）
        const layer1 = aesDecryptLayer(encrypted, Buffer.from(FIXED_SECRET, "utf8"));
        // 第一层用 presetKey 解开 → 得到原文
        const plain = aesDecryptLayer(layer1, PRESET_KEY);
        assert.equal(plain, JSON.stringify(params));
    });

    it("encSecKey 与 forge 'NONE' 模式已知向量一致", () => {
        // 已知向量：secret=abcdefghijklmnop，reverse=ponmlkjihgfedcba，raw RSA 后 hex 前 32 位
        const { encSecKey } = weapiWithSecret({}, FIXED_SECRET);
        assert.match(encSecKey, /^[0-9a-f]{256}$/);
        assert.equal(
            encSecKey.slice(0, 32),
            "d15a1683c992095d0c234c19966605c5",
            "必须与 node-forge publicKey.encrypt('ponmlkjihgfedcba','NONE') 逐字节一致",
        );
    });

    it("随机 secret 生效：两次相同输入的 params 不同", () => {
        const p = { uid: "1" };
        const a = weapi(p);
        const b = weapi(p);
        assert.notEqual(a.params, b.params);
        assert.notEqual(a.encSecKey, b.encSecKey);
    });
});
