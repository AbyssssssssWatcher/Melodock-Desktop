/**
 * @file __tests__/ipc-events.test.ts
 * @description
 * 主进程 → 渲染进程的**事件契约**回归测试（T24 收尾）。
 *
 * 渲染层（账号入口 / 扫码弹窗）依赖三条行为，任何一条被后续重构破坏都会表现为
 * 「界面不刷新」或「刚登录就掉登录」，且**不会**报错 —— 所以这里把三条钉成测试：
 *
 * | 契约 | 谁依赖 | 破坏后的现象 |
 * | --- | --- | --- |
 * | 登录成功 / 登出后必发 `accountsChanged` | 侧栏账号区 | 侧栏停在「未登录」，要手动切页才刷新 |
 * | `close()` 对已 `success` 的会话不改状态 | 弹窗卸载逻辑 | 关弹窗把刚存好的凭证状态打回 `cancelled` |
 * | `success` 快照带 `account` | 成功卡头像 / 昵称 | 成功卡空白 |
 *
 * 运行：`npx tsx --test src/shared/platform-auth/main/__tests__/ipc-events.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { PLATFORM_AUTH_CHANNELS, PlatformAuth, registerPlatformAuthIpc, type IIpcMainLike } from "../index";
import { AbstractPlatformProvider, type IRawQrCode } from "../provider-base";
import type { ISecretCipher } from "../secret-store";
import type {
    IPlatformProvider,
    IProviderCredential,
    IProviderPollResult,
    IQrSessionState,
} from "../types";

/** 测试密码器（真 AES-256-GCM，固定密钥；**绝不可用于生产**） */
class TestCipher implements ISecretCipher {
    readonly name = "dpapi" as const;

    readonly persistable = true;

    private readonly key = crypto.createHash("sha256").update("ipc-events-test").digest();

    encrypt(plaintext: string): Buffer {
        const iv = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv("aes-256-gcm", this.key, iv);
        const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
        return Buffer.concat([iv, cipher.getAuthTag(), body]);
    }

    decrypt(cipherText: Buffer): string {
        const iv = cipherText.subarray(0, 12);
        const tag = cipherText.subarray(12, 28);
        const body = cipherText.subarray(28);
        const decipher = crypto.createDecipheriv("aes-256-gcm", this.key, iv);
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
    }
}

/** 假 ipcMain */
class FakeIpcMain implements IIpcMainLike {
    readonly handlers = new Map<string, (...args: unknown[]) => unknown>();

    handle(channel: string, listener: (...args: unknown[]) => unknown): void {
        this.handlers.set(channel, listener);
    }

    removeHandler(channel: string): void {
        this.handlers.delete(channel);
    }

    async invoke(channel: string, ...args: unknown[]): Promise<unknown> {
        const handler = this.handlers.get(channel);
        if (!handler) {
            throw new Error(`未注册通道：${channel}`);
        }
        return handler({}, ...args);
    }
}

/** 第一次轮询就成功的 provider（用于走完「登录成功」全链路） */
class InstantSuccessProvider extends AbstractPlatformProvider {
    readonly platform = "wy" as const;

    readonly displayName = "Mock";

    readonly tier = 1 as const;

    readonly verified = true;

    get qrTtlMs(): number {
        return 60_000;
    }

    get pollIntervalMs(): number {
        // 基类会夹到 ≥1000，这里覆盖掉：测试要用 0 延迟定时器
        return 1;
    }

    protected async requestQrCode(): Promise<IRawQrCode> {
        return { qrContent: "mock-qr", pollKey: "mock-poll-key" };
    }

    async pollQrCode(): Promise<IProviderPollResult> {
        const raw: IProviderCredential = { payload: { cookie: "MUSIC_U=mock" } };
        return { status: "success", raw };
    }

    async getUserInfo() {
        return { nickname: "小明", avatarUrl: "https://a/b.png", userId: "42" };
    }

    async checkLogin() {
        return "valid" as const;
    }
}

/**
 * 等待条件成立（真实定时器）。
 *
 * 不用虚拟时钟：`QrSessionManager` 的定时器链是「出码 → 1 次轮询 → 落盘」三段异步，
 * 用「轮询直到条件成立」比精确数 tick 更稳（也不会因为多加一次 emit 就挂）。
 *
 * ⚠️ 超时给 3s 而不是 1s：`AbstractPlatformProvider.createQrCode()` 会把
 * `pollIntervalMs` **夹到 `MIN_POLL_INTERVAL_MS`（1000ms）**，所以即使测试 provider
 * 把间隔覆盖成 1ms，第一次轮询仍然在出码后约 1s 才发生 —— 超时卡 1s 会踩线、
 * 在 CI 上偶发失败。这也是「PRD 防高频轮询」那条硬约束的副作用，属于正常行为。
 *
 * @param predicate 条件
 * @param timeoutMs 上限
 * @returns 是否在超时前成立
 */
async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (predicate()) {
            return true;
        }
        await new Promise((resolve) => {
            setTimeout(resolve, 5);
        });
    }
    return predicate();
}

/**
 * 建门面 + IPC 注册，收集广播。
 * @returns 门面、假 ipcMain、广播记录、取消注册
 */
function setup() {
    const secretsDir = fs.mkdtempSync(path.join(os.tmpdir(), "wj-ipc-"));
    const provider = new InstantSuccessProvider();
    const auth = new PlatformAuth({
        providers: [provider as IPlatformProvider],
        cipher: new TestCipher(),
        secretsDir,
        pollIntervalFloorMs: 0,
    });
    const ipcMain = new FakeIpcMain();
    const broadcasts: Array<{ channel: string; payload: unknown }> = [];
    const unregister = registerPlatformAuthIpc({
        auth,
        ipcMain,
        broadcast: (channel, payload) => broadcasts.push({ channel, payload }),
    });
    return { auth, ipcMain, broadcasts, unregister };
}

test("登录成功 → 必发 accountsChanged，且该平台为 loggedIn（侧栏靠它不手动刷新）", async () => {
    const { auth, ipcMain, broadcasts, unregister } = setup();

    const started = (await ipcMain.invoke(PLATFORM_AUTH_CHANNELS.startQrLogin, "wy")) as IQrSessionState;
    assert.equal(started.status, "qr_shown");

    const ok = await waitFor(() =>
        broadcasts.some((item) => item.channel === PLATFORM_AUTH_CHANNELS.accountsChanged),
    );
    assert.equal(ok, true, "登录成功后必须广播 accountsChanged");

    const accountEvent = broadcasts
        .filter((item) => item.channel === PLATFORM_AUTH_CHANNELS.accountsChanged)
        .pop();
    const accounts = accountEvent?.payload as IAccount.IPlatformAccount[];
    assert.equal(accounts[0].platform, "wy");
    assert.equal(accounts[0].status, "loggedIn");
    assert.equal(accounts[0].nickname, "小明");

    unregister();
    auth.dispose();
});

test("成功快照带 account（成功卡渲染头像与昵称的唯一数据来源）", async () => {
    const { auth, ipcMain, broadcasts, unregister } = setup();

    await ipcMain.invoke(PLATFORM_AUTH_CHANNELS.startQrLogin, "wy");
    const ok = await waitFor(() =>
        broadcasts.some(
            (item) =>
                item.channel === PLATFORM_AUTH_CHANNELS.qrStateChanged &&
                (item.payload as IQrSessionState).status === "success",
        ),
    );
    assert.equal(ok, true, "必须广播出 success 状态");

    const success = broadcasts
        .filter(
            (item) =>
                item.channel === PLATFORM_AUTH_CHANNELS.qrStateChanged &&
                (item.payload as IQrSessionState).status === "success",
        )
        .pop()?.payload as IQrSessionState;

    assert.ok(success.account, "success 快照必须带 account");
    assert.equal(success.account?.nickname, "小明");
    assert.equal(success.account?.avatarUrl, "https://a/b.png");

    unregister();
    auth.dispose();
});

test("close() 对已 success 的会话不改状态（弹窗卸载不会打回 cancelled）", async () => {
    const { auth, ipcMain, broadcasts, unregister } = setup();

    const started = (await ipcMain.invoke(
        PLATFORM_AUTH_CHANNELS.startQrLogin,
        "wy",
    )) as IQrSessionState;
    const reachedSuccess = await waitFor(() =>
        broadcasts.some(
            (item) =>
                item.channel === PLATFORM_AUTH_CHANNELS.qrStateChanged &&
                (item.payload as IQrSessionState).status === "success",
        ),
    );
    assert.equal(reachedSuccess, true, "前置条件：必须已经进 success 才能测 close 的幂等性");

    await ipcMain.invoke(PLATFORM_AUTH_CHANNELS.closeQrLogin, started.sessionId);

    const last = broadcasts
        .filter(
            (item) =>
                item.channel === PLATFORM_AUTH_CHANNELS.qrStateChanged &&
                (item.payload as IQrSessionState).sessionId === started.sessionId,
        )
        .pop()?.payload as IQrSessionState;

    assert.equal(last.status, "success", "success 是终态，close 不得把它改成 cancelled");
    assert.equal(auth.getAccount("wy").status, "loggedIn", "登录态也必须保留");

    unregister();
    auth.dispose();
});

test("登出 → 必发 accountsChanged，且该平台回到 guest 并清空昵称", async () => {
    const { auth, ipcMain, broadcasts, unregister } = setup();

    await ipcMain.invoke(PLATFORM_AUTH_CHANNELS.startQrLogin, "wy");
    await waitFor(() => auth.getAccount("wy").status === "loggedIn");

    broadcasts.length = 0;
    const account = (await ipcMain.invoke(PLATFORM_AUTH_CHANNELS.logout, "wy")) as IAccount.IPlatformAccount;

    assert.equal(account.status, "guest");
    assert.equal(account.nickname, undefined, "登出必须清空昵称");
    assert.equal(
        broadcasts.some((item) => item.channel === PLATFORM_AUTH_CHANNELS.accountsChanged),
        true,
        "登出后必须广播 accountsChanged",
    );

    unregister();
    auth.dispose();
});
