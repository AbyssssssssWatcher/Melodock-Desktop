/**
 * @file src/shared/platform-auth/main/providers/wy.ts
 * @description
 * 网易云音乐 provider（二维码登录）。
 *
 * ## 协议（T03 spike 实测，`docs/spike-auth-findings.md` §3.1 / §4.1）
 *
 * | 步骤 | 请求 | 关键点 |
 * | --- | --- | --- |
 * | 出码 | `GET /api/login/qrcode/unikey?type=1` | 回 `{code:200, unikey}` |
 * | 轮询 | `GET /api/login/qrcode/client/login?key=&type=1` | `800` 过期 / `801` 等待 / `802` 已扫 / `803` 成功 |
 * | 换凭证 | 同上，读 **`Set-Cookie`** | `MUSIC_U` **必需**，缺了判失败 |
 * | 用户信息 | `GET /api/nuser/account/get` | **未登录也回 `code:200`**，必须看 `account`/`profile` |
 *
 * ## 三条最容易写错的点
 *
 * 1. **登录态不能只看 `code`**：`/api/nuser/account/get` 未登录时 `code` 依然是 200，
 *    只是 `account === null && profile === null`。判据必须是 `account`/`profile` 本身
 *    （`checkLogin()` 里那段三元判断不是冗余代码，删了就会「没登录也显示已登录」）。
 * 2. **凭证只在 `Set-Cookie` 里**：响应体只有 `code`，没有任何 token。
 *    所以 `platformRequest` 必须回传 `setCookie` 数组（见 `platform-http/main/transport.ts`）。
 * 3. **出码/轮询必须带固定 `Cookie`**：`os=pc; appver=2.9.7; channel=netease; __remember_me=true`
 *    缺 `appver` 会被当成「旧版客户端」直接 400；同时这两个接口**不能**带用户已有登录态
 *    （`withAuth: false`），否则平台会把「已登录用户来扫二维码」判成异常。
 *
 * ## 刻意不做的事
 *
 * - 不 `setInterval`：轮询节奏由 `QrSessionManager` 控制，provider 只做「一次轮询」；
 * - 不落任何日志里的 cookie 值：只记键名（`cookieNames()`）；
 * - 不改 `MUSIC_A` / `NMTID` 之类的辅助字段语义 —— 整串 cookie 原样交给
 *   `secret-store` 加密，`cookieProvider` 直接把它塞进 `Cookie` 头。
 */

import { applySetCookies, cookieNames, serializeCookieJar } from "../cookie-jar";
import { AbstractPlatformProvider, type IRawQrCode, type MappedPollStatus } from "../provider-base";
import {
    QR_TTL_MS,
    type CredentialVerdict,
    type IProviderCredential,
    type IProviderPollResult,
    type IProviderUserInfo,
} from "../types";

/** 尚未实现的调用会抛这个，便于上层统一转成 `WJ-6001`（保留给 P1 平台复用） */
export class ProviderNotImplementedError extends Error {
    readonly code: string;

    /**
     * @param platform 平台
     * @param detail 附加说明
     */
    constructor(platform: string, detail: string) {
        super(`${platform} provider 尚未实现（${detail}）`);
        this.name = "ProviderNotImplementedError";
        this.code = "WJ-6001";
    }
}

/** 出码接口 */
const WY_UNIKEY_URL = "https://music.163.com/api/login/qrcode/unikey";
/** 轮询接口 */
const WY_POLL_URL = "https://music.163.com/api/login/qrcode/client/login";
/** 当前登录用户信息 */
const WY_ACCOUNT_URL = "https://music.163.com/api/nuser/account/get";
/** 二维码承载的页面前缀 */
const WY_LOGIN_PAGE = "https://music.163.com/login?codekey=";

/**
 * 出码/轮询必须携带的固定 cookie。
 *
 * `appver=2.9.7` 是 PC 客户端版本号：缺了或无意义值时，`unikey` 接口会返回
 * `code:400`（"参数错误"），二维码根本出不来。
 */
const WY_APP_COOKIE = "os=pc; appver=2.9.7; channel=netease; __remember_me=true";

/** 错误码：出码失败 */
const CODE_QR_FAILED = "WJ-6001";
/** 错误码：登录回执缺少核心 cookie（`MUSIC_U`） */
const CODE_MISSING_MUSIC_U = "WJ-6003";

/** 用户信息接口的响应形状（只声明用到的字段） */
interface IWyAccountResponse {
    code?: number;
    message?: string;
    account?: { id?: number; [key: string]: unknown } | null;
    profile?: { nickname?: string; avatarUrl?: string; userId?: number } | null;
}

/**
 * 网易云 provider。
 *
 * `verified` 的语义是「**已经人工扫码验过 802/803 全链路**」。T24 只把实现写完，
 * 真正的扫码确认由 T24 验收环节人工完成，确认前保持 `false`，避免 UI 提前放出入口。
 */
export class WyProvider extends AbstractPlatformProvider {
    readonly platform = "wy" as const;

    readonly displayName = "网易云音乐";

    readonly tier = 1 as const;

    /**
     * **已真机验收**（2026-11-09，含「重启不掉线」这一票）。
     *
     * 证据链（不是推断，是日志 + 文件 + 接口三重对账）：
     * 1. 扫码：`801 → 802 → 803` 走通，`Set-Cookie` 收到 `MUSIC_U`；
     * 2. 落盘：`userData/credential-handles.json` 出现 `wy@190e1c4586b5`，
     *    `secrets/wy@190e1c4586b5.bin` 存在（DPAPI 密文，`backend=dpapi persistable=true`）；
     * 3. **重启**：日志从「降级为 guest：缺少凭证句柄」变成「已恢复 1 个凭证句柄」，
     *    账号仍是 `loggedIn`，侧栏冷启动一开就有头像昵称（说明启动时序也修好了）；
     * 4. 业务：`getAccountDailyRecommend('wy', 30)` 返回 30 首，
     *    带 `MUSIC_U` 与匿名结果不同（v3 本身带个性化），且歌手字段完整
     *    （v2 结构不同会丢歌手，所以走 v3 的决定是对的）；
     * 5. 孤儿清理：旧密文 `wy@97be65dfd6a3.bin` 被正确回收（句柄可信时才允许清）。
     *
     * 这份标记只给研发侧当验收信号用（`getCapabilities().loginablePlatforms[].verified`），
     * **不要**渲染成「未实测」之类的文案给终端用户（UI 侧已确认不渲染）。
     */
    readonly verified = true;

    /**
     * 二维码有效期：**实测 180s**（128s 仍返回 801）。
     * 必须用 getter 覆盖基类访问器，不能写成属性（TS 不允许属性覆盖访问器）。
     */
    get qrTtlMs(): number {
        return QR_TTL_MS.wy;
    }

    /**
     * 申请 `unikey` 并拼出二维码内容。
     *
     * @returns `qrContent = https://music.163.com/login?codekey={unikey}`，`pollKey = unikey`
     * @throws {Error} 平台不回 `unikey` 时抛错（由基类转成 `WJ-6001`）
     */
    protected async requestQrCode(): Promise<IRawQrCode> {
        const response = await this.request<{ code?: number; unikey?: string; message?: string }>({
            platform: "wy",
            url: WY_UNIKEY_URL,
            params: { type: 1 },
            headers: { Cookie: WY_APP_COOKIE },
            // 出码不能带已有登录态：平台对「已登录用户来扫码」会直接拒绝
            withAuth: false,
            // 轮询/出码都是「一次性、不可复用」的请求，命中在途去重会把别的会话的码给出来
            skipDedupe: true,
        });

        const unikey = response.data?.unikey ?? "";
        if (!unikey) {
            this.logger?.warn?.(
                `[platform-auth][wy] unikey 缺失（http=${response.status}, code=${response.data?.code ?? "?"}）`,
            );
            throw new Error(
                `网易云出码失败：${response.data?.message || `平台未返回 unikey（code=${response.data?.code ?? response.status}）`}`,
            );
        }

        this.logger?.info?.(`[platform-auth][wy] unikey 获取成功（长度 ${unikey.length}）`);
        return { qrContent: `${WY_LOGIN_PAGE}${unikey}`, pollKey: unikey };
    }

    /**
     * 单次轮询。
     *
     * `803` 时从 `Set-Cookie` 收凭证；**`MUSIC_U` 缺失一律判失败** ——
     * 这是唯一能区分「真的登录成功」与「平台返回了 803 但没给凭据」的判据，
     * 少了它会给上层一个空凭证，表现为「扫码成功但立刻 401」。
     *
     * @param pollKey `unikey`
     * @returns 归一化状态
     */
    async pollQrCode(pollKey: string): Promise<IProviderPollResult> {
        if (!pollKey) {
            return this.errorResult(CODE_QR_FAILED, "轮询键缺失，请刷新二维码");
        }

        // 网络异常直接向上抛：`QrSessionManager` 会把它当作「抖动」继续轮询，
        // 而不是让用户重新扫码（一次抖断就换码的体验极差）。
        const response = await this.request<{ code?: number; message?: string }>({
            platform: "wy",
            url: WY_POLL_URL,
            params: { key: pollKey, type: 1 },
            headers: { Cookie: WY_APP_COOKIE },
            withAuth: false,
            skipDedupe: true,
        });

        const code = Number(response.data?.code);
        const status = mapWyPollCode(code);
        if (status === null) {
            return this.errorResult(
                `wy_${Number.isFinite(code) ? code : "unknown"}`,
                response.data?.message || "网易云返回了未知的扫码状态",
            );
        }
        if (status !== "success") {
            return { status };
        }

        // —— 803：从 Set-Cookie 收集凭证 ——
        const jar = new Map<string, string>();
        applySetCookies(jar, response.setCookie);
        const cookie = serializeCookieJar(jar);
        const musicU = WyProvider.readCookie(cookie, "MUSIC_U");
        if (!musicU) {
            this.logger?.warn?.(
                `[platform-auth][wy] 803 但缺少 MUSIC_U（收到的 cookie 键：${cookieNames(cookie).join(",") || "无"}）`,
            );
            return this.errorResult(
                CODE_MISSING_MUSIC_U,
                "网易云未下发登录凭证（MUSIC_U），请刷新二维码重新扫码",
            );
        }

        this.logger?.info?.(
            `[platform-auth][wy] 登录成功，已收到 cookie 键：${cookieNames(cookie).join(",")}`,
        );
        return { status: "success", raw: { payload: { cookie } } };
    }

    /**
     * 拉取当前登录用户信息。
     *
     * ⚠️ 该接口**未登录也返回 `code:200`**，所以这里不看 `code`，只看 `profile`/`account`。
     *
     * @param raw 明文凭证（`payload.cookie`）
     * @returns 昵称 + 头像 + 用户 id
     * @throws {Error} 凭证无效时抛错（由 `CredentialService` 吞掉：登录态仍有效，只是没昵称）
     */
    async getUserInfo(raw: IProviderCredential): Promise<IProviderUserInfo> {
        const cookie = raw.payload?.cookie ?? "";
        if (!cookie) {
            throw new Error("网易云凭证为空");
        }

        const response = await this.request<IWyAccountResponse>({
            platform: "wy",
            url: WY_ACCOUNT_URL,
            headers: { Cookie: cookie },
            // 这里必须用**本次凭证**，不能让 cookieProvider 再注入一遍（可能是旧值）
            withAuth: false,
            skipDedupe: true,
        });

        const profile = response.data?.profile;
        const account = response.data?.account;
        if (!profile && !account) {
            throw new Error("网易云凭证已失效（account/profile 均为空）");
        }

        const userId =
            profile?.userId ?? (typeof account?.id === "number" ? account.id : undefined);
        return {
            nickname: profile?.nickname ?? "",
            avatarUrl: profile?.avatarUrl || undefined,
            userId: userId === undefined ? undefined : String(userId),
        };
    }

    /**
     * 校验登录态。
     *
     * 判据（按可信度排序）：
     * - `account === null || profile === null` → `expired`（平台明确说「未登录」）；
     * - 两个字段都全 → `valid`；
     * - 响应形状完全不对（字段缺失、被 WAF 换成 HTML）→ `unknown`，**不动用户登录态**。
     *
     * @param raw 明文凭证
     * @returns 登录态结论
     */
    async checkLogin(raw: IProviderCredential): Promise<CredentialVerdict> {
        const cookie = raw.payload?.cookie ?? "";
        if (!cookie) {
            return "expired";
        }

        const response = await this.request<IWyAccountResponse>({
            platform: "wy",
            url: WY_ACCOUNT_URL,
            headers: { Cookie: cookie },
            withAuth: false,
            skipDedupe: true,
        });

        const account = response.data?.account;
        const profile = response.data?.profile;

        // 平台明确回「未登录」：`account: null`（这是唯一可靠的登出判据）
        if (account === null || profile === null) {
            return "expired";
        }
        // 有 account 但没 profile（或反之）：登录态还在，只是信息不全 → 仍算有效
        if (account || profile) {
            return "valid";
        }
        // 两个字段都不存在：响应形状不认识，宁可不动登录态
        this.logger?.warn?.(
            `[platform-auth][wy] checkLogin 响应形状异常（http=${response.status}），暂不判定`,
        );
        return "unknown";
    }

    /**
     * 从 cookie 串中取指定字段。
     * @param cookieString cookie 串
     * @param name 字段名
     * @returns 值（不存在返回空串）
     */
    static readCookie(cookieString: string, name: string): string {
        const pattern = new RegExp(`(?:^|;\\s*)${name}=([^;]*)`);
        const matched = pattern.exec(cookieString ?? "");
        return matched ? matched[1] : "";
    }
}

/** wy 的 cookie 必需字段（缺 `MUSIC_U` 即登录失败） */
export const WY_REQUIRED_COOKIE_KEYS = ["MUSIC_U", "__csrf"] as const;

/** 可从 cookie 中丢弃的字段（统计用，无业务含义） */
export const WY_DROPPABLE_COOKIE_KEYS = ["NMTID"] as const;

/**
 * 判断 wy 的轮询返回码语义。
 * @param code 平台返回码
 * @returns 归一化状态；未知码返回 null
 */
export function mapWyPollCode(code: number): MappedPollStatus | null {
    switch (code) {
        case 800:
            return "expired";
        case 801:
            return "waiting";
        case 802:
            return "scanned";
        case 803:
            return "success";
        default:
            return null;
    }
}
