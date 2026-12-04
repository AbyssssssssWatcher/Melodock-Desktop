/**
 * @file __tests__/providers.test.ts
 * @description
 * wy / tx provider 的**协议判据**单测（T24 + 微信扫码改造）。
 *
 * ## 为什么必须测这些
 *
 * 扫码登录的失败方式全部是「静默」的：
 * - wy 的 `803` 没有 `MUSIC_U` → 上层拿到空凭证 → 界面显示已登录但每个请求 401；
 * - wy 的 `account/get` **未登录也返回 200** → 写成「看 code」就永远判不出过期；
 * - tx 的微信长轮询只回一段 JS（`window.wx_errcode=408;…`）→ 用 `parse: "json"` 直接抛错；
 * - tx 换票成功但 `Set-Cookie` 只取 `qqmusic_key` → 业务接口一律 `500003`；
 * - tx 的 `musicid` 是**数字**，19 位已超 `Number.MAX_SAFE_INTEGER` → 拿它当账号 id 会丢精度。
 *
 * 这些都不能靠「打真接口」验证（要人工扫码），所以把**判据**固定成单测：
 * 用假 `request` 喂真实抓包片段，断言 provider 的结论与**发出去的请求形状**。
 *
 * 运行：`npx tsx --test src/shared/platform-auth/main/__tests__/providers.test.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";

import { applySetCookies, parseSetCookie, serializeCookieJar } from "../cookie-jar";
import {
    TX_WX_APP_ID,
    TxProvider,
    buildWxQrConnectUrl,
    buildWxQrImageUrl,
    extractWxUuid,
    hash33,
    mapWxPollCode,
    parseWxLongPoll,
    txMusicGtk,
} from "../providers/tx";
import {
    buildTxAuthBody,
    buildTxAuthComm,
    parseTxAuthCookie,
    readTxCookieValue,
    resolveTxLoginType,
} from "@shared/platform-http/main/tx-auth";
import { WyProvider, mapWyPollCode } from "../providers/wy";
import { QishuiProvider } from "../providers/qishui";
import type { IProviderBridge, IProviderBridgeResult } from "../remote-bridge-port";
import type { IPlatformRequestOptions, IPlatformResponse } from "@shared/platform-http/main";
import type { PlatformRequestFn } from "../provider-base";

/** 假响应的最小构造参数 */
interface IFakeReply {
    data?: unknown;
    status?: number;
    setCookie?: string[];
    headers?: Record<string, string>;
}

/**
 * 造一个按脚本返回的假 `platformRequest`。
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
        };
    };
    return { request, calls };
}

/**
 * 造 wy provider。
 * @param replies 假响应
 * @returns provider + 调用记录
 */
function createWy(replies: IFakeReply[]) {
    const fake = createFakeRequest(replies);
    return { provider: new WyProvider({ request: fake.request }), calls: fake.calls };
}

/**
 * 造 tx provider。
 * @param replies 假响应
 * @returns provider + 出网调用记录
 */
function createTx(replies: IFakeReply[]) {
    const fake = createFakeRequest(replies);
    return { provider: new TxProvider({ request: fake.request }), calls: fake.calls };
}

// ---------------------------------------------------------------------------
// cookie jar
// ---------------------------------------------------------------------------

test("parseSetCookie：Expires 里的逗号不会被切坏（这是 join Set-Cookie 的经典事故）", () => {
    const parsed = parseSetCookie(
        "MUSIC_U=abc123; Max-Age=1296000; Expires=Wed, 21 Oct 2037 07:28:00 GMT; Path=/; Domain=.music.163.com",
    );
    assert.equal(parsed?.name, "MUSIC_U");
    assert.equal(parsed?.value, "abc123");
    assert.equal(parsed?.domain, ".music.163.com");
    assert.equal(parsed?.expired, false);
});

test("applySetCookies：值为空视为平台要求清除", () => {
    const jar = new Map<string, string>([["qqmusic_key", "old"]]);
    applySetCookies(jar, ["qqmusic_key=; Expires=Thu, 01 Jan 1970 00:00:00 GMT"]);
    assert.equal(jar.has("qqmusic_key"), false);
    assert.equal(serializeCookieJar(jar), "");
});

test("applySetCookies：多条合并后能直接回填 Cookie 头", () => {
    const jar = new Map<string, string>();
    applySetCookies(jar, ["MUSIC_U=u1; Path=/", "__csrf=c1; Path=/", "NMTID=n1; Path=/"]);
    assert.equal(serializeCookieJar(jar), "MUSIC_U=u1; __csrf=c1; NMTID=n1");
});

// ---------------------------------------------------------------------------
// wy
// ---------------------------------------------------------------------------

test("wy 出码：qrContent 用 codekey 拼，pollKey = unikey，且必须带固定 app cookie", async () => {
    const { provider, calls } = createWy([{ data: { code: 200, unikey: "uni-123" } }]);
    const qr = await provider.createQrCode();

    assert.equal(qr.qrContent, "https://music.163.com/login?codekey=uni-123");
    assert.equal(qr.pollKey, "uni-123");
    assert.equal(qr.expiresAt > Date.now(), true, "有效期必须是绝对时间戳");
    assert.equal(calls[0].withAuth, false, "出码不能带用户登录态");
    assert.match(String(calls[0].headers?.Cookie), /appver=2\.9\.7/, "缺 appver 会 400");
});

test("wy 出码失败：平台不回 unikey 时抛错（由基类转 WJ-6001）", async () => {
    const { provider } = createWy([{ data: { code: 400, message: "参数错误" } }]);
    await assert.rejects(() => provider.createQrCode(), /参数错误|unikey/);
});

test("wy 轮询码语义：800/801/802/803 → expired/waiting/scanned/success", () => {
    assert.equal(mapWyPollCode(800), "expired");
    assert.equal(mapWyPollCode(801), "waiting");
    assert.equal(mapWyPollCode(802), "scanned");
    assert.equal(mapWyPollCode(803), "success");
    assert.equal(mapWyPollCode(999), null);
});

test("wy 轮询 803：从 Set-Cookie 收 MUSIC_U 并构成凭证", async () => {
    const { provider, calls } = createWy([
        {
            data: { code: 803 },
            setCookie: [
                "MUSIC_U=music-u-value; Max-Age=1296000; Path=/; Domain=.music.163.com",
                "__csrf=csrf-value; Path=/",
                "__remember_me=true; Path=/",
                "NMTID=nmtid-value; Path=/",
            ],
        },
    ]);

    const result = await provider.pollQrCode("uni-123");
    assert.equal(result.status, "success");
    if (result.status !== "success") {
        return;
    }
    const cookie = result.raw.payload.cookie;
    assert.match(cookie, /MUSIC_U=music-u-value/);
    assert.match(cookie, /__csrf=csrf-value/);
    assert.equal(calls[0].withAuth, false);
});

test("wy 轮询 803 但缺 MUSIC_U：必须判失败（否则界面显示已登录、请求全 401）", async () => {
    const { provider } = createWy([
        { data: { code: 803 }, setCookie: ["__csrf=csrf-value; Path=/"] },
    ]);
    const result = await provider.pollQrCode("uni-123");
    assert.equal(result.status, "error");
    if (result.status === "error") {
        assert.equal(result.code, "WJ-6003");
    }
});

test("wy 轮询 801/802 → waiting/scanned", async () => {
    const waiting = createWy([{ data: { code: 801 } }]);
    assert.deepEqual(await waiting.provider.pollQrCode("uni"), { status: "waiting" });

    const scanned = createWy([{ data: { code: 802 } }]);
    assert.deepEqual(await scanned.provider.pollQrCode("uni"), { status: "scanned" });
});

test("wy checkLogin：account/profile 都为 null → expired（接口回 200 也不能信 code）", async () => {
    const { provider } = createWy([{ data: { code: 200, account: null, profile: null } }]);
    assert.equal(await provider.checkLogin({ payload: { cookie: "MUSIC_U=x" } }), "expired");
});

test("wy checkLogin：account + profile 齐全 → valid，并拿到昵称头像", async () => {
    const { provider } = createWy([
        {
            data: {
                code: 200,
                account: { id: 12345 },
                profile: { nickname: "小明", avatarUrl: "https://a/b.png", userId: 12345 },
            },
        },
    ]);
    assert.equal(await provider.checkLogin({ payload: { cookie: "MUSIC_U=x" } }), "valid");

    const user = await provider.getUserInfo({ payload: { cookie: "MUSIC_U=x" } });
    assert.equal(user.nickname, "小明");
    assert.equal(user.userId, "12345");
});

test("wy checkLogin：响应形状不认识 → unknown（不误伤登录态）", async () => {
    const { provider } = createWy([{ data: { code: 200 } }]);
    assert.equal(await provider.checkLogin({ payload: { cookie: "MUSIC_U=x" } }), "unknown");
});

test("wy getUserInfo：未登录（account/profile 均空）时抛错，不返回空昵称冒充成功", async () => {
    const { provider } = createWy([{ data: { code: 200, account: null, profile: null } }]);
    await assert.rejects(() => provider.getUserInfo({ payload: { cookie: "MUSIC_U=x" } }), /失效/);
});

// ---------------------------------------------------------------------------
// tx 共用协议（authst comm / cookie 解析）
// ---------------------------------------------------------------------------

/** 真机抓到的微信票据形态：99 字符、`W_X_` 前缀 */
const WX_KEY = `W_X_${"a1B2c3D4e5F6g7H8i9J0".repeat(5)}`;

test("hash33：seed 5381 时空串恰好 5381（QQ 系 g_tk 的未登录值），默认 seed 0", () => {
    assert.equal(hash33(""), 0);
    assert.equal(hash33("", 5381), 5381, "未登录请求的 g_tk 就是这个值");
    assert.equal(hash33("abc", 5381), 211610387);
    for (const value of [hash33("x"), hash33("中文串", 5381)]) {
        assert.ok(Number.isInteger(value) && value >= 0 && value <= 0x7fffffff);
    }
});

test("txMusicGtk：优先 p_skey，退化 skey，再退化 musicKey（seed 固定 5381）", () => {
    assert.equal(txMusicGtk("p_skey=abc; qqmusic_key=zzz"), hash33("abc", 5381));
    assert.equal(txMusicGtk("skey=def"), hash33("def", 5381));
    assert.equal(txMusicGtk("", "zzz"), hash33("zzz", 5381));
    assert.equal(txMusicGtk("qqmusic_key=zzz", "zzz"), hash33("zzz", 5381), "qqmusic_key 不是 gtk 的来源");
});

test("buildTxAuthComm：authst 形状（ct 11 + uid/qq + g_tk 按 key 算 + tmeLoginType 2）", () => {
    const comm = buildTxAuthComm({
        musicId: "1152921505239360319",
        musicKey: WX_KEY,
        loginType: resolveTxLoginType(WX_KEY),
    });

    assert.equal(comm.ct, 11, "ct 必须是 11（24 会返回空列表）");
    assert.equal(comm.cv, 14090008);
    assert.equal(comm.v, 14090008);
    assert.equal(comm.chid, "10003505");
    assert.equal(comm.uid, "1152921505239360319");
    assert.equal(comm.qq, "1152921505239360319");
    assert.equal(comm.authst, WX_KEY, "票据字段叫 authst，不叫 musicKey");
    assert.equal(comm.tmeAppID, "qqmusic");
    assert.equal(comm.tmeLoginType, 2, "微信登录必须是 2（Set-Cookie 里的 1 是错的）");
    assert.equal(comm.format, "json");
    assert.equal(comm.inCharset, "utf-8");
    assert.equal(comm.outCharset, "utf-8");
    assert.equal(comm.g_tk, hash33(WX_KEY, 5381), "g_tk 必须按 key 算，硬编码 5381 会 500003");
});

test("buildTxAuthBody：单请求结构是 {comm, req}，不是 req_0", () => {
    const body = buildTxAuthBody(
        { musicId: "1", musicKey: WX_KEY, loginType: 2 },
        { module: "music.musicasset.PlaylistBaseRead", method: "GetPlaylistByUin", param: { uin: "1" } },
    );
    assert.deepEqual(Object.keys(body).sort(), ["comm", "req"]);
    assert.equal((body as unknown as Record<string, unknown>).req_0, undefined);
    assert.deepEqual(body.req.param, { uin: "1" });
});

test("parseTxAuthCookie：从 cookie 里还原 musicId / musicKey / loginType", () => {
    const parsed = parseTxAuthCookie(
        `qqmusic_key=${WX_KEY}; qm_keyst=${WX_KEY}; wxuin=1152921505239360319; euin=oK6kowEA`,
    );
    assert.ok(parsed);
    assert.equal(parsed?.musicId, "1152921505239360319", "wxuin 是 19 位精确串");
    assert.equal(parsed?.musicKey, WX_KEY);
    assert.equal(parsed?.loginType, 2, "W_X_ 前缀 → 微信");
});

test("parseTxAuthCookie：缺 key / 缺 id 一律 null（不返回半份登录态）", () => {
    assert.equal(parseTxAuthCookie("wxuin=1152921505239360319"), null);
    assert.equal(parseTxAuthCookie(`qqmusic_key=${WX_KEY}`), null);
    assert.equal(parseTxAuthCookie(""), null);
});

test("parseTxAuthCookie：QQ 登录的 key（非 W_X_ 前缀）→ loginType 1，并去掉 p_uin 的 o 前缀", () => {
    const parsed = parseTxAuthCookie("qqmusic_key=Q_H_L_key; p_uin=o0012345678");
    assert.equal(parsed?.loginType, 1);
    assert.equal(parsed?.musicId, "12345678");
});

test("readTxCookieValue：不做 URL 解码（key 里的 + / = 必须原样保留）", () => {
    const raw = "qqmusic_key=ASNAr7fjabevx+eMLt+r7eW0SI+yV++a+FTvW48exXf0=";
    assert.equal(
        readTxCookieValue(raw, "qqmusic_key"),
        "ASNAr7fjabevx+eMLt+r7eW0SI+yV++a+FTvW48exXf0=",
        "解码会把 + 变成空格，票据就废了",
    );
});

// ---------------------------------------------------------------------------
// tx 出码（微信）
// ---------------------------------------------------------------------------

/** 微信授权页 HTML 的最小可解析片段（真机约 43KB，这里只留 uuid 那一行） */
const WX_QR_HTML =
    "<html><script>var qrcode = new QRCode(\"qrcode\"); qrcode.makeCode(\"https://open.weixin.qq.com/connect/confirm?uuid=081cAE0e3tSf000v\");</script></html>";

/** 假二维码图片字节（内容无所谓，只验 dataURL 前缀与 base64） */
const WX_QR_IMAGE = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);

/** 出码两步（页面 + 图片）的假响应 */
function qrReplies(): IFakeReply[] {
    return [
        { data: WX_QR_HTML },
        { data: WX_QR_IMAGE, headers: { "content-type": "image/jpeg" } },
    ];
}

test("buildWxQrConnectUrl：appid / redirect_uri 二次编码 / scope / #wechat_redirect 都必须对", () => {
    const url = buildWxQrConnectUrl();
    assert.match(url, /^https:\/\/open\.weixin\.qq\.com\/connect\/qrconnect\?/);
    assert.ok(url.includes(`appid=${TX_WX_APP_ID}`));
    assert.ok(
        url.includes(
            `redirect_uri=${encodeURIComponent("https://y.qq.com/portal/wx_redirect.html?login_type=2&surl=" + encodeURIComponent("https://y.qq.com/"))}`,
        ),
        "redirect_uri 必须带 login_type=2，且 surl 要二次 encode",
    );
    assert.ok(url.includes("response_type=code"));
    assert.ok(url.includes("scope=snsapi_login"));
    assert.ok(url.endsWith("#wechat_redirect"), "微信开放平台要求带这个 fragment");
});

test("buildWxQrImageUrl / extractWxUuid：图片地址与 uuid 抠取", () => {
    assert.equal(
        buildWxQrImageUrl("081cAE0e3tSf000v"),
        "https://open.weixin.qq.com/connect/qrcode/081cAE0e3tSf000v",
    );
    assert.equal(extractWxUuid(WX_QR_HTML), "081cAE0e3tSf000v");
    assert.equal(extractWxUuid("<html>no uuid here</html>"), null);
    assert.equal(extractWxUuid(""), null);
});

test("tx 出码：HTML 抠 uuid → 图片转 dataURL（**是图片，不是文本**）", async () => {
    const { provider, calls } = createTx(qrReplies());
    const qr = await provider.createQrCode();

    assert.equal(qr.pollKey, "081cAE0e3tSf000v");
    assert.equal(qr.qrContent, "", "微信二维码只能给图片，不给文本");
    assert.equal(
        qr.qrImageUrl,
        `data:image/jpeg;base64,${WX_QR_IMAGE.toString("base64")}`,
        "必须是 data:image/jpeg;base64, 前缀（渲染层直接用 <img src>）",
    );
    assert.equal(qr.expiresAt > Date.now() + 290_000, true, "有效期应约 300s（实测 5 分钟）");

    assert.equal(calls[0].withAuth, false, "出码必须匿名");
    assert.equal(calls[0].parse, "text", "授权页是 HTML，按 json 解析会直接抛");
    assert.match(String(calls[0].url), /open\.weixin\.qq\.com\/connect\/qrconnect\?appid=/);
    assert.doesNotMatch(String(calls[0].headers?.["User-Agent"]), /Electron/, "UA 不能带 Electron");

    assert.equal(calls[1].parse, "buffer", "二维码是图片字节");
    assert.equal(calls[1].url, "https://open.weixin.qq.com/connect/qrcode/081cAE0e3tSf000v");
});

test("tx 出码：授权页里没有 uuid → 抛错（由基类转 WJ-6001）", async () => {
    const { provider } = createTx([{ data: "<html>被风控了</html>" }]);
    await assert.rejects(() => provider.createQrCode(), /没有 uuid/);
});

test("tx 出码：图片为空 → 抛错（不返回一个空白二维码继续跑流程）", async () => {
    const { provider } = createTx([{ data: WX_QR_HTML }, { data: Buffer.alloc(0) }]);
    await assert.rejects(() => provider.createQrCode(), /图片下载失败/);
});

// ---------------------------------------------------------------------------
// tx 长轮询状态映射
// ---------------------------------------------------------------------------

test("parseWxLongPoll：解析 `window.wx_errcode=…;window.wx_code='…'`", () => {
    assert.deepEqual(parseWxLongPoll("window.wx_errcode=408;window.wx_code='';"), {
        errcode: 408,
        wxCode: "",
    });
    assert.deepEqual(parseWxLongPoll("window.wx_errcode=405;window.wx_code='CODE-abc';"), {
        errcode: 405,
        wxCode: "CODE-abc",
    });
    // 平台偶尔换成双引号
    assert.deepEqual(parseWxLongPoll("window.wx_errcode=405;window.wx_code=\"CODE-xyz\";"), {
        errcode: 405,
        wxCode: "CODE-xyz",
    });
    assert.deepEqual(parseWxLongPoll(""), { errcode: 0, wxCode: "" });
});

test("mapWxPollCode：408/404/405/402/403 → waiting/scanned/confirmed/expired/canceled", () => {
    assert.equal(mapWxPollCode(408), "waiting");
    assert.equal(mapWxPollCode(404), "scanned");
    assert.equal(mapWxPollCode(405), "confirmed");
    assert.equal(mapWxPollCode(402), "expired");
    assert.equal(mapWxPollCode(403), "canceled");
    assert.equal(mapWxPollCode(500), "error");
    // 回归防线：未知码（如 416）必须落 error，不能静默 waiting
    assert.equal(mapWxPollCode(416), "error");
    assert.equal(mapWxPollCode(0), "error");
});

test("tx 轮询 408/404：waiting / scanned，且请求是 text + 30s 超时 + 不重试", async () => {
    const waiting = createTx([{ data: "window.wx_errcode=408;window.wx_code='';" }]);
    assert.deepEqual(await waiting.provider.pollQrCode("UUID-1"), { status: "waiting" });
    const call = waiting.calls[0];
    assert.equal(call.parse, "text", "长轮询回的是 JS 片段，不是 JSON");
    assert.equal(call.timeoutMs, 30_000, "服务端 hold ~15s，超时给 30s");
    assert.equal(call.retries, 0, "重试会叠出第二个长轮询");
    assert.equal(call.withAuth, false);
    assert.match(String(call.url), /lp\.open\.weixin\.qq\.com\/connect\/l\/qrconnect/);
    assert.equal(call.params?.uuid, "UUID-1", "uuid 走 query 参数（platformRequest 负责拼）");
    assert.equal(typeof call.params?._, "number", "带时间戳防中间层缓存");

    const scanned = createTx([{ data: "window.wx_errcode=404;window.wx_code='';" }]);
    assert.deepEqual(await scanned.provider.pollQrCode("UUID-2"), { status: "scanned" });
});

test("tx 轮询 402 → expired（不报 error，UI 走「刷新二维码」引导）", async () => {
    const { provider } = createTx([{ data: "window.wx_errcode=402;window.wx_code='';" }]);
    assert.deepEqual(await provider.pollQrCode("UUID-3"), { status: "expired" });
});

test("tx 轮询 403 → error(canceled)；500/416 → error(wxPollError)", async () => {
    const canceled = createTx([{ data: "window.wx_errcode=403;window.wx_code='';" }]);
    const canceledResult = await canceled.provider.pollQrCode("UUID-4");
    assert.equal(canceledResult.status, "error");
    if (canceledResult.status === "error") {
        assert.equal(canceledResult.code, "canceled");
    }

    for (const code of [500, 416]) {
        const broken = createTx([{ data: `window.wx_errcode=${code};window.wx_code='';` }]);
        const result = await broken.provider.pollQrCode(`UUID-${code}`);
        assert.equal(result.status, "error", `${code} 必须落 error`);
        if (result.status === "error") {
            assert.equal(result.code, "wxPollError");
        }
    }
});

test("tx 轮询：空 key 直接报错（不发请求）", async () => {
    const { provider, calls } = createTx([]);
    const result = await provider.pollQrCode("");
    assert.equal(result.status, "error");
    assert.equal(calls.length, 0);
});

// ---------------------------------------------------------------------------
// tx 换票 + 自检
// ---------------------------------------------------------------------------

/** 换票成功的 Set-Cookie（真机抓包的键集合，部分值为空表示清除） */
const EXCHANGE_SET_COOKIE = [
    "wxopenid=opCFJw2gKhhIC9Rp2BeVb6iWhV08; Path=/",
    "wxuin=1152921505239360319; Path=/",
    `qqmusic_key=${WX_KEY}; Expires=Wed, 21 Oct 2037 07:28:00 GMT; Path=/`,
    "psrf_qqunionid=; Expires=Thu, 01 Jan 1970 00:00:00 GMT",
    "euin=oK6kowEAoK4z7K-iNKosoeo5Nv**; Path=/",
    "tmeLoginType=1; Path=/",
    `qm_keyst=${WX_KEY}; Path=/`,
    "wxrefresh_token=1_NByzEkFwTNETZ; Path=/",
];

/** 换票成功的响应体（`musicid` 是数字，19 位必然丢精度 —— 这是要防的坑） */
const EXCHANGE_OK: IFakeReply = {
    data: {
        req: {
            code: 0,
            data: { musickey: WX_KEY, musicid: 1152921505239360300, nick: "", logo: "" },
        },
    },
    setCookie: EXCHANGE_SET_COOKIE,
};

/** 自检第一步通过（`GetPlaylistFavList` 返回 0 = 票据有效） */
const FAV_CHECK_OK: IFakeReply = {
    data: { req: { code: 0, data: { number: 2, hasmore: false, v_list: [] } } },
};

/** 自检第二步通过（读到 3 个歌单） */
const SELF_CHECK_OK: IFakeReply = {
    data: {
        req: {
            code: 0,
            data: {
                total: 3,
                v_playlist: [
                    { dirId: 201, dirName: "我喜欢", tid: 8768409528, songNum: 253 },
                    { dirId: 2, dirName: "压力释放", tid: 9805059187, songNum: 97 },
                ],
            },
        },
    },
};

/**
 * 出码 + 405 + 换票 + 两步自检的完整假响应脚本。
 * @param selfCheck 自检**第二步**的响应（默认通过）
 * @param favCheck 自检**第一步**的响应（默认通过）
 * @returns 假响应数组
 */
function fullLoginReplies(
    selfCheck: IFakeReply = SELF_CHECK_OK,
    favCheck: IFakeReply = FAV_CHECK_OK,
): IFakeReply[] {
    return [
        ...qrReplies(),
        { data: "window.wx_errcode=405;window.wx_code='WXCODE-abc123';" },
        EXCHANGE_OK,
        favCheck,
        selfCheck,
    ];
}

test("tx 405：用 wx_code 换票 → 自检通过 → success，凭证形状正确", async () => {
    const { provider, calls } = createTx(fullLoginReplies());
    await provider.createQrCode();
    const result = await provider.pollQrCode("081cAE0e3tSf000v");

    assert.equal(result.status, "success");
    if (result.status !== "success") {
        return;
    }
    const payload = result.raw.payload;
    assert.equal(payload.musicKey, WX_KEY);
    assert.equal(
        payload.musicId,
        "1152921505239360319",
        "账号 id 必须来自 Set-Cookie 的 wxuin；用响应体里的数字会丢精度（…300）",
    );
    assert.equal(payload.loginType, "2", "微信登录写 2");
    assert.equal(
        payload.nick,
        undefined,
        "换票不返回昵称 —— 不编造",
    );

    // —— cookie 必须是「多条 Set-Cookie 各自独立合并」的结果 ——
    assert.match(payload.cookie, /qqmusic_key=W_X_/, "票据要在 cookie 里");
    assert.match(payload.cookie, /qm_keyst=/);
    assert.match(payload.cookie, /wxuin=1152921505239360319/);
    assert.match(payload.cookie, /wxrefresh_token=/, "refresh token 也要收下");
    assert.equal(
        payload.cookie.includes("psrf_qqunionid"),
        false,
        "值为空的 Set-Cookie 是「清除」，不能留在 cookie 里",
    );
    assert.equal(
        payload.cookie.includes("[object Object]"),
        false,
        "Set-Cookie 是数组，join 后再切会切坏",
    );

    // —— 换票请求的形状（照抄实测，改一个就不通）——
    const exchange = calls[3];
    assert.match(String(exchange.url), /musicu\.fcg/);
    assert.equal(exchange.method, "POST");
    assert.equal(
        exchange.headers?.["Content-Type"],
        "application/x-www-form-urlencoded",
        "body 是 JSON，但 Content-Type 实测必须是 form-urlencoded",
    );
    assert.equal(exchange.maxRedirects, 0, "不跟随重定向，才能拿到原始 Set-Cookie");
    assert.equal(exchange.withAuth, false);
    assert.match(String(exchange.headers?.Referer), /y\.qq\.com/);
    const exchangeBody = exchange.body as {
        comm: Record<string, unknown>;
        req: { module: string; method: string; param: Record<string, unknown> };
    };
    assert.equal(exchangeBody.comm.ct, 24);
    assert.equal(exchangeBody.comm.tmeAppID, "qqmusic");
    assert.equal(exchangeBody.comm.tmeLoginType, "1", "换票这一步平台样例就是字符串 1");
    assert.equal(exchangeBody.comm.g_tk, 5381, "换票还没拿到 key，只能是 5381");
    assert.equal((exchangeBody as Record<string, unknown>).req_0, undefined, "单请求结构用 req");
    assert.equal(exchangeBody.req.module, "music.login.LoginServer");
    assert.equal(exchangeBody.req.method, "Login");
    assert.deepEqual(exchangeBody.req.param, { strAppid: TX_WX_APP_ID, code: "WXCODE-abc123" });

    // —— 自检第一步：PlaylistFavRead/GetPlaylistFavList（真票据 0 / 假票据 1000）——
    const favCheck = calls[4];
    assert.match(String(favCheck.headers?.Cookie), /qqmusic_key=W_X_/);
    const favBody = favCheck.body as {
        comm: Record<string, unknown>;
        req: { module: string; method: string; param: Record<string, unknown> };
    };
    assert.equal(favBody.comm.ct, 11, "ct 24 会返回空列表");
    assert.equal(favBody.comm.authst, WX_KEY);
    assert.equal(favBody.comm.uid, "1152921505239360319");
    assert.equal(favBody.comm.tmeLoginType, 2);
    assert.equal(favBody.comm.g_tk, hash33(WX_KEY, 5381));
    assert.equal(favBody.req.module, "music.musicasset.PlaylistFavRead");
    assert.equal(favBody.req.method, "GetPlaylistFavList");
    assert.deepEqual(favBody.req.param, { uin: "1152921505239360319" });

    // —— 自检第二步：GetPlaylistByUin（账号可用 / comm 形状被接受）——
    const selfCheck = calls[5];
    const selfBody = selfCheck.body as {
        comm: Record<string, unknown>;
        req: { module: string; method: string; param: Record<string, unknown> };
    };
    assert.equal(selfBody.req.module, "music.musicasset.PlaylistBaseRead");
    assert.equal(selfBody.req.method, "GetPlaylistByUin");
    assert.deepEqual(selfBody.req.param, { uin: "1152921505239360319" });
});

test("tx 换票：req.code !== 0 → error(loginExchangeFailed)，不落凭证", async () => {
    const { provider } = createTx([
        ...qrReplies(),
        { data: "window.wx_errcode=405;window.wx_code='WXCODE-abc123';" },
        { data: { req: { code: 40000, subcode: 1, data: { errMsg: "code 已失效" } } } },
    ]);
    await provider.createQrCode();
    const result = await provider.pollQrCode("UUID-x");
    assert.equal(result.status, "error");
    if (result.status === "error") {
        assert.equal(result.code, "loginExchangeFailed");
        assert.match(result.message, /40000/);
    }
});

test("tx 换票：code=0 但没有 Set-Cookie 票据 → 自检失败，不返回凭证", async () => {
    const { provider } = createTx([
        ...qrReplies(),
        { data: "window.wx_errcode=405;window.wx_code='WXCODE-abc123';" },
        { data: { req: { code: 0, data: { musickey: "", musicid: 1 } } } },
    ]);
    await provider.createQrCode();
    const result = await provider.pollQrCode("UUID-y");
    assert.equal(result.status, "error");
    if (result.status === "error") {
        assert.equal(result.code, "WJ-6004");
    }
});

test("tx 自检第一步未通过（GetPlaylistFavList 返回 1000）→ WJ-6004，凭证不进 accept()", async () => {
    const { provider, calls } = createTx(
        fullLoginReplies(SELF_CHECK_OK, { data: { req: { code: 1000, subcode: 0 } } }),
    );
    await provider.createQrCode();
    const result = await provider.pollQrCode("UUID-z");
    assert.equal(result.status, "error");
    if (result.status === "error") {
        assert.equal(result.code, "WJ-6004");
    }
    assert.equal(calls.length, 5, "第一步就失败了，不该再打第二步");
});

test("tx 自检第二步未通过（GetPlaylistByUin 返回非 0）→ WJ-6004", async () => {
    const { provider } = createTx(
        fullLoginReplies({ data: { req: { code: 80030, subcode: 0 } } }),
    );
    await provider.createQrCode();
    const result = await provider.pollQrCode("UUID-z2");
    assert.equal(result.status, "error");
    if (result.status === "error") {
        assert.equal(result.code, "WJ-6004");
    }
});

test("tx 405 但 wx_code 为空 → error(wxCodeMissing)（无头方案不可行）", async () => {
    const { provider, calls } = createTx([{ data: "window.wx_errcode=405;window.wx_code='';" }]);
    const result = await provider.pollQrCode("UUID-w");
    assert.equal(result.status, "error");
    if (result.status === "error") {
        assert.equal(result.code, "wxCodeMissing");
    }
    assert.equal(calls.length, 1, "没有 code 就不该发换票请求");
});

// ---------------------------------------------------------------------------
// tx 用户信息 / 登录态校验
// ---------------------------------------------------------------------------

test("tx getUserInfo：凭证里缓存了 nick/logo 就不发请求", async () => {
    const { provider, calls } = createTx([]);
    const user = await provider.getUserInfo({
        payload: {
            cookie: `qqmusic_key=${WX_KEY}; p_skey=S`,
            musicId: "12345",
            musicKey: WX_KEY,
            nick: "小明",
            logo: "https://a/b.jpg",
        },
    });
    assert.equal(user.nickname, "小明");
    assert.equal(user.avatarUrl, "https://a/b.jpg");
    assert.equal(user.userId, "12345");
    assert.equal(calls.length, 0, "有缓存就不该再请求");
});

test("tx getUserInfo：GetHomepageHeader 拒绝（500003）时返回空昵称，不抛错也不编造", async () => {
    const { provider, calls } = createTx([{ data: { req: { code: 500003, subcode: 860100005 } } }]);
    const user = await provider.getUserInfo({
        payload: { cookie: `qqmusic_key=${WX_KEY}; wxuin=1152921505239360319` },
    });
    assert.equal(user.nickname, "", "平台不给昵称就留空（UI 回落「QQ音乐账号」）");
    assert.equal(user.userId, "1152921505239360319");
    assert.equal(calls.length, 1);
    const body = calls[0].body as { comm: Record<string, unknown>; req: { method: string } };
    assert.equal(body.req.method, "GetHomepageHeader");
    assert.equal(body.comm.authst, WX_KEY, "用户信息也要用 authst comm");
});

test("tx getUserInfo：BaseInfo 里有值时才取昵称/头像", async () => {
    const { provider } = createTx([
        {
            data: {
                req: {
                    code: 0,
                    data: { Info: { BaseInfo: { Nick: "小明", HeadPic: "https://a/b.jpg", Gender: 1 } } },
                },
            },
        },
    ]);
    const user = await provider.getUserInfo({
        payload: { cookie: `qqmusic_key=${WX_KEY}; wxuin=1` },
    });
    assert.equal(user.nickname, "小明");
    assert.equal(user.avatarUrl, "https://a/b.jpg");
});

test("tx checkLogin：req.code 0=valid / 1000|500003|80030=expired / 其它=unknown", async () => {
    const credential = { payload: { cookie: `qqmusic_key=${WX_KEY}; wxuin=1` } };

    const valid = createTx([{ data: { req: { code: 0, data: {} } } }]);
    assert.equal(await valid.provider.checkLogin(credential), "valid");
    // 判据必须落在「能区分真假票据」的接口上（GetPlaylistByUin 连伪造 key 都返回 0）
    const body = valid.calls[0].body as { req: { module: string; method: string } };
    assert.equal(body.req.module, "music.musicasset.PlaylistFavRead");
    assert.equal(body.req.method, "GetPlaylistFavList");

    for (const code of [1000, 500003, 80030]) {
        const expired = createTx([{ data: { req: { code } } }]);
        assert.equal(await expired.provider.checkLogin(credential), "expired", `${code} 判过期`);
    }

    const unknown = createTx([{ data: { req: { code: 40000 } } }]);
    assert.equal(await unknown.provider.checkLogin(credential), "unknown");
});

test("tx checkLogin：缺 cookie / musicId / musicKey → 直接 expired，不发请求", async () => {
    const { provider, calls } = createTx([]);
    assert.equal(await provider.checkLogin({ payload: { cookie: "", musicId: "1", musicKey: "k" } }), "expired");
    assert.equal(await provider.checkLogin({ payload: { cookie: "qqmusic_key=k", musicId: "", musicKey: "" } }), "expired");
    assert.equal(calls.length, 0);
});

test("tx checkLogin：换票后的真实 cookie 能自己解析出 musicId/musicKey（不依赖 payload 字段）", async () => {
    const { provider, calls } = createTx([{ data: { req: { code: 0, data: {} } } }]);
    const verdict = await provider.checkLogin({
        payload: { cookie: `qqmusic_key=${WX_KEY}; qm_keyst=${WX_KEY}; wxuin=1152921505239360319` },
    });
    assert.equal(verdict, "valid");
    const body = calls[0].body as { comm: Record<string, unknown> };
    assert.equal(body.comm.uid, "1152921505239360319");
    assert.equal(body.comm.authst, WX_KEY);
});

// ---------------------------------------------------------------------------
// qishui checkLogin（W4：真实服务端校验 + 失败分级）
// ---------------------------------------------------------------------------

/**
 * 造一个按脚本回结果的汽水桥，并记录 provider 发过来的请求。
 *
 * @param handler 收到请求后回什么（可抛异常模拟网络错误）
 * @returns `{ bridge, calls }`
 */
function createQishuiBridge(
    handler: (
        operation: string,
        params?: Record<string, unknown>,
    ) => Promise<IProviderBridgeResult>,
): {
    bridge: IProviderBridge;
    calls: Array<{ operation: string; params?: Record<string, unknown> }>;
} {
    const calls: Array<{ operation: string; params?: Record<string, unknown> }> = [];
    const bridge: IProviderBridge = {
        request: async <T>(operation: string, params?: Record<string, unknown>) => {
            calls.push({ operation, params });
            return (await handler(operation, params)) as IProviderBridgeResult<T>;
        },
    };
    return { bridge, calls };
}

/**
 * 造汽水明文凭证（形状与 `readSession` 要求一致：必须带 `userId`）。
 *
 * @param extra 额外字段（例如已过期的 `expiresAt`）
 * @returns 明文凭证
 */
function qishuiCredential(extra: Record<string, unknown> = {}): {
    payload: Record<string, string>;
} {
    return {
        payload: {
            session: JSON.stringify({ deviceId: "device-1", userId: "user-1", ...extra }),
        },
    };
}

test("qishui checkLogin：服务端明确 auth-required → expired（确实掉登录才踢下线）", async () => {
    const { bridge, calls } = createQishuiBridge(async () => ({
        ok: false,
        error: { code: "auth-required", message: "未登录" },
    }));
    const provider = new QishuiProvider({ bridge });

    assert.equal(await provider.checkLogin(qishuiCredential()), "expired");
    // 判据必须落在「拉我喜欢」同源的轻量接口上，且只要 1 条
    assert.equal(calls.length, 1);
    assert.equal(calls[0].operation, "user_playlists");
    assert.deepEqual(calls[0].params, { limit: 1, offset: 0 });
});

test("qishui checkLogin：网络异常 / 限流 / 其它失败码 → unknown（绝不误掉登录）", async () => {
    const throwing = createQishuiBridge(async () => {
        throw new Error("ECONNRESET");
    });
    assert.equal(
        await new QishuiProvider({ bridge: throwing.bridge }).checkLogin(qishuiCredential()),
        "unknown",
    );

    for (const code of ["rate-limited", "timeout", "upstream-5xx", "unknown"]) {
        const failing = createQishuiBridge(async () => ({
            ok: false,
            error: { code, message: "临时失败" },
        }));
        assert.equal(
            await new QishuiProvider({ bridge: failing.bridge }).checkLogin(qishuiCredential()),
            "unknown",
            `${code} 不能被判成过期`,
        );
    }
});

test("qishui checkLogin：服务端 ok → valid", async () => {
    const { bridge, calls } = createQishuiBridge(async () => ({ ok: true, data: { playlist: [] } }));
    const provider = new QishuiProvider({ bridge });

    assert.equal(await provider.checkLogin(qishuiCredential()), "valid");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].operation, "user_playlists");
});

test("qishui checkLogin：解不出 session → expired，且不发任何请求", async () => {
    const { bridge, calls } = createQishuiBridge(async () => {
        throw new Error("不该被调用");
    });
    const provider = new QishuiProvider({ bridge });

    assert.equal(await provider.checkLogin({ payload: {} }), "expired");
    assert.equal(
        await provider.checkLogin({ payload: { session: "not-a-json" } }),
        "expired",
    );
    assert.equal(calls.length, 0);
});

test("qishui checkLogin：桥不可用 → unknown（不是 expired）", async () => {
    // 单测环境没有主进程装配，`resolveProviderBridge` 会回落 null；
    // 显式传 `bridge: null` 才能精确命中「桥缺失」这条分支。
    const provider = new QishuiProvider({ bridge: null });
    assert.equal(await provider.checkLogin(qishuiCredential()), "unknown");
});
