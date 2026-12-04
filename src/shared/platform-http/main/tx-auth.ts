/**
 * @file src/shared/platform-http/main/tx-auth.ts
 * @description
 * QQ 音乐（`tx`）**登录态在业务请求里的形状**——一处实现，扫码登录与歌单读取共用。
 *
 * ## 为什么单独抽一个模块
 *
 * 同一个「authst comm」在两处要用：
 * 1. `platform-auth/main/providers/tx.ts`：换票后的**凭证自检**；
 * 2. `platform-adapter/main/adapters/tx.ts`：`getAccountDailyRecommend` 读用户歌单。
 *
 * 两边各写一份的后果是「改一处忘一处」——而这里的字段**每一个都踩过坑**，
 * 任何一个写错的表现都是 `code=500003`（看起来像「票据失效」，其实是形状不对）。
 * 放在 `platform-http`（两者都已经依赖的最低层）而不是互相 import，
 * 是为了不制造 `auth ⇄ adapter` 的循环依赖。
 *
 * ## 实测（2026-11-09，微信扫码真机凭证）
 *
 * | comm 形状 | `GetPlaylistByUin` | `GetHomepageHeader` |
 * | --- | --- | --- |
 * | 本文件的 `authst` 形状（`ct:11` + `uid`/`qq` + `authst` + `g_tk=hash33(key,5381)`） | `code=0`，拿到真实歌单 | `500003` |
 * | `ct:24` + `musicId`/`musicKey` | `code=0` 但列表可能为空 | `500003` |
 * | `ct:24` + 硬编码 `g_tk:5381` | 同上 | `500003` |
 *
 * 三个**必须照抄**的细节：
 * 1. 票据字段叫 **`authst`**（不是 `musicKey`），并且要同时给 `uid` 与 `qq`；
 * 2. **`g_tk` 必须按 `musicKey` 算**（`hash33(key, 5381)`），硬编码 5381 只在未登录时成立；
 * 3. **`tmeLoginType` 必须是 2（微信）**。`Set-Cookie` 里下发的 `tmeLoginType=1` 是**错的**
 *    （它是「QQ 登录」的值），照抄会让部分接口返回 `500003`。这里按 `musicKey` 的
 *    `W_X_` 前缀判定，而不是读 cookie —— cookie 里那个值实测不可信。
 */

/** authst comm 的客户端标识（照抄 PC/移动端真机抓包，别「规范化」） */
export const TX_AUTH_COMM_CT = 11;
/** 客户端版本号（`cv` 与 `v` 同值） */
export const TX_AUTH_COMM_CV = 14090008;
/** 渠道号 */
export const TX_AUTH_COMM_CHID = "10003505";

/** 微信扫码换回来的 `musicKey` 前缀（腾讯体系的微信票据） */
const TX_WX_MUSIC_KEY_PREFIX = "W_X";

/** `loginType` 取值：QQ 登录 */
export const TX_LOGIN_TYPE_QQ = 1;
/** `loginType` 取值：微信登录 */
export const TX_LOGIN_TYPE_WECHAT = 2;

/**
 * 一次业务请求需要的登录态三元组。
 *
 * ⚠️ 这三个字段就是「登录态本身」，**禁止进日志**（只允许打长度）。
 */
export interface ITxAuthCredential {
    /** 账号 id（19 位数字字符串；`1152921505239360319`） */
    musicId: string;
    /** 票据（微信登录是 99 字符 `W_X_` 前缀） */
    musicKey: string;
    /** 2 = 微信登录；1 = QQ 登录 */
    loginType: number;
}

/**
 * QQ 体系的 `hash33`（`h = (h<<5) + h + c`，32 位溢出后取低 31 位）。
 *
 * - 未登录算 `g_tk` 时 `seed = 5381`、`input = ""` → 结果恰好 **5381**；
 * - 业务请求的 `g_tk` 必须 = `hash33(musicKey, 5381)`。
 *
 * @param input 参与计算的串（`musicKey` / `p_skey`）
 * @param seed 初值（默认 0；算 `g_tk` 时传 5381）
 * @returns 非负 32 位整数
 */
export function hash33(input: string, seed = 0): number {
    let hash = seed;
    const text = input ?? "";
    for (let index = 0; index < text.length; index += 1) {
        hash = (hash + ((hash << 5) + hash) + text.charCodeAt(index)) & 0xffffffff;
    }
    return hash & 0x7fffffff;
}

/**
 * 从 cookie 串里取单个字段。
 *
 * 刻意不 `decodeURIComponent`：`qqmusic_key` 的值里可能含 `+` `/` `=`（QQ 登录的 key），
 * 解码会把 `+` 变成空格，票据就废了。
 *
 * @param cookieString cookie 串
 * @param name 字段名
 * @returns 值（不存在返回空串）
 */
export function readTxCookieValue(cookieString: string, name: string): string {
    if (!cookieString || !name) {
        return "";
    }
    for (const segment of cookieString.split(";")) {
        const text = segment.trim();
        const eqIndex = text.indexOf("=");
        if (eqIndex <= 0) {
            continue;
        }
        if (text.slice(0, eqIndex).trim() === name) {
            return text.slice(eqIndex + 1).trim();
        }
    }
    return "";
}

/**
 * 账号 id 归一：去掉 QQ 体系历史遗留的 `o` 前缀与前导 0。
 *
 * `wxuin` 实测是纯数字（`1152921505239360319`），`p_uin` 是 `o0115292150…` 这种形态。
 *
 * @param raw 原始值
 * @returns 归一后的 id（空值返回空串）
 */
function normalizeTxMusicId(raw: string): string {
    const text = (raw ?? "").trim().replace(/^o/i, "");
    // 只去掉「后面还有数字」的前导 0，避免把 "0" 本身洗成空串
    return text.replace(/^0+(?=\d)/, "");
}

/**
 * 从已落盘的 cookie 串里还原登录态三元组（适配器侧没有明文 payload，只有 cookie）。
 *
 * 优先级：
 * - `musicKey`：`qqmusic_key` → `qm_keyst`；
 * - `musicId`：`wxuin` → `qqmusic_uin` → `uin` → `p_uin`。
 *   前两个是这套登录态真正会写的键；后两个是 QQ 互联时代的兜底。
 *
 * @param cookie cookie 串
 * @returns 三元组；缺 `musicKey` 或 `musicId` 返回 null
 */
export function parseTxAuthCookie(cookie: string): ITxAuthCredential | null {
    const musicKey =
        readTxCookieValue(cookie, "qqmusic_key") || readTxCookieValue(cookie, "qm_keyst");
    if (!musicKey) {
        return null;
    }
    const musicId = normalizeTxMusicId(
        readTxCookieValue(cookie, "wxuin") ||
            readTxCookieValue(cookie, "qqmusic_uin") ||
            readTxCookieValue(cookie, "uin") ||
            readTxCookieValue(cookie, "p_uin"),
    );
    if (!musicId) {
        return null;
    }
    return { musicId, musicKey, loginType: resolveTxLoginType(musicKey) };
}

/**
 * 由 `musicKey` 前缀判定 `loginType`。
 *
 * ⚠️ **不要读 cookie 里的 `tmeLoginType`**：微信扫码换票下发的那个值是 `1`（QQ 登录），
 * 照抄会让业务接口回 `500003`（实测）。
 *
 * @param musicKey 票据
 * @returns 2 = 微信（`W_X_` 前缀）；1 = QQ
 */
export function resolveTxLoginType(musicKey: string): number {
    return (musicKey ?? "").startsWith(TX_WX_MUSIC_KEY_PREFIX)
        ? TX_LOGIN_TYPE_WECHAT
        : TX_LOGIN_TYPE_QQ;
}

/**
 * 组装业务请求的 `comm`（**键顺序照抄真机抓包**，便于和抓包逐字段对照）。
 *
 * @param credential 登录态三元组
 * @returns comm 对象
 */
export function buildTxAuthComm(
    credential: ITxAuthCredential,
): Record<string, string | number> {
    return {
        ct: TX_AUTH_COMM_CT,
        cv: TX_AUTH_COMM_CV,
        v: TX_AUTH_COMM_CV,
        chid: TX_AUTH_COMM_CHID,
        uid: credential.musicId,
        qq: credential.musicId,
        authst: credential.musicKey,
        tmeAppID: "qqmusic",
        tmeLoginType: credential.loginType,
        format: "json",
        inCharset: "utf-8",
        outCharset: "utf-8",
        // ⚠️ 必须按 key 算，硬编码 5381 会 500003
        g_tk: hash33(credential.musicKey, 5381),
    };
}

/** `musicu.fcg` 的单请求体（`{comm, req}`，**不是 `req_0`**） */
export interface ITxAuthRequestBody<TParam> {
    comm: Record<string, string | number>;
    req: { module: string; method: string; param: TParam };
}

/**
 * 组装一个**带登录态**的 `musicu.fcg` 请求体。
 *
 * ⚠️ 单请求结构是 `{comm, req}`；`req_0` 是**批量**结构的写法，
 * 换票/读歌单这条链路上用它会被当成分片请求（实测无效）。
 *
 * @param credential 登录态三元组
 * @param req module / method / param
 * @returns 请求体
 */
export function buildTxAuthBody<TParam>(
    credential: ITxAuthCredential,
    req: { module: string; method: string; param: TParam },
): ITxAuthRequestBody<TParam> {
    return { comm: buildTxAuthComm(credential), req };
}
