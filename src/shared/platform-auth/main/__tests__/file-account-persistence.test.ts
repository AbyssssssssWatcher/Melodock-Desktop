/**
 * @file __tests__/file-account-persistence.test.ts
 * @description
 * `FileAccountPersistence` 单测（T24）：重启后登录态还在、且落盘文件里**没有任何凭证**。
 *
 * 这两个断言对应两条硬约束：
 * - 「重启后仍是登录态」是 P0-17 的用户价值（否则每次开应用都要重扫码）；
 * - 「落盘不含凭证」是 PRD 6.7 的安全红线（明文只准进 `secret-store` 的密文）。
 *
 * 运行：`npx tsx --test src/shared/platform-auth/main/__tests__/file-account-persistence.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
    FileAccountPersistence,
    sanitizeAccountForDisk,
    AccountStore } from "../account-store";

/**
 * 建一个临时文件路径。
 * @returns 文件绝对路径
 */
function tempFile(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wj-accounts-"));
    return path.join(dir, "accounts.json");
}

test("写入后重新构造实例仍能读到（模拟重启）", async () => {
    const filePath = tempFile();

    const first = new FileAccountPersistence({ filePath });
    await first.save({
        platform: "wy",
        status: "loggedIn",
        nickname: "小明",
        avatarUrl: "https://a/b.png",
        userId: "42",
        lastLoginAt: 1,
        lastCheckedAt: 2,
    });
    assert.equal(fs.existsSync(filePath), true, "save 必须落盘");

    // 模拟重启：全新实例
    const second = new FileAccountPersistence({ filePath });
    const rows = await second.load();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].platform, "wy");
    assert.equal(rows[0].status, "loggedIn");
    assert.equal(rows[0].nickname, "小明");
});

test("落盘文件只含展示字段：凭证类字段一律被丢掉（白名单）", async () => {
    const filePath = tempFile();
    const store = new FileAccountPersistence({ filePath });

    // 故意塞进一个「被污染」的对象：多带了 cookie / secretRef / payload
    await store.save({
        platform: "tx",
        status: "loggedIn",
        nickname: "小红",
        cookie: "qqmusic_key=SHOULD_NOT_APPEAR",
        secretRef: "tx@aabbccddeeff",
        payload: { qqmusic_key: "SHOULD_NOT_APPEAR" },
    } as unknown as IAccount.IPlatformAccount);

    const text = fs.readFileSync(filePath, "utf8");
    assert.equal(text.includes("SHOULD_NOT_APPEAR"), false, "落盘文件不得出现任何凭证值");
    assert.equal(text.includes("secretRef"), false, "落盘文件不得出现 secretRef");

    const parsed = JSON.parse(text) as { version: number; accounts: Array<Record<string, unknown>> };
    assert.equal(parsed.version, 1);
    assert.deepEqual(Object.keys(parsed.accounts[0]).sort(), [
        "lastCheckedAt",
        "lastLoginAt",
        "nickname",
        "platform",
        "status",
    ].filter((key) => key in parsed.accounts[0]).sort());
});

test("文件不存在时 load 返回空数组（首次启动），不抛错", async () => {
    const store = new FileAccountPersistence({ filePath: tempFile() });
    assert.deepEqual(await store.load(), []);
});

test("文件损坏时 load 返回空数组并告警，不抛错（反向验收 8）", async () => {
    const filePath = tempFile();
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, "{ this is not json", "utf8");

    const warnings: unknown[] = [];
    const store = new FileAccountPersistence({
        filePath,
        logger: { warn: (...args) => warnings.push(args) },
    });

    assert.deepEqual(await store.load(), []);
    assert.equal(warnings.length > 0, true, "损坏的文件必须留下日志线索");
});

test("并发 save 不写坏文件（写串行化）", async () => {
    const filePath = tempFile();
    const store = new FileAccountPersistence({ filePath });

    await Promise.all([
        store.save({ platform: "wy", status: "loggedIn", nickname: "A" }),
        store.save({ platform: "tx", status: "loggedIn", nickname: "B" }),
        store.save({ platform: "kw", status: "guest" }),
    ]);

    const rows = await new FileAccountPersistence({ filePath }).load();
    assert.equal(rows.length, 3, "三行都要在");

    // 文件必须是合法 JSON（并发写没把内容截断/交错）
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as { accounts: unknown[] };
    assert.equal(parsed.accounts.length, 3);
});

test("sanitizeAccountForDisk：非法 status 降级为 guest", () => {
    const clean = sanitizeAccountForDisk({
        platform: "wy",
        status: "hacked" as never,
    });
    assert.equal(clean.status, "guest");
});

test("与 AccountStore 组合：hydrate 后 getAccount 直接是登录态", async () => {
    const filePath = tempFile();
    const writer = new FileAccountPersistence({ filePath });
    await writer.save({ platform: "wy", status: "loggedIn", nickname: "小明" });

    const store = new AccountStore({
        persistence: new FileAccountPersistence({ filePath }),
        platforms: ["wy", "tx"],
    });
    await store.hydrate();

    assert.equal(store.getAccount("wy").status, "loggedIn");
    assert.equal(store.getAccount("wy").nickname, "小明");
    assert.deepEqual(store.getAccount("tx"), { platform: "tx", status: "guest" }, "缺的行要补 guest");
});
