/**
 * @file tools/probe-qq-pcqr.mjs
 * @description
 * QQ 音乐 **PC 客户端**扫码登录的出码层探针（一次性脚本，不改 src/）。
 *
 * 与网页版（ptqrshow）无关：PC 客户端走 `u.y.qq.com/cgi-bin/musics.fcg`，
 * 请求体带 `?sign=<zzcSign(payload)>`，返回 base64 二维码 + qrId。
 *
 * ## 结论来源（本机逆向产物）
 *
 * - `../app-rea/outs/05_deep/musicsdk/src/main/ets/TxAccountClient.pa` → `#createQr`
 * - `../app-rea/outs/05_deep/musicsdk/src/main/ets/TxSearch.pa` → `#zzcSign` / `#pick` / `func_main_0`
 * - `../app-rea/outs/05_deep/contract/src/main/ets/TxAccount.pa` → `#txHash33`
 *
 * ## zzcSign 算法（从字节码逐条还原，**不是**报告里写的 SHA1 hex）
 *
 * ```js
 * h   = sha1Hex(payload)                       // 40 位小写 hex
 * p1  = pick(h, [23,14,6,36,16,40,7,19])       // 逐字符取值，越界取 ""
 * p2  = pick(h, [16,1,32,12,19,27,8,5])
 * buf = new Uint8Array(20)
 * for i in 0..19: buf[i] = parseInt(h.slice(i*2, i*2+2), 16) ^ SCRAMBLE[i]
 * sign = ("zzc" + p1 + base64(buf).replace(/[\/+=]/g, "") + p2).toLowerCase()
 * ```
 *
 * `SCRAMBLE = [89,39,179,150,218,82,58,252,177,52,186,123,120,64,242,133,143,161,121,179]`
 * （`TxSearch.func_main_0` 的 `createarraywithbuffer 0x6`）
 *
 * ## 实测结论（2026-11-09，本机直连）
 *
 * - `POST https://u.y.qq.com/cgi-bin/musics.fcg?sign=<zzcSign(JSON.stringify(body))>`
 *   → `req.code = 0`，`req.data = { errMsg, qrcode, qrcodeID, expiresIn, webConf, queryKey }`
 * - `qrcode` = `data:image/png;base64,...`（150×150，1-bit，约 420 字节）
 * - `qrcodeID` = 91 字符；`expiresIn` = **900 秒**
 * - 二维码内容 = `https://c6.y.qq.com/base/fcgi-bin/u?__=xxx`
 *   → 302 → `https://y.qq.com/m/client/qr_code_login/authorize.html?qrcode_id=<qrcodeID>`
 * - `webConf.qrcodeDesc` = 「使用QQ/微信/QQ音乐扫码授权登录」
 * - **只有 param = `{tmeAppID,ct:11,cv:20090008}` 才返回完整 webConf**；
 *   param 换成别的 → `req.code` 仍是 0，但 `webConf` 为空（降级响应，容易误判成功）
 *
 * ## 签名校验区间（差分实测）
 *
 * 45 字符的 sign 结构：`zzc`(3) + p1(7) + base64(27) + p2(8)。
 * 逐位翻转实测：**只有 index 10~36（base64 段）被网关校验**，p1/p2 改了照样 code 0。
 * 另：无 sign → `req.code = 2000`；sign 长度对但 b64 段错 → 同样 2000。
 * （仍建议完整实现，成本只有 10 行；这条只用于排错定位。）
 *
 * ## 用法
 *
 * ```bash
 * node tools/probe-qq-pcqr.mjs              # 依次试两套 comm/param 组合
 * node tools/probe-qq-pcqr.mjs sign         # 只打印签名自检（不联网）
 * node tools/probe-qq-pcqr.mjs body         # 打印完整请求体（不联网）
 * node tools/probe-qq-pcqr.mjs status       # 出码 + GetQRCodeStatus（不订阅 MQTT）
 * node tools/probe-qq-pcqr.mjs watch [秒]   # 出码 + 存图 + 轮询状态（人工扫码观察迁移）
 * node tools/probe-qq-pcqr.mjs minimal      # 最小可用请求体（comm 缺省也能出码）
 * ```
 *
 * ## 补充：手机授权页用的是 HTTP 状态查询，不是 MQTT
 *
 * `https://y.qq.com/m/client/qr_code_login/img/common.bundle.*.js` 里，手机侧调用的是
 * `music.login.LoginServer/GetQRCodeStatus`（param: `{qrcodeID, tmeAppID}`），
 * 登录确认调用 `music.login.LoginServer/QRCodeLogin`
 * （param: `{qrcodeID, tmeAppID, oauthCode, redirectUri, token, Appid}`）。
 *
 * 实测：出码后**不做任何 MQTT 订阅**，直接调 `GetQRCodeStatus` 就返回
 * `req.code=0` + `info.status="scaned"` + 72 字符 `token`；
 * 无效/过期码返回 `req.code=104400` + `"bad request: invalid qrCodeID"`。
 * 即「二维码是否有效」与服务端上是独立于 MQTT 的，MQTT 只负责推送扫码事件。
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const DEPS = path.resolve(process.cwd(), "tools/.probe-deps/node_modules");

/**
 * 加载解码依赖；缺依赖时给出可执行的安装命令。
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

/** TxSearch.func_main_0: createarraywithbuffer 0x4 */
const PART_1_INDEXES = [23, 14, 6, 36, 16, 40, 7, 19];
/** TxSearch.func_main_0: createarraywithbuffer 0x5 */
const PART_2_INDEXES = [16, 1, 32, 12, 19, 27, 8, 5];
/** TxSearch.func_main_0: createarraywithbuffer 0x6 */
const SCRAMBLE_VALUES = [
    89, 39, 179, 150, 218, 82, 58, 252, 177, 52, 186, 123, 120, 64, 242, 133, 143, 161, 121, 179,
];

/** 与 PC 客户端一致的 UA（逆向产物里的默认值） */
const UA =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

/**
 * SHA1 十六进制（小写）。
 * @param {string} text 输入
 * @returns {string} 40 位 hex
 */
function sha1Hex(text) {
    return crypto.createHash("sha1").update(Buffer.from(text, "utf8")).digest("hex");
}

/**
 * TxSearch.#*@0*#pick：按索引从 hash 里取字符，越界取空串。
 * @param {string} hash 40 位 hex
 * @param {number[]} indexes 索引表
 * @returns {string}
 */
function pick(hash, indexes) {
    let out = "";
    for (const index of indexes) {
        out += index < hash.length ? hash[index] : "";
    }
    return out;
}

/**
 * TxSearch.#*#zzcSign 的完整还原。
 * @param {string} payload 请求体原文（与将要发送的字节完全一致）
 * @returns {string} `zzc...` 小写签名
 */
function zzcSign(payload) {
    const hash = sha1Hex(payload);
    const part1 = pick(hash, PART_1_INDEXES);
    const part2 = pick(hash, PART_2_INDEXES);

    const bytes = Buffer.alloc(SCRAMBLE_VALUES.length);
    for (let i = 0; i < SCRAMBLE_VALUES.length; i += 1) {
        const byte = parseInt(hash.substring(i * 2, i * 2 + 2), 16);
        bytes[i] = byte ^ SCRAMBLE_VALUES[i];
    }
    const b64 = bytes.toString("base64").replace(/[/+=]/g, "");
    return `zzc${part1}${b64}${part2}`.toLowerCase();
}

/**
 * contract/TxAccount.#*#txHash33（seed 默认 0；musicRequest 传 0x1505 = 5381）。
 * @param {string} text 输入
 * @param {number} seed 初值
 * @returns {number}
 */
function txHash33(text, seed = 0) {
    let hash = seed;
    for (let i = 0; i < text.length; i += 1) {
        hash += (hash << 5) + text.charCodeAt(i);
        hash &= 0xffffffff;
    }
    return hash & 0x7fffffff;
}

/**
 * 构造 musicRequest 的 comm 默认部分（顺序即 JSON.stringify 的键顺序）。
 *
 * 源自 `musicRequest` 的 `createobjectwithbuffer 0x3`，再按 a7（extraComm）
 * 覆盖 ct/cv/tmeLoginType、追加 tmeAppID。
 *
 * @param {{ct:number,cv:number,tmeAppID:string,tmeLoginType:number}} extra 覆盖项
 * @param {{musicId?:string,musicKey?:string,loginType?:number}|null} credential 已登录凭证
 * @returns {Record<string, unknown>}
 */
function buildComm(extra, credential) {
    const musicKey = credential?.musicKey ?? "";
    const loginType = credential?.loginType ?? 2;
    const comm = {
        ct: 24,
        cv: 4747474,
        platform: "yqq.json",
        uin: credential?.musicId ?? "0",
        g_tk: txHash33(musicKey, 5381),
        g_tk_new_20200303: txHash33(musicKey, 5381),
        format: "json",
        inCharset: "utf-8",
        outCharset: "utf-8",
        notice: 0,
        needNewCode: 0,
        tmeLoginType: loginType,
    };
    // a7 覆盖：已存在的键只改值不改位置，新键追加在末尾
    for (const [key, value] of Object.entries(extra)) {
        comm[key] = value;
    }
    return comm;
}

/**
 * 构造 CreateQRCode 的请求体。
 *
 * @param {"A"|"B"} variant A：extraComm 带 ct23，param 带 ct11；B：反过来
 * @returns {Record<string, unknown>}
 */
function buildBody(variant) {
    if (variant === "A") {
        const comm = buildComm({ ct: 23, cv: 0, tmeAppID: "qqmusic", tmeLoginType: 0 }, null);
        return {
            comm,
            req: {
                module: "music.login.LoginServer",
                method: "CreateQRCode",
                param: { tmeAppID: "qqmusic", ct: 11, cv: 20090008 },
            },
        };
    }
    const comm = buildComm({ ct: 11, cv: 20090008, tmeAppID: "qqmusic" }, null);
    return {
        comm,
        req: {
            module: "music.login.LoginServer",
            method: "CreateQRCode",
            param: { ct: 23, cv: 0, tmeAppID: "qqmusic", tmeLoginType: 0 },
        },
    };
}

/**
 * 出码：签名 + POST + 解析。
 *
 * @param {"A"|"B"} variant 组合
 * @returns {Promise<object|null>}
 */
async function createQr(variant) {
    const body = buildBody(variant);
    const payload = JSON.stringify(body);
    const sign = zzcSign(payload);
    const url = `https://u.y.qq.com/cgi-bin/musics.fcg?sign=${encodeURIComponent(sign)}`;

    console.log(`\n===== 组合 ${variant} =====`);
    console.log("  payload:", payload);
    console.log("  sign   :", sign, `（长度 ${sign.length}）`);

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
    const text = await response.text();
    console.log("  HTTP", response.status, response.headers.get("content-type"));
    console.log("  响应:", text.slice(0, 600));

    let json = null;
    try {
        json = JSON.parse(text);
    } catch {
        console.log("  ⚠️ 响应不是 JSON");
        return null;
    }
    console.log("  top.code =", json.code, " req.code =", json.req?.code);
    const data = json.req?.data ?? {};
    console.log("  data 的键:", Object.keys(data).join(", ") || "（空）");
    return { variant, json, data };
}

/**
 * 把 data 里的 base64 图片落盘并回显信息。
 *
 * @param {Record<string, unknown>} data req.data
 * @param {string} variant 组合名
 */
function dumpImage(data, variant) {
    const entries = Object.entries(data).filter(
        ([, value]) => typeof value === "string" && /^data:image\//.test(value),
    );
    if (!entries.length) {
        console.log("  ⚠️ data 里没有 data:image/* 字段");
        return;
    }
    for (const [key, value] of entries) {
        const mime = /^data:(image\/[a-z]+);base64,/.exec(value)?.[1] ?? "image/png";
        const ext = mime.split("/")[1];
        const buf = Buffer.from(value.slice(value.indexOf(",") + 1), "base64");
        const outFile = path.resolve(process.cwd(), ".shots", `probe-tx-pcqr-${stamp()}.${ext}`);
        fs.mkdirSync(path.dirname(outFile), { recursive: true });
        fs.writeFileSync(outFile, buf);
        console.log(`  ✅ 图片字段 "${key}"：${mime}，${buf.length} 字节`);
        console.log(`     已写入 ${outFile}`);
    }
}

/**
 * qrId 候选键（从 `parseTxQrImage` 读的是 `.id`，但上游字段名未知，这里全打出来）。
 *
 * @param {Record<string, unknown>} data req.data
 */
function dumpQrIdCandidates(data) {
    const keys = Object.keys(data);
    console.log("  qrId 候选（data 全部键值的前 80 字）:");
    for (const key of keys) {
        const value = data[key];
        if (typeof value === "string" && /^data:image\//.test(value)) {
            console.log(`    ${key}: <base64 图片，长度 ${value.length}>`);
            continue;
        }
        console.log(`    ${key}: ${String(value).slice(0, 80)}`);
    }
    for (const key of ["qrId", "id", "qrid", "qr_id", "uuid"]) {
        if (data[key]) {
            console.log(`  ✅ 可用 qrId = ${data[key]} → topic = management.qrcode_login/${data[key]}`);
            return;
        }
    }
    console.log("  ⚠️ 没找到 qrId 字段（看上面的候选列表）");
}

/**
 * 用已签名的 musics.fcg 调一次 `music.login.LoginServer/<method>`。
 *
 * @param {string} method 方法名
 * @param {Record<string, unknown>} param 参数
 * @param {Record<string, unknown>} [comm] comm 覆盖
 * @returns {Promise<object>} 原始 JSON
 */
async function callLoginServer(method, param, comm) {
    const body = JSON.stringify({
        comm: comm ?? { ct: 23, cv: 0, tmeAppID: "qqmusic", tmeLoginType: 0 },
        req: { module: "music.login.LoginServer", method, param },
    });
    const response = await fetch(`https://u.y.qq.com/cgi-bin/musics.fcg?sign=${encodeURIComponent(zzcSign(body))}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
    });
    return response.json();
}

/**
 * 查二维码状态（**手机授权页用的就是这一条**）。
 *
 * 来源：`https://y.qq.com/m/client/qr_code_login/img/common.bundle.*.js` 里的
 * `{module:"music.login.LoginServer", method:"GetQRCodeStatus", param:{qrcodeID,tmeAppID}}`。
 *
 * 实测：出码后**不做任何 MQTT 订阅**也能查到（req.code=0 + 72 字符 token）；
 * 无效/过期 → req.code=104400 `bad request: invalid qrCodeID`。
 *
 * @param {string} qrcodeID 二维码 ID
 * @returns {Promise<void>}
 */
async function statusOnce(qrcodeID) {
    const json = await callLoginServer("GetQRCodeStatus", { qrcodeID, tmeAppID: "qqmusic" });
    const data = json.req?.data ?? {};
    const info = data.info ?? {};
    console.log(`  req.code = ${json.req?.code}  errMsg=${JSON.stringify(data.errMsg)}`);
    console.log(`  info.status = ${JSON.stringify(info.status)}  createTime=${info.createTime} scanedTime=${info.scanedTime}`);
    console.log(`  info.ct/cv  = ${info.ct}/${info.cv}   appName=${JSON.stringify(info.appName)}`);
    console.log(`  scanUser    = ${JSON.stringify(info.scanUser?.nick ?? "")} (musicId=${JSON.stringify(info.scanUser?.musicId ?? "")})`);
    console.log(`  token 长度  = ${String(data.token ?? "").length}`);
    console.log(`  downloads   = ${JSON.stringify(data.downloads)}`);
    console.log(`  supportAppName = ${JSON.stringify(info.supportAppName)}`);
}

/**
 * 持续轮询状态（人工扫码时看状态迁移用）。
 *
 * @param {string} qrcodeID 二维码 ID
 * @param {number} seconds 轮询时长
 * @returns {Promise<void>}
 */
async function statusWatch(qrcodeID, seconds) {
    const started = Date.now();
    let last = "";
    while (Date.now() - started < seconds * 1000) {
        const json = await callLoginServer("GetQRCodeStatus", { qrcodeID, tmeAppID: "qqmusic" });
        const data = json.req?.data ?? {};
        const info = data.info ?? {};
        const line = `${json.req?.code}|${info.status}|${info.scanUser?.nick ?? ""}|${String(data.token ?? "").length}`;
        const elapsed = Math.round((Date.now() - started) / 1000);
        if (line !== last) {
            console.log(`  t+${elapsed}s → code=${json.req?.code} status=${info.status} nick=${info.scanUser?.nick ?? ""} tokenLen=${String(data.token ?? "").length} createdAt=${info.createTime}`);
            last = line;
        }
        await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    console.log("  轮询结束");
}

/**
 * 打印出码结果的完整细节（不含 base64 全文），并跟随二维码里的短链。
 *
 * @param {object} result createQr 的返回值
 */
async function detail(result) {
    const { data } = result;
    console.log("\n  ---- 完整出码细节 ----");
    console.log("  errMsg    :", data.errMsg);
    console.log("  qrcodeID  :", data.qrcodeID, `（长度 ${String(data.qrcodeID ?? "").length}）`);
    console.log("  expiresIn :", data.expiresIn, "秒");
    console.log("  queryKey  :", JSON.stringify(data.queryKey));
    console.log("  webConf   :", data.webConf || "（空）");

    const image = data.qrcode;
    if (typeof image !== "string") return;
    const buf = Buffer.from(image.slice(image.indexOf(",") + 1), "base64");
    console.log(`  图片      : ${buf.length} 字节`);

    // 解码二维码内容（jsqr + pngjs 来自 tools/.probe-deps）
    const jsQR = loadDep("jsqr");
    const { PNG } = loadDep("pngjs");
    const png = PNG.sync.read(buf);
    const qrText = jsQR(new Uint8ClampedArray(png.data), png.width, png.height)?.data ?? "";
    console.log(`  二维码尺寸: ${png.width}x${png.height}`);
    if (!qrText) return;
    console.log("  二维码内容:", qrText);
    try {
        const response = await fetch(qrText, {
            redirect: "manual",
            headers: { "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)" },
        });
        const location = response.headers.get("location") ?? "";
        console.log(`  短链跳转  : HTTP ${response.status} → ${location}`);
        const qrcodeIdInUrl = /[?&]qrcode_id=([^&]+)/.exec(location)?.[1] ?? "";
        if (qrcodeIdInUrl) {
            console.log(`  qrcode_id 是否以 qrcodeID 开头: ${qrcodeIdInUrl.startsWith(String(data.qrcodeID))}`);
            console.log(`  qrcode_id 比 qrcodeID 多出: ${qrcodeIdInUrl.slice(String(data.qrcodeID).length)}`);
        }
    } catch (err) {
        console.log("  短链跟随失败:", err instanceof Error ? err.message : String(err));
    }
}

const step = (process.argv[2] || "run").toLowerCase();

if (step === "sign") {
    console.log("sha1Hex('abc') =", sha1Hex("abc"));
    console.log("txHash33('', 5381) =", txHash33("", 5381), "（应等于 5381）");
    const demo = JSON.stringify(buildBody("A"));
    console.log("demo sign =", zzcSign(demo));
} else if (step === "body") {
    for (const variant of ["A", "B"]) {
        const payload = JSON.stringify(buildBody(variant));
        console.log(`\n[${variant}]`, payload);
        console.log("sign:", zzcSign(payload));
    }
} else if (step === "status") {
    // 出码 → 立刻查状态（不订阅 MQTT），验证「二维码是否被服务端认可」
    const result = await createQr("A");
    if (!result || result.json.req?.code !== 0) {
        console.log("❌ 出码失败");
    } else {
        console.log("\n  ---- GetQRCodeStatus（模拟手机授权页）----");
        await statusOnce(result.data.qrcodeID);
    }
} else if (step === "watch") {
    // 出码 → 存图 → 轮询状态；人工扫码时看 status 怎么迁移
    const result = await createQr("A");
    if (!result || result.json.req?.code !== 0) {
        console.log("❌ 出码失败");
    } else {
        dumpImage(result.data, "A");
        const seconds = Number(process.argv[3] ?? 120);
        console.log(`\n  ---- 轮询 ${seconds}s（扫码看 status 变化）----`);
        await statusWatch(result.data.qrcodeID, seconds);
    }
} else if (step === "minimal") {
    // 实测：连 comm 都可以省，只有 sign 是硬门槛；但 param 决定 webConf 是否完整
    const payload = JSON.stringify({
        req: {
            module: "music.login.LoginServer",
            method: "CreateQRCode",
            param: { tmeAppID: "qqmusic", ct: 11, cv: 20090008 },
        },
    });
    console.log("[minimal] payload:", payload);
    console.log("[minimal] sign   :", zzcSign(payload));
} else {
    try {
        let ok = false;
        for (const variant of ["A", "B"]) {
            const result = await createQr(variant);
            if (!result) continue;
            dumpQrIdCandidates(result.data);
            if (result.json.req?.code === 0) {
                dumpImage(result.data, variant);
                if (variant === "A") {
                    await detail(result);
                }
                ok = true;
            }
        }
        console.log(ok ? "\n✅ 至少一种组合返回 code=0" : "\n❌ 两种组合都没出码，见上面的原始响应");
    } catch (err) {
        console.error("❌ 脚本异常：", err);
        process.exitCode = 1;
    }
}
