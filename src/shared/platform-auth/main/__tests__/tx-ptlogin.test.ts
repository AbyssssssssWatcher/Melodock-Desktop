/**
 * @file __tests__/tx-ptlogin.test.ts
 * @description
 * 「手机 QQ 扫码」通道（`tx-ptlogin.ts`）的**协议判据**单测。
 *
 * ## 为什么必须测这些
 *
 * 这条链路四跳，每一跳的失败都是静默的：
 * - 出码拿不到 `qrsig` → 后面每一步都拿不到状态，界面只会「一直 66」；
 * - `ptqrtoken` 用 `hash33(qrsig, 5381)` 而不是 `0` → 永远 `66`，看起来像用户没扫；
 * - `check_sig` 的 `Set-Cookie` 里少一个 graph cookie → `authorize` 直接 403；
 * - `authorize` 的回跳 `code` 没校验、`state` 不比对 → 会把别的会话的授权当成自己的；
 * - 换票成功但 `req.code !== 0` 被当成成功 → 落盘一份假凭证，所有业务请求 500003。
 *
 * 这些都要人工拿手机扫码才能验证，所以把**判据**固定成单测：用假 `request` 喂
 * 上游真实回包形状，断言「发出去的请求」与「解析出来的结论」。
 *
 * 运行：`npx tsx --test src/shared/platform-auth/main/__tests__/tx-ptlogin.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import type { IPlatformRequestOptions, IPlatformResponse } from "@shared/platform-http/main";
import type { PlatformRequestFn } from "../provider-base";
import {
    PTLOGIN_CONNECT_APP_ID,
    PtloginError,
    createPtloginQr,
    exchangePtloginCredential,
    parsePtloginCall,
    pollPtloginQr,
    qqHash33,
    readSetCookie,
} from "../providers/tx-ptlogin";

/** 假响应（只写用例关心的字段） */
interface IFakeReply {
    data?: unknown;
    status?: number;
    setCookie?: string[];
    headers?: Record<string, string>;
}

/**
 * 造一个按脚本返回的假出网口。
 *
 * @param replies 依次返回的响应（超出长度后重复最后一个）
 * @returns `{ request, calls }`
 */
function createFakeRequest(replies: IFakeReply[]): {
    request: PlatformRequestFn;
    calls: IPlatformRequestOptions[];
} {
    const calls: IPlatformRequestOptions[] = [];
    let index = 0;
    const request = async <T>(options: IPlatformRequestOptions): Promise<IPlatformResponse<T>> => {
        calls.push(options);
        const reply = replies[Math.min(index, replies.length - 1)] ?? {};
        index += 1;
        return {
            data: reply.data as T,
            status: reply.status ?? 200,
            url: options.url,
            resolvedUrl: options.url,
            rawText: typeof reply.data === "string" ? reply.data : "",
            headers: reply.headers ?? {},
            setCookie: reply.setCookie ?? [],
            authed: false,
            degraded: false,
            verdict: "ok",
            elapsedMs: 1,
            retryCount: 0,
        } as IPlatformResponse<T>;
    };
    return { request, calls };
}

/** 一张合法的 1×1 PNG（够过签名校验，不需要真的能扫） */
const PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
);

/** 拼一句 `ptuiCB(…)` 回包 */
const ptui = (...args: string[]) => `ptuiCB(${args.map((item) => `'${item}'`).join(",")});`;

/** `check_sig` 的合法地址 */
const CHECK_SIG =
    "https://ssl.ptlogin2.graph.qq.com/check_sig?pttype=1&uin=1152921505239360319&service=ptqrlogin&nodirect=0&ptsigx=abc&s_url=https%3A%2F%2Fgraph.qq.com%2Foauth2.0%2Flogin_jump&f_url=&ptlang=2052&ptredirect=100&aid=716027609&daid=383&j_later=0&low_login_hour=0&regmaster=0&pt_login_type=3&pt_aid=0&pt_aaid=16&pt_light=0&pt_3rd_aid=100497308";

test("readSetCookie：认域、认清除项、不截断带逗号的值", () => {
    assert.equal(
        readSetCookie(["qrsig=AbC-123_xyz; Path=/; Domain=ptlogin2.qq.com; HttpOnly"], "qrsig", "ptlogin2.qq.com"),
        "AbC-123_xyz",
    );
    // 域不对 → 不收（同名 cookie 在别的域上不算这一跳的）
    assert.equal(
        readSetCookie(["qrsig=evil; Path=/; Domain=.qq.com"], "qrsig", "ptlogin2.qq.com"),
        "",
    );
    // 没有 Domain 属性（host-only）→ 收
    assert.equal(readSetCookie(["qrsig=hostonly; Path=/"], "qrsig", "ptlogin2.qq.com"), "hostonly");
    // 同名字段两条：清除项在后 → 结果为空
    assert.equal(
        readSetCookie(["p_skey=abc; Domain=graph.qq.com", "p_skey=; Max-Age=0; Domain=graph.qq.com"], "p_skey", "graph.qq.com"),
        "",
    );
    // 值里带 `%` `*` `-` 也要原样收下（QQ 票据里这些字符是合法的）
    assert.equal(readSetCookie(["pt_oauth_token=a%2C*c-D"], "pt_oauth_token", "graph.qq.com"), "a%2C*c-D");
    // 逗号 / 分号不合法：那种值八成是被上游 `join(",")` 拼过的脏数据，宁可空着重扫
    assert.equal(readSetCookie(["pt_oauth_token=a,b"], "pt_oauth_token", "graph.qq.com"), "");
});

test("parsePtloginCall：正常回包拆成参数，畸形回包直接抛", () => {
    const args = parsePtloginCall(ptui("0", "0", CHECK_SIG, "0", "登录成功", ""));
    assert.equal(args[0], "0");
    assert.equal(args[2], CHECK_SIG);
    assert.equal(args.length, 6);

    // 没有 ptuiCB 包裹 / 参数不是单引号串 → 协议错误
    assert.throws(() => parsePtloginCall("ok"), PtloginError);
    assert.throws(() => parsePtloginCall('ptuiCB("0","0")'), PtloginError);
    // 第一个参数必须是数字码
    assert.throws(() => parsePtloginCall(ptui("abc", "0", "", "0", "", "")), PtloginError);
});

test("createPtloginQr：PNG + qrsig → data URL；请求必须是 buffer 且不跟随重定向", async () => {
    const { request, calls } = createFakeRequest([
        { data: PNG, status: 200, setCookie: ["qrsig=QR1; Path=/; Domain=ptlogin2.qq.com"] },
    ]);
    const qr = await createPtloginQr(request);

    assert.equal(qr.qrsig, "QR1");
    assert.match(qr.qrImageUrl, /^data:image\/png;base64,/);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].parse, "buffer");
    assert.equal(calls[0].maxRedirects, 0);
    assert.equal(calls[0].withAuth, false);
    // appid / pt_3rd_aid 必须与网页版一致
    const url = new URL(calls[0].url);
    assert.equal(url.hostname, "xui.ptlogin2.qq.com");
    assert.equal(url.pathname, "/ssl/ptqrshow");
    assert.equal(url.searchParams.get("appid"), "716027609");
    assert.equal(url.searchParams.get("pt_3rd_aid"), PTLOGIN_CONNECT_APP_ID);
    assert.equal(url.searchParams.get("daid"), "383");
});

test("createPtloginQr：没有 qrsig 或图片不是 PNG → 明确失败（不许当成功）", async () => {
    const missingCookie = createFakeRequest([{ data: PNG, status: 200, setCookie: [] }]);
    await assert.rejects(() => createPtloginQr(missingCookie.request), (error: unknown) => {
        assert.equal((error as PtloginError).step, "qr-show");
        return true;
    });

    const notPng = createFakeRequest([{ data: Buffer.from("<html>"), status: 200, setCookie: ["qrsig=QR2"] }]);
    await assert.rejects(() => createPtloginQr(notPng.request), (error: unknown) => {
        assert.equal((error as PtloginError).step, "qr-show");
        return true;
    });
});

test("qqHash33：必须用网页登录页那一版（`h += (h<<5) + c`），多一项就会 403", () => {
    // 参照实现：QQ 登录页源码里的 hash33
    const reference = (input: string, seed = 0) => {
        let hash = seed;
        for (let index = 0; index < input.length; index += 1) {
            hash = (hash + (hash << 5) + input.charCodeAt(index)) & 0xffffffff;
        }
        return hash & 0x7fffffff;
    };
    assert.equal(qqHash33("QR1", 0), reference("QR1", 0));
    assert.equal(qqHash33("QR1", 5381), reference("QR1", 5381));
    // 空串 + 5381 还是 5381（未登录时 g_tk 就是这么来的）
    assert.equal(qqHash33("", 5381), 5381);
    // ⚠️ 这一条是防回归的核心：业务接口那版 hash33 多一项 `+ h`，两者必须不同，
    //    相同就说明有人把它换成了 `@shared/platform-http/main/tx-auth` 的那一版（→ ptqrlogin 403）
    const business = (input: string, seed = 0) => {
        let hash = seed;
        for (let index = 0; index < input.length; index += 1) {
            hash = (hash + ((hash << 5) + hash) + input.charCodeAt(index)) & 0xffffffff;
        }
        return hash & 0x7fffffff;
    };
    assert.notEqual(qqHash33("QR1", 0), business("QR1", 0));
});

test("pollPtloginQr：66/67/65/0 四种码映射正确，ptqrtoken 用 qqHash33(qrsig, 0)", async () => {
    const waiting = createFakeRequest([{ data: ptui("66", "0", "", "0", "", "") }]);
    assert.deepEqual(await pollPtloginQr(waiting.request, "QR1"), { status: "waiting" });
    const waitingUrl = new URL(waiting.calls[0].url);
    assert.equal(waitingUrl.searchParams.get("ptqrtoken"), String(qqHash33("QR1", 0)));
    assert.equal(waiting.calls[0].headers?.Cookie, "qrsig=QR1");

    const scanned = createFakeRequest([{ data: ptui("67", "0", "", "0", "", "") }]);
    assert.deepEqual(await pollPtloginQr(scanned.request, "QR1"), { status: "scanned" });

    const expired = createFakeRequest([{ data: ptui("65", "0", "", "0", "", "") }]);
    assert.deepEqual(await pollPtloginQr(expired.request, "QR1"), { status: "expired" });

    const confirmed = createFakeRequest([{ data: ptui("0", "0", CHECK_SIG, "0", "登录成功", "") }]);
    const outcome = await pollPtloginQr(confirmed.request, "QR1");
    assert.equal(outcome.status, "confirmed");
    assert.equal(outcome.status === "confirmed" ? outcome.checkSigUrl : "", CHECK_SIG);
});

test("pollPtloginQr：check_sig 地址不在 QQ 域上 → 拒绝（防被带去别处送 cookie）", async () => {
    const evil = createFakeRequest([
        { data: ptui("0", "0", "https://evil.example.com/check_sig?uin=1", "0", "", "") },
    ]);
    await assert.rejects(() => pollPtloginQr(evil.request, "QR1"), PtloginError);
});

test("exchangePtloginCredential：四跳走完拿到凭证，state 必须逐字对上", async () => {
    const qrsig = "QR1";
    const graphCookie = ["p_uin=o0115292150; Domain=graph.qq.com", "p_skey=PS1; Domain=graph.qq.com", "pt_oauth_token=OT1; Domain=graph.qq.com"];
    const calls: IPlatformRequestOptions[] = [];
    let stateSent = "";

    const request: PlatformRequestFn = async <T>(options: IPlatformRequestOptions): Promise<IPlatformResponse<T>> => {
        calls.push(options);
        const reply = ((): IFakeReply => {
            if (options.url.includes("/check_sig")) {
                return {
                    status: 302,
                    headers: { location: "https://graph.qq.com/oauth2.0/login_jump" },
                    setCookie: graphCookie,
                };
            }
            if (options.url.includes("/oauth2.0/login_jump")) {
                return { status: 200, data: "ok" };
            }
            if (options.url.includes("/oauth2.0/authorize")) {
                const form = new URLSearchParams(String(options.body ?? ""));
                stateSent = form.get("state") ?? "";
                // 上游把 code 与 state 一起带回来
                return {
                    status: 302,
                    headers: {
                        location: `https://y.qq.com/portal/wx_redirect.html?code=${"A".repeat(32)}&state=${stateSent}`,
                    },
                };
            }
            return {
                status: 200,
                data: {
                    code: 0,
                    req: { code: 0, data: { musickey: "Q_H_L_abc", musicid: 1152921505239360319 } },
                },
                setCookie: ["qqmusic_key=Q_H_L_abc; Domain=y.qq.com", "qqmusic_uin=1152921505239360319; Domain=y.qq.com"],
            };
        })();
        return {
            data: reply.data as T,
            status: reply.status ?? 200,
            url: options.url,
            resolvedUrl: options.url,
            rawText: typeof reply.data === "string" ? reply.data : "",
            headers: reply.headers ?? {},
            setCookie: reply.setCookie ?? [],
            authed: false,
            degraded: false,
            verdict: "ok",
            elapsedMs: 1,
            retryCount: 0,
        } as IPlatformResponse<T>;
    };

    const result = await exchangePtloginCredential(request, `${CHECK_SIG}&x=${qrsig}`);
    assert.equal(result.data.musickey, "Q_H_L_abc");
    assert.deepEqual(result.setCookie, [
        "qqmusic_key=Q_H_L_abc; Domain=y.qq.com",
        "qqmusic_uin=1152921505239360319; Domain=y.qq.com",
    ]);

    // 四跳：check_sig → login_jump → authorize → musicu
    assert.equal(calls.length, 4);
    assert.equal(calls[0].maxRedirects, 0);
    assert.equal(calls[2].method, "POST");
    assert.equal(calls[2].headers?.Cookie, "p_uin=o0115292150; p_skey=PS1; pt_oauth_token=OT1");
    // g_tk 必须按 p_skey 算，不是 pt_oauth_token、也不是硬编码 5381
    assert.equal(new URLSearchParams(String(calls[2].body)).get("g_tk"), String(qqHash33("PS1", 5381)));
    // 换票那一步同样不跟随重定向（要原始 Set-Cookie）
    assert.equal(calls[3].maxRedirects, 0);
    assert.match(String(calls[3].body), /QQConnectLogin\.LoginServer/);
});

test("exchangePtloginCredential：state 被换掉 → 失败（不许拿别的授权当自己的）", async () => {
    const request: PlatformRequestFn = async <T>(options: IPlatformRequestOptions): Promise<IPlatformResponse<T>> => {
        const reply = ((): IFakeReply => {
            if (options.url.includes("/check_sig")) {
                return {
                    status: 302,
                    headers: { location: "https://graph.qq.com/oauth2.0/login_jump" },
                    setCookie: ["p_uin=1; Domain=graph.qq.com", "p_skey=PS1; Domain=graph.qq.com", "pt_oauth_token=OT1; Domain=graph.qq.com"],
                };
            }
            if (options.url.includes("/login_jump")) {
                return { status: 200, data: "ok" };
            }
            return {
                status: 302,
                headers: { location: `https://y.qq.com/portal/wx_redirect.html?code=${"B".repeat(32)}&state=notmine` },
            };
        })();
        return {
            data: reply.data as T,
            status: reply.status ?? 200,
            url: options.url,
            resolvedUrl: options.url,
            rawText: "",
            headers: reply.headers ?? {},
            setCookie: reply.setCookie ?? [],
            authed: false,
            degraded: false,
            verdict: "ok",
            elapsedMs: 1,
            retryCount: 0,
        } as IPlatformResponse<T>;
    };

    await assert.rejects(() => exchangePtloginCredential(request, CHECK_SIG), (error: unknown) => {
        assert.equal((error as PtloginError).step, "authorize");
        return true;
    });
});

test("exchangePtloginCredential：globalThis.crypto 不可用时也要能跑（Electron 25 = Node 18）", async () => {
    // 真机主进程里 `globalThis.crypto` 是 undefined（Node 18 默认没有），单测环境（Node 20+）有，
    // 这里先摘掉复现真机。用 `globalThis.crypto` 的实现会在这里抛
    // `Cannot read properties of undefined (reading 'getRandomValues')`
    // —— 2026-11-16 真机扫码到「已扫码待确认」之后就是这么挂的。
    const original = Object.getOwnPropertyDescriptor(globalThis, "crypto");
    Object.defineProperty(globalThis, "crypto", { value: undefined, configurable: true, writable: true });
    try {
        let stateSent = "";
        const request: PlatformRequestFn = async <T>(options: IPlatformRequestOptions): Promise<IPlatformResponse<T>> => {
            const reply = ((): IFakeReply => {
                if (options.url.includes("/check_sig")) {
                    return {
                        status: 302,
                        headers: { location: "https://graph.qq.com/oauth2.0/login_jump" },
                        setCookie: [
                            "p_uin=1; Domain=graph.qq.com",
                            "p_skey=PS1; Domain=graph.qq.com",
                            "pt_oauth_token=OT1; Domain=graph.qq.com",
                        ],
                    };
                }
                if (options.url.includes("/login_jump")) {
                    return { status: 200, data: "ok" };
                }
                if (options.url.includes("/authorize")) {
                    stateSent = new URLSearchParams(String(options.body ?? "")).get("state") ?? "";
                    return {
                        status: 302,
                        headers: {
                            location: `https://y.qq.com/portal/wx_redirect.html?code=${"C".repeat(32)}&state=${stateSent}`,
                        },
                    };
                }
                return { status: 200, data: { code: 0, req: { code: 0, data: { musickey: "Q_H_L_nocrypto", musicid: 1 } } } };
            })();
            return {
                data: reply.data as T,
                status: reply.status ?? 200,
                url: options.url,
                resolvedUrl: options.url,
                rawText: "",
                headers: reply.headers ?? {},
                setCookie: reply.setCookie ?? [],
                authed: false,
                degraded: false,
                verdict: "ok",
                elapsedMs: 1,
                retryCount: 0,
            } as IPlatformResponse<T>;
        };

        const result = await exchangePtloginCredential(request, CHECK_SIG);
        assert.equal(result.data.musickey, "Q_H_L_nocrypto");
        // state 换成 `node:crypto` 之后格式不能变（authorize 的回跳校验要求 32 位 hex）
        assert.match(stateSent, /^[0-9a-f]{32}$/);
    } finally {
        if (original) {
            Object.defineProperty(globalThis, "crypto", original);
        } else {
            Reflect.deleteProperty(globalThis, "crypto");
        }
    }
});
