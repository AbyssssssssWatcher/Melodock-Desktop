/**
 * @file src/shared/platform-auth/main/providers/tx-ptlogin.ts
 * @description
 * QQ 音乐「**手机 QQ 扫码**」通道的协议实现（与 `tx.ts` 里的微信通道并列）。
 *
 * ## 为什么要这条通道
 *
 * 微信通道（`open.weixin.qq.com/connect/qrconnect`）出的码**只有微信能扫**：
 * 用手机 QQ 或 QQ 音乐 App 去扫，手机端会直接报「不是有效的二维码」。
 * 这条走的是 **QQ 互联的网页登录**（`xui.ptlogin2.qq.com`），出的码用**手机 QQ** 扫，
 * 扫码 → 确认 → `check_sig` → `graph.qq.com/authorize` → `QQConnectLogin.LoginServer.QQLogin`
 * 换票，最后拿到的是同一套 `musickey` / `musicid`（`loginType` 由票据前缀决定：
 * QQ 票据没有 `W_X_` 前缀，`resolveTxLoginType` 会判成 1）。
 *
 * ## 四步流水线（每一步的坑都写在函数上）
 *
 * ```
 * ① GET xui.ptlogin2.qq.com/ssl/ptqrshow        → PNG + Set-Cookie: qrsig
 * ② GET xui.ptlogin2.qq.com/ssl/ptqrlogin       → ptuiCB('66'|'67'|'65'|'0', …)
 *                                               '0' 的第三个参数就是 check_sig 地址
 * ③ GET ssl.ptlogin2.graph.qq.com/check_sig     → 302 + p_uin / p_skey / pt_oauth_token
 *    GET graph.qq.com/oauth2.0/login_jump       → 只是把 QQ 侧的登录态走完
 *    POST graph.qq.com/oauth2.0/authorize       → 302 回 y.qq.com/portal/wx_redirect.html?code=…
 * ④ POST u.y.qq.com/cgi-bin/musicu.fcg          → QQConnectLogin.LoginServer.QQLogin {code}
 * ```
 *
 * ## 三条硬约束
 *
 * 1. **`maxRedirects: 0`**：③ 的两跳都要读原始 `Location` 与 `Set-Cookie`
 *    （`platformRequest` 跟随重定向会把中间跳的 cookie 丢掉，换票必然失败）；
 * 2. **`ptqrtoken = qqHash33(qrsig, 0)`**、**`g_tk = qqHash33(p_skey, 5381)`**：种子不同，
 *    而且用的是网页登录页那一版 `hash33`（**不是**业务接口的 `hash33`，见 `qqHash33` 的注释）；
 * 3. **`qrsig` 只在出码那一次的 `Set-Cookie` 里**，且**没有 refresh 语义**：
 *    重出码会换掉 `qrsig`，手机上那张码立刻作废（所以刷新 = 全新会话）。
 *
 * 上游有效期实测 **约 120s**（`t+117s` 还有 `66`，`t+123s` 变 `65`）。
 */

import { randomBytes, randomUUID } from "node:crypto";
import type { PlatformRequestFn } from "../provider-base";
// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

/** QQ 互联网页登录的应用 id（`y.qq.com` 登录页源码里的 ptlogin appid，公开值） */
export const PTLOGIN_APP_ID = "716027609";
/** 登录入口风格（网页版固定 383） */
export const PTLOGIN_DAID = "383";
/** QQ 互联的应用 id（`connect.qq.com` 上 y.qq.com 的 appid） */
export const PTLOGIN_CONNECT_APP_ID = "100497308";
/** 登录完成后跳去的地方（QQ 互联标准入口） */
export const PTLOGIN_LOGIN_JUMP = "https://graph.qq.com/oauth2.0/login_jump";
/** 授权成功后的回跳地址：QQ 音乐自己的中转页（只要它带回来的 `code`） */
export const PTLOGIN_REDIRECT_URL = "https://y.qq.com/portal/wx_redirect.html";

const PTLOGIN_HOST = "https://xui.ptlogin2.qq.com";
const GRAPH_AUTHORIZE_URL = "https://graph.qq.com/oauth2.0/authorize";
const MUSICU_URL = "https://u.y.qq.com/cgi-bin/musicu.fcg";
const SCOPE = "get_user_info,get_app_friends";

/** `check_sig` 之后要一起带去 `authorize` 的三个 cookie（缺一个都会 403） */
export const PTLOGIN_GRAPH_COOKIES = ["p_uin", "p_skey", "pt_oauth_token"] as const;

/** 二维码有效期（ms）：上游实测约 120s（见文件头） */
export const PTLOGIN_QR_TTL_MS = 120_000;

/** 每一步自己的超时（用户没扫码时上游也是秒回，不需要长轮询的超时余量） */
const STEP_TIMEOUT_MS = 12_000;

/** cookie 值的合法字符集（QQ 登录票据里会出现 `,` `%` `*`，但不会有空格/分号） */
const COOKIE_VALUE = /^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]{1,512}$/;

/** 二维码图片大小上限（实测 PNG 约 1.5KB，给到 8KB 足够） */
const MAX_IMAGE_BYTES = 8_192;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/**
 * QQ 网页登录页里那个 `hash33`：`h += (h << 5) + c`。
 *
 * ⚠️ **不要换成 `@shared/platform-http/main/tx-auth` 的 `hash33`**：那一版多了一项
 * `+ h`（`h += (h << 5) + h + c`），是业务接口 `g_tk` 用的算法。用错的表现是
 * `ptqrlogin` 直接 **HTTP 403**（2026-11-16 实测：同一张码，错的那版 403、对的那版
 * 立刻回 `ptuiCB('66',…)`），看起来像「被风控」，其实是 token 算错。
 *
 * @param input 参与计算的串（`qrsig` / `p_skey`）
 * @param seed 初值（`ptqrtoken` 用 0，`g_tk` 用 5381）
 * @returns 非负 31 位整数
 */
export function qqHash33(input: string, seed = 0): number {
    let hash = seed;
    for (let index = 0; index < input.length; index += 1) {
        hash = (hash + (hash << 5) + input.charCodeAt(index)) & 0xffffffff;
    }
    return hash & 0x7fffffff;
}

// ---------------------------------------------------------------------------
// 错误
// ---------------------------------------------------------------------------

/** 步骤名（日志与提示里用它定位是哪一跳出的问题） */
export type PtloginStep =
    | "qr-show"
    | "qr-poll"
    | "check-sig"
    | "login-jump"
    | "authorize"
    | "qq-login";

/**
 * 这条通道自己的错误：带上「哪一步」和上游码。
 *
 * 上层（`tx.ts`）把它翻成 `IProviderPollResult["error"]`，不会把上面这些细节直接抛给用户。
 */
export class PtloginError extends Error {
    readonly step: PtloginStep;

    readonly upstreamCode?: number;

    readonly httpStatus?: number;

    constructor(step: PtloginStep, message: string, details: { upstreamCode?: number; httpStatus?: number } = {}) {
        super(message);
        this.name = "PtloginError";
        this.step = step;
        this.upstreamCode = details.upstreamCode;
        this.httpStatus = details.httpStatus;
    }
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

/**
 * 从一组 `Set-Cookie` 里取某个字段。
 *
 * 同名字段以**最后一条**为准（清除项 `Max-Age=0` 会把之前的值抹掉）；
 * 声明了 `Domain` 时必须与 `domain` 一致，没声明（host-only cookie）就收下。
 *
 * @param setCookie 原始 Set-Cookie 列表
 * @param name 字段名
 * @param domain 期望的域（不带前导点）
 * @returns 值；没有或已被清除返回空串
 */
export function readSetCookie(setCookie: readonly string[] | undefined, name: string, domain: string): string {
    let found = "";
    for (const entry of setCookie ?? []) {
        const parts = String(entry).split(";").map((part) => part.trim());
        const separator = parts[0].indexOf("=");
        if (separator <= 0 || parts[0].slice(0, separator) !== name) {
            continue;
        }
        const attributes = parts.slice(1);
        const declared = attributes
            .find((part) => /^domain=/i.test(part))
            ?.slice(7)
            .trim()
            .toLowerCase()
            .replace(/^\./, "");
        if (declared && declared !== domain.toLowerCase()) {
            continue;
        }
        const value = parts[0].slice(separator + 1);
        const cleared = attributes.some((part) => /^max-age=0$/i.test(part));
        found = cleared || !COOKIE_VALUE.test(value) ? "" : value;
    }
    return found;
}

/**
 * 把 `ptuiCB('…','…',…)` 拆成字符串参数列表。
 *
 * 上游回包是 JS 调用（不是 JSON），参数里带转义；任何不是这个形状的都当协议错误
 * （**不要**用正则去「尽量抠一个码出来」—— 抠错了会把失败当成功）。
 *
 * @param body 响应文本
 * @returns 参数数组
 * @throws {PtloginError} 形状不对
 */
export function parsePtloginCall(body: string): string[] {
    const outer = /^\s*ptuiCB\((.*)\);?\s*$/s.exec(body ?? "");
    if (!outer) {
        throw new PtloginError("qr-poll", "ptuiCB 回包格式不正确");
    }
    const values: string[] = [];
    let rest = outer[1].trim();
    while (rest) {
        const match = /^'((?:[^'\\\r\n]|\\(?:['\\nrt]|x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}))*)'\s*/.exec(rest);
        if (!match) {
            throw new PtloginError("qr-poll", "ptuiCB 回包格式不正确");
        }
        values.push(
            match[1].replace(/\\(x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|['\\nrt])/g, (_whole, escaped: string) => {
                if (escaped.startsWith("x") || escaped.startsWith("u")) {
                    return String.fromCharCode(Number.parseInt(escaped.slice(1), 16));
                }
                return ({ n: "\n", r: "\r", t: "\t" } as Record<string, string>)[escaped] ?? escaped;
            }),
        );
        rest = rest.slice(match[0].length);
        if (!rest) {
            break;
        }
        if (!rest.startsWith(",")) {
            throw new PtloginError("qr-poll", "ptuiCB 回包格式不正确");
        }
        rest = rest.slice(1).trim();
    }
    if (values.length < 6 || !/^\d{1,9}$/.test(values[0])) {
        throw new PtloginError("qr-poll", "ptuiCB 回包格式不正确");
    }
    return values;
}

/** 只接受 https + 指定主机 + 指定路径的地址（`Location` 与 `check_sig` 都要过这一关） */
function assertTrustedUrl(raw: string, host: string, pathname: string, step: PtloginStep): URL {
    let url: URL;
    try {
        url = new URL(raw);
    } catch {
        throw new PtloginError(step, "上游返回的跳转地址不可用");
    }
    if (
        url.protocol !== "https:" ||
        url.hostname !== host ||
        url.port ||
        url.username ||
        url.password ||
        url.pathname !== pathname ||
        url.hash
    ) {
        throw new PtloginError(step, "上游返回的跳转地址不可用");
    }
    return url;
}

/**
 * 16 字节随机 `state`（授权回跳要逐字比对）。
 *
 * ⚠️ **不要用 `globalThis.crypto`**：主进程跑的是 Electron 25 = **Node 18**，
 * 那一版 `globalThis.crypto` 默认是 `undefined`（Node 19 才默认有）。用它的表现是
 * 手机上点了「确认」之后界面显示「二维码获取失败」并且原因是
 * `Cannot read properties of undefined (reading 'getRandomValues')` ——
 * 单测在 Node 20+ 跑得过，真机必挂，属于只在真机才暴露的差异。
 */
function randomState(): string {
    return randomBytes(16).toString("hex");
}

// ---------------------------------------------------------------------------
// ① 出码
// ---------------------------------------------------------------------------

/** 出码结果：`qrsig` 是之后查状态的凭据（**只在内存里**），图片给 UI 直接当 `<img src>` */
export interface IPtloginQrCode {
    qrsig: string;
    qrImageUrl: string;
}

/**
 * 申请一张手机 QQ 能扫的二维码。
 *
 * `Set-Cookie: qrsig=…` 与图片在**同一个响应**里，所以必须按 `buffer` 拿（按 text 会把
 * PNG 解成乱码），再去 `setCookie` 里取 `qrsig`。
 *
 * @param request 统一出网口
 * @returns `qrsig` + `data:image/png;base64,…`
 * @throws {PtloginError} 图片不是 PNG / 没有 qrsig
 */
export async function createPtloginQr(request: PlatformRequestFn): Promise<IPtloginQrCode> {
    const url = new URL(`${PTLOGIN_HOST}/ssl/ptqrshow`);
    url.search = new URLSearchParams({
        appid: PTLOGIN_APP_ID,
        e: "2",
        l: "M",
        s: "3",
        d: "72",
        v: "4",
        t: String(Math.random()),
        daid: PTLOGIN_DAID,
        pt_3rd_aid: PTLOGIN_CONNECT_APP_ID,
        u1: PTLOGIN_LOGIN_JUMP,
    }).toString();

    const response = await request<ArrayBuffer>({
        platform: "tx",
        url: url.toString(),
        method: "GET",
        parse: "buffer",
        headers: {
            Referer: "https://y.qq.com/",
            Accept: "image/png,image/*;q=0.8,*/*;q=0.5",
        },
        timeoutMs: STEP_TIMEOUT_MS,
        retries: 0,
        withAuth: false,
        skipDedupe: true,
        // 出码不能跟随重定向：`qrsig` 只在这一跳的 Set-Cookie 里
        maxRedirects: 0,
    });

    if (response.status !== 200) {
        throw new PtloginError("qr-show", "出码请求被上游拒绝", { httpStatus: response.status });
    }

    const qrsig = readSetCookie(response.setCookie, "qrsig", "ptlogin2.qq.com");
    if (!qrsig) {
        throw new PtloginError("qr-show", "出码响应里没有 qrsig", { httpStatus: response.status });
    }

    const buffer = Buffer.isBuffer(response.data)
        ? response.data
        : Buffer.from(response.data ?? new ArrayBuffer(0));
    const isPng =
        buffer.length >= 32 &&
        buffer.length <= MAX_IMAGE_BYTES &&
        PNG_SIGNATURE.every((value, index) => buffer[index] === value);
    if (!isPng) {
        throw new PtloginError("qr-show", "出码返回的不是 PNG 图片", { httpStatus: response.status });
    }

    return { qrsig, qrImageUrl: `data:image/png;base64,${buffer.toString("base64")}` };
}

// ---------------------------------------------------------------------------
// ② 查状态
// ---------------------------------------------------------------------------

/** 一次状态查询的结果 */
export type PtloginPollOutcome =
    | { status: "waiting" }
    | { status: "scanned" }
    | { status: "expired" }
    | { status: "confirmed"; checkSigUrl: string };

/**
 * 查一次二维码状态（**只发一个请求**，节奏由 `QrSessionManager` 控制）。
 *
 * | 码 | 语义 | 我们的状态 |
 * | --- | --- | --- |
 * | 66 | 未扫码 | `waiting` |
 * | 67 | 已扫码，等手机确认 | `scanned` |
 * | 65 | 二维码失效 | `expired` |
 * | 0 | 已确认，第三个参数是 `check_sig` 地址 | `confirmed` |
 *
 * @param request 统一出网口
 * @param qrsig 出码那一次拿到的凭据
 * @returns 该码此刻的状态
 * @throws {PtloginError} 未知码 / 回包形状不对
 */
export async function pollPtloginQr(request: PlatformRequestFn, qrsig: string): Promise<PtloginPollOutcome> {
    if (!COOKIE_VALUE.test(qrsig)) {
        throw new PtloginError("qr-poll", "qrsig 不合法");
    }
    const url = new URL(`${PTLOGIN_HOST}/ssl/ptqrlogin`);
    url.search = new URLSearchParams({
        u1: PTLOGIN_LOGIN_JUMP,
        from_ui: "1",
        aid: PTLOGIN_APP_ID,
        daid: PTLOGIN_DAID,
        pt_3rd_aid: PTLOGIN_CONNECT_APP_ID,
        // ⚠️ 种子是 0（`g_tk` 才是 5381）
        ptqrtoken: String(qqHash33(qrsig, 0)),
    }).toString();

    const response = await request<string>({
        platform: "tx",
        url: url.toString(),
        method: "GET",
        parse: "text",
        headers: {
            Referer: "https://xui.ptlogin2.qq.com/",
            Accept: "*/*",
            Cookie: `qrsig=${qrsig}`,
        },
        timeoutMs: STEP_TIMEOUT_MS,
        retries: 0,
        withAuth: false,
        skipDedupe: true,
    });

    const body = typeof response.data === "string" && response.data ? response.data : String(response.rawText ?? "");
    const [rawCode, , signatureUrl] = parsePtloginCall(body);
    const code = Number(rawCode);
    if (code === 66) {
        return { status: "waiting" };
    }
    if (code === 67) {
        return { status: "scanned" };
    }
    if (code === 65) {
        return { status: "expired" };
    }
    if (code !== 0) {
        throw new PtloginError("qr-poll", "扫码状态返回未知码", { upstreamCode: code });
    }
    const checkSig = assertTrustedUrl(signatureUrl, "ssl.ptlogin2.graph.qq.com", "/check_sig", "qr-poll");
    return { status: "confirmed", checkSigUrl: checkSig.toString() };
}

// ---------------------------------------------------------------------------
// ③④ 换票
// ---------------------------------------------------------------------------

/** 换票结果：QQ 音乐换票接口的 `req.data` + 这一跳下发的 Set-Cookie（由调用方收进 cookie jar） */
export interface IPtloginCredentialResult {
    data: Record<string, unknown>;
    setCookie: string[];
}

/**
 * 手机上确认之后，用 `check_sig` 地址一路换到 QQ 音乐凭证。
 *
 * `state` 每次随机并逐字比对：`authorize` 的回跳里如果不是我这次发出去的值，
 * 说明中间被换过（或上游改了协议），一律当失败 —— **不要**「拿不到就不比」。
 *
 * 中间拿到的 QQ 全局 cookie（`p_skey` 等）只在本函数内部使用，不落盘、不返回。
 *
 * @param request 统一出网口
 * @param checkSigUrl `pollPtloginQr` 给的 `check_sig` 地址
 * @returns QQ 换票接口的数据 + Set-Cookie
 * @throws {PtloginError} 任何一跳不符合预期
 */
export async function exchangePtloginCredential(
    request: PlatformRequestFn,
    checkSigUrl: string,
): Promise<IPtloginCredentialResult> {
    const signature = assertTrustedUrl(checkSigUrl, "ssl.ptlogin2.graph.qq.com", "/check_sig", "check-sig");

    // 跳 1：check_sig → 302（Location 是 login_jump，Set-Cookie 里有三个 graph cookie）
    const checked = await request<string>({
        platform: "tx",
        url: signature.toString(),
        method: "GET",
        parse: "text",
        headers: { Referer: "https://xui.ptlogin2.qq.com/", Accept: "*/*" },
        timeoutMs: STEP_TIMEOUT_MS,
        retries: 0,
        withAuth: false,
        skipDedupe: true,
        maxRedirects: 0,
    });
    if (checked.status !== 302) {
        throw new PtloginError("check-sig", "check_sig 没有按预期跳转", { httpStatus: checked.status });
    }
    const jump = assertTrustedUrl(
        checked.headers?.location ?? "",
        "graph.qq.com",
        "/oauth2.0/login_jump",
        "check-sig",
    );
    const cookieValues = PTLOGIN_GRAPH_COOKIES.map((name) => readSetCookie(checked.setCookie, name, "graph.qq.com"));
    if (cookieValues.some((value) => !value)) {
        throw new PtloginError("check-sig", "check_sig 没有下发完整的 graph cookie", {
            httpStatus: checked.status,
        });
    }
    const cookie = PTLOGIN_GRAPH_COOKIES.map((name, index) => `${name}=${cookieValues[index]}`).join("; ");

    // 跳 2：login_jump 只是把 QQ 侧登录态走完（不跟随也拿不到什么，跟随后 200 即可）
    const jumped = await request<string>({
        platform: "tx",
        url: jump.toString(),
        method: "GET",
        parse: "text",
        headers: { Cookie: cookie, Referer: "https://graph.qq.com/", Accept: "*/*" },
        timeoutMs: STEP_TIMEOUT_MS,
        retries: 0,
        withAuth: false,
        skipDedupe: true,
    });
    if (jumped.status >= 400) {
        throw new PtloginError("login-jump", "login_jump 被上游拒绝", { httpStatus: jumped.status });
    }

    // 跳 3：authorize → 302 回 y.qq.com/portal/wx_redirect.html?code=…
    const state = randomState();
    const redirectUri = new URL(PTLOGIN_REDIRECT_URL);
    redirectUri.search = new URLSearchParams({ login_type: "1", surl: "https://y.qq.com/" }).toString();
    const form = new URLSearchParams({
        response_type: "code",
        client_id: PTLOGIN_CONNECT_APP_ID,
        redirect_uri: redirectUri.toString(),
        scope: SCOPE,
        state,
        switch: "",
        from_ptlogin: "1",
        src: "1",
        update_auth: "1",
        openapi: "1010_1030",
        // ⚠️ 种子是 5381，参与计算的是 `p_skey`（`pt_oauth_token` 算出来会被拒）
        g_tk: String(qqHash33(cookieValues[1] ?? "", 5381)),
        auth_time: String(Date.now()),
        ui: randomUUID(),
    });
    const authorized = await request<string>({
        platform: "tx",
        url: GRAPH_AUTHORIZE_URL,
        method: "POST",
        parse: "text",
        headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Cookie: cookie,
            Referer: "https://graph.qq.com/",
            Origin: "https://graph.qq.com",
            Accept: "text/html,application/xhtml+xml",
        },
        body: form.toString(),
        timeoutMs: STEP_TIMEOUT_MS,
        retries: 0,
        withAuth: false,
        skipDedupe: true,
        maxRedirects: 0,
    });
    if (authorized.status !== 302) {
        throw new PtloginError("authorize", "授权没有按预期跳转", { httpStatus: authorized.status });
    }
    const back = assertTrustedUrl(
        authorized.headers?.location ?? "",
        "y.qq.com",
        "/portal/wx_redirect.html",
        "authorize",
    );
    const codes = back.searchParams.getAll("code");
    const states = back.searchParams.getAll("state");
    if (codes.length !== 1 || !/^[A-F0-9]{32}$/i.test(codes[0])) {
        throw new PtloginError("authorize", "授权没有带回 code", { httpStatus: authorized.status });
    }
    if (states.length !== 1 || states[0] !== state) {
        throw new PtloginError("authorize", "授权的 state 前后不一致", { httpStatus: authorized.status });
    }

    // 跳 4：拿 code 换 QQ 音乐的 musickey / musicid（+ 一整套 Set-Cookie）
    const exchanged = await request<{ code?: number; req?: { code?: number; data?: Record<string, unknown> } }>({
        platform: "tx",
        url: MUSICU_URL,
        method: "POST",
        parse: "json",
        headers: {
            // 与微信通道一致：JSON body 但声明成 form-urlencoded（实测只有这样才通）
            "Content-Type": "application/x-www-form-urlencoded",
            Referer: "https://y.qq.com/",
            Origin: "https://y.qq.com",
            Accept: "*/*",
        },
        body: JSON.stringify({
            comm: { g_tk: 5381, platform: "yqq", ct: 24, cv: 0 },
            req: { module: "QQConnectLogin.LoginServer", method: "QQLogin", param: { code: codes[0] } },
        }),
        timeoutMs: STEP_TIMEOUT_MS,
        retries: 0,
        withAuth: false,
        skipDedupe: true,
        // 同样要原始响应头里的 Set-Cookie（`qqmusic_key` / `qqmusic_uin` 都在里面）
        maxRedirects: 0,
    });

    const body = exchanged.data ?? {};
    const requestCode = body?.req?.code;
    if (body?.code !== 0 || requestCode !== 0) {
        throw new PtloginError("qq-login", "QQ 换票被上游拒绝", {
            upstreamCode: typeof requestCode === "number" ? requestCode : undefined,
        });
    }
    const data = body?.req?.data;
    if (!data || typeof data !== "object") {
        throw new PtloginError("qq-login", "QQ 换票没有返回数据");
    }
    return { data, setCookie: exchanged.setCookie ?? [] };
}
