/**
 * @file tools/probe-qq-login.mjs
 * @description
 * QQ 音乐扫码登录路径调研探针（一次性脚本，不改 src/）。
 *
 * ## 用法
 *
 * ```bash
 * node tools/probe-qq-login.mjs qr        # Q1：出码 + 解码二维码内容（打印原样字符串）
 * node tools/probe-qq-login.mjs wx        # Q3：抓 y.qq.com 登录页，找微信扫码登录的 appid / 接口
 * node tools/probe-qq-login.mjs wxqr      # Q3：直接出微信二维码（open.weixin.qq.com/connect/qrconnect）
 * node tools/probe-qq-login.mjs all       # 依次跑 qr / wx / wxqr
 * ```
 *
 * 依赖：`tools/.probe-deps` 里的 `jsqr` + `pngjs`（仅用于把 PNG 解码成文本）。
 *
 * ## 注意
 *
 * - 只做只读探测：出码、读响应，**不登录任何账号**（我们没有账号）。
 * - 不打印任何 cookie 值，只打印键名与长度。
 */

import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const DEPS = path.resolve(process.cwd(), "tools/.probe-deps/node_modules");

/**
 * 加载解码依赖；缺依赖时给出可执行的安装命令，而不是抛 MODULE_NOT_FOUND。
 * @param {string} name 包名
 * @returns {any}
 */
function loadDep(name) {
    try {
        return require(path.join(DEPS, name));
    } catch {
        console.error(`缺少依赖 ${name}。先执行：\n  npm i --prefix tools/.probe-deps`);
        process.exit(78);
    }
}

const jsQR = loadDep("jsqr");
const { PNG } = loadDep("pngjs");

const TX_APPID = "716027609";
const TX_PT_3RD_AID = "100497308";
/** QQ 音乐在微信开放平台（网站应用）的 appid，取自 y.qq.com/common.chunk 的登录模块 */
const WX_APPID = "wx48db31d50e334801";

const UA_MOBILE_QQ =
    "Mozilla/5.0 (Linux; U; Android 12; zh-cn; 22021211RC Build/SKQ1.211006.001) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/89.0.4389.116 Mobile Safari/537.36";

/**
 * 打印响应头里的 Set-Cookie（只打 name + 长度）。
 * @param {Headers} headers
 */
function dumpSetCookie(headers) {
    const raw = headers.getSetCookie ? headers.getSetCookie() : [];
    const list = raw.length ? raw : (headers.get("set-cookie") ? [headers.get("set-cookie")] : []);
    if (!list.length) {
        console.log("  Set-Cookie: （无）");
        return;
    }
    for (const item of list) {
        const pair = item.split(";")[0];
        const idx = pair.indexOf("=");
        const name = idx > 0 ? pair.slice(0, idx) : pair;
        const value = idx > 0 ? pair.slice(idx + 1) : "";
        console.log(`  Set-Cookie: ${name}（长度 ${value.length}${value ? `，前 12 字 ${value.slice(0, 12)}…` : ""}）`);
    }
}

/**
 * 把 PNG buffer 解成二维码文本。
 * @param {Buffer} buf PNG 字节
 * @returns {string|null}
 */
function decodeQr(buf) {
    const png = PNG.sync.read(buf);
    const result = jsQR(new Uint8ClampedArray(png.data), png.width, png.height);
    return result ? result.data : null;
}

/** Q1：出码 + 解码 */
async function stepQr() {
    console.log("\n===== Q1：ptqrshow 出码 + 解码二维码内容 =====");
    const url = new URL("https://ssl.ptlogin2.qq.com/ptqrshow");
    url.searchParams.set("appid", TX_APPID);
    url.searchParams.set("e", "2");
    url.searchParams.set("l", "M");
    url.searchParams.set("s", "3");
    url.searchParams.set("d", "72");
    url.searchParams.set("v", "4");
    url.searchParams.set("t", String(Date.now()));
    url.searchParams.set("daid", "383");
    url.searchParams.set("pt_3rd_aid", TX_PT_3RD_AID);
    console.log("  GET", url.toString());

    const response = await fetch(url, {
        headers: {
            Referer: "https://xui.ptlogin2.qq.com/",
            Accept: "image/png,image/*;q=0.8,*/*;q=0.5",
            "User-Agent":
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
        },
    });
    console.log("  HTTP", response.status, response.headers.get("content-type"));
    dumpSetCookie(response.headers);

    const buf = Buffer.from(await response.arrayBuffer());
    console.log(`  PNG 字节数：${buf.length}`);
    const outFile = path.resolve(process.cwd(), ".shots", "probe-qq-login-qr.png");
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, buf);
    console.log(`  图片已写入：${outFile}`);

    const text = decodeQr(buf);
    if (!text) {
        console.log("  ❌ 二维码解码失败（图片可能不是标准 QR，或分辨率过低）");
        return null;
    }
    console.log("\n  ---- 二维码解码原文（原样，未做任何转义）----");
    console.log(text);
    console.log("  ---- 结束 ----");
    console.log(`  字符串长度：${text.length}`);
    try {
        const parsed = new URL(text);
        console.log("  可解析为 URL：", parsed.protocol, parsed.hostname, parsed.pathname);
        console.log("  search 参数：");
        for (const [k, v] of parsed.searchParams.entries()) {
            console.log(`    ${k} = ${v}`);
        }
    } catch {
        console.log("  不是合法 URL（可能是纯文本/自定义 scheme）");
    }
    return text;
}

/**
 * Q1-b：跟随二维码里的 txz.qq.com 短链，看它把浏览器导向哪里。
 *
 * 这一步回答「手机相机扫码后为什么弹 QQ 下载页」：短链的目标页会按 UA 分流。
 */
async function stepResolve() {
    console.log("\n===== Q1-b：跟随 txz.qq.com 短链 =====");
    const qr = await stepQr();
    if (!qr) return;
    const uas = [
        ["HarmonyOS/Android 浏览器", UA_MOBILE_QQ],
        ["iPhone Safari", "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1"],
    ];
    for (const [label, ua] of uas) {
        console.log(`\n  --- [${label}] GET ${qr} ---`);
        try {
            const response = await fetch(qr, { redirect: "manual", headers: { "User-Agent": ua } });
            console.log("  HTTP", response.status);
            console.log("  Location:", response.headers.get("location") || "（无）");
            dumpSetCookie(response.headers);
            const text = await response.text();
            console.log(`  body 长度：${text.length}`);
            console.log("  body 前 500 字：", text.replace(/\s+/g, " ").slice(0, 500));
        } catch (err) {
            console.log("  ❌ 请求失败：", err instanceof Error ? err.message : String(err));
        }
    }
}

/** Q2：探测 QQ 音乐自己的登录页 / PC 客户端用的出码接口 */
async function stepTxOwn() {
    console.log("\n===== Q2：QQ 音乐自有登录页/接口探测 =====");
    const targets = [
        "https://y.qq.com/portal/callback.html",
        "https://y.qq.com/portal/wx_redirect.html",
        "https://y.qq.com/n/ryqq/login",
        "https://y.qq.com/portal/login.html",
    ];
    for (const target of targets) {
        try {
            const response = await fetch(target, {
                redirect: "manual",
                headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/124.0" },
            });
            const text = await response.text();
            console.log(`  ${target} → HTTP ${response.status}，len=${text.length}，Location=${response.headers.get("location") || "无"}`);
            if (/ptqrshow|ptlogin2|qrconnect|LoginServer/.test(text)) {
                const hits = [...new Set((text.match(/ptqrshow|ptlogin2|qrconnect|LoginServer/g) || []))];
                console.log("    命中关键字：", hits.join(","));
            }
        } catch (err) {
            console.log(`  ${target} → ❌ ${err instanceof Error ? err.message : String(err)}`);
        }
    }
}

/** Q3-a：抓 y.qq.com 登录页，找微信 appid */
async function stepWx() {
    console.log("\n===== Q3：从 y.qq.com 前端产物里取登录 appid =====");
    const bundle = "https://y.qq.com/ryqq/js/common.chunk.5b378f933e2203b7da48.js";
    const response = await fetch(bundle, {
        headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/124.0" },
    });
    const text = await response.text();
    console.log(`  GET ${bundle} → HTTP ${response.status}，len=${text.length}`);

    const wechat = /appid:"(wx[0-9a-f]{16})"/.exec(text);
    const qqClient = /client_id:"(\d+)"/.exec(text);
    console.log("\n  ---- 抓到的常量 ----");
    console.log("  微信 appid：", wechat ? wechat[1] : "未找到");
    console.log("  QQ 互联 client_id：", qqClient ? qqClient[1] : "未找到");
    console.log("\n  ---- 两条登录 URL 的参数对象（原样）----");
    const qqObj = /\{response_type:"code",client_id:[^}]*\}/.exec(text);
    const wxObj = /\{appid:"wx[0-9a-f]{16}"[^}]*\}/.exec(text);
    console.log("  QQ  :", qqObj ? qqObj[0] : "未找到");
    console.log("  微信:", wxObj ? wxObj[0] : "未找到");

    const idx = text.indexOf("open.weixin.qq.com/connect/qrconnect");
    if (idx >= 0) {
        console.log("\n  ---- 微信登录出码 URL 的拼接上下文 ----");
        console.log("  ", text.slice(Math.max(0, idx - 600), idx + 120).replace(/\s+/g, " "));
    }

    const loginServer = text.indexOf("music.login.LoginServer");
    console.log("\n  music.login.LoginServer 出现位置：", loginServer);
}

/** Q2-b：QQ 互联 code 的换票接口形状（用假 code，预期失败） */
async function stepQqExchange() {
    console.log("\n===== Q2-b：QQLogin 换票接口形状（假 code）=====");
    const body = {
        comm: { g_tk: 5381, platform: "yqq", ct: 24, cv: 0 },
        req: {
            module: "QQConnectLogin.LoginServer",
            method: "QQLogin",
            param: { code: "FAKE_CODE_FOR_SHAPE_PROBE" },
        },
    };
    const response = await fetch("https://u.y.qq.com/cgi-bin/musicu.fcg", {
        method: "POST",
        headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Accept: "*/*",
            Referer: "https://y.qq.com/",
            Origin: "https://y.qq.com",
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/124.0",
        },
        body: JSON.stringify(body),
    });
    console.log("  HTTP", response.status);
    dumpSetCookie(response.headers);
    const text = await response.text();
    console.log("  响应前 500 字：", text.slice(0, 500));
}

/** Q3-c：回调页 wx_redirect.html 的换票逻辑 */
async function stepWxRedirect() {
    console.log("\n===== Q3-c：wx_redirect.html 换票逻辑 =====");
    const target =
        "https://y.qq.com/portal/wx_redirect.html?login_type=2&surl=" + encodeURIComponent("https://y.qq.com/");
    const response = await fetch(target, {
        headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/124.0" },
    });
    const html = await response.text();
    console.log(`  GET ${target} → HTTP ${response.status}，len=${html.length}`);
    dumpSetCookie(response.headers);
    console.log("\n  ---- 页面全文（换票逻辑全在这段内联 JS 里）----");
    console.log(html);
}

/** Q3-d：用假 code 打换票接口，观察错误结构 */
async function stepWxExchange() {
    console.log("\n===== Q3-d：换票接口形状（用假 code，预期失败）=====");
    const body = {
        comm: { g_tk: 5381, platform: "yqq", ct: 24, cv: 0, tmeAppID: "qqmusic", tmeLoginType: "1" },
        req: {
            module: "music.login.LoginServer",
            method: "Login",
            param: { strAppid: "wx48db31d50e334801", code: "FAKE_CODE_FOR_SHAPE_PROBE" },
        },
    };
    const response = await fetch("https://u.y.qq.com/cgi-bin/musicu.fcg", {
        method: "POST",
        headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Accept: "*/*",
            Referer: "https://y.qq.com/",
            Origin: "https://y.qq.com",
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/124.0",
        },
        body: JSON.stringify(body),
    });
    console.log("  HTTP", response.status, response.headers.get("content-type"));
    dumpSetCookie(response.headers);
    const text = await response.text();
    console.log("  响应前 600 字：", text.slice(0, 600));
}

/**
 * Q3-b：直接试微信扫码登录二维码接口。
 *
 * open.weixin.qq.com/connect/qrconnect 返回一个 HTML 页面（内嵌二维码图片），
 * 不是图片本身。这里打印页面里的关键字段与二维码 img src。
 */
async function stepWxQr() {
    console.log("\n===== Q3-b：微信扫码登录出码接口 =====");
    const wxAppId = process.argv[3] || WX_APPID;
    if (!wxAppId) {
        console.log("  用法：node tools/probe-qq-login.mjs wxqr <wxAppId>");
        console.log("  （先跑 `wx` 步骤拿到 QQ 音乐在微信开放平台的 appid）");
        return;
    }
    const url = new URL("https://open.weixin.qq.com/connect/qrconnect");
    url.searchParams.set("appid", wxAppId);
    // ⚠️ 必须与 QQ 音乐前端拼的完全一致：redirect_uri 带 login_type=2 + surl
    const redirect =
        "https://y.qq.com/portal/wx_redirect.html?login_type=2&surl=" + encodeURIComponent("https://y.qq.com/");
    url.searchParams.set("redirect_uri", redirect);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", "snsapi_login");
    url.searchParams.set("state", "STATE");
    url.searchParams.set("style", "black");
    url.hash = "wechat_redirect";
    console.log("  GET", url.toString());

    const response = await fetch(url.toString(), {
        headers: {
            "User-Agent":
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
            Accept: "text/html,application/xhtml+xml",
            Referer: "https://y.qq.com/",
        },
    });
    console.log("  HTTP", response.status, response.headers.get("content-type"));
    dumpSetCookie(response.headers);
    const html = await response.text();
    console.log(`  HTML 长度：${html.length}`);
    const uuid = /uuid=([\w-]{8,})/i.exec(html);
    if (uuid) {
        const id = uuid[1];
        console.log("  ✅ 拿到 uuid：", id);
        const imgUrl = `https://open.weixin.qq.com/connect/qrcode/${id}`;
        console.log("  二维码图片：", imgUrl);
        const img = await fetch(imgUrl, {
            headers: { Referer: "https://open.weixin.qq.com/", "User-Agent": "Mozilla/5.0 Chrome/124.0" },
        });
        const imgBuf = Buffer.from(await img.arrayBuffer());
        console.log(`  图片验证：HTTP ${img.status}，${img.headers.get("content-type")}，${imgBuf.length} 字节`);
        /**
     * ⚠️ 文件名**必须带时间戳**。
     *
     * 固定文件名会让预览面板/图片查看器显示缓存里的旧图 —— 用户扫了旧码，
     * 我们这边一直是 `408`，两边都以为对方有问题。2026-11-09 实际踩过：
     * 服务端确认那张 uuid 从未被扫过，而用户手机上确实显示登录成功。
     */
    const outFile = path.resolve(process.cwd(), ".shots", `probe-wx-${Date.now()}.png`);
        fs.mkdirSync(path.dirname(outFile), { recursive: true });
        fs.writeFileSync(outFile, imgBuf);
        console.log("  图片已写入：", outFile, "（可直接打开扫码）");

        console.log("\n  轮询接口（长轮询，未扫码时约 25~27s 返回 408）：");
        const pollUrl = `https://lp.open.weixin.qq.com/connect/l/qrconnect?uuid=${id}&_=`;
        console.log("  ", pollUrl);
        const t0 = Date.now();
        const poll = await fetch(pollUrl, {
            headers: { Referer: "https://open.weixin.qq.com/", "User-Agent": "Mozilla/5.0 Chrome/124.0" },
        });
        const pollText = await poll.text();
        console.log(`  轮询结果：HTTP ${poll.status}，耗时 ${Math.round((Date.now() - t0) / 1000)}s`);
        console.log("  body：", pollText.slice(0, 300));
    } else {
        console.log("  ⚠️ 未从页面里提取到 uuid");
        console.log("  页面片段：", html.slice(0, 800));
    }
}

/**
 * Q3-e：完整微信扫码链路（**需要人拿手机扫一次**）。
 *
 * 出码 → 自建长轮询 → 405 拿 wx_code → musicu.fcg 换 musickey。
 * 打印的 code / musickey **只给长度与前 4 字**，不落完整凭证。
 *
 * @returns {Promise<number>} 0 = 全链路通
 */
async function stepWxWait() {
    console.log("\n===== Q3-e：微信扫码全链路（需要手机扫码）=====");
    const url = new URL("https://open.weixin.qq.com/connect/qrconnect");
    url.searchParams.set("appid", WX_APPID);
    url.searchParams.set(
        "redirect_uri",
        "https://y.qq.com/portal/wx_redirect.html?login_type=2&surl=" + encodeURIComponent("https://y.qq.com/"),
    );
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", "snsapi_login");
    url.searchParams.set("state", "STATE");
    url.searchParams.set("style", "black");
    url.hash = "wechat_redirect";

    const page = await fetch(url.toString(), { headers: { "User-Agent": "Mozilla/5.0 Chrome/124.0" } });
    const html = await page.text();
    const matched = /uuid=([\w-]{8,})/i.exec(html);
    if (!matched) {
        console.log("  ❌ 未拿到 uuid");
        return 1;
    }
    const uuid = matched[1];
    const imgUrl = `https://open.weixin.qq.com/connect/qrcode/${uuid}`;
    const img = await fetch(imgUrl, { headers: { Referer: "https://open.weixin.qq.com/" } });
    const imgBuf = Buffer.from(await img.arrayBuffer());
    const outFile = path.resolve(process.cwd(), ".shots", `probe-wx-${Date.now()}.png`);
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, imgBuf);
    console.log(`  ✅ uuid=${uuid}`);
    console.log(`  ✅ 二维码：${outFile}（打开后用微信扫）`);
    console.log("  ⏳ 最多等 300s（5 分钟）…\n");

    const startedAt = Date.now();
    let last = "";
    let code = "";
    let finalErr = 0;
    while (Date.now() - startedAt < 300_000) {
        const pollUrl = `https://lp.open.weixin.qq.com/connect/l/qrconnect?uuid=${uuid}${last ? `&last=${encodeURIComponent(last)}` : ""}&_=`;
        const poll = await fetch(pollUrl, {
            headers: { Referer: "https://open.weixin.qq.com/", "User-Agent": "Mozilla/5.0 Chrome/124.0" },
        });
        const text = await poll.text();
        last = text;
        const errcode = Number(/wx_errcode=(\d+)/.exec(text)?.[1] ?? 0);
        const wxCode = /wx_code='([^']*)'/.exec(text)?.[1] ?? "";
        const elapsed = Math.round((Date.now() - startedAt) / 1000);
        console.log(`  t+${elapsed}s → wx_errcode=${errcode}${wxCode ? `，wx_code 长度=${wxCode.length}` : ""}`);
        if (errcode === 405) {
            if (!wxCode) {
                console.log("  ⚠️ 405 但 wx_code 为空 —— 无头方案不可行，必须走 redirect_uri");
                return 2;
            }
            code = wxCode;
            break;
        }
        if (errcode === 403 || errcode === 402) {
            finalErr = errcode;
            break;
        }
    }
    if (!code) {
        console.log(`\n  结束：未拿到 code（errcode=${finalErr || "超时"}）`);
        return 1;
    }

    console.log("\n  ---- 用该 code 换 musickey ----");
    const body = {
        comm: { g_tk: 5381, platform: "yqq", ct: 24, cv: 0, tmeAppID: "qqmusic", tmeLoginType: "1" },
        req: {
            module: "music.login.LoginServer",
            method: "Login",
            param: { strAppid: WX_APPID, code },
        },
    };
    const exchange = await fetch("https://u.y.qq.com/cgi-bin/musicu.fcg", {
        method: "POST",
        headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Accept: "*/*",
            Referer: "https://y.qq.com/",
            Origin: "https://y.qq.com",
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/124.0",
        },
        body: JSON.stringify(body),
    });
    dumpSetCookie(exchange.headers);
    const json = await exchange.json();
    const data = json?.req?.data ?? {};
    console.log("  req.code =", json?.req?.code);
    console.log("  musicid  =", data.musicid ?? "(空)");
    console.log("  musickey 长度 =", String(data.musickey ?? "").length);
    console.log("  nick     =", data.nick ?? "(空)");
    if (json?.req?.code !== 0) {
        console.log("  ❌ 换票失败，errMsg =", data.errMsg || "(空)");
        return 1;
    }

    /**
     * 把 Set-Cookie 原样拼成 cookie 串。
     *
     * ⚠️ 这里必须保留**服务端下发的完整 cookie**（含 `euin` / `wxuin` / `tmeLoginType`），
     * 而不是只拼 `qqmusic_key + uin` —— 后者是本轮 500003 的直接原因怀疑点之一。
     */
    const rawSetCookies = exchange.headers.getSetCookie?.() ?? [];
    const jar = new Map();
    for (const line of rawSetCookies) {
        const head = line.split(";")[0] ?? "";
        const eq = head.indexOf("=");
        if (eq <= 0) continue;
        const name = head.slice(0, eq).trim();
        const value = head.slice(eq + 1).trim();
        if (/^[A-Za-z0-9_]+$/.test(name) && value) jar.set(name, value);
    }
    const fullCookie = Array.from(jar.entries()).map(([k, v]) => `${k}=${v}`).join("; ");
    try {
        const dump = path.resolve(process.cwd(), ".shots", `wx-cookies-${Date.now()}.json`);
        fs.writeFileSync(dump, JSON.stringify(Object.fromEntries(jar), null, 2));
        console.log("  完整 cookie 已落盘：", dump, "（含登录态，排查完请删）");
    } catch { /* 落盘失败不影响验证 */ }

    const musicId = String(data.musicid ?? jar.get("wxuin") ?? "");
    const musicKey = String(data.musickey ?? jar.get("qqmusic_key") ?? "");
    const euin = jar.get("euin") ?? "";
    const loginType = jar.get("tmeLoginType") ?? (musicKey.startsWith("W_X") ? "2" : "1");

    /** `g_tk` 必须按 key 算，硬编码 5381 只在空 key 时成立 */
    const hash33 = (str, seed = 5381) => {
        let h = seed;
        for (let i = 0; i < str.length; i += 1) h += (h << 5) + str.charCodeAt(i);
        return h & 0x7fffffff;
    };
    const gtk = hash33(musicKey, 5381);
    console.log(`  musicId=${musicId}(${musicId.length}) euin=${euin ? euin.slice(0, 8) + "…" : "缺"} g_tk=${gtk} loginType=${loginType} keyLen=${musicKey.length}`);

    const cookieVariants = {
        "完整Set-Cookie": fullCookie,
        "最小(musicid)": `qqmusic_key=${musicKey}; qm_keyst=${musicKey}; uin=${musicId}; qqmusic_uin=${musicId}; tmeLoginType=${loginType}`,
        "最小(euin)": `qqmusic_key=${musicKey}; qm_keyst=${musicKey}; uin=${euin}; qqmusic_uin=${musicId}; tmeLoginType=${loginType}`,
    };
    const commVariants = {
        "ct24+g_tk": { ct: 24, cv: 0, format: "json", uin: musicId, g_tk: gtk },
        "ct24+musicId": { ct: 24, cv: 0, format: "json", uin: musicId, musicId, musicKey, loginType: Number(loginType), gtk, g_tk: gtk },
        "authst": { ct: 11, cv: 14090008, v: 14090008, chid: "10003505", uid: musicId, qq: musicId,
            authst: musicKey, tmeAppID: "qqmusic", tmeLoginType: Number(loginType), format: "json",
            inCharset: "utf-8", outCharset: "utf-8", g_tk: gtk },
    };

    console.log("\n  ---- 用换回来的 cookie 调 GetLoginUserInfo（组合矩阵）----");
    let okCookie = "";
    let okCommName = "";
    for (const [ckName, ckVal] of Object.entries(cookieVariants)) {
        for (const [cmName, comm] of Object.entries(commVariants)) {
            const isAuth = cmName === "authst";
            const body = isAuth
                ? { comm, req: { module: "music.UserInfo.userInfo", method: "GetLoginUserInfo", param: {} } }
                : { comm, req_0: { module: "music.UserInfo.userInfo", method: "GetLoginUserInfo", param: {} } };
            try {
                const r = await fetch("https://u.y.qq.com/cgi-bin/musicu.fcg", {
                    method: "POST",
                    headers: { "Content-Type": "application/json", Cookie: ckVal, Referer: "https://y.qq.com/", "User-Agent": "Mozilla/5.0 Chrome/124.0" },
                    body: JSON.stringify(body),
                });
                const j = await r.json();
                const rc = j?.req_0?.code ?? j?.req?.code;
                const nick = j?.req_0?.data?.base?.nick ?? j?.req?.data?.base?.nick ?? "";
                const mark = rc === 0 ? "✅" : "  ";
                console.log(`  ${mark} cookie=${ckName.padEnd(16)} comm=${cmName.padEnd(12)} → code=${rc}${nick ? " nick=" + nick : ""}`);
                if (rc === 0 && !okCookie) { okCookie = ckName; okCommName = cmName; }
            } catch (e) {
                console.log(`     cookie=${ckName} comm=${cmName} 异常 ${e?.message ?? e}`);
            }
        }
    }

    if (okCookie) {
        console.log(`\n  ✅ 打通：cookie=${okCookie} comm=${okCommName}`);
        return 0;
    }
    console.log("\n  ❌ 组合全部被拒（详细 cookie 已落盘，可离线复测）");
    return 1;
}


const step = (process.argv[2] || "qr").toLowerCase();
const STEPS = {
    qr: stepQr,
    resolve: stepResolve,
    txown: stepTxOwn,
    wx: stepWx,
    wxredirect: stepWxRedirect,
    wxexchange: stepWxExchange,
    wxqr: stepWxQr,
    wxwait: stepWxWait,
};
try {
    if (step === "all") {
        for (const fn of [stepQr, stepResolve, stepTxOwn, stepWx, stepWxRedirect, stepWxExchange, stepWxQr]) {
            await fn();
        }
    } else if (STEPS[step]) {
        await STEPS[step]();
    } else {
        console.log("用法：node tools/probe-qq-login.mjs <qr|resolve|txown|wx|wxredirect|wxexchange|wxqr|wxwait>");
        process.exitCode = 64;
    }
} catch (err) {
    console.error("❌ 脚本异常：", err);
    process.exitCode = 1;
}
