/**
 * @file __tests__/restart-login.test.ts
 * @description
 * **「重启后仍登录」的自动化保障**（真机事故回归测试）。
 *
 * ## 这条测试为什么必须存在（它此前缺席，bug 就溜过去了）
 *
 * 真机现象：扫码登录成功 → 关掉应用重开 → 立刻掉线，而且**越重启越救不回来**：
 *
 * ```
 * [platform-auth][warn] wy 降级为 guest：缺少凭证句柄（可能是恢复了其他机器的备份）
 * [platform-auth] 已清理 1 个孤儿密文          ← 好密文被当垃圾删了
 * ```
 *
 * 根因：`accounts.json` 落了盘，但**句柄只在内存**（`credential.ts` 的 `handles` Map）。
 * 重启后 `validateOnStartup()` 看到「有登录态、无句柄」→ 降级 guest →
 * `purgeOrphans()` 认为 `secrets/*.bin` 全是孤儿 → 删掉用户的密文。
 *
 * 所以这里用**两个独立实例**指向**同一组目录**来模拟重启，断言：
 * 1. 账号仍是 `loggedIn`；
 * 2. `getCredentialPayload()` 还能拿回明文（密文没被删、句柄没丢）；
 * 3. 密文文件仍在磁盘上。
 *
 * 另外覆盖「保守清理」：句柄文件丢失/损坏时**不许**删密文 —— 丢句柄最多掉登录态，
 * 绝不能连密文一起没。
 *
 * 运行：`npx tsx --test src/shared/platform-auth/main/__tests__/restart-login.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { FileAccountPersistence } from "../account-store";
import { FileHandlePersistence } from "../handle-store";
import { PlatformAuth, type IPlatformAuthOptions } from "../index";
import { AbstractPlatformProvider, type IRawQrCode } from "../provider-base";
import type { ISecretCipher, ISecretStore } from "../secret-store";
import { createSecretStore } from "../secret-store";
import type { IPlatformProvider, IProviderPollResult } from "../types";

/** 测试密码器（真 AES-256-GCM，固定密钥；**绝不可用于生产**） */
class TestCipher implements ISecretCipher {
    readonly name = "dpapi" as const;

    readonly persistable = true;

    private readonly key = crypto.createHash("sha256").update("restart-login-test").digest();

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

/** 首次轮询就成功的 provider（走完「扫码 → 换凭证 → 落盘」全链路） */
class InstantSuccessProvider extends AbstractPlatformProvider {
    readonly platform = "wy" as const;

    readonly displayName = "Mock";

    readonly tier = 1 as const;

    readonly verified = false;

    /** 每次登录下发的凭证（测试断言用它） */
    static readonly CREDENTIAL_COOKIE = "MUSIC_U=restart-test-value";

    get qrTtlMs(): number {
        return 60_000;
    }

    get pollIntervalMs(): number {
        return 1;
    }

    protected async requestQrCode(): Promise<IRawQrCode> {
        return { qrContent: "mock-qr", pollKey: "mock-poll-key" };
    }

    async pollQrCode(): Promise<IProviderPollResult> {
        return { status: "success", raw: { payload: { cookie: InstantSuccessProvider.CREDENTIAL_COOKIE } } };
    }

    async getUserInfo() {
        return { nickname: "小明", avatarUrl: "https://a/b.png", userId: "42" };
    }

    async checkLogin() {
        return "valid" as const;
    }
}

/** 一套隔离的「磁盘」—— 模拟同一台机器的 userData 目录 */
interface IUserData {
    root: string;
    secretsDir: string;
    accountsFile: string;
    handlesFile: string;
}

/**
 * 建一套临时 userData 目录。
 * @returns 各文件路径
 */
function createUserData(): IUserData {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "wj-restart-"));
    return {
        root,
        secretsDir: path.join(root, "secrets"),
        accountsFile: path.join(root, "accounts.json"),
        handlesFile: path.join(root, "credential-handles.json"),
    };
}

/**
 * 用同一套磁盘**新建一个实例**（= 模拟重启）。
 *
 * @param userData 磁盘
 * @param options 覆盖项（例如自定义 secretStore 用于制造「密文解不开」）
 * @returns 门面
 */
function createAuth(userData: IUserData, options: Partial<IPlatformAuthOptions> = {}): PlatformAuth {
    return new PlatformAuth({
        providers: [new InstantSuccessProvider() as IPlatformProvider],
        cipher: new TestCipher(),
        secretsDir: userData.secretsDir,
        accountPersistence: new FileAccountPersistence({ filePath: userData.accountsFile }),
        handlePersistence: new FileHandlePersistence({ filePath: userData.handlesFile }),
        pollIntervalFloorMs: 0,
        ...options,
    });
}

/**
 * 等条件成立。
 * @param predicate 条件
 * @param timeoutMs 上限
 * @returns 是否成立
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
 * 等文件出现在磁盘上（`AccountStore.commit()` 先改内存再 await 落盘，
 * 所以「状态已是 loggedIn」不等于「文件已写好」—— 这里必须等磁盘，不能等状态）。
 *
 * @param file 文件绝对路径
 * @param timeoutMs 上限
 * @returns 是否出现
 */
async function waitForFile(file: string, timeoutMs = 3_000): Promise<boolean> {
    return waitFor(() => fs.existsSync(file), timeoutMs);
}

/**
 * 走完一次扫码登录，返回落盘的 secretRef。
 *
 * ⚠️ 必须等 `accounts.json` 与 `credential-handles.json` **都**落到磁盘才算登录完成，
 * 否则后续「模拟重启」的实例会读到半成品状态，测出来的失败是测试自己的竞态。
 *
 * @param auth 门面
 * @param userData 磁盘路径
 * @returns secretRef
 */
async function loginOnce(auth: PlatformAuth, userData: IUserData): Promise<string> {
    await auth.startQrLogin("wy");
    const ok = await waitFor(() => auth.getAccount("wy").status === "loggedIn");
    assert.equal(ok, true, "前置条件：扫码登录必须成功");

    const internals = auth as unknown as {
        credentials: { getHandle: (platform: OnlinePlatform) => { secretRef: string } | null };
    };
    const handle = internals.credentials.getHandle("wy");
    assert.ok(handle, "登录成功后必须产生句柄");

    assert.equal(await waitForFile(userData.accountsFile), true, "账号文件必须落盘");
    assert.equal(await waitForFile(userData.handlesFile), true, "句柄文件必须落盘");
    assert.equal(
        await waitForFile(path.join(userData.secretsDir, `${handle.secretRef}.bin`)),
        true,
        "密文必须落盘",
    );
    return handle.secretRef;
}

// ---------------------------------------------------------------------------
// 核心回归：重启后仍登录
// ---------------------------------------------------------------------------

test("重启后仍登录：句柄落盘 → 新实例 bootstrap → loggedIn + 能取回明文 + 密文没被删", async () => {
    const userData = createUserData();

    // —— 第一次启动：扫码登录 ——
    const first = createAuth(userData);
    await first.bootstrap();
    const secretRef = await loginOnce(first, userData);
    first.dispose();

    // 落盘物证
    assert.equal(fs.existsSync(userData.accountsFile), true, "账号必须落盘");
    assert.equal(fs.existsSync(userData.handlesFile), true, "**句柄必须落盘**（曾经的 bug 就死在这里）");
    const secretFile = path.join(userData.secretsDir, `${secretRef}.bin`);
    assert.equal(fs.existsSync(secretFile), true, "密文必须落盘");

    // 句柄文件里不能有任何凭证值
    const handlesText = fs.readFileSync(userData.handlesFile, "utf8");
    assert.equal(handlesText.includes("restart-test-value"), false, "句柄文件不得含凭证明文");
    assert.equal(handlesText.includes(secretRef), true, "句柄文件必须含 secretRef 指针");

    // —— 模拟重启：全新实例，同一套磁盘 ——
    const second = createAuth(userData);
    const degraded = await second.bootstrap();

    assert.deepEqual(degraded, [], "重启后不应有任何平台被降级");
    assert.equal(second.getAccount("wy").status, "loggedIn", "重启后必须仍是已登录");
    assert.equal(second.getAccount("wy").nickname, "小明", "昵称应随账号表恢复");

    const payload = await second.getCredentialPayload("wy");
    assert.deepEqual(
        payload,
        { cookie: InstantSuccessProvider.CREDENTIAL_COOKIE },
        "重启后必须能取回明文凭证（说明句柄恢复了且密文没被孤儿清理删掉）",
    );
    assert.equal(fs.existsSync(secretFile), true, "重启后密文文件必须还在");

    second.dispose();
});

test("重启后 bootstrap 不会把好密文当孤儿删掉（第二次重启同样安全）", async () => {
    const userData = createUserData();

    const first = createAuth(userData);
    await first.bootstrap();
    const secretRef = await loginOnce(first, userData);
    first.dispose();

    const second = createAuth(userData);
    await second.bootstrap();
    second.dispose();

    // 再重启一次：反复重启也不能累积删除
    const third = createAuth(userData);
    const degraded = await third.bootstrap();
    assert.deepEqual(degraded, []);
    assert.equal(third.getAccount("wy").status, "loggedIn");
    assert.equal(
        fs.existsSync(path.join(userData.secretsDir, `${secretRef}.bin`)),
        true,
        "第三次启动也必须保住密文",
    );
    third.dispose();
});

// ---------------------------------------------------------------------------
// 保守清理：句柄不可信时不许删密文
// ---------------------------------------------------------------------------

test("句柄文件丢失：降级 guest 但**绝不**删密文（丢登录态可以，丢凭证不行）", async () => {
    const userData = createUserData();

    const first = createAuth(userData);
    await first.bootstrap();
    const secretRef = await loginOnce(first, userData);
    first.dispose();

    // 模拟句柄文件被外部删掉（用户手贱 / 同步工具覆盖 / 上一个 buggy 版本写过）
    fs.unlinkSync(userData.handlesFile);

    const second = createAuth(userData);
    const degraded = await second.bootstrap();

    assert.deepEqual(degraded, ["wy"], "没有句柄只能降级 guest");
    assert.equal(second.getAccount("wy").status, "guest");
    assert.equal(
        fs.existsSync(path.join(userData.secretsDir, `${secretRef}.bin`)),
        true,
        "**结论性断言**：句柄不可信时禁止清理孤儿，用户密文必须保住",
    );

    second.dispose();
});

test("句柄文件损坏：同丢失处理 —— 跳过清理并告警", async () => {
    const userData = createUserData();

    const first = createAuth(userData);
    await first.bootstrap();
    const secretRef = await loginOnce(first, userData);
    first.dispose();

    // 半截/损坏的 JSON（例如磁盘写满、被别的进程截断）
    fs.writeFileSync(userData.handlesFile, "{ \"version\": 1, \"handles\": [ {", "utf8");

    const warnings: unknown[] = [];
    const second = createAuth(userData, {
        logger: { info: () => undefined, warn: (...args) => warnings.push(args), error: () => undefined },
    });
    const degraded = await second.bootstrap();

    assert.deepEqual(degraded, ["wy"]);
    assert.equal(
        fs.existsSync(path.join(userData.secretsDir, `${secretRef}.bin`)),
        true,
        "句柄文件损坏时同样不许删密文",
    );
    assert.equal(warnings.length > 0, true, "跳过清理必须留下日志线索");

    second.dispose();
});

test("密文真的解不开时：降级 guest 且句柄一起清掉（不留死循环）", async () => {
    const userData = createUserData();

    const first = createAuth(userData);
    await first.bootstrap();
    await loginOnce(first, userData);
    first.dispose();

    // 换一个解不开旧密文的后端（= 换机恢复备份）
    const brokenStore: ISecretStore = createSecretStore({
        secretsDir: userData.secretsDir,
        cipher: {
            name: "dpapi",
            persistable: true,
            encrypt: () => Buffer.from("garbage"),
            decrypt: () => {
                throw new Error("DPAPI 密文解不开");
            },
        },
    });

    const second = createAuth(userData, { secretStore: brokenStore });
    const degraded = await second.bootstrap();

    assert.deepEqual(degraded, ["wy"], "解不开就降级");
    assert.equal(second.getAccount("wy").status, "guest");
    assert.equal(await second.getCredentialPayload("wy"), null);

    // 句柄必须被清掉，否则每次启动都会重复走这条失败分支
    const handlesText = fs.readFileSync(userData.handlesFile, "utf8");
    const parsed = JSON.parse(handlesText) as { handles: unknown[] };
    assert.deepEqual(parsed.handles, [], "解不开的句柄必须从文件里清除");

    second.dispose();
});

test("logout：句柄从文件里删除，重启不会又冒出来", async () => {
    const userData = createUserData();

    const first = createAuth(userData);
    await first.bootstrap();
    const secretRef = await loginOnce(first, userData);

    const account = await first.logout("wy");
    assert.equal(account.status, "guest");
    first.dispose();

    assert.equal(
        fs.existsSync(path.join(userData.secretsDir, `${secretRef}.bin`)),
        false,
        "登出必须删密文",
    );
    const parsed = JSON.parse(fs.readFileSync(userData.handlesFile, "utf8")) as {
        handles: unknown[];
    };
    assert.deepEqual(parsed.handles, [], "登出必须删句柄");

    // 重启后不能「诈尸」
    const second = createAuth(userData);
    await second.bootstrap();
    assert.equal(second.getAccount("wy").status, "guest");
    assert.equal(await second.getCredentialPayload("wy"), null);
    second.dispose();
});
