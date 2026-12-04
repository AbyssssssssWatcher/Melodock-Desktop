/**
 * @file __tests__/account-store.test.ts
 * @description
 * 账号三态与「未登录是正常态」单测（T23 验收 8/10）。
 *
 * 运行：`npx tsx --test src/shared/platform-auth/main/__tests__/account-store.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import { AccountStore, MemoryAccountPersistence, type IAccountPersistencePort } from "../account-store";

test("getAccount 永不抛错：未初始化时返回合成 guest（验收 10）", () => {
    const store = new AccountStore();
    const account = store.getAccount("wy");
    assert.deepEqual(account, { platform: "wy", status: "guest" });
});

test("listAccounts 未初始化时每个平台都是 guest", () => {
    const store = new AccountStore();
    const accounts = store.listAccounts();
    assert.equal(accounts.length, 2);
    assert.deepEqual(
        accounts.map((item) => item.platform),
        ["wy", "tx"],
    );
    assert.ok(accounts.every((item) => item.status === "guest"));
});

test("markLoggedIn 置 loggedIn 并写入展示信息", async () => {
    const store = new AccountStore();
    await store.markLoggedIn("wy", { nickname: "小明", avatarUrl: "http://a/b.png", userId: "42" }, 1_000);

    const account = store.getAccount("wy");
    assert.equal(account.status, "loggedIn");
    assert.equal(account.nickname, "小明");
    assert.equal(account.lastLoginAt, 1_000);
    assert.equal(store.isLoggedIn("wy"), true);
});

test("markExpired 只动该平台，且保留昵称/头像（不清凭证、不碰另一平台）", async () => {
    const store = new AccountStore();
    await store.markLoggedIn("wy", { nickname: "小明", userId: "42" });
    await store.markLoggedIn("tx", { nickname: "小红", userId: "99" });

    await store.markExpired("wy", "code=301");

    const wy = store.getAccount("wy");
    const tx = store.getAccount("tx");

    assert.equal(wy.status, "expired");
    assert.ok(wy.lastError?.includes("301"), "lastError 应带上原始错误码便于排查");
    assert.equal(wy.nickname, "小明", "expired 不清昵称（清凭证是 logout 的事）");
    assert.equal(store.isLoggedIn("wy"), false, "expired 不算已登录");

    assert.equal(tx.status, "loggedIn", "另一平台必须完全不受影响（P0-18 验收 4）");
    assert.equal(tx.nickname, "小红");
});

test("markGuest 清空昵称/头像/userId（启动校验降级用）", async () => {
    const store = new AccountStore();
    await store.markLoggedIn("wy", { nickname: "小明", avatarUrl: "http://a/b.png", userId: "42" });

    await store.markGuest("wy", "凭证文件缺失");

    const account = store.getAccount("wy");
    assert.equal(account.status, "guest");
    assert.equal(account.nickname, undefined);
    assert.equal(account.avatarUrl, undefined);
    assert.equal(account.userId, undefined);
});

test("持久化失败不抛错（内存态仍生效）", async () => {
    const broken: IAccountPersistencePort = {
        load: async () => [],
        save: async () => {
            throw new Error("磁盘满了");
        },
    };
    const store = new AccountStore({ persistence: broken });

    await store.markLoggedIn("wy", { nickname: "小明" });
    assert.equal(store.getAccount("wy").status, "loggedIn", "持久化失败不应影响本次会话");
});

test("hydrate 读取失败不抛错（换机恢复损坏备份）", async () => {
    const broken: IAccountPersistencePort = {
        load: async () => {
            throw new Error("IndexedDB 打不开");
        },
        save: async () => undefined,
    };
    const store = new AccountStore({ persistence: broken });

    await store.hydrate(); // 不抛
    assert.equal(store.getAccount("wy").status, "guest");
});

test("hydrate 恢复已存账号", async () => {
    const persistence = new MemoryAccountPersistence();
    const first = new AccountStore({ persistence });
    await first.markLoggedIn("tx", { nickname: "小红", userId: "99" });

    const second = new AccountStore({ persistence });
    await second.hydrate();

    assert.equal(second.getAccount("tx").status, "loggedIn");
    assert.equal(second.getAccount("tx").nickname, "小红");
});

test("onChange 能收到全量账号快照", async () => {
    const store = new AccountStore();
    const seen: number[] = [];
    store.onChange((accounts) => seen.push(accounts.length));

    await store.markLoggedIn("wy", { nickname: "x" });
    assert.deepEqual(seen, [2], "每次变更广播全量（含 guest 占位）");
});

test("监听器抛错不影响其他监听器", async () => {
    const store = new AccountStore();
    let called = false;
    store.onChange(() => {
        throw new Error("坏监听器");
    });
    store.onChange(() => {
        called = true;
    });

    await store.markLoggedIn("wy", { nickname: "x" });
    assert.equal(called, true);
});
