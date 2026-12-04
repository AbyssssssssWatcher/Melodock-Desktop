/**
 * @file __tests__/platform-auth.test.ts
 * @description
 * 门面集成单测：启动校验降级、IPC 全通、登出、能力信息（T23 验收 1/9）。
 *
 * 运行：`npx tsx --test src/shared/platform-auth/main/__tests__/platform-auth.test.ts`
 *
 * 这里用「真 SecretStore + 测试密码器 + 临时目录」，而不是 mock 掉 SecretStore ——
 * 因为验收 9 要验证的正是「文件不存在 → 降级 guest」这条真实路径，
 * mock 掉就分不清「文件缺失」与「解密失败」的差异。
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

import { PLATFORM_AUTH_CHANNELS, PlatformAuth, registerPlatformAuthIpc, type IIpcMainLike } from "../index";
import { AbstractPlatformProvider, type IRawQrCode } from "../provider-base";
import type { AccountStore } from "../account-store";
import type { CredentialService } from "../credential";
import type { ISecretCipher } from "../secret-store";
import type { IPlatformProvider, IProviderPollResult } from "../types";

/** 测试专用密码器（真 AES-256-GCM，固定密钥；**绝不可用于生产**） */
class TestCipher implements ISecretCipher {
    readonly name = "dpapi" as const;

    readonly persistable = true;

    private readonly key = crypto.createHash("sha256").update("test-key").digest();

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

/** 假 ipcMain（模拟 Electron `ipcMain`） */
class FakeIpcMain implements IIpcMainLike {
    readonly handlers = new Map<string, (...args: unknown[]) => unknown>();

    handle(channel: string, listener: (...args: unknown[]) => unknown): void {
        this.handlers.set(channel, listener);
    }

    removeHandler(channel: string): void {
        this.handlers.delete(channel);
    }

    /**
     * 模拟 `ipcRenderer.invoke`。
     * @param channel 通道
     * @param args 参数
     * @returns handler 返回值
     */
    async invoke(channel: string, ...args: unknown[]): Promise<unknown> {
        const handler = this.handlers.get(channel);
        if (!handler) {
            throw new Error(`未注册通道：${channel}`);
        }
        return handler({}, ...args);
    }
}

/** IPC 测试用 mock provider */
class QuickProvider extends AbstractPlatformProvider {
    readonly platform = "wy" as const;

    readonly displayName = "Mock";

    readonly tier = 1 as const;

    readonly verified = true;

    script: IProviderPollResult[] = [{ status: "waiting" }];

    pollCount = 0;

    get qrTtlMs(): number {
        return 5_000;
    }

    get pollIntervalMs(): number {
        return 200;
    }

    protected async requestQrCode(): Promise<IRawQrCode> {
        return { qrContent: "mock-qr", pollKey: "mock-poll-key" };
    }

    async pollQrCode(): Promise<IProviderPollResult> {
        this.pollCount += 1;
        const index = Math.min(this.pollCount - 1, this.script.length - 1);
        return this.script[index];
    }

    async getUserInfo() {
        return { nickname: "小明", userId: "42" };
    }

    async checkLogin() {
        return "valid" as const;
    }
}

/**
 * 拿到门面的内部依赖（测试专用；生产代码只走公开方法）。
 * @param auth 门面
 * @returns 内部依赖
 */
function internals(auth: PlatformAuth): { credentials: CredentialService; accounts: AccountStore } {
    return auth as unknown as { credentials: CredentialService; accounts: AccountStore };
}

/**
 * 建一个隔离的门面。
 * @param secretsDir 密文目录（不传则新建临时目录）
 * @returns 门面 + 目录 + provider
 */
function setup(secretsDir?: string) {
    const dir = secretsDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "wj-auth-"));
    const provider = new QuickProvider();
    const auth = new PlatformAuth({
        providers: [provider as IPlatformProvider],
        cipher: new TestCipher(),
        secretsDir: dir,
    });
    return { auth, dir, provider };
}

test("getAccounts 永不抛错：未初始化时返回 guest 合成对象（验收 10）", () => {
    const { auth } = setup();
    const accounts = auth.getAccounts();
    assert.equal(accounts.length, 1);
    assert.deepEqual(accounts[0], { platform: "wy", status: "guest" });
    auth.dispose();
});

test("启动校验：密文文件缺失 → 该平台降级 guest 且清空昵称头像（验收 9）", async () => {
    const { auth, dir } = setup();
    const { credentials, accounts } = internals(auth);

    // 模拟「从别的机器恢复备份」：账号表说已登录，但 secrets/ 里没有对应文件
    const orphanHandle = { platform: "wy" as const, secretRef: "wy@aabbccddeeff", updatedAt: 1 };
    credentials.restoreHandle(orphanHandle);
    await accounts.markLoggedIn("wy", { nickname: "小明", avatarUrl: "http://a/b.png", userId: "42" });

    const degraded = await auth.bootstrap();

    assert.deepEqual(degraded, ["wy"], "应报告被降级的平台");
    const account = auth.getAccount("wy");
    assert.equal(account.status, "guest");
    assert.equal(account.nickname, undefined, "必须清空昵称");
    assert.equal(account.avatarUrl, undefined, "必须清空头像");
    assert.equal(account.userId, undefined, "必须清空 userId");
    assert.equal(fs.existsSync(path.join(dir, `${orphanHandle.secretRef}.bin`)), false);

    auth.dispose();
});

test("登录成功 → 密文落盘 → 重启（新实例）后仍能读到凭证", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wj-auth-"));

    const first = setup(dir);
    await internals(first.auth).credentials.accept("wy", { payload: { MUSIC_U: "secret-value" } });
    const handle = internals(first.auth).credentials.getHandle("wy");
    assert.ok(handle, "登录后必须产生句柄");
    assert.ok(fs.existsSync(path.join(dir, `${handle?.secretRef}.bin`)), "密文必须落盘");
    first.auth.dispose();

    // 模拟重启
    const second = setup(dir);
    internals(second.auth).credentials.restoreHandle(handle!);
    await internals(second.auth).accounts.markLoggedIn("wy", { nickname: "小明" });

    const degraded = await second.auth.bootstrap();
    assert.deepEqual(degraded, [], "凭证可解密，不应降级");

    const payload = await second.auth.getCredentialPayload("wy");
    assert.deepEqual(payload, { MUSIC_U: "secret-value" });
    second.auth.dispose();
});

test("logout 删密文 + 降级 guest", async () => {
    const { auth, dir } = setup();
    await internals(auth).credentials.accept("wy", { payload: { MUSIC_U: "x" } });
    const handle = internals(auth).credentials.getHandle("wy");
    assert.ok(handle);

    const account = await auth.logout("wy");

    assert.equal(account.status, "guest");
    assert.equal(fs.existsSync(path.join(dir, `${handle?.secretRef}.bin`)), false, "登出必须删掉密文");
    assert.equal(await auth.getCredentialPayload("wy"), null);
    auth.dispose();
});

test("getCapabilities 报告 backend / persistable / 可登录平台", () => {
    const { auth } = setup();
    const capabilities = auth.getCapabilities();
    assert.equal(capabilities.backend, "dpapi");
    assert.equal(capabilities.persistable, true);
    assert.deepEqual(
        capabilities.loginablePlatforms.map((item) => item.platform),
        ["wy"],
        "只应包含 tier===1 的 provider",
    );
    auth.dispose();
});

test("IPC 全通：7 个通道全部注册且可调用（验收 1）", async () => {
    const { auth } = setup();
    const ipcMain = new FakeIpcMain();
    const broadcasts: Array<{ channel: string; payload: unknown }> = [];
    const unregister = registerPlatformAuthIpc({
        auth,
        ipcMain,
        broadcast: (channel, payload) => broadcasts.push({ channel, payload }),
    });

    for (const channel of [
        PLATFORM_AUTH_CHANNELS.startQrLogin,
        PLATFORM_AUTH_CHANNELS.closeQrLogin,
        PLATFORM_AUTH_CHANNELS.refreshQrCode,
        PLATFORM_AUTH_CHANNELS.getAccounts,
        PLATFORM_AUTH_CHANNELS.logout,
        PLATFORM_AUTH_CHANNELS.getCapabilities,
        PLATFORM_AUTH_CHANNELS.checkLogin,
    ]) {
        assert.ok(ipcMain.handlers.has(channel), `通道未注册：${channel}`);
    }

    const accounts = (await ipcMain.invoke(PLATFORM_AUTH_CHANNELS.getAccounts)) as IAccount.IPlatformAccount[];
    assert.equal(accounts[0].status, "guest");

    const capabilities = (await ipcMain.invoke(PLATFORM_AUTH_CHANNELS.getCapabilities)) as { backend: string };
    assert.equal(capabilities.backend, "dpapi");

    const started = (await ipcMain.invoke(PLATFORM_AUTH_CHANNELS.startQrLogin, "wy")) as {
        sessionId: string;
        status: string;
    };
    assert.equal(started.status, "qr_shown", "出码后应立刻进 qr_shown");
    assert.ok(broadcasts.some((item) => item.channel === PLATFORM_AUTH_CHANNELS.qrStateChanged));
    for (const item of broadcasts) {
        assert.equal(JSON.stringify(item.payload).includes("pollKey"), false, "广播不得含 pollKey");
    }

    await ipcMain.invoke(PLATFORM_AUTH_CHANNELS.closeQrLogin, started.sessionId);
    assert.equal(auth.pendingTimerCount(), 0, "close 后不得留 timer（验收 4）");

    unregister();
    assert.equal(ipcMain.handlers.size, 0, "unregister 必须清空全部通道");
    auth.dispose();
});

test("bootstrap 幂等：重复调用不报错", async () => {
    const { auth } = setup();
    await auth.bootstrap();
    await auth.bootstrap();
    auth.dispose();
});

test("judge() 同时给出 verdict 与 action", () => {
    const { auth } = setup();
    assert.deepEqual(auth.judge("wy", { status: 200, code: 301 }), {
        verdict: "authFailed",
        action: "markExpired",
    });
    assert.deepEqual(auth.judge("wy", { status: 429 }), { verdict: "rateLimited", action: "backoff" });
    auth.dispose();
});

test("checkLogin 在凭证缺失时降级 guest（不抛错）", async () => {
    const { auth } = setup();
    const { credentials, accounts } = internals(auth);
    credentials.restoreHandle({ platform: "wy", secretRef: "wy@001122334455", updatedAt: 1 });
    await accounts.markLoggedIn("wy", { nickname: "小明" });

    const result = await auth.checkLogin("wy");
    assert.equal(result.status, "guest", "凭证读不到 → 登出到 guest");
    auth.dispose();
});

test("markExpired 只改该平台状态", async () => {
    const { auth } = setup();
    const { accounts } = internals(auth);
    await accounts.markLoggedIn("wy", { nickname: "小明" });

    await auth.markExpired("wy", "code=301");

    assert.equal(auth.getAccount("wy").status, "expired");
    auth.dispose();
});
