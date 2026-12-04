/**
 * @file tools/probe-tx-login.mjs
 * @description
 * QQ 音乐「扫码登录」**端到端**验证脚本：出码 + 真实 MQTT 订阅 + 逐帧打印。
 *
 * ## 为什么要这个脚本
 *
 * 只出码、不订阅时，用户用 QQ音乐 App 扫码，手机会打开
 * `y.qq.com/m/client/qr_code_login/authorize.html?qrcode_id=...` 然后报
 * **「抱歉，出错了」**。推测原因是：服务端不认识这个 qrcode_id ——
 * 它需要客户端先用 MQTT CONNECT（`hashTag`/`userID` 都填 qrId）把这张码
 * **登记进一个活跃会话**，授权页才有东西可确认。
 *
 * 这个脚本就是用来证伪/证实那条推测的：出码后**立刻**建 MQTT 连接并订阅
 * `management.qrcode_login/<qrcodeID>`，然后看两件事：
 * 1. 手机上还报不报错；
 * 2. 终端能不能收到 `scanned` / `cookies` 推送。
 *
 * ## 用法
 *
 * ```bash
 * cd tools/.probe-deps && npm i mqtt     # 一次性
 * cd ../.. && node tools/probe-tx-login.mjs
 * ```
 *
 * 脚本会打印二维码文件路径，用手机扫那个 PNG。收到 `cookies` 后**只打印键名**，
 * 不打印凭据内容。
 *
 * ## 协议来源（都实测/反汇编过，不是猜的）
 *
 * - 出码：`musics.fcg?sign=<zzcSign>` + `music.login.LoginServer/CreateQRCode`
 * - 签名：`zzc` + 取位 + `base64(SHA1 字节 XOR 常量表)` + 取位（**不是** SHA1 hex）
 * - MQTT：标准 MQTT 5.0，`wss://mu.y.qq.com/ws/handshake`，subprotocol `mqtt`
 * - ⚠️ `messageType` 在 **MQTT 5 user property** 上（`userProperties.type`），
 *   **不在 payload JSON 里** —— 照旧报告写会一直读不到。
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

/**
 * 统一的时间戳后缀（与 tools/probe-login.ts 对齐：`yyMMdd-HHmmss`）。
 * @param {Date} [now] 可注入，便于测试
 * @returns {string} 例：`261109-194231`
 */
function stamp(now = new Date()) {
    const pad = (n) => String(n).padStart(2, "0");
    return `${String(now.getFullYear()).slice(2)}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

/** 依赖装在 `tools/.probe-deps`，不污染根 package.json */
function loadDep(name) {
    const localPath = path.join(process.cwd(), "tools", ".probe-deps", "node_modules", name);
    try {
        return require(localPath);
    } catch {
        try {
            return require(name);
        } catch {
            console.error(
                `\n缺少依赖 "${name}"。先执行：\n  cd tools/.probe-deps && npm i ${name}\n`,
            );
            process.exit(1);
        }
    }
}

/** 与 PC 客户端一致的 UA */
const UA =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

const PART_1_INDEXES = [23, 14, 6, 36, 16, 40, 7, 19];
const PART_2_INDEXES = [16, 1, 32, 12, 19, 27, 8, 5];
const SCRAMBLE_VALUES = [
    89, 39, 179, 150, 218, 82, 58, 252, 177, 52, 186, 123, 120, 64, 242, 133, 143, 161, 121, 179,
];

/** SHA1 十六进制（小写） */
function sha1Hex(text) {
    return crypto.createHash("sha1").update(Buffer.from(text, "utf8")).digest("hex");
}

/** 按索引取字符，越界取空串（index 40 就是靠这条才让签名是 45 位而不是 46 位） */
function pick(hash, indexes) {
    let out = "";
    for (const index of indexes) {
        out += index < hash.length ? hash[index] : "";
    }
    return out;
}

/** `zzcSign` —— 对**实际发出的 body 原文**计算 */
function zzcSign(payload) {
    const hash = sha1Hex(payload);
    const part1 = pick(hash, PART_1_INDEXES);
    const part2 = pick(hash, PART_2_INDEXES);

    const bytes = Buffer.alloc(SCRAMBLE_VALUES.length);
    for (let i = 0; i < SCRAMBLE_VALUES.length; i += 1) {
        bytes[i] = parseInt(hash.substring(i * 2, i * 2 + 2), 16) ^ SCRAMBLE_VALUES[i];
    }
    const b64 = bytes.toString("base64").replace(/[/+=]/g, "");
    return `zzc${part1}${b64}${part2}`.toLowerCase();
}

/** `txHash33`（seed 缺省 0；未登录时 g_tk 用 seed=5381 + 空串 = 5381） */
function txHash33(text, seed = 0) {
    let hash = seed;
    for (let i = 0; i < text.length; i += 1) {
        hash += (hash << 5) + text.charCodeAt(i);
        hash &= 0xffffffff;
    }
    return hash & 0x7fffffff;
}

const GTK = txHash33("", 5381);

/** comm 基线（键顺序即 stringify 顺序，签名依赖它） */
function buildComm() {
    return {
        ct: 23,
        cv: 0,
        platform: "yqq.json",
        uin: "0",
        g_tk: GTK,
        g_tk_new_20200303: GTK,
        format: "json",
        inCharset: "utf-8",
        outCharset: "utf-8",
        notice: 0,
        needNewCode: 0,
        tmeLoginType: 0,
        tmeAppID: "qqmusic",
    };
}

/**
 * 出码。
 *
 * 判成功**不能只看 code === 0** —— `param` 写错时同样返回 0，只是 `qrcode`
 * 缺失、`webConf` 变空。三条同时成立才算成功。
 *
 * @returns {Promise<{qrcode:string, qrcodeID:string, expiresIn:number}|null>}
 */
async function createQr() {
    /**
     * 两组 comm/param 组合（`TxAccountClient.#createQr` 里两个对象，谁进 comm
     * 谁进 param 从字节码读不出唯一解，只能 A/B 实测）：
     * - A：comm ct23/cv0，param ct11/cv20090008 → `webConf` 完整（"看起来更对"）
     * - B：反过来 → `webConf` 空
     *
     * ⚠️ 实测 A 组出的码：手机能读到、能显示账号，但**点确认后提示「登录失败」**。
     * 所以「webConf 完整」不代表这组身份是对的，用 `TX_VARIANT=B` 试另一组。
     */
    const variant = (process.env.TX_VARIANT || "A").toUpperCase();
    const comm = variant === "B"
        ? buildComm({ ct: 11, cv: 20090008, tmeAppID: "qqmusic" })
        : buildComm();
    const param = variant === "B"
        ? { ct: 23, cv: 0, tmeAppID: "qqmusic", tmeLoginType: 0 }
        : { tmeAppID: "qqmusic", ct: 11, cv: 20090008 };

    const body = {
        comm,
        req: { module: "music.login.LoginServer", method: "CreateQRCode", param },
    };
    console.log(`   变体：${variant}`);
    const payload = JSON.stringify(body);
    const sign = zzcSign(payload);
    const url = `https://u.y.qq.com/cgi-bin/musics.fcg?sign=${encodeURIComponent(sign)}`;

    console.log("① 出码…");
    const response = await fetch(url, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Accept: "*/*",
            Referer: "https://y.qq.com/",
            Origin: "https://y.qq.com",
            "User-Agent": UA,
        },
        body: payload,
    });
    const json = JSON.parse(await response.text());
    const data = json?.req?.data ?? {};

    const qrcode = typeof data.qrcode === "string" ? data.qrcode : "";
    const qrcodeID = typeof data.qrcodeID === "string" ? data.qrcodeID : "";

    if (json?.req?.code !== 0 || !qrcode.startsWith("data:image/") || !qrcodeID) {
        console.error("  ❌ 出码失败", {
            topCode: json?.code,
            reqCode: json?.req?.code,
            hasQrcode: Boolean(qrcode),
            qrcodeIDLen: qrcodeID.length,
            webConfEmpty: !data.webConf,
        });
        return null;
    }

    const expiresIn = Number(data.expiresIn) || 900;
    console.log(`  ✅ qrcodeID 长度 ${qrcodeID.length}，有效期 ${expiresIn}s`);
    return { qrcode, qrcodeID, expiresIn };
}

/** 把 base64 dataURL 落盘 */
function saveQr(qrcode) {
    const base64 = qrcode.replace(/^data:image\/[a-z+]+;base64,/, "");
    const file = path.join(process.cwd(), ".shots", `login-tx-${stamp()}.png`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.from(base64, "base64"));
    return file;
}

/**
 * 打印 user properties 时脱敏（`accessToken` 是 JWT，不该进日志）。
 *
 * @param {Record<string, unknown>|undefined} props 属性
 * @returns {string}
 */
function safeProps(props) {
    if (!props) return "null";
    const copy = { ...props };
    for (const key of ["accessToken", "token", "authorization"]) {
        if (typeof copy[key] === "string" && copy[key].length > 12) {
            copy[key] = `${String(copy[key]).slice(0, 12)}…（已脱敏）`;
        }
    }
    return JSON.stringify(copy);
}

/**
 * 建一个 MQTT 客户端（同一轮重连要复用同一个 clientId）。
 *
 * @param {string} urlPath `/ws/handshake` 或 `/ws/handshake/<serverReference>`
 * @param {string} qrId 二维码 ID
 * @param {string} clientId 客户端 ID（重连时必须复用）
 * @returns {import("mqtt").MqttClient}
 */
function createClient(urlPath, qrId, clientId) {
    const mqtt = loadDep("mqtt");
    return mqtt.connect(`wss://mu.y.qq.com${urlPath}`, {
        protocolId: "MQTT",
        protocolVersion: 5,
        clean: true,
        keepalive: 45,
        clientId,
        reconnectPeriod: 0,
        connectTimeout: 10_000,
        wsOptions: {
            headers: {
                Origin: "https://y.qq.com",
                Referer: "https://y.qq.com/",
                "User-Agent": UA,
            },
        },
        properties: {
            authenticationMethod: "pass",
            userProperties: {
                tmeAppID: "qqmusic",
                business: "management",
                hashTag: qrId,
                clientTag: "management.user",
                userID: qrId,
            },
        },
    });
}

/**
 * 连一次并等 CONNACK。
 *
 * @param {string} urlPath 路径
 * @param {string} qrId 二维码 ID
 * @param {string} clientId 客户端 ID
 * @returns {Promise<{client: any, connack: any}>} 首个 CONNACK（超时则为 null）
 */
async function connectOnce(urlPath, qrId, clientId) {
    const client = createClient(urlPath, qrId, clientId);
    const connack = await new Promise((resolve) => {
        const timer = setTimeout(() => resolve(null), 11_000);
        client.on("packetreceive", (packet) => {
            if (packet.cmd !== "connack") return;
            clearTimeout(timer);
            resolve(packet);
        });
        client.on("error", () => {
            /* Server moved 会以 error 抛出，这里吞掉，统一看 CONNACK */
        });
        client.on("close", () => {
            setTimeout(() => resolve(null), 100);
        });
    });
    return { client, connack };
}

/**
 * 建立 MQTT 连接并订阅。
 *
 * ## ⚠️ 必须处理 `Server moved`（实测踩坑）
 *
 * 直连 `/ws/handshake` 时，服务端经常回 **CONNACK reasonCode = 157（0x9D Server moved）**，
 * 并在 `properties.serverReference` 里给出目标节点（如 `11.168.20.203:29001`）。
 * 必须**复用同一个 clientId**、把路径改成 **`/ws/handshake/<serverReference>`** 再连一次 ——
 * 实测替换最后一段（`/ws/<ref>`）会直接断连、拿不到 CONNACK；**追加**才通。
 * 重定向后 CONNACK 的 `server` 会变成对应节点，再订阅即 `SUBACK granted [0]`。
 *
 * 偶尔首次就 `reasonCode = 0`，所以两条路都要走。
 *
 * @param {string} qrId 二维码 ID
 * @param {number} expiresIn 秒
 * @returns {Promise<{client:any, subscribed:boolean, gotCredential:boolean, sawMessage:boolean}>}
 */
async function subscribe(qrId, expiresIn) {
    const topic = `management.qrcode_login/${qrId}`;
    const clientId = `${Date.now()}${1000 + Math.floor(Math.random() * 9000)}`;
    let state = { subscribed: false, gotCredential: false, sawMessage: false, done: false };

    console.log(`② 连接 MQTT（clientId=${clientId}）`);

    // ── 握手：最多 3 次重定向（与客户端一致） ──
    let path = "/ws/handshake";
    let client = null;
    for (let hop = 1; hop <= 3; hop += 1) {
        const { client: attemptClient, connack } = await connectOnce(path, qrId, clientId);
        const reason = connack?.reasonCode;
        console.log(
            `   第 ${hop} 跳 ${path} → CONNACK ${reason ?? "（无）"}` +
                (connack?.properties ? ` properties=${JSON.stringify(connack.properties)}` : ""),
        );

        if (reason === 0) {
            client = attemptClient;
            break;
        }
        const ref = connack?.properties?.serverReference;
        attemptClient.end(true);
        if (!ref) {
            console.error("  ❌ 没有 serverReference，握手失败");
            return state;
        }
        // 实测：追加而不是替换
        path = `${path}/${ref}`;
    }
    if (!client) {
        console.error("  ❌ 3 次重定向后仍未连上");
        return state;
    }

    // ── 订阅 ──
    const suback = await new Promise((resolve) => {
        const timer = setTimeout(() => resolve(null), 8_000);
        client.on("packetreceive", (packet) => {
            if (packet.cmd !== "suback") return;
            clearTimeout(timer);
            resolve(packet);
        });
        client.subscribe(
            topic,
            { qos: 0, properties: { userProperties: { authorization: "tmelogin", pubsub: "unicast" } } },
            (err) => {
                if (err) {
                    clearTimeout(timer);
                    resolve(null);
                }
            },
        );
    });
    state.subscribed = Array.isArray(suback?.granted) && suback.granted[0] < 0x80;
    console.log(
        `   订阅 ${state.subscribed ? "✅ 成功" : "❌ 失败"}：SUBACK granted=${JSON.stringify(suback?.granted ?? null)}`,
    );
    if (!state.subscribed) return state;

    // ── 逐帧打印 ──
    let sawScanned = false;
    client.on("message", async (receivedTopic, payload, packet) => {
        state.sawMessage = true;
        const userProps = packet?.properties?.userProperties;
        const type = userProps?.type;
        const text = Buffer.isBuffer(payload) ? payload.toString("utf8") : String(payload);

        // ⚠️ 实测：订阅成功后服务端会**每 ~2s 推一条 `type=scanned`**，
        // payload 是 {"appName":"QQ音乐","expiresIn":180,...}，userNick/userLogo 都是空。
        // 也就是说 `scanned` 是「码处于活跃可扫状态」的心跳，**不是「用户已扫码」**。
        // 这类重复帧只打点，避免刷屏。
        if (type === "scanned") {
            if (!sawScanned) {
                sawScanned = true;
                console.log("\n  📩 收到 PUBLISH（心跳帧）");
                console.log("     topic        :", receivedTopic === topic ? "（匹配）" : receivedTopic);
                console.log("     payloadType  :", typeof payload, Buffer.isBuffer(payload) ? "(Buffer)" : "");
                console.log("     userProps    :", safeProps(userProps), "← type 在这里");
                console.log("     packet keys  :", Object.keys(packet ?? {}).join(", "));
                console.log("     messageType  : scanned");
                console.log("     payload      :", text.slice(0, 200));
                console.log(
                    "     ℹ️ 注意：`scanned` 是**周期性心跳**（约 2s 一条），不代表用户已扫码；" +
                        "真正的绑定点是后面的 cookies。",
                );
            } else {
                process.stdout.write(".");
            }
            return;
        }

        console.log("\n  📩 收到 PUBLISH");
        console.log("     topic        :", receivedTopic, receivedTopic === topic ? "（匹配）" : "（⚠️ 不匹配）");
        console.log("     payloadType  :", typeof payload, Buffer.isBuffer(payload) ? "(Buffer)" : "");
        console.log("     payloadLen   :", text.length);
        console.log("     userProps    :", safeProps(userProps), "← type 在这里");
        console.log("     packet keys  :", Object.keys(packet ?? {}).join(", "));

        if (type === "cookies") {
            try {
                const json = JSON.parse(text);
                const cookies = json?.cookies ?? {};

                /**
                 * 帧里的每个值都是 `{ value, domain, expires, httpOnly, sameSite, secure, path }`
                 * 对象（2026-11-09 实测），直接当字符串用会得到 `[object Object]`。
                 */
                const readVal = (raw) => {
                    if (raw && typeof raw === "object") return String(raw.value ?? "");
                    return raw == null ? "" : String(raw);
                };
                const jar = {};
                for (const [k, v] of Object.entries(cookies)) {
                    const val = readVal(v);
                    if (k && val) jar[k] = val;
                }

                const musicId = (jar.qqmusic_uin || jar.musicid || "").replace(/^o/, "");
                const musicKey = jar.qqmusic_key || jar.qm_keyst || "";
                const loginType = jar.tmeLoginType || (musicKey.startsWith("W_X") ? 2 : 1);
                const mask = (v) => (v ? `${String(v).slice(0, 6)}…（${String(v).length}）` : "（空）");

                console.log("     🎉 cookies（已解包，值仍脱敏）");
                console.log("        键名        :", Object.keys(jar).join(", "));
                console.log("        qqmusic_uin :", musicId || "（缺）");
                console.log("        tmeLoginType:", loginType);
                console.log("        qqmusic_key :", mask(musicKey));

                // 落盘一份原始 payload 供排查（敏感，用完请删）
                try {
                    const dumpName = `.shots/tx-cookies-${stamp()}.json`;
                    fs.writeFileSync(dumpName, text, "utf8");
                    console.log("        原始 payload:", dumpName, "（含登录态，排查完请删除）");
                } catch { /* 落盘失败不影响自检 */ }

                /**
                 * 自检：拿到帧**立刻**打。`qqmusic_key_expiresIn` 实测只有 300 秒，
                 * 超过 5 分钟再测，结果一律是 500003，**不能作为判据**。
                 *
                 * 本轮重点：`uin` 到底该填什么。
                 * - `qqmusic_uin` 是 19 位整数（`1152921505239360319`），**不是 QQ 号**；
                 * - `euin` 是 `o` + base62 的 28 字符串，才是网页版 `uin=o...` 的形态。
                 * 两者都测，外加「不加 uin」作对照。
                 */
                const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
                const euin = jar.euin || "";
                const gtk = txHash33(musicKey, 5381);
                const baseCookie = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join("; ");
                const ckEu = `${baseCookie}; uin=${euin}; qqmusic_uin=${musicId}; qm_keyst=${musicKey}; tmeLoginType=${loginType}`;
                const ckId = `${baseCookie}; uin=${musicId}; qqmusic_uin=${musicId}; qm_keyst=${musicKey}; tmeLoginType=${loginType}`;
                const ckRaw = baseCookie;

                console.log("\n     🔬 自检（拿到帧立即打）：");
                console.log(`        euin=${euin ? euin.slice(0, 8) + "…(" + euin.length + ")" : "（帧里没有）"}  musicId=${musicId}(${musicId.length}位)`);

                const setCookies = [];
                const probeOnce = async (label, url, init) => {
                    try {
                        const r = await fetch(url, init);
                        const sc = r.headers.getSetCookie?.() ?? [];
                        if (sc.length) setCookies.push(`${label}: ${sc.map((c) => c.split("=")[0]).join(",")}`);
                        const j = await r.json();
                        const code = j?.req_0?.code ?? j?.req?.code ?? j?.code;
                        const nick = j?.data?.creator?.nick ?? j?.req_0?.data?.base?.nick ?? j?.req?.data?.base?.nick ?? "";
                        const mark = code === 0 ? "✅" : "  ";
                        console.log(`        ${mark} ${label.padEnd(34)} code=${code} sub=${j?.req_0?.subcode ?? j?.req?.subcode ?? "-"}${nick ? " nick=" + nick : ""}`);
                    } catch (e) { console.log(`           ${label} → 异常 ${e?.message ?? e}`); }
                };

                // comm 两种形状
                const commAuth = { ct: 11, cv: 14090008, v: 14090008, chid: "10003505", uid: musicId, qq: musicId,
                    authst: musicKey, tmeAppID: "qqmusic", tmeLoginType: Number(loginType), format: "json",
                    inCharset: "utf-8", outCharset: "utf-8", g_tk: gtk };

                for (const [ckName, ckVal] of [["uin=euin", ckEu], ["uin=musicId", ckId], ["无uin", ckRaw]]) {
                    await probeOnce(`authst/GetLoginUserInfo [${ckName}]`, "https://u.y.qq.com/cgi-bin/musicu.fcg", {
                        method: "POST",
                        headers: { "Content-Type": "application/json", Cookie: ckVal, Referer: "https://y.qq.com/", "User-Agent": UA },
                        body: JSON.stringify({ comm: commAuth, req: { module: "music.UserInfo.userInfo", method: "GetLoginUserInfo", param: {} } }),
                    });
                }

                // c6 profile：loginUin 分别用 euin / musicId
                for (const [ckName, ckVal, uinVal] of [["uin=euin", ckEu, euin], ["uin=musicId", ckId, musicId]]) {
                    const qs = new URLSearchParams({ g_tk: String(gtk), format: "json", inCharset: "utf-8", outCharset: "utf-8",
                        notice: "0", cid: "205360838", needNewCode: "0", loginUin: uinVal, hostUin: "0", userid: uinVal, reqfrom: "1" });
                    await probeOnce(`c6-profile loginUin=${ckName}`, `https://c6.y.qq.com/rsc/fcgi-bin/fcg_get_profile_homepage.fcg?${qs}`, {
                        headers: { Cookie: ckVal, Referer: "https://y.qq.com/", "User-Agent": UA },
                    });
                }

                // 每日推荐入口页
                try {
                    const r = await fetch("https://c.y.qq.com/node/musicmac/v6/index.html", {
                        headers: { Cookie: ckEu, Referer: "https://y.qq.com/", "User-Agent": UA },
                    });
                    const t = await r.text();
                    const logged = /"nick"\s*:\s*"[^"]+"/.test(t);
                    console.log(`           musicmac/index.html(uin=euin)   len=${t.length} 含用户信息=${logged ? "是" : "否"}`);
                } catch (e) { console.log(`           musicmac → 异常 ${e?.message ?? e}`); }

                if (setCookies.length) console.log("        ⚠️ 响应里带了 Set-Cookie：\n           " + setCookies.join("\n           "));

                state.gotCredential = true;
                state.done = true;
            } catch (error) {
                console.error("     ⚠️ cookies 解析失败：", error?.message ?? error);
                console.log("     payload 头 200：", text.slice(0, 200));
            }
            return;
        }
        console.log("     messageType  :", type ?? "（properties 里没有 type）");
        console.log("     payload 头200:", text.slice(0, 200));
        if (type === "scanned") console.log("\n     ✅ 已扫码，请在手机上确认登录\n");
        if (type === "canceled") state.done = true;
        if (type === "timeout") state.done = true;
        if (type === "loginFailed") state.done = true;
    });

    client.on("error", (error) => console.log("    [mqtt error]", error?.message ?? error));
    client.on("disconnect", (packet) =>
        console.log("    [mqtt disconnect] reason =", packet?.reasonCode, JSON.stringify(packet?.properties ?? {})),
    );
    client.on("close", () => console.log("    [mqtt close]"));

    // 扫码提示放到订阅成功之后（顺序反了会让人在没订阅时就去扫）
    console.log("\n  👉 **现在扫码**（订阅已就绪）：");
    console.log(`     二维码：${qrFilePath}`);
    console.log("     手机上不要点「下载 QQ」，用 QQ音乐 App 内置扫一扫\n");

    // 等结果
    await new Promise((resolve) => {
        const deadline = Date.now() + (Math.min(expiresIn, 900) + 30) * 1000;
        const timer = setInterval(() => {
            if (state.done || Date.now() > deadline) {
                clearInterval(timer);
                resolve();
            }
        }, 200);
    });
    client.end(true);
    return state;
}

/** 二维码落盘路径（订阅成功后才提示用户扫） */
let qrFilePath = "";

/** 主流程 */
async function main() {
    const qr = await createQr();
    if (!qr) {
        process.exit(1);
    }

    const file = saveQr(qr.qrcode);
    qrFilePath = file;
    const expiresAt = new Date(Date.now() + qr.expiresIn * 1000);
    console.log(`\n📱 二维码已写入：${file}`);
    console.log(`⏰ 该码失效时间：${expiresAt.toLocaleString("zh-CN")}（${qr.expiresIn}s 后）`);
    console.log("   ⏳ 正在连接 MQTT…**等看到「订阅成功」再用手机扫**（顺序反了会白扫）\n");

    // 旁挂 HTTP 状态查询（第二个证据通道，不依赖 MQTT）
    let lastStatus = "";
    const statusTimer = setInterval(async () => {
        try {
            const body = JSON.stringify({
                comm: { ct: 23, cv: 0, tmeAppID: "qqmusic", tmeLoginType: 0 },
                req: {
                    module: "music.login.LoginServer",
                    method: "GetQRCodeStatus",
                    param: { qrcodeID: qr.qrcodeID, tmeAppID: "qqmusic" },
                },
            });
            const sign = zzcSign(body);
            const response = await fetch(`https://u.y.qq.com/cgi-bin/musics.fcg?sign=${encodeURIComponent(sign)}`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body,
            });
            const json = await response.json();
            const data = json?.req?.data ?? {};
            const info = data.info ?? {};
            const line = `${json?.req?.code}|${info.status}|${info.scanUser?.nick ?? ""}`;
            if (line !== lastStatus) {
                lastStatus = line;
                console.log(
                    `[status] code=${json?.req?.code} status=${info.status} ` +
                        `nick=${info.scanUser?.nick ?? ""} musicId=${info.scanUser?.musicId ?? ""} ` +
                        `tokenLen=${String(data.token ?? "").length}`,
                );
            }
        } catch {
            /* 状态查询失败不影响主流程 */
        }
    }, 3000);

    const result = await subscribe(qr.qrcodeID, qr.expiresIn);
    clearInterval(statusTimer);

    console.log("\n===== 结果 =====");
    console.log("  订阅成功     :", result.subscribed ? "是" : "否");
    console.log("  收到任意推送 :", result.sawMessage ? "是" : "否");
    console.log("  拿到 cookies :", result.gotCredential ? "是（见上）" : "否");
    console.log("  最后 HTTP 状态:", lastStatus || "（无）");
    process.exit(result.gotCredential ? 0 : 2);
}

main().catch((error) => {
    console.error("脚本异常:", error);
    process.exit(1);
});
