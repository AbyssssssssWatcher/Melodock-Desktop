/**
 * 平台账号与登录态类型（P0-17 / P0-18）
 *
 * 安全约束（PRD 6.7 / ARCHITECTURE §2.6）：
 * - 明文 Cookie/Token **绝不入库**，只存 `secretRef` 句柄，密文在 `userData/secrets/<ref>.bin`；
 * - `PlatformCredential` 不进备份；
 * - `PlatformAccount.status` 是 UI 的唯一真源，凭证缺失/解密失败时必须降级为 `guest`（静默）。
 */

declare namespace IAccount {
    /** 平台账号展示信息 + 登录态（一平台一行） */
    interface IPlatformAccount {
        platform: OnlinePlatform;
        /** 昵称（未登录为空） */
        nickname?: string;
        /** 头像（未登录为空） */
        avatarUrl?: string;
        /** 平台侧用户 id（脱敏展示用） */
        userId?: string;
        /**
         * 登录态：
         * - `guest`    未登录（默认，也是凭证不可用时的降级目标）
         * - `loggedIn` 已登录且最近一次校验有效
         * - `expired`  曾登录但校验失败（需重新扫码）
         */
        status: "guest" | "loggedIn" | "expired";
        /** 最近一次成功登录时间 */
        lastLoginAt?: number;
        /** 最近一次登录态校验时间 */
        lastCheckedAt?: number;
        /** 最近一次错误（面向用户的中文） */
        lastError?: string;
    }

    /** 凭证句柄（**只存句柄，不含任何明文**） */
    interface IPlatformCredential {
        platform: OnlinePlatform;
        /** 指向 `userData/secrets/<secretRef>.bin` */
        secretRef: string;
        /** 写入时间 */
        updatedAt: number;
        /** 过期时间（平台给出时才有） */
        expiresAt?: number;
    }

    /** 二维码内容（UI 渲染 + 轮询节奏都用它） */
    interface IQrCodeInfo {
        /** 本地生成的二维码图片地址（qrImageUrl 与 qrContent 二选一） */
        qrImageUrl?: string;
        /** 二维码承载的文本内容（用于本地渲染二维码） */
        qrContent: string;
        /** 绝对过期时间戳 */
        expiresAt: number;
        /** 轮询建议间隔（≥1000ms，PRD 风险 2） */
        pollIntervalMs: number;
    }

    /** 扫码登录状态机（单次轮询的返回） */
    type QrLoginState =
        | { status: "waiting" }
        | { status: "scanned" }
        | { status: "success"; raw: IRawCredential }
        | { status: "expired" }
        | { status: "error"; code: string; message: string };

    /**
     * 交给 SecretStore 加密前的明文凭据
     * ⚠️ 只在一次请求的内存生命周期内存在，禁止落库/落盘/进日志
     */
    interface IRawCredential {
        /** cookie 串 + 可选 token/uin 等 */
        payload: Record<string, string>;
        /** 过期时间 */
        expiresAt?: number;
    }

    /** 平台用户信息（登录成功后拉取） */
    interface IPlatformUserInfo {
        nickname: string;
        avatarUrl?: string;
        userId?: string;
    }
}
