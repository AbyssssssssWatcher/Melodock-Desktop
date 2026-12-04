/**
 * @file src/shared/platform-auth/main/providers/tx.ts
 * @description
 * QQ 音乐 provider —— **两条扫码通道**：
 *
 * | 通道 | 出码 | 能扫的 App | 有效期 |
 * | --- | --- | --- | --- |
 * | `wechat`（默认） | `open.weixin.qq.com/connect/qrconnect` | **只有微信** | 5 分钟 |
 * | `qq` | `xui.ptlogin2.qq.com/ssl/ptqrshow` | **手机 QQ** | 约 120s |
 *
 * 换票之后完全一样（`musickey` / `musicid` + 一整套 cookie，收尾在 `acceptLogin`）。
 * 手机 QQ 通道的协议细节见 `./tx-ptlogin.ts`。
 *
 * ## 历史：`CreateQRCode` + MQTT 那条路已经被取代（别再翻回去走）
 *
 * 上一版走「无界音乐」逆向出来的 `musics.fcg` 签名出码（`zzcSign`）+ MQTT over WebSocket
 * 收 `cookies` 帧。那条路**能出码、能收到帧**，但换回来的 `qqmusic_key` 打不通业务接口
 * （所有读写一律 `code=500003`），已整体删除（git 历史里还能翻到）。
 *
 * ## 微信通道这条路（2026-11-09 真机跑通，拿到「我喜欢」253 首）
 *
 * ```
 * ① GET  open.weixin.qq.com/connect/qrconnect?appid=wx48db31d50e334801&redirect_uri=…
 *         → HTML（约 43KB），正则抠 uuid：/uuid=([\w-]{8,})/i
 * ② GET  open.weixin.qq.com/connect/qrcode/{uuid}
 *         → **image/jpeg**（约 47KB）→ dataURL 给 UI（渲染层已有 <img> 分支）
 * ③ GET  lp.open.weixin.qq.com/connect/l/qrconnect?uuid={uuid}&_={rn}
 *         → text/javascript: window.wx_errcode=408;window.wx_code='';
 * ④ POST u.y.qq.com/cgi-bin/musicu.fcg  {comm, req: LoginServer.Login}
 *         → req.code=0 + req.data.musickey/musicid，同时 Set-Cookie 下发全套 cookie
 * ```
 *
 * ## 长轮询的四个硬约束（照抄，别「优化」）
 *
 * 1. **服务端每次 hold 约 15s**才返回 → HTTP 超时必须 ≥30s，且 `retries: 0`
 *    （重试会叠成两个长轮询，把状态机搞乱）；
 * 2. 408/404 之间**立即再轮询**（服务端已节流，自己 sleep 只会拖慢状态更新）；
 * 3. 二维码有效期实测 **5 分钟**（超过就 402）→ `TX_QR_TTL_MS = 300_000`；
 * 4. 解析是**文本**（`window.wx_errcode=…`），用 `parse: "json"` 会直接抛解析错误。
 *
 * | errcode | 语义 | 我们的 status |
 * | --- | --- | --- |
 * | 408 | 未扫码 | `waiting` |
 * | 404 | 已扫，待手机确认 | `scanned` |
 * | **405** | 已确认，**`wx_code` 就在响应里** | 去换票 |
 * | 402 | 二维码失效 | `expired` |
 * | 403 | 手机端取消 | `error` |
 * | 500 / 其它 | 服务错误 / 未知 | `error`（**不许静默 waiting**） |
 *
 * ## 换票的两个反直觉细节
 *
 * 1. body 是 **`{comm, req}` 单请求结构**（不是 `req_0`）；
 * 2. `Content-Type` 是 **`application/x-www-form-urlencoded`**（body 里其实是 JSON ——
 *    实测只有这样才通，别「修正」成 `application/json`）；
 * 3. `maxRedirects: 0`：要拿到**原始**响应头里的 `Set-Cookie`
 *    （默认跟随重定向会丢掉中间跳的 cookie）。
 *
 * ## 凭证自检（换票后不能直接 success）
 *
 * ⚠️ 先记一条**实测的坑**：`GetLoginUserInfo` 与 `GetHomepageHeader` 在微信 authst 凭证下
 * **一律 `500003`**（2026-11-09 用 12 组 comm × 3 组 cookie 组合全试过，
 * 见 `.shots/wx-login7.log` 的组合矩阵），所以**不能**用它们当自检 ——
 * 用了的表现是「登录永远失败」，而票据其实完全有效。
 *
 * 自检走两步，都要过：
 *
 * | 接口 | 作用 | 真假票据对照（实测） |
 * | --- | --- | --- |
 * | `PlaylistFavRead / GetPlaylistFavList` | **真正的鉴权校验** | 真 → `code=0`；伪造的 `W_X_` 票据 → `code=1000`（正反顺序各 3 次稳定复现） |
 * | `PlaylistBaseRead / GetPlaylistByUin` | 账号可用（登录后真正要用到的能力） | 真 → `code=0` + 3 个歌单；账号不存在 → `80030` |
 *
 * ⚠️ 第二条**只能**证明「musicId 是真实账号 + comm 形状被网关接受」：
 * 它按 `uin` 公开读取（拿邻近的 uin 也能读到别人的歌单），不校验票据。
 * 但它恰好就是适配器读「我喜欢」用的接口，所以「读不到」= 这次登录对功能没意义。
 *
 * ## 昵称
 *
 * 换票**不返回昵称**（`req.data.nick` 实测为空串）。`GetHomepageHeader` 的
 * `BaseInfo` 里虽然有 `FansNum`/`FollowNum`/`Gender`/`ID`，但该接口对这套凭证
 * 返回 `500003`（见上），所以昵称实际拿不到。
 * 处理方式：**不编造** —— 留空，由渲染层回落「QQ音乐账号」（`resolveAccountName`）。
 */

import { applySetCookies, parseCookieString, serializeCookieJar } from "../cookie-jar";
import { AbstractPlatformProvider, type IRawQrCode } from "../provider-base";
import {
    buildTxAuthBody,
    hash33,
    parseTxAuthCookie,
    readTxCookieValue,
    resolveTxLoginType,
    type ITxAuthCredential,
} from "@shared/platform-http/main/tx-auth";
import {
    type CredentialVerdict,
    type IProviderCredential,
    type IProviderLoginMethod,
    type IProviderPollResult,
    type IProviderUserInfo,
} from "../types";
import {
    createPtloginQr,
    exchangePtloginCredential,
    pollPtloginQr,
    PtloginError,
    PTLOGIN_QR_TTL_MS,
} from "./tx-ptlogin";

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

/** 微信开放平台里 QQ 音乐网页应用的 appid（`y.qq.com` 登录页源码里就是它） */
export const TX_WX_APP_ID = "wx48db31d50e334801";

/** 微信扫码授权页 */
const TX_WX_QRCONNECT_URL = "https://open.weixin.qq.com/connect/qrconnect";
/** 二维码图片（`{uuid}` 段替换成轮询键） */
const TX_WX_QRCODE_IMAGE_BASE = "https://open.weixin.qq.com/connect/qrcode";
/** 长轮询（每次 hold 约 15s） */
const TX_WX_LONG_POLL_URL = "https://lp.open.weixin.qq.com/connect/l/qrconnect";

/** 业务网关（换票 + 自检都走它，**只走 POST**） */
export const TX_MUSICU_URL = "https://u.y.qq.com/cgi-bin/musicu.fcg";

/** 换票用的 module（`music.login.LoginServer`） */
export const TX_LOGIN_MODULE = "music.login.LoginServer";

/**
 * **微信通道**的二维码有效期（ms）：长轮询实测 **5 分钟**后返回 402。
 *
 * ⚠️ 与上一版 MQTT 方案的 900s 是两回事（那是 `CreateQRCode` 的 `expiresIn`）。
 * 写大 3 倍会让用户在「已失效的码」上白等 10 分钟。
 *
 * ## 与另外两个常量**不是同一个窗口**（别合并、别互相迁就）
 *
 * | 常量 | 值 | 说的是哪条通道 / 哪个窗口 |
 * | --- | --- | --- |
 * | `TX_QR_TTL_MS`（本常量） | 300_000 | **微信**长轮询窗口（默认通道） |
 * | `PLATFORM_QR_TTL_MS.tx`（`../types`） | 300_000 | 同上 —— 基类查表时的**唯一真源**，与本常量同值（`__tests__/qr-ttl.test.ts` 互锁） |
 * | `PTLOGIN_QR_TTL_MS`（`./tx-ptlogin`） | 120_000 | **手机 QQ ptlogin** 通道窗口（实测 `t+117s` 仍 `66`、`t+123s` 变 `65`） |
 *
 * 本类不再覆盖 `qrTtlMs` getter：平台级（默认通道）取值直接查表，
 * 只有「同一平台两条通道窗口不同」这件事由 `qrTtlMsOf(method)` 负责。
 */
export const TX_QR_TTL_MS = 300_000;

/**
 * 长轮询的 HTTP 超时（ms）。
 *
 * 服务端 hold 约 15s 才返回，超时设小了会不停超时重发（连接数翻倍、状态还滞后），
 * 所以给到 30s 的余量。
 */
const TX_WX_POLL_TIMEOUT_MS = 30_000;

/** 出码页面的 HTML 超时（正常 <1s 返回 43KB，慢网也不该超过 15s） */
const TX_WX_PAGE_TIMEOUT_MS = 15_000;

/** 浏览器 UA（**不要带 `Electron/`**：带上去会被网关当客户端做额外校验） */
const TX_BROWSER_UA =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

/** 换票时 `redirect_uri` 里带的 `surl`（落地页） */
const TX_WX_LANDING_URL = "https://y.qq.com/";

/** 错误码：出码 / 轮询键缺失 */
const CODE_QR_FAILED = "WJ-6001";

/**
 * 错误码：换票成功但自检未通过（业务接口拒绝这份凭证）。
 *
 * 语义上 `WJ-6004` 在 `src/types/error.d.ts` 里标注为「风控 / 请求频繁」，
 * 这里按「拿到的凭证被业务接口拒绝」复用：两者对用户是同一句话
 * ——「这次登录没真正生效，请重新扫码」。**不要**降级成 warn 后照样落盘。
 */
const CODE_SELF_CHECK_FAILED = "WJ-6004";

/** 平台原始码：405 但 `wx_code` 为空（不可能拿到凭证） */
const CODE_WX_CODE_MISSING = "wxCodeMissing";

/** 平台原始码：手机端取消 */
const CODE_WX_CANCELED = "canceled";

/** 平台原始码：换票被拒 */
const CODE_WX_EXCHANGE_FAILED = "loginExchangeFailed";

/** 平台原始码：长轮询返回了未知 / 异常码 */
const CODE_WX_POLL_ERROR = "wxPollError";

/** 平台原始码：二维码图片拿不到 */
const CODE_QR_IMAGE_FAILED = "qrImageFailed";

// ---------------------------------------------------------------------------
// 登录方式（同一平台的两条扫码通道）
// ---------------------------------------------------------------------------

/** 登录方式：微信扫码（`open.weixin.qq.com`，只有微信能扫） */
export const TX_LOGIN_METHOD_WECHAT = "wechat";

/** 登录方式：手机 QQ 扫码（`xui.ptlogin2.qq.com`，手机 QQ 能扫，问号见 `tx-ptlogin.ts`） */
export const TX_LOGIN_METHOD_QQ = "qq";

/**
 * 手机 QQ 通道的 `pollKey` 前缀。
 *
 * `IPlatformProvider.pollQrCode(pollKey)` 只收一个字符串，两条通道的键语义不同
 * （微信是 `uuid`，手机 QQ 是 `qrsig`），所以用前缀区分；`pollKey` 只在主进程内存里，
 * 加前缀不会泄漏到渲染层。
 */
const PTLOGIN_POLL_PREFIX = "ptlogin:";

/** 平台原始码：手机 QQ 通道某一步失败 */
const CODE_PTLOGIN_STEP_FAILED = "qqLoginStepFailed";

/**
 * 手机 QQ 通道的步骤 → 用户能看懂的一句话。
 *
 * 只给「这一步大概发生了什么」，**不带**上游地址和码（那些进日志，不进界面）。
 *
 * @param step 失败的步骤
 * @returns 中文短句
 */
function ptloginStepText(step: string): string {
    switch (step) {
        case "qr-show":
            return "二维码获取失败";
        case "qr-poll":
            return "扫码状态查询异常";
        case "check-sig":
            return "QQ 登录态校验失败";
        case "authorize":
            return "QQ 授权未通过";
        case "qq-login":
            return "换取音乐凭证失败";
        default:
            return "登录未完成";
    }
}

// ---------------------------------------------------------------------------
// 纯函数（单测直接调，不需要网络）
// ---------------------------------------------------------------------------

/**
 * 拼微信授权页 URL。
 *
 * `redirect_uri` 必须与 QQ 音乐前端拼的完全一致：
 * `https://y.qq.com/portal/wx_redirect.html?login_type=2&surl=<encode(https://y.qq.com/)>`
 * —— 少了 `login_type=2` 换票会被拒，`surl` 没二次 encode 则落地页参数丢失。
 *
 * 末尾的 `#wechat_redirect` 是微信开放平台的要求（虽是 fragment，服务端仍会看）。
 *
 * @returns 完整 URL
 */
export function buildWxQrConnectUrl(): string {
    const redirectUri =
        "https://y.qq.com/portal/wx_redirect.html?login_type=2&surl=" +
        encodeURIComponent(TX_WX_LANDING_URL);
    const query = [
        `appid=${TX_WX_APP_ID}`,
        `redirect_uri=${encodeURIComponent(redirectUri)}`,
        "response_type=code",
        "scope=snsapi_login",
        "state=STATE",
        "style=black",
    ].join("&");
    return `${TX_WX_QRCONNECT_URL}?${query}#wechat_redirect`;
}

/**
 * 拼二维码图片 URL。
 *
 * 微信返回的是**图片字节**（`image/jpeg`），不是文本 —— 所以走 `qrImageUrl` 而不是
 * `qrContent`（后者会被渲染层当成待编码的字符串交给 `QRCodeSVG`，扫出来是空白）。
 *
 * @param uuid 轮询键
 * @returns 图片 URL
 */
export function buildWxQrImageUrl(uuid: string): string {
    return `${TX_WX_QRCODE_IMAGE_BASE}/${encodeURIComponent(uuid)}`;
}

/**
 * 从授权页 HTML 里抠 `uuid`。
 *
 * 实测页面把 uuid 写在 `uuid=xxxx`（可能带引号、可能出现在 JS 串里），
 * 值只含 `[\w-]`，长度 15 左右（`081cAE0e3tSf000v`）。
 *
 * @param html 页面文本
 * @returns uuid；找不到返回 null
 */
export function extractWxUuid(html: string): string | null {
    const matched = /uuid=([\w-]{8,})/i.exec(typeof html === "string" ? html : "");
    return matched?.[1] ?? null;
}

/** 长轮询响应里我们关心的两个字段 */
export interface IWxLongPollResult {
    /** `wx_errcode`（解析不出时为 0） */
    errcode: number;
    /** `wx_code`（405 时才是有效值） */
    wxCode: string;
}

/**
 * 解析长轮询响应文本。
 *
 * 原文形如 `window.wx_errcode=408;window.wx_code='';`（`text/javascript`，**不是 JSON**）。
 * 单引号/双引号都兼容：平台偶尔会把值换成双引号（历史上出现过一次）。
 *
 * @param body 响应文本
 * @returns errcode + wxCode
 */
export function parseWxLongPoll(body: string): IWxLongPollResult {
    const text = typeof body === "string" ? body : "";
    const errcode = Number(/wx_errcode\s*=\s*(-?\d+)/.exec(text)?.[1] ?? 0);
    const wxCode =
        /wx_code\s*=\s*'([^']*)'/.exec(text)?.[1] ??
        /wx_code\s*=\s*"([^"]*)"/.exec(text)?.[1] ??
        "";
    return { errcode: Number.isFinite(errcode) ? errcode : 0, wxCode };
}

/**
 * `wx_errcode` → provider 状态。
 *
 * ⚠️ 未知码一律 `"error"`（例如 `416`）。映射成 `waiting` 会让 UI 对着一个
 * 已经坏掉的会话一直转圈，用户完全无从判断。
 *
 * @param errcode 平台码
 * @returns 归一状态
 */
export type WxPollStatus = "waiting" | "scanned" | "confirmed" | "expired" | "canceled" | "error";

export function mapWxPollCode(errcode: number): WxPollStatus {
    switch (errcode) {
        case 408:
            return "waiting";
        case 404:
            return "scanned";
        case 405:
            return "confirmed";
        case 402:
            return "expired";
        case 403:
            return "canceled";
        default:
            // 500 以及任何未收录的码（416 之类）
            return "error";
    }
}

/** 换票响应（`musicu.fcg` 单请求结构） */
interface ITxLoginResponse {
    code?: number;
    req?: {
        code?: number;
        subcode?: number;
        data?: {
            /** 票据（99 字符，微信登录是 `W_X_` 前缀） */
            musickey?: string;
            /**
             * 账号 id。
             *
             * ⚠️ 平台给的是**数字**（`1152921505239360319`），`JSON.parse` 后已经丢精度
             * （实测变成 `…360300`）。所以**优先用 Set-Cookie 里的 `wxuin` 字符串**，
             * 这里只作兜底，且命中兜底时要告警。
             */
            musicid?: number | string;
            /** 昵称（实测为空串，换票不返回） */
            nick?: string;
            /** 头像（同上，实测为空） */
            logo?: string;
            /** 失败原因 */
            errMsg?: string;
            [key: string]: unknown;
        };
    };
}

/** 业务接口通用响应（单请求结构） */
interface ITxSingleResponse<T> {
    code?: number;
    req?: { code?: number; subcode?: number; data?: T };
}

/** `GetPlaylistByUin` 的 `data`（只声明用得到的字段） */
interface ITxPlaylistData {
    total?: number;
    v_playlist?: Array<{
        dirId?: number;
        dirName?: string;
        tid?: number;
        songNum?: number;
        uin?: string;
        [key: string]: unknown;
    }>;
}

/** `GetHomepageHeader` 的 `data`（用于探测昵称字段，可能是空的） */
interface ITxHomepageData {
    Info?: {
        BaseInfo?: Record<string, unknown>;
        [key: string]: unknown;
    };
    [key: string]: unknown;
}

/** 凭证 payload（落 `SecretStore` 前的那份明文） */
interface ITxCredentialPayload extends Record<string, string> {
    /** 完整 Set-Cookie 拼成的 Cookie 头 */
    cookie: string;
    /** `musickey` */
    musicKey: string;
    /** 19 位账号 id */
    musicId: string;
    /** `"2"` = 微信登录 */
    loginType: string;
    /** 昵称（拿不到时不写这个键） */
    nick?: string;
    /** 头像（拿不到时不写这个键） */
    logo?: string;
}

/**
 * 昵称字段的候选键。
 *
 * `Name` / `Avatar` 是 **2026-11-09 实测确认**的（`BaseInfo` 的真实结构）：
 * `{ IsHost, IsSinger, EncryptedUin, Name, Avatar, BigAvatar, BackgroundImage, ... }`
 * 注意首字母大写，且**不是** `Nick` / `nick` —— 那两个键在真实响应里根本不存在。
 * 其余候选键保留作兜底，防止平台换字段名。
 */
const TX_NICK_KEYS = ["Name", "Nick", "nick", "NickName", "nickName", "name"] as const;
/** 头像字段的候选键（`Avatar` 优先，其次 `BigAvatar`，都是实测确认存在的键） */
const TX_LOGO_KEYS = [
    "Avatar",
    "BigAvatar",
    "HeadPic",
    "headpic",
    "Logo",
    "logo",
    "HeadUrl",
    "headUrl",
] as const;

/**
 * 从 `BaseInfo` 里挑第一个非空字符串。
 *
 * 只按**已知候选键**取值，取不到就返回空串 —— **不猜字段、不编造昵称**。
 * 调用方同时会把真实键名打进日志，便于后续把候选键收敛成确定的那一个。
 *
 * @param baseInfo 平台对象
 * @param keys 候选键
 * @returns 值（取不到返回空串）
 */
function pickFirstText(baseInfo: Record<string, unknown>, keys: readonly string[]): string {
    for (const key of keys) {
        const value = baseInfo[key];
        if (typeof value === "string" && value.trim()) {
            return value.trim();
        }
    }
    return "";
}

/**
 * QQ 音乐 provider（微信扫码）。
 *
 * `verified = true`：出码 / 长轮询 / 换票 / 读歌单四个环节都已按真实账号跑通
 * （2026-11-09，拿到「我喜欢」253 首）。
 */
export class TxProvider extends AbstractPlatformProvider {
    readonly platform = "tx" as const;

    readonly displayName = "QQ 音乐";

    readonly tier = 1 as const;

    readonly verified = true;

    /**
     * 昵称拿不到的告警只打一次（每次登录都刷一条没有信息量的日志是噪音）。
     */
    private nickUnavailableWarned = false;

    /**
     * 这个平台的两条扫码通道。
     *
     * 微信的码**只有微信能扫**，手机 QQ 的码**手机 QQ 能扫** —— 两条都留着，
     * 是因为真实用户手里不一定装了哪个 App（2026-11-16 加手机 QQ 通道就是为此）。
     */
    readonly loginMethods: readonly IProviderLoginMethod[] = [
        {
            id: TX_LOGIN_METHOD_WECHAT,
            label: "微信扫码",
            note: "用手机微信扫，扫码后手机上点确认",
        },
        {
            id: TX_LOGIN_METHOD_QQ,
            label: "手机 QQ 扫码",
            note: "用手机 QQ 扫，扫码后手机上点确认",
        },
    ];

    /**
     * 按通道给有效期：两条通道的上游节奏不一样，不能共用同一个值。
     *
     * 这是本类**唯一**的 TTL 覆盖点 —— 平台级 `qrTtlMs` 已经交回基类查表
     * （`PLATFORM_QR_TTL_MS.tx = 300_000`，即默认的微信通道），
     * 这里只处理「同一平台两条通道窗口不同」：
     * - `qq`（手机 QQ ptlogin）→ `PTLOGIN_QR_TTL_MS` = 120_000（实测窗口）；
     * - 其它（`""` / `wechat`）→ 基类查表 = 300_000（微信长轮询窗口）。
     *
     * ⚠️ 不要把这两个数「统一」成一个：120s 的码被判成 300s 会让用户白等，
     * 300s 的码被判成 120s 会在码还能扫时提示刷新、白扔一张有效码。
     *
     * @param method 登录方式 id
     * @returns 有效期（ms）
     */
    protected qrTtlMsOf(method: string): number {
        return method === TX_LOGIN_METHOD_QQ ? PTLOGIN_QR_TTL_MS : this.qrTtlMs;
    }

    /**
     * 出码（按通道分发）。
     *
     * @param method 登录方式 id（空 = 微信通道，与加通道之前的行为一致）
     * @returns `qrImageUrl` 为 `data:image/…;base64,…`，`pollKey` 见各分支
     */
    protected async requestQrCode(method: string): Promise<IRawQrCode> {
        return method === TX_LOGIN_METHOD_QQ ? this.requestPtloginQr() : this.requestWechatQr();
    }

    /**
     * 微信通道出码：授权页 HTML → uuid → 二维码图片 → dataURL。
     *
     * @returns `qrImageUrl` 为 `data:image/jpeg;base64,…`，`pollKey` 为 uuid
     * @throws {Error} 页面里没有 uuid / 图片为空（都会被基类转成 `WJ-6001`）
     */
    private async requestWechatQr(): Promise<IRawQrCode> {
        const page = await this.request<string>({
            platform: "tx",
            url: buildWxQrConnectUrl(),
            method: "GET",
            // 返回的是 HTML，按 json 解析会直接抛 "Unexpected token '<'"
            parse: "text",
            headers: {
                "User-Agent": TX_BROWSER_UA,
                Accept: "text/html,application/xhtml+xml",
                Referer: "https://y.qq.com/",
            },
            timeoutMs: TX_WX_PAGE_TIMEOUT_MS,
            retries: 0,
            withAuth: false,
            skipDedupe: true,
        });

        const html =
            typeof page.data === "string" && page.data ? page.data : String(page.rawText ?? "");
        const uuid = extractWxUuid(html);
        if (!uuid) {
            this.logger?.warn?.(
                `[platform-auth][tx] 微信授权页里没有 uuid（http=${page.status}，页面长度 ${html.length}，前 120 字：${html.slice(0, 120)}）`,
            );
            throw new Error("微信二维码出码失败：授权页里没有 uuid");
        }

        const image = await this.request<Buffer>({
            platform: "tx",
            url: buildWxQrImageUrl(uuid),
            method: "GET",
            // 二维码是**图片字节**，必须按 buffer 拿（按 text 拿会被解成乱码字符串）
            parse: "buffer",
            headers: {
                "User-Agent": TX_BROWSER_UA,
                Referer: "https://open.weixin.qq.com/",
                Accept: "image/avif,image/webp,image/*,*/*;q=0.8",
            },
            timeoutMs: TX_WX_PAGE_TIMEOUT_MS,
            retries: 0,
            withAuth: false,
            skipDedupe: true,
        });

        const buffer = Buffer.isBuffer(image.data)
            ? image.data
            : Buffer.from(image.data ?? "");
        if (!buffer.length) {
            this.logger?.warn?.(
                `[platform-auth][tx] 二维码图片为空（http=${image.status}，content-type=${image.headers?.["content-type"] ?? "无"}）`,
            );
            throw new Error(`微信二维码图片下载失败（${CODE_QR_IMAGE_FAILED}）`);
        }

        const contentType = String(image.headers?.["content-type"] ?? "").toLowerCase();
        const mime = contentType.startsWith("image/") ? contentType.split(";")[0].trim() : "image/jpeg";
        const qrImageUrl = `data:${mime};base64,${buffer.toString("base64")}`;

        this.logger?.info?.(
            `[platform-auth][tx] 微信二维码获取成功（uuid 长度 ${uuid.length}，${mime}，${buffer.length} 字节，有效 ${TX_QR_TTL_MS / 1000}s）`,
        );

        return { qrContent: "", qrImageUrl, pollKey: uuid };
    }

    /**
     * 手机 QQ 通道出码（`xui.ptlogin2.qq.com/ssl/ptqrshow`）。
     *
     * 图片是 **PNG**，`qrsig` 在同一次响应的 `Set-Cookie` 里 —— 两者都拿到才算成功。
     * `pollKey` 加 `ptlogin:` 前缀，`pollQrCode` 靠它分流。
     *
     * @returns `qrImageUrl` 为 `data:image/png;base64,…`，`pollKey` 为 `ptlogin:<qrsig>`
     */
    private async requestPtloginQr(): Promise<IRawQrCode> {
        const qr = await createPtloginQr(this.request);
        this.logger?.info?.(
            `[platform-auth][tx] 手机 QQ 二维码获取成功（qrsig 长度 ${qr.qrsig.length}，有效 ${PTLOGIN_QR_TTL_MS / 1000}s）`,
        );
        return { qrContent: "", qrImageUrl: qr.qrImageUrl, pollKey: `${PTLOGIN_POLL_PREFIX}${qr.qrsig}` };
    }

    /**
     * 手机 QQ 通道的一次状态查询（`ptqrlogin`）与换票（`check_sig` → `authorize` → `QQLogin`）。
     *
     * @param qrsig 出码那一次拿到的凭据
     * @returns 该码当前状态；`0`（已确认）时在这里就把凭证换回来
     */
    private async pollPtloginCode(qrsig: string): Promise<IProviderPollResult> {
        try {
            const outcome = await pollPtloginQr(this.request, qrsig);
            if (outcome.status === "waiting") {
                return { status: "waiting" };
            }
            if (outcome.status === "scanned") {
                return { status: "scanned" };
            }
            if (outcome.status === "expired") {
                this.logger?.info?.("[platform-auth][tx] 手机 QQ 二维码已失效（65）");
                return { status: "expired" };
            }
            const result = await exchangePtloginCredential(this.request, outcome.checkSigUrl);
            return this.acceptLogin({ source: "手机 QQ", setCookie: result.setCookie, data: result.data });
        } catch (err) {
            // 网络抖动交给上层重试（连续 N 次才判死）；协议层的失败是确定的，直接报给用户
            if (err instanceof PtloginError) {
                this.logger?.warn?.(
                    `[platform-auth][tx] 手机 QQ 通道在 ${err.step} 步失败（${err.message}，` +
                        `上游码=${err.upstreamCode ?? "无"}，http=${err.httpStatus ?? "无"}）`,
                );
                return this.errorResult(
                    CODE_PTLOGIN_STEP_FAILED,
                    `手机 QQ 登录未完成（${ptloginStepText(err.step)}），请重新扫码`,
                );
            }
            throw err;
        }
    }

    /**
     * 单次轮询（只发一次长轮询，**不起定时器**）。
     *
     * 状态映射见 `mapWxPollCode`；`405` 时立刻用 `wx_code` 换票 + 自检，
     * 通过才返回 `success`（凭证不经过 `accept()` → 不落盘 → 界面不会假装登录成功）。
     *
     * @param pollKey uuid
     * @returns 该码当前状态
     */
    async pollQrCode(pollKey: string): Promise<IProviderPollResult> {
        if (!pollKey) {
            return this.errorResult(CODE_QR_FAILED, "轮询键缺失，请刷新二维码");
        }

        // 手机 QQ 通道的键带前缀（见 `PTLOGIN_POLL_PREFIX`），其余都走微信长轮询
        if (pollKey.startsWith(PTLOGIN_POLL_PREFIX)) {
            return this.pollPtloginCode(pollKey.slice(PTLOGIN_POLL_PREFIX.length));
        }

        const response = await this.request<string>({
            platform: "tx",
            url: TX_WX_LONG_POLL_URL,
            method: "GET",
            // ⚠️ 时间戳参数：缺了会被中间层缓存，用户扫了码我们还在看旧响应
            params: { uuid: pollKey, _: Date.now() },
            // 响应是 `window.wx_errcode=408;…` 这种 JS 片段，**必须**按 text 解析
            parse: "text",
            headers: {
                "User-Agent": TX_BROWSER_UA,
                Referer: "https://open.weixin.qq.com/",
                Accept: "*/*",
            },
            // 服务端 hold ~15s，30s 是余量；**重试会叠出第二个长轮询**
            timeoutMs: TX_WX_POLL_TIMEOUT_MS,
            retries: 0,
            withAuth: false,
            skipDedupe: true,
        });

        const body =
            typeof response.data === "string" && response.data
                ? response.data
                : String(response.rawText ?? "");
        const { errcode, wxCode } = parseWxLongPoll(body);

        switch (mapWxPollCode(errcode)) {
            case "waiting":
                return { status: "waiting" };
            case "scanned":
                return { status: "scanned" };
            case "expired":
                this.logger?.info?.("[platform-auth][tx] 微信二维码已失效（402）");
                return { status: "expired" };
            case "canceled":
                this.logger?.info?.("[platform-auth][tx] 手机端取消了登录（403）");
                return this.errorResult(CODE_WX_CANCELED, "登录已取消（手机端点了取消），请重新扫码");
            case "confirmed":
                return this.exchangeCode(wxCode);
            case "error":
            default:
                this.logger?.warn?.(
                    `[platform-auth][tx] 微信长轮询返回异常码（wx_errcode=${errcode || "无"}，http=${response.status}，前 120 字：${body.slice(0, 120)}）`,
                );
                return this.errorResult(
                    CODE_WX_POLL_ERROR,
                    `登录状态查询异常（平台码 ${errcode || "无"}），请刷新二维码重试`,
                );
        }
    }

    /**
     * 用 `wx_code` 换正式凭证（`musicu.fcg` + `LoginServer.Login`）。
     *
     * @param wxCode 405 响应里的授权码
     * @returns 成功（带凭证）或明确的错误
     */
    private async exchangeCode(wxCode: string): Promise<IProviderPollResult> {
        if (!wxCode) {
            // 405 但没有 code：无头方案不可行，必须走 redirect_uri 那套
            this.logger?.warn?.("[platform-auth][tx] 收到 405 但 wx_code 为空，无法换票");
            return this.errorResult(
                CODE_WX_CODE_MISSING,
                "微信没有带回授权码，请重新扫码（若反复失败请更新微信后重试）",
            );
        }

        const response = await this.request<ITxLoginResponse>({
            platform: "tx",
            url: TX_MUSICU_URL,
            method: "POST",
            headers: {
                // ⚠️ 虽然是 JSON body，但**实测必须**声明成 form-urlencoded
                "Content-Type": "application/x-www-form-urlencoded",
                "User-Agent": TX_BROWSER_UA,
                Referer: "https://y.qq.com/",
                Origin: "https://y.qq.com",
                Accept: "*/*",
            },
            body: {
                comm: {
                    g_tk: 5381,
                    platform: "yqq",
                    ct: 24,
                    cv: 0,
                    tmeAppID: "qqmusic",
                    // 换票这一步平台样例给的就是字符串 "1"（与业务请求的 2 不同，别统一）
                    tmeLoginType: "1",
                    format: "json",
                },
                req: {
                    module: TX_LOGIN_MODULE,
                    method: "Login",
                    param: { strAppid: TX_WX_APP_ID, code: wxCode },
                },
            },
            parse: "json",
            // 换票不跟随重定向：要拿原始响应头里的 Set-Cookie
            maxRedirects: 0,
            retries: 0,
            withAuth: false,
            skipDedupe: true,
        });

        const req = response.data?.req;
        if (req?.code !== 0) {
            this.logger?.warn?.(
                `[platform-auth][tx] 换票失败（req.code=${req?.code ?? "无"}，subcode=${req?.subcode ?? "无"}，errMsg=${String(req?.data?.errMsg ?? "") || "无"}，http=${response.status}）`,
            );
            return this.errorResult(
                CODE_WX_EXCHANGE_FAILED,
                `换取登录凭证失败（平台码 ${req?.code ?? "无"}），请重新扫码`,
            );
        }

        const data = req.data ?? {};
        return this.acceptLogin({ source: "微信", setCookie: response.setCookie, data });
    }

    /**
     * 收下换票结果：`Set-Cookie` → cookie jar → 登录态三元组 → 自检 → 凭证 payload。
     *
     * 微信与手机 QQ 两条通道的上游不一样，但**换回来的东西是同一种**（`musickey` /
     * `musicid` + 一整套 cookie），所以收尾必须只有一份实现：分开写迟早一边漏掉
     * 「`qqmusic_key` 缺失时用 `qm_keyst` 补」「账号 id 优先取 cookie」这些坑。
     *
     * @param args.source 日志里区分通道（「微信」/「手机 QQ」）
     * @param args.setCookie 换票响应下发的原始 cookie 列表
     * @param args.data 换票响应里的 `req.data`
     * @returns `success`（带凭证）或明确的错误结果
     */
    private async acceptLogin(args: {
        source: string;
        setCookie: readonly string[];
        data: Record<string, unknown>;
    }): Promise<IProviderPollResult> {
        const { source, data } = args;
        // 完整收下 Set-Cookie：`qqmusic_key` / `qm_keyst` / `euin` / `wxuin` /
        // `tmeLoginType` / `wxrefresh_token` 都在这里，只取 qqmusic_key 是上一版失败的原因之一
        const jar = new Map<string, string>();
        const touched = applySetCookies(jar, [...args.setCookie]);
        // ⚠️ `platformRequest` 的 setCookie 是**数组**，绝不能 join(",") 后再切
        //    （`Expires=Wed, 21 Oct …` 自带逗号，join 完再也切不回来）

        const keyFromCookie = jar.get("qqmusic_key") ?? "";
        const keyFromBody = typeof data.musickey === "string" ? data.musickey : "";
        const musicKey = keyFromCookie || keyFromBody;
        if (!musicKey) {
            this.logger?.warn?.(
                `[platform-auth][tx] 换票返回 code=0 但没有 musickey（${source}通道，Set-Cookie 键：${touched.join(",") || "无"}）`,
            );
            return this.errorResult(
                CODE_SELF_CHECK_FAILED,
                "登录结果里没有票据，请重新扫码",
            );
        }
        // 少数情况下 Set-Cookie 只给 qm_keyst（与 qqmusic_key 同值）；补齐成标准键
        if (!jar.has("qqmusic_key")) {
            jar.set("qqmusic_key", musicKey);
        }
        if (!jar.has("qm_keyst")) {
            jar.set("qm_keyst", musicKey);
        }

        // ⚠️ 账号 id **优先取 cookie**：`req.data.musicid` 是数字，19 位已经超过
        //    Number.MAX_SAFE_INTEGER，JSON.parse 后必然丢精度（实测 …319 → …300）
        const idFromCookie = jar.get("wxuin") ?? jar.get("qqmusic_uin") ?? "";
        const idFromBody =
            data.musicid === undefined || data.musicid === null ? "" : String(data.musicid);
        const musicId = idFromCookie || idFromBody;
        if (!musicId) {
            this.logger?.warn?.(
                `[platform-auth][tx] 换票返回 code=0 但拿不到账号 id（Set-Cookie 键：${touched.join(",") || "无"}）`,
            );
            return this.errorResult(CODE_SELF_CHECK_FAILED, "登录结果里没有账号 id，请重新扫码");
        }
        if (!idFromCookie) {
            this.logger?.warn?.(
                `[platform-auth][tx] 账号 id 来自换票响应的数字字段（可能已丢精度：${musicId}），请复核 cookie 是否完整`,
            );
        }

        const cookie = serializeCookieJar(jar);
        const loginType = resolveTxLoginType(musicKey);
        const credential: ITxAuthCredential = { musicId, musicKey, loginType };

        const verdict = await this.verifyCredential(credential, cookie);
        if (verdict) {
            return verdict;
        }

        const payload: ITxCredentialPayload = {
            cookie,
            musicKey,
            musicId,
            loginType: String(loginType),
        };
        // 换票不返回昵称（实测空串）；有值就存，没有就不写这个键
        const nick = typeof data.nick === "string" ? data.nick.trim() : "";
        if (nick) {
            payload.nick = nick;
        }
        const logo = typeof data.logo === "string" ? data.logo.trim() : "";
        if (logo) {
            payload.logo = logo;
        }

        // ⚠️ 只打长度与键名，**永不打印票据/cookie 的值**
        const expiresAt = this.readTxExpiresAt(jar.get("qqmusic_key_expiresIn"));
        this.logger?.info?.(
            `[platform-auth][tx] 登录成功（${source}通道，cookie 键：${Array.from(jar.keys()).join(",") || "无"}，` +
                `musicKey 长度 ${musicKey.length}，musicId 长度 ${musicId.length}，` +
                `loginType=${loginType}，expiresAt=${expiresAt ? "有" : "无"}）`,
        );

        return { status: "success", raw: { payload, expiresAt } };
    }

    /**
     * `qqmusic_key_expiresIn` → 绝对毫秒时间戳。
     *
     * 语义未在真机上逐字确认，所以按**量级**判断而不是硬编码单位：
     * - `> 1e12` → 已是毫秒时间戳；
     * - `> 1e9`  → 秒级时间戳；
     * - 其它     → 剩余秒数（TTL）。
     *
     * 换票这一步实测不下发 `qqmusic_key_expiresIn`，所以通常是 undefined
     * （凭证不过期，只在 `checkLogin` 判失效）。
     *
     * @param raw 原始值
     * @returns 绝对时间戳；解析不出返回 undefined
     */
    private readTxExpiresAt(raw: string | undefined): number | undefined {
        const value = Number(raw ?? "");
        if (!Number.isFinite(value) || value <= 0) {
            return undefined;
        }
        const now = Date.now();
        if (value > 1e12) {
            return Math.trunc(value);
        }
        if (value > 1e9) {
            return Math.trunc(value * 1000);
        }
        return now + Math.trunc(value * 1000);
    }

    /**
     * 发一个**带登录态**的 `musicu.fcg` 单请求。
     *
     * 收口在这里的原因：自检 / 登录态校验 / 用户信息三处都要发，形状必须完全一致
     * （`authst` comm + `Cookie` 头 + Chrome UA + `Referer: y.qq.com`）。
     * 三份拷贝里任何一处写错的表现都是 `500003`，最难查。
     *
     * @param args.cookie Cookie 头（**本次新拿到的**，不是 cookieProvider 里的旧值）
     * @param args.credential 登录态三元组
     * @param args.module `musicu` 的 module
     * @param args.method 方法名
     * @param args.param 参数
     * @returns 原始响应
     */
    private async callMusicu<T>(args: {
        cookie: string;
        credential: ITxAuthCredential;
        module: string;
        method: string;
        param: Record<string, unknown>;
    }): Promise<ITxSingleResponse<T>> {
        const response = await this.request<ITxSingleResponse<T>>({
            platform: "tx",
            url: TX_MUSICU_URL,
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "User-Agent": TX_BROWSER_UA,
                Referer: "https://y.qq.com/",
                Origin: "https://y.qq.com",
                Cookie: args.cookie,
            },
            body: buildTxAuthBody(args.credential, {
                module: args.module,
                method: args.method,
                param: args.param,
            }),
            parse: "json",
            retries: 0,
            // 用调用方给的 cookie，别让 cookieProvider 再注入一遍（可能是旧值）
            withAuth: false,
            skipDedupe: true,
        });
        return response.data;
    }

    /**
     * 凭证自检（两步，都要过）。
     *
     * ⚠️ 为什么不是 `GetHomepageHeader` / `GetLoginUserInfo`：这两个接口对微信 authst
     * 凭证**一律 500003**（实测，见文件头），把它们当自检等于「登录永远失败」。
     *
     * 第 ① 步 `PlaylistFavRead / GetPlaylistFavList` 是**真正的鉴权校验**：
     * 真票据 `code=0`，伪造的 `W_X_` 票据稳定 `code=1000`（2026-11-09 正反顺序各 3 次复现）。
     *
     * 第 ② 步 `PlaylistBaseRead / GetPlaylistByUin` 证明「登录后真正要用的能力可用」
     * —— 它按 `uin` 公开读取（拿别的 uin 也能读到），所以**只**用来验证账号 id 真实、
     * comm 形状被网关接受，并顺手把歌单数写进日志。
     *
     * 网络异常**不**吞掉（抛给上层轮询重试）—— 抖动 ≠ 凭据无效。
     *
     * @param credential 登录态三元组
     * @param cookie Cookie 头
     * @returns 成功返回 `null`；失败返回错误结果
     */
    private async verifyCredential(
        credential: ITxAuthCredential,
        cookie: string,
    ): Promise<IProviderPollResult | null> {
        const authData = await this.callMusicu<unknown>({
            cookie,
            credential,
            module: "music.musicasset.PlaylistFavRead",
            method: "GetPlaylistFavList",
            param: { uin: credential.musicId },
        });
        const authCode = authData?.req?.code;
        if (authCode !== 0) {
            this.logger?.warn?.(
                `[platform-auth][tx] 凭证自检未通过（GetPlaylistFavList req.code=${authCode ?? "无"}），拒绝落盘`,
            );
            return this.errorResult(
                CODE_SELF_CHECK_FAILED,
                "登录凭据自检未通过（业务接口拒绝该凭证），请重新扫码",
            );
        }

        const playlistData = await this.callMusicu<ITxPlaylistData>({
            cookie,
            credential,
            module: "music.musicasset.PlaylistBaseRead",
            method: "GetPlaylistByUin",
            param: { uin: credential.musicId },
        });
        const playlistCode = playlistData?.req?.code;
        if (playlistCode !== 0) {
            this.logger?.warn?.(
                `[platform-auth][tx] 凭证自检未通过（GetPlaylistByUin req.code=${playlistCode ?? "无"}），拒绝落盘`,
            );
            return this.errorResult(
                CODE_SELF_CHECK_FAILED,
                "登录凭据自检未通过（读不到该账号的歌单），请重新扫码",
            );
        }

        const playlists = playlistData?.req?.data?.v_playlist;
        const count = Array.isArray(playlists) ? playlists.length : 0;
        this.logger?.info?.(
            `[platform-auth][tx] 凭证自检通过（GetPlaylistFavList code=0，GetPlaylistByUin code=0，歌单数 ${count}）`,
        );
        return null;
    }

    /**
     * 拉取用户信息。
     *
     * ⚠️ 昵称/头像**这套凭证拿不到**：换票不返回，`GetHomepageHeader` 又对微信 authst
     * 凭证返回 500003。这里仍会试一次 `GetHomepageHeader`（万一平台修好了），
     * 拿到就取；拿不到就**留空并 warn**，绝不编造。
     * 渲染层的 `resolveAccountName` 会把空昵称回落成「QQ音乐账号」。
     *
     * @param raw 明文凭证
     * @returns 昵称 + 头像 + musicId（昵称可能是空串）
     */
    async getUserInfo(raw: IProviderCredential): Promise<IProviderUserInfo> {
        const { cookie, musicId, musicKey, loginType } = this.splitCredential(raw);

        // 换票/自检阶段已经缓存了昵称 → 省一次请求
        const cachedNick = raw.payload?.nick ?? "";
        if (cachedNick) {
            return {
                nickname: cachedNick,
                avatarUrl: raw.payload?.logo || undefined,
                userId: musicId || undefined,
            };
        }

        if (!cookie || !musicId) {
            throw new Error("QQ 音乐凭证不完整（缺少 cookie 或 musicId）");
        }

        const baseInfo = await this.tryReadBaseInfo(cookie, { musicId, musicKey, loginType });
        if (baseInfo) {
            const nickname = pickFirstText(baseInfo, TX_NICK_KEYS);
            const avatarUrl = pickFirstText(baseInfo, TX_LOGO_KEYS) || undefined;
            if (nickname || avatarUrl) {
                return { nickname, avatarUrl, userId: musicId };
            }
            // 接口通了但键名不认识 → 把真实键名打出来，便于后续收敛候选键
            this.logger?.warn?.(
                `[platform-auth][tx] BaseInfo 里没有可用的昵称/头像键（真实键：${Object.keys(baseInfo).join(",") || "无"}）`,
            );
            return { nickname: "", userId: musicId };
        }

        if (!this.nickUnavailableWarned) {
            this.nickUnavailableWarned = true;
            this.logger?.warn?.(
                "[platform-auth][tx] QQ 音乐不返回昵称（GetHomepageHeader 对该凭证 500003），账号名将回落到「QQ音乐账号」",
            );
        }
        return { nickname: "", userId: musicId };
    }

    /**
     * 尝试读 `GetHomepageHeader` 的 `BaseInfo`（**从不抛错**）。
     *
     * @param cookie Cookie 头
     * @param credential 登录态三元组
     * @returns BaseInfo；失败返回 null
     */
    private async tryReadBaseInfo(
        cookie: string,
        credential: ITxAuthCredential,
    ): Promise<Record<string, unknown> | null> {
        try {
            const data = await this.callMusicu<ITxHomepageData>({
                cookie,
                credential,
                /**
                 * ⚠️ module 必须是 `music.UnifiedHomepage.UnifiedHomepageSrv`。
                 *
                 * 之前写成 `music.PlaylistHomeServer` 时，**同一份有效凭证**
                 * 稳定返回 `code=500003` —— 这个码看起来像「未登录」，实际是
                 * 「这个 module 不认识你的凭证」，非常容易误判成票据无效。
                 *
                 * 换成 `UnifiedHomepageSrv` 后实测 `code=0`，`data.Info` 里能拿到
                 * `BaseInfo` / `FansNum` / `FollowNum` / `Gender` / `ID` / `Certificate`
                 * （2026-11-09，微信 authst 凭证）。
                 */
                module: "music.UnifiedHomepage.UnifiedHomepageSrv",
                method: "GetHomepageHeader",
                param: {},
            });
            if (data?.req?.code !== 0) {
                return null;
            }
            const baseInfo = data?.req?.data?.Info?.BaseInfo;
            return baseInfo && typeof baseInfo === "object" ? baseInfo : null;
        } catch (err) {
            this.logger?.warn?.(
                `[platform-auth][tx] 读取用户信息失败（不影响登录）：${err instanceof Error ? err.message : String(err)}`,
            );
            return null;
        }
    }

    /**
     * 校验登录态。
     *
     * 判据是 `PlaylistFavRead / GetPlaylistFavList` 的 `req.code`（**这是实测唯一
     * 能区分真假票据的接口**：真票据 `code=0`，伪造的 `W_X_` 票据稳定 `code=1000`）：
     * - `0`     → valid
     * - `1000`  → expired（票据无效）
     * - `500003` / `80030` → expired（登录态缺失 / 账号不存在）
     * - 其它    → unknown（**不误伤**：网络/风控问题不该让用户掉线）
     *
     * @param raw 明文凭证
     * @returns 登录态结论
     */
    async checkLogin(raw: IProviderCredential): Promise<CredentialVerdict> {
        const { cookie, musicId, musicKey, loginType } = this.splitCredential(raw);
        if (!cookie || !musicId || !musicKey) {
            return "expired";
        }

        const data = await this.callMusicu<unknown>({
            cookie,
            credential: { musicId, musicKey, loginType },
            module: "music.musicasset.PlaylistFavRead",
            method: "GetPlaylistFavList",
            param: { uin: musicId },
        });
        const code = data?.req?.code;
        if (code === 0) {
            return "valid";
        }
        if (code === 1000 || code === 500003 || code === 80030) {
            return "expired";
        }
        this.logger?.warn?.(
            `[platform-auth][tx] checkLogin 未知返回（req.code=${code ?? "无"}），暂不判定`,
        );
        return "unknown";
    }

    /**
     * 从凭证里取 `cookie` / `musicId` / `musicKey` / `loginType`。
     *
     * `musicId` / `musicKey` 缺失时回落到 cookie（旧凭证没存 payload 时的兜底）。
     *
     * @param raw 明文凭证
     * @returns 四个关键字段
     */
    private splitCredential(raw: IProviderCredential): {
        cookie: string;
        musicId: string;
        musicKey: string;
        loginType: number;
    } {
        const cookie = raw.payload?.cookie ?? "";
        const fromCookie = parseTxAuthCookie(cookie);
        const musicId = raw.payload?.musicId || fromCookie?.musicId || "";
        const musicKey = raw.payload?.musicKey || fromCookie?.musicKey || "";
        const declared = Number(raw.payload?.loginType);
        const loginType =
            Number.isFinite(declared) && declared > 0
                ? Math.trunc(declared)
                : resolveTxLoginType(musicKey);
        return { cookie, musicId, musicKey, loginType };
    }
}

/** tx 的凭证必需键（缺 `qqmusic_key` 等于没登录） */
export const TX_REQUIRED_CREDENTIAL_KEYS = ["qqmusic_key", "musicId"] as const;

/**
 * 从 cookie 串里取单个字段（保留导出：适配器/探针脚本共用同一套解析口径）。
 *
 * 实现落在 `@shared/platform-http/main/tx-auth`，与业务请求用的是同一份解析，
 * 避免「登录侧与适配器侧对同一个 cookie 理解不一致」。
 *
 * @param cookieString cookie 串
 * @param name 字段名
 * @returns 值（不存在返回空串）
 */
export const readTxCookie = readTxCookieValue;

/**
 * 算业务接口用的 `g_tk`（保留导出给探针脚本用）。
 *
 * @param cookie cookie 串
 * @param musicKey 账号票据（cookie 里没有 `p_skey`/`skey` 时的来源）
 * @returns gtk
 */
export function txMusicGtk(cookie: string, musicKey = ""): number {
    const key = readTxCookieValue(cookie, "p_skey") || readTxCookieValue(cookie, "skey") || musicKey;
    return hash33(key, 5381);
}

/**
 * 把已有 cookie 串转成 jar。
 * @param cookieString cookie 串
 * @returns jar
 */
export function toCookieJar(cookieString: string): Map<string, string> {
    return parseCookieString(cookieString);
}

/**
 * jar → `Cookie` 请求头。
 * @param jar jar
 * @returns cookie 串
 */
export function jarToCookie(jar: Map<string, string>): string {
    return serializeCookieJar(jar);
}

export { hash33 };
