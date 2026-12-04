/**
 * @file main/__tests__/qq-api-session-bridge.test.ts
 * @description
 * 「MD 登录态 → qq-api 会话」同步的单测（P4-a）。
 *
 * 守四件事：
 * 1. **字段映射**：MD 的 `musicId` / `musicKey` / `loginType`（字符串）→ qq-api 的
 *    `musicid` / `musickey` / `loginType`（数字），少一个都不许注入；
 * 2. **登录即注入**：账号 `loggedIn` + 有凭证 → `importSession` 一次；同样的凭证
 *    第二次调用不重复注入（指纹缓存）；
 * 3. **登出即清除**：状态变 `guest` 或凭证读不出来 → `clearSession`，并返回 false
 *    （数据层据此回「空页 + needLogin」）；
 * 4. **事件驱动**：`onAccountsChanged` 里登录/登出都能触发同步。
 *
 * 不真起子进程：`IQqSessionTarget` 用假目标。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
    bindTxSessionToPlatformAuth,
    setTxCredentialSource,
    syncTxSession,
    toQqSessionCredential,
    type IQqSessionTarget,
    type ITxAccountLike,
} from "../qq-api/session-bridge";
import type { IQqSessionCredential } from "../qq-api/manager";

/** 造一个可观测的假 manager */
function createTarget(seedSession = false): {
    target: IQqSessionTarget;
    imported: IQqSessionCredential[];
    clearedCount: () => number;
} {
    let hasSession = seedSession;
    const imported: IQqSessionCredential[] = [];
    let cleared = 0;
    const target: IQqSessionTarget = {
        hasSession: () => hasSession,
        async importSession(credential: IQqSessionCredential) {
            imported.push(credential);
            hasSession = true;
            return { ok: true };
        },
        async clearSession() {
            cleared += 1;
            hasSession = false;
            return { ok: true };
        },
    };
    return { target, imported, clearedCount: () => cleared };
}

/** 等待若干轮微任务（事件回调是 `void sync...`，不 await） */
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

test("toQqSessionCredential：MD payload → qq-api credential（字段名照抄 isQqCredential）", () => {
    assert.deepEqual(
        toQqSessionCredential({ musicId: "1152921505239360319", musicKey: "abc123", loginType: "2" }),
        { musicid: "1152921505239360319", musickey: "abc123", loginType: 2 },
    );
});

test("toQqSessionCredential：缺 musicId / musicKey → null（不能注入半个凭证）", () => {
    assert.equal(toQqSessionCredential(null), null);
    assert.equal(toQqSessionCredential({}), null);
    assert.equal(toQqSessionCredential({ musicKey: "k" }), null);
    assert.equal(toQqSessionCredential({ musicId: "1" }), null);
    assert.equal(toQqSessionCredential({ musicId: " ", musicKey: " " }), null);
});

test("toQqSessionCredential：loginType 缺失/非法时回落 1（QQ 扫码）", () => {
    assert.equal(toQqSessionCredential({ musicId: "1", musicKey: "k" })?.loginType, 1);
    assert.equal(toQqSessionCredential({ musicId: "1", musicKey: "k", loginType: "x" })?.loginType, 1);
    assert.equal(toQqSessionCredential({ musicId: "1", musicKey: "k", loginType: "0" })?.loginType, 1);
});

test("syncTxSession：已登录 → 注入一次；同凭证再同步不重复注入", async () => {
    const { target, imported } = createTarget();
    setTxCredentialSource({
        getStatus: () => "loggedIn",
        getPayload: async () => ({ musicId: "10001", musicKey: "key-aaaa", loginType: "1" }),
    });
    try {
        assert.equal(await syncTxSession({ target }), true);
        assert.equal(imported.length, 1);
        assert.deepEqual(imported[0], { musicid: "10001", musickey: "key-aaaa", loginType: 1 });

        // 指纹没变：不再写会话（否则每个请求都会把会话文件重写一遍）
        assert.equal(await syncTxSession({ target }), true);
        assert.equal(imported.length, 1);

        // force：子进程重启 / 401 兜底时必须重新注入
        assert.equal(await syncTxSession({ target, force: true }), true);
        assert.equal(imported.length, 2);
    } finally {
        setTxCredentialSource(null);
    }
});

test("syncTxSession：MD 已登出 → 清掉子进程会话并返回 false", async () => {
    const created = createTarget(true);
    setTxCredentialSource({
        getStatus: () => "guest",
        getPayload: async () => ({ musicId: "10001", musicKey: "key-aaaa", loginType: "1" }),
    });
    try {
        assert.equal(await syncTxSession({ target: created.target }), false);
        assert.equal(created.clearedCount(), 1);
        assert.equal(created.imported.length, 0);
        assert.equal(created.target.hasSession(), false);
    } finally {
        setTxCredentialSource(null);
    }
});

test("syncTxSession：登录态在但读不到凭证（DPAPI 解不开）→ 也当未登录", async () => {
    const created = createTarget(true);
    setTxCredentialSource({
        getStatus: () => "loggedIn",
        getPayload: async () => null,
    });
    try {
        assert.equal(await syncTxSession({ target: created.target, force: true }), false);
        assert.equal(created.clearedCount(), 1);
        assert.equal(created.imported.length, 0);
    } finally {
        setTxCredentialSource(null);
    }
});

test("syncTxSession：注入失败 → false；下次会重试（指纹没记住）", async () => {
    let attempts = 0;
    const target: IQqSessionTarget = {
        hasSession: () => false,
        async importSession() {
            attempts += 1;
            return { ok: false, error: "子进程未启动" };
        },
        async clearSession() {
            return { ok: true };
        },
    };
    setTxCredentialSource({
        getStatus: () => "loggedIn",
        getPayload: async () => ({ musicId: "1", musicKey: "k", loginType: "1" }),
    });
    try {
        assert.equal(await syncTxSession({ target }), false);
        assert.equal(await syncTxSession({ target }), false);
        assert.equal(attempts, 2, "失败不能被指纹缓存住");
    } finally {
        setTxCredentialSource(null);
    }
});

test("bindTxSessionToPlatformAuth：启动同步 + 登录登出事件驱动", async () => {
    const created = createTarget();
    let accounts: ITxAccountLike[] = [{ platform: "tx", status: "guest" }];
    let emit: ((next: ITxAccountLike[]) => void) | null = null;
    let payload: Record<string, string> | null = null;

    const unbind = bindTxSessionToPlatformAuth(
        {
            getAccounts: () => accounts,
            getCredentialPayload: async () => payload,
            onAccountsChanged(listener) {
                emit = listener;
                return () => {
                    emit = null;
                };
            },
        },
        created.target,
    );

    try {
        await flush();
        // 启动时是 guest：不注入
        assert.equal(created.imported.length, 0);

        // 登录：账号变 loggedIn + 凭证可读 → 注入
        payload = { musicId: "10001", musicKey: "key-bbbb", loginType: "2" };
        accounts = [{ platform: "tx", status: "loggedIn" }];
        emit?.(accounts);
        await flush();
        assert.equal(created.imported.length, 1);
        assert.equal(created.imported[0].loginType, 2);

        // 登出：清会话
        accounts = [{ platform: "tx", status: "guest" }];
        emit?.(accounts);
        await flush();
        assert.equal(created.clearedCount(), 1);
        assert.equal(created.target.hasSession(), false);
    } finally {
        unbind();
        setTxCredentialSource(null);
    }

    // 退订之后不再响应账号事件
    const before = created.imported.length;
    payload = { musicId: "10001", musicKey: "key-cccc", loginType: "1" };
    accounts = [{ platform: "tx", status: "loggedIn" }];
    emit?.(accounts);
    await flush();
    assert.equal(created.imported.length, before);
});