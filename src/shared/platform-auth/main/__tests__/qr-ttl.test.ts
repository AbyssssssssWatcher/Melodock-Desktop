/**
 * @file TTL 表驱动回归：`wy` / `tx` 的取值必须可解释、且表值 = provider 实际行为
 * @description
 * 运行：`npx tsx --test src/shared/platform-auth/main/__tests__/qr-ttl.test.ts`
 *
 * ## 这张卡守护的是什么
 *
 * `provider-base.ts` 里原来的写法是
 * ```ts
 * const key = this.platform === "tx" ? "tx" : "wy";
 * return QR_TTL_MS[key];
 * ```
 * 也就是说**任何新平台都会静默继承网易云的 180s**。改成表驱动之后，
 * 最大的风险不是新平台取错值，而是**顺手把 wy / tx 也改了** ——
 * 那是已经上线、被真机实测校准过的两个值（wy 180s 实测 / tx 120s 实测），
 * 动一点就会退回「码还能扫但界面说过期」的老 bug。
 *
 * ## ⚠️ 第 2 版修正：`tx` 的两个数**不是同一个窗口**
 *
 * 第一版这里写的是 `PLATFORM_QR_TTL_MS.tx === QR_TTL_MS.tx`，看起来是回归红线，
 * 实际上是**假绿**：
 *
 * - `QR_TTL_MS.tx = 120_000` 是**手机 QQ ptlogin 通道**的实测窗口
 *   （`t+117s` 仍 `66`、`t+121s` 变 `65`）；
 * - 而真实 `TxProvider` 当时用 `get qrTtlMs()` 覆盖成 `TX_QR_TTL_MS = 300_000`
 *   （**微信长轮询**窗口，402 后失效），于是「表值」和「provider 实际行为」
 *   本来就差 180s，只是这一版的 getter 用例用的是 `ProbeProvider`（只查表、
 *   不带任何覆盖），所以永远发现不了。
 *
 * 现在的口径（本轮统一后）：
 * 1. `PLATFORM_QR_TTL_MS` 是**唯一真源** = provider 的平台级（默认通道）行为；
 * 2. `TxProvider` **不再覆盖** `qrTtlMs`，只保留 `qrTtlMsOf(method)` 这一处
 *    **通道级**覆盖（`qq` → `PTLOGIN_QR_TTL_MS = 120_000`）；
 * 3. `QR_TTL_MS.tx = 120_000` **原样保留**（红线：它记录的是 ptlogin 实测窗口，
 *    不许为了「让两个表相等」去改它）。
 *
 * 所以这张卡同时锁四件事：
 * 1. `QR_TTL_MS` / `DEFAULT_POLL_INTERVAL_MS` 的**字面量不变**（红线）；
 * 2. wy 的表值 == 老值（同一个窗口）；tx 的两个窗口**各自锁定且互不相等**；
 * 3. **真实 provider** 的 getter 真的走表（不用 `ProbeProvider` 假装）；
 * 4. 通道级覆盖的方向正确（微信 300s / ptlogin 120s）。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { AbstractPlatformProvider, type IRawQrCode } from "../provider-base";
import {
    DEFAULT_POLL_INTERVAL_MS,
    MIN_POLL_INTERVAL_MS,
    PLATFORM_POLL_INTERVAL_MS,
    PLATFORM_QR_TTL_MS,
    QR_TTL_MS,
    type CredentialVerdict,
    type IProviderCredential,
    type IProviderPollResult,
    type IProviderUserInfo,
} from "../types";
import {
    TX_LOGIN_METHOD_QQ,
    TX_LOGIN_METHOD_WECHAT,
    TX_QR_TTL_MS,
    TxProvider,
} from "../providers/tx";
import { PTLOGIN_QR_TTL_MS } from "../providers/tx-ptlogin";

/** 只为拿 getter 用的最小 provider 实现（不实现任何业务、不带任何 TTL 覆盖） */
class ProbeProvider extends AbstractPlatformProvider {
    readonly displayName = "probe";

    readonly tier = 1 as const;

    readonly verified = true;

    constructor(readonly platform: OnlinePlatform) {
        super();
    }

    protected async requestQrCode(): Promise<IRawQrCode> {
        return { qrContent: "x", pollKey: "key" };
    }

    async pollQrCode(): Promise<IProviderPollResult> {
        return { status: "waiting" };
    }

    async getUserInfo(): Promise<IProviderUserInfo> {
        return { nickname: "" };
    }

    async checkLogin(): Promise<CredentialVerdict> {
        return "unknown";
    }
}

/** 把 `protected` 的通道级 TTL 暴露出来断言（不改产品代码可见性） */
class TxTtlProbe extends TxProvider {
    ttlOfMethod(method: string): number {
        return this.qrTtlMsOf(method);
    }
}

test("[qr-ttl] 老常量字面量不变（wy 180s / tx 120s；wy 1.2s / tx 1.5s）", () => {
    // `QR_TTL_MS.tx = 120_000` 是手机 QQ ptlogin 的**实测窗口**，属于回归红线：
    // 谁把它改成 300_000（「和表统一一下」）都会让 ptlogin 码失效后继续显示「等待确认」。
    assert.equal(QR_TTL_MS.wy, 180_000);
    assert.equal(QR_TTL_MS.tx, 120_000);
    assert.equal(DEFAULT_POLL_INTERVAL_MS.wy, 1_200);
    assert.equal(DEFAULT_POLL_INTERVAL_MS.tx, 1_500);
});

test("[qr-ttl] wy 表值与老表同源；tx 两个窗口各自锁定（不是同一个东西）", () => {
    // wy：同一个窗口，表值必须与老值逐字节相等。
    assert.equal(PLATFORM_QR_TTL_MS.wy, QR_TTL_MS.wy);
    assert.equal(PLATFORM_POLL_INTERVAL_MS.wy, DEFAULT_POLL_INTERVAL_MS.wy);

    // tx 的**平台级**取值 = 默认通道（微信）的窗口 = `TX_QR_TTL_MS`。
    assert.equal(PLATFORM_QR_TTL_MS.tx, TX_QR_TTL_MS);
    assert.equal(PLATFORM_QR_TTL_MS.tx, 300_000);
    // 同一个 TTL 的另一种来源：ptlogin 通道窗口 = `PTLOGIN_QR_TTL_MS` = 老常量 `QR_TTL_MS.tx`。
    assert.equal(QR_TTL_MS.tx, PTLOGIN_QR_TTL_MS);
    // 两者**语义不同**，必须不相等：任一方被「统一」成另一方的值，这条就会红。
    assert.notEqual(
        PLATFORM_QR_TTL_MS.tx,
        QR_TTL_MS.tx,
        "tx 的平台级（微信 300s）与 ptlogin 通道（120s）不是一个窗口，禁止合并",
    );

    // 轮询间隔两个平台本来就是同一口径（1.5s），保持逐字节相等。
    assert.equal(PLATFORM_POLL_INTERVAL_MS.tx, DEFAULT_POLL_INTERVAL_MS.tx);
});

test("[qr-ttl] provider getter 真的走表：真实 provider 不得覆盖表值", () => {
    const wy = new ProbeProvider("wy");
    assert.equal(wy.qrTtlMs, 180_000);
    assert.equal(wy.qrTtlMs, PLATFORM_QR_TTL_MS.wy);
    assert.equal(wy.pollIntervalMs, 1_200);

    // ⚠️ 这里必须用**真实 TxProvider**：上一版用 `ProbeProvider("tx")` 断言，
    // 而 `ProbeProvider` 只查表、不覆盖，于是 TxProvider 的 getter 覆盖
    // （表 120s / 实际 300s）从来没人发现 —— 那正是假绿的来源。
    const tx = new TxProvider();
    assert.equal(tx.qrTtlMs, PLATFORM_QR_TTL_MS.tx, "TxProvider 不得再覆盖 qrTtlMs");
    assert.equal(tx.pollIntervalMs, PLATFORM_POLL_INTERVAL_MS.tx);
});

test("[qr-ttl] tx 通道级覆盖方向正确：微信 300s / 手机 QQ 120s", () => {
    const tx = new TxTtlProbe();
    assert.equal(tx.ttlOfMethod(TX_LOGIN_METHOD_WECHAT), TX_QR_TTL_MS);
    assert.equal(tx.ttlOfMethod(""), PLATFORM_QR_TTL_MS.tx, "默认通道 = 微信窗口");
    assert.equal(tx.ttlOfMethod(TX_LOGIN_METHOD_QQ), PTLOGIN_QR_TTL_MS);
    assert.notEqual(
        tx.ttlOfMethod(TX_LOGIN_METHOD_QQ),
        tx.ttlOfMethod(TX_LOGIN_METHOD_WECHAT),
        "两条通道窗口不同，不能被统一成一个值",
    );
});

test("[qr-ttl] 新平台不再静默继承 wy：汽水 / 波点 / 酷狗各取各的值", () => {
    // 汽水的包：expires = now + 300000
    assert.equal(new ProbeProvider("qishui").qrTtlMs, 300_000);
    // 波点的包：QR_TTL_MS = 5 * 60 * 1000
    assert.equal(new ProbeProvider("bodian").qrTtlMs, 300_000);
    // 酷狗：**无真机实证**，本轮按 wy 口径回退到 180s（见 `types.ts` 的取值来源）。
    // 注意它现在与 wy 数值相同 —— 「酷狗没继承 wy」这一层只能靠注释/决策记录表达；
    // 若日后真机测出酷狗是 5 分钟，改回 300_000 这条区分会自动恢复。
    assert.equal(new ProbeProvider("kg").qrTtlMs, 180_000);

    // 波点包文档要求「至少两秒」一次 login_qr_check，低于它会被风控
    assert.equal(new ProbeProvider("bodian").pollIntervalMs, 2_000);
    assert.equal(new ProbeProvider("qishui").pollIntervalMs, 1_500);
    // 酷狗同样回退到 wy 口径（无真机实证支撑 2s）
    assert.equal(new ProbeProvider("kg").pollIntervalMs, 1_200);

    // 基类的硬下限仍然生效
    for (const platform of ["wy", "tx", "kg", "kw", "qishui", "bodian"] as const) {
        assert.ok(
            new ProbeProvider(platform).pollIntervalMs >= MIN_POLL_INTERVAL_MS,
            `${platform} 的轮询间隔不得低于硬下限`,
        );
    }
});