/**
 * @file __tests__/secret-store.test.ts
 * @description
 * SecretStore 单测（T23 验收 2 的「secret 加解密往返一致」）。
 *
 * 运行：`npx tsx --test src/shared/platform-auth/main/__tests__/secret-store.test.ts`
 *
 * 说明：单测用 `TestCipher`（真 AES-256-GCM）代替 `safeStorage`，
 * 这样在纯 Node 下能验证「加解密往返 / 文件权限 / 孤儿清理 / 失败返回 null」
 * 四条核心行为，且不需要 Electron 运行时。
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

import {
    MemoryOnlyCipher,
    createSecretRef,
    createSecretStore,
    isValidSecretRef,
    type ISecretCipher,
} from "../secret-store";

/** 测试专用后端：真加密，但密钥固定（**绝不可用于生产**） */
class TestCipher implements ISecretCipher {
    readonly name = "dpapi" as const;

    readonly persistable = true;

    private readonly key = crypto.createHash("sha256").update("test-key").digest();

    /**
     * @param plaintext 明文
     * @returns `iv + tag + ciphertext`
     */
    encrypt(plaintext: string): Buffer {
        const iv = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv("aes-256-gcm", this.key, iv);
        const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
        return Buffer.concat([iv, cipher.getAuthTag(), encrypted]);
    }

    /**
     * @param cipherText 密文
     * @returns 明文
     */
    decrypt(cipherText: Buffer): string {
        const iv = cipherText.subarray(0, 12);
        const tag = cipherText.subarray(12, 28);
        const body = cipherText.subarray(28);
        const decipher = crypto.createDecipheriv("aes-256-gcm", this.key, iv);
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
    }
}

/**
 * 建一个临时目录。
 * @returns 目录路径
 */
function tempDir(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), "wj-secret-"));
}

test("加解密往返一致（含中文 / emoji / 特殊字符）", async () => {
    const dir = tempDir();
    const store = createSecretStore({ secretsDir: dir, cipher: new TestCipher() });
    const ref = createSecretRef("wy");
    const payload = JSON.stringify({
        payload: { MUSIC_U: "abc123", __csrf: "x", note: "网易云 🎵 <>&\"'" },
        savedAt: 1,
    });

    await store.put(ref, payload);
    const readBack = await store.get(ref);

    assert.equal(readBack, payload, "往返后必须逐字节一致");
    assert.equal(store.isPersistable(), true);
    assert.equal(store.backend(), "dpapi");
});

test("密文文件权限为 0600（Windows 上跳过）", async () => {
    if (process.platform === "win32") {
        // Windows 不遵循 POSIX 权限位，用 ACL 表达；这里只验证文件存在
        const dir = tempDir();
        const store = createSecretStore({ secretsDir: dir, cipher: new TestCipher() });
        const ref = createSecretRef("tx");
        await store.put(ref, "{}");
        assert.ok(fs.existsSync(path.join(dir, `${ref}.bin`)));
        return;
    }
    const dir = tempDir();
    const store = createSecretStore({ secretsDir: dir, cipher: new TestCipher() });
    const ref = createSecretRef("tx");
    await store.put(ref, "{}");
    const mode = fs.statSync(path.join(dir, `${ref}.bin`)).mode & 0o777;
    assert.equal(mode, 0o600);
});

test("secretRef 文件缺失 → get 返回 null 且不抛错（模拟换机恢复备份）", async () => {
    const dir = tempDir();
    const store = createSecretStore({ secretsDir: dir, cipher: new TestCipher() });
    const ref = createSecretRef("wy");

    // 不 put，直接读
    const result = await store.get(ref);
    assert.equal(result, null);
});

test("解密失败 → get 返回 null 且不抛错（密文损坏 / 换了机器）", async () => {
    const dir = tempDir();
    const store = createSecretStore({ secretsDir: dir, cipher: new TestCipher() });
    const ref = createSecretRef("wy");
    await store.put(ref, "{\"payload\":{}}");

    // 写入随机字节，模拟 DPAPI 解不开
    fs.writeFileSync(path.join(dir, `${ref}.bin`), crypto.randomBytes(40));

    const result = await store.get(ref);
    assert.equal(result, null, "解不开必须降级为 null，不能抛错");
});

test("非法 secretRef（路径穿越）→ 返回 null，不读文件", async () => {
    const dir = tempDir();
    const store = createSecretStore({ secretsDir: dir, cipher: new TestCipher() });

    assert.equal(isValidSecretRef("wy@../../etc/passwd"), false);
    assert.equal(isValidSecretRef("wy@a1b2c3d4e5f6"), true);

    const result = await store.get("wy@../../etc/passwd");
    assert.equal(result, null);

    // put 非法 ref 必须抛（这是调用方 bug，不该静默）
    await assert.rejects(() => store.put("wy@../../etc/passwd", "{}"));
});

test("purgeOrphans 只删不在白名单里的密文", async () => {
    const dir = tempDir();
    const store = createSecretStore({ secretsDir: dir, cipher: new TestCipher() });
    const keep = createSecretRef("wy");
    const dropA = createSecretRef("tx");
    const dropB = createSecretRef("kw");

    await store.put(keep, "{\"payload\":{\"a\":\"1\"}}");
    await store.put(dropA, "{\"payload\":{}}");
    await store.put(dropB, "{\"payload\":{}}");

    const removed = await store.purgeOrphans([keep]);

    assert.equal(removed.length, 2);
    assert.ok(removed.includes(dropA));
    assert.ok(removed.includes(dropB));
    assert.equal(await store.get(keep), "{\"payload\":{\"a\":\"1\"}}");
    assert.deepEqual((await store.listRefs()).sort(), [keep].sort());
});

test("remove 幂等：文件不存在也不抛错", async () => {
    const dir = tempDir();
    const store = createSecretStore({ secretsDir: dir, cipher: new TestCipher() });
    const ref = createSecretRef("wy");

    await store.remove(ref); // 不存在
    await store.put(ref, "{}");
    await store.remove(ref);
    await store.remove(ref); // 已删
    assert.equal(await store.get(ref), null);
});

test("不可持久化后端（Linux basic_text / 无 keyring）→ 只进会话内存，不落盘", async () => {
    const dir = tempDir();
    const store = createSecretStore({ secretsDir: dir, cipher: new MemoryOnlyCipher() });
    const ref = createSecretRef("wy");

    assert.equal(store.isPersistable(), false, "不可持久化后端必须报告 false，UI 据此提示重登");

    await store.put(ref, "{\"payload\":{\"a\":\"1\"}}");
    assert.equal(await store.get(ref), "{\"payload\":{\"a\":\"1\"}}", "本次会话内仍可用");
    assert.equal(fs.existsSync(path.join(dir, `${ref}.bin`)), false, "绝不落盘");
});

test("createSecretRef 每次不同（换账号不覆盖旧密文）", () => {
    const refs = new Set<string>();
    for (let i = 0; i < 50; i += 1) {
        refs.add(createSecretRef("wy"));
    }
    assert.equal(refs.size, 50);
});
