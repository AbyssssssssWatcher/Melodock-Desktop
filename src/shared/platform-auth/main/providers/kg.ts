/**
 * @file src/shared/platform-auth/main/providers/kg.ts
 * @description
 * 酷狗音乐 provider（二维码登录）。
 *
 * ## 协议（H5 扫码，2026-11 实测可出码）
 *
 * | 步骤 | 请求 | 关键点 |
 * | --- | --- | --- |
 * | 出码 | `GET /v2/qrcode` | 回 `data.qrcode`（轮询键）+ `data.qrcode_img`（PNG base64） |
 * | 轮询 | `GET /v2/get_userinfo_qrcode` | `data.status`：0 过期 / 1 等待 / 2 待确认 / 4 成功 |
 * | 换凭证 | 同上，`status === 4` | `data.token` + `data.userid` **必需** |
 *
 * ## 三条最容易写错的点
 *
 * 1. **`signature` 是硬要求**：缺了或参数不全一律 `error_code:20010 参数错误`
 *    （不是「没权限」，很容易被误判成接口下线）。签名算法是 Web 版的
 *    `MD5(盐 + 按 `k=v` 排序拼接 + 盐)`，且**签名覆盖所有实际发送的参数**
 *    （`dfid` / `mid` / `uuid` / `appid` / `clientver` / `clienttime` 一个都不能少）。
 * 2. **出码用 `appid=1014`，轮询用 `appid=1005`**：两者不一致是官方 H5 的行为，
 *    统一成同一个值反而会失败。
 * 3. **出码/轮询不能带已有登录态**（`withAuth: false`）：和 wy 一样，平台会把
 *    「已登录用户来扫二维码」判成异常。
 *
 * ## 刻意不做的事
 *
 * - 不 `setInterval`：轮询节奏由 `QrSessionManager` 控制；
 * - 不在日志里打 `token` / `signature`；
 * - `checkLogin` 在拿不准时返回 `unknown`（不误删用户登录态）。
 */

import { createHash, randomBytes } from "node:crypto";

import { AbstractPlatformProvider, type IRawQrCode, type MappedPollStatus } from "../provider-base";
import type {
    CredentialVerdict,
    IProviderCredential,
    IProviderPollResult,
    IProviderUserInfo,
} from "../types";

/** 出码接口 */
const KG_QRCODE_URL = "https://login-user.kugou.com/v2/qrcode";
/** 轮询接口 */
const KG_POLL_URL = "https://login-user.kugou.com/v2/get_userinfo_qrcode";
/** 二维码承载的页面（用户用酷狗 App 扫这个 URL） */
const KG_LOGIN_PAGE = "https://h5.kugou.com/apps/loginQRCode/html/index.html?qrcode=";
/** Web 版签名盐值（公开在 H5 的 JS 里，不是密钥） */
const KG_WEB_SALT = "NVPh5oo715z5DIWAeQlhMDsWXXQV4hwt";
/** 出码用的 appid（官方 H5 固定 1014） */
const KG_QRCODE_APPID = "1014";
/** 轮询 / 用户信息用的 appid */
const KG_APPID = "1005";
/** 来源 appid */
const KG_SRCAPPID = "2919";
/** 客户端版本号（与官方 H5 一致） */
const KG_CLIENTVER = "20489";
/** 出码失败 */
const CODE_QR_FAILED = "WJ-6001";
/** 登录成功但没给 token */
const CODE_MISSING_TOKEN = "WJ-6003";

/** 扫码响应（只声明用到的字段） */
interface IKgQrCodeResponse {
    status?: number;
    error_code?: number;
    data?: { qrcode?: string; qrcode_img?: string } | null;
}

/** 轮询响应（只声明用到的字段） */
interface IKgPollResponse {
    status?: number;
    error_code?: number;
    data?: {
        status?: number;
        token?: string;
        userid?: number | string;
        nickname?: string;
        pic?: string;
    } | null;
}

/**
 * 酷狗 provider。
 *
 * `verified = false`：出码链路已实测（能拿到二维码），但「扫码 → 确认 → 落盘」
 * 需要真机扫码验收，验收通过前不要把入口当成「已实测」。
 */
export class KgProvider extends AbstractPlatformProvider {
    readonly platform = "kg" as const;

    readonly displayName = "酷狗音乐";

    readonly tier = 1 as const;

    readonly verified = false;

    /** 本次会话的设备标识（出码与轮询必须是同一个，否则平台认不出） */
    private readonly device = {
        mid: randomBytes(16).toString("hex"),
        dfid: "-",
        uuid: "-",
    };

    /**
     * 申请二维码。
     *
     * @returns `qrContent` 为 H5 扫码页 URL；`pollKey` 为 `data.qrcode`
     * @throws {Error} 平台没回 `qrcode` 时抛错（由基类转成 `WJ-6001`）
     */
    protected async requestQrCode(): Promise<IRawQrCode> {
        const qrcodeTxt = `https://h5.kugou.com/apps/loginQRCode/html/index.html?appid=${KG_APPID}&`;
        const params = this.signed({
            dfid: this.device.dfid,
            mid: this.device.mid,
            uuid: this.device.uuid,
            appid: KG_QRCODE_APPID,
            clientver: KG_CLIENTVER,
            clienttime: String(Math.floor(Date.now() / 1000)),
            type: "1",
            plat: "4",
            qrcode_txt: qrcodeTxt,
            srcappid: KG_SRCAPPID,
        });

        const response = await this.request<IKgQrCodeResponse>({
            platform: "kg",
            url: KG_QRCODE_URL,
            params,
            headers: this.deviceHeaders(),
            withAuth: false,
            skipDedupe: true,
        });

        const key = response.data?.data?.qrcode ?? "";
        if (!key) {
            this.logger?.warn?.(
                `[platform-auth][kg] 出码失败（http=${response.status}, error_code=${response.data?.error_code ?? "?"}）`,
            );
            throw new Error(
                `酷狗出码失败：${
                    response.data?.error_code
                        ? `平台返回 error_code=${response.data.error_code}`
                        : `平台未返回 qrcode（http=${response.status}）`
                }`,
            );
        }

        this.logger?.info?.(`[platform-auth][kg] 二维码获取成功（key 长度 ${key.length}）`);
        return {
            qrContent: `${KG_LOGIN_PAGE}${key}`,
            qrImageUrl: response.data?.data?.qrcode_img || undefined,
            pollKey: key,
        };
    }

    /**
     * 单次轮询。
     *
     * @param pollKey `data.qrcode`
     * @returns 归一化状态
     */
    async pollQrCode(pollKey: string): Promise<IProviderPollResult> {
        if (!pollKey) {
            return this.errorResult(CODE_QR_FAILED, "轮询键缺失，请刷新二维码");
        }

        const params = this.signed({
            plat: "4",
            appid: KG_APPID,
            srcappid: KG_SRCAPPID,
            qrcode: pollKey,
            dfid: this.device.dfid,
            mid: this.device.mid,
            uuid: this.device.uuid,
            clientver: KG_CLIENTVER,
            clienttime: String(Math.floor(Date.now() / 1000)),
        });

        // 网络异常直接向上抛：上层会当「抖动」继续轮询
        const response = await this.request<IKgPollResponse>({
            platform: "kg",
            url: KG_POLL_URL,
            params,
            headers: this.deviceHeaders(),
            withAuth: false,
            skipDedupe: true,
        });

        const rawStatus = Number(response.data?.data?.status);
        const status = mapKgPollStatus(rawStatus);
        if (status === null) {
            return this.errorResult(
                `kg_${Number.isFinite(rawStatus) ? rawStatus : "unknown"}`,
                `酷狗返回了未知的扫码状态（status=${rawStatus}）`,
            );
        }
        if (status !== "success") {
            return { status };
        }

        const token = response.data?.data?.token ?? "";
        const userid = response.data?.data?.userid;
        if (!token || userid === undefined || userid === null || userid === "") {
            this.logger?.warn?.("[platform-auth][kg] 扫码成功但缺少 token/userid");
            return this.errorResult(
                CODE_MISSING_TOKEN,
                "酷狗未下发登录凭证（token/userid），请刷新二维码重新扫码",
            );
        }

        this.logger?.info?.("[platform-auth][kg] 登录成功，已收到 token");
        return {
            status: "success",
            raw: {
                payload: {
                    token,
                    userid: String(userid),
                    /**
                     * ⚠️ **必须落 `cookie` 字段**：`platform-http` 的 `cookieProvider`
                     * 只认 `payload.cookie`，没有它所有 kg 请求仍然是匿名的
                     * （日推会退化成公共热歌，登录等于白登）。
                     */
                    cookie: `token=${token}; userid=${userid}`,
                    // 扫码回执里就带昵称/头像，省一次 get_info 请求（也少一次签名失败的风险）
                    nickname: response.data?.data?.nickname ?? "",
                    avatar: response.data?.data?.pic ?? "",
                },
            },
        };
    }

    /**
     * 读取用户信息。
     *
     * 直接复用扫码成功时保存的昵称/头像；没有就返回空串（不抛错，避免
     * 「登录成功但没昵称」被当成登录失败）。
     *
     * @param raw 明文凭证
     * @returns 昵称 + 头像 + userid
     */
    async getUserInfo(raw: IProviderCredential): Promise<IProviderUserInfo> {
        const payload = raw.payload ?? {};
        if (!payload.token) {
            throw new Error("酷狗凭证为空");
        }
        return {
            nickname: payload.nickname ?? "",
            avatarUrl: payload.avatar || undefined,
            userId: payload.userid || undefined,
        };
    }

    /**
     * 校验登录态。
     *
     * 酷狗没有稳定的「只验 token」接口（`get_info` 需要一整套签名，且风控口径
     * 不稳定），这里在**没有明确失效信号**时一律返回 `unknown` —— 上层约定
     * `unknown` 不动登录态，避免把用户误踢下线。
     *
     * @param raw 明文凭证
     * @returns 登录态结论
     */
    async checkLogin(raw: IProviderCredential): Promise<CredentialVerdict> {
        return raw.payload?.token ? "unknown" : "expired";
    }

    /** 设备相关请求头（酷狗服务端会读这几个头做风控） */
    private deviceHeaders(): Record<string, string> {
        return {
            dfid: this.device.dfid,
            mid: this.device.mid,
            clienttime: String(Math.floor(Date.now() / 1000)),
        };
    }

    /**
     * 给参数补 `signature`。
     *
     * @param params 原始参数
     * @returns 带 `signature` 的新参数对象
     */
    private signed(params: Record<string, string>): Record<string, string> {
        const signature = signKgWebParams(params);
        return { ...params, signature };
    }
}

/**
 * 酷狗 Web 版签名：`MD5(盐 + 按 `k=v` 排序拼接 + 盐)`。
 *
 * @param params 参与签名的参数（**不要**包含 `signature` 本身）
 * @returns 32 位小写 md5
 */
export function signKgWebParams(params: Record<string, string>): string {
    const sorted = Object.keys(params)
        .map((key) => `${key}=${params[key]}`)
        .sort()
        .join("");
    return createHash("md5").update(`${KG_WEB_SALT}${sorted}${KG_WEB_SALT}`).digest("hex");
}

/**
 * 判断酷狗轮询状态码语义。
 *
 * @param status 平台状态码
 * @returns 归一化状态；未知码返回 null
 */
export function mapKgPollStatus(status: number): MappedPollStatus | null {
    switch (status) {
        case 0:
            return "expired";
        case 1:
            return "waiting";
        case 2:
            return "scanned";
        case 4:
            return "success";
        default:
            return null;
    }
}
