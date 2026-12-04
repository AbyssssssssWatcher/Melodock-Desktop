/**
 * @file src/shared/platform-auth/main/types.ts
 * @description
 * 平台登录模块的**类型与常量中枢**（T23 骨架）。
 *
 * 设计原则（ARCHITECTURE §4.1 / §4.2）：
 * 1. 两个平台共用**同一套状态机**，平台差异全部收在 `IPlatformProvider` 实现里；
 * 2. `pollKey`（unikey / qrsig+ptqrtoken）**只在主进程内存**，绝不进入本文件导出的
 *    任何「可序列化给 renderer」的类型 —— 见 `IProviderQrCode`（内部）与
 *    `IQrCodeView`（对外）的刻意分离；
 * 3. 二维码有效期**两平台不同**，且 tx 内部**两条通道又各有一个窗口**
 *    （wy 180s 实测 / tx 微信 300s、手机 QQ ptlogin 约 120s 实测），禁止共用常量。
 */

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

/**
 * 二维码有效期（毫秒）—— **历史双平台常量**，现在只表达「扫码窗口」的实测记录。
 *
 * ⚠️ 两个值**必须分开**，不能共用一个常量：
 * - wy：实测 128s 仍返回 `801`，按 180s 保守设定；
 * - tx：实测 `66` 持续到 t+117s、`t+121s` 变 `65`，**真实上限约 120s**。
 *   若共用 wy 的 180s，用户会在 t+120s~180s 之间看到「二维码还在但一直 66」
 *   的假等待，且 `pollKey` 已失效，只能靠硬超时兜底。
 *
 * ## ⚠️ `tx` 这一项是「手机 QQ ptlogin 通道」的窗口，不是平台级默认值
 *
 * 上面的 120s 是在 **ptlogin（`xui.ptlogin2.qq.com`）** 那条通道上测的；
 * tx 还有一条**微信扫码**通道，上游窗口是 **300s**（长轮询返回 `402` 即失效）。
 * 所以：
 * - 平台级「默认通道（微信）」的值在 `PLATFORM_QR_TTL_MS.tx`（= 300_000，表是唯一真源）；
 * - ptlogin 通道由 `TxProvider.qrTtlMsOf("qq")` 覆盖成 `PTLOGIN_QR_TTL_MS`（= 120_000）。
 *
 * 这两个数**不是同一个东西，永远不要互相迁就**：
 * 把这里改成 300_000 会让 ptlogin 码在真正失效后继续显示「等待确认」；
 * 把表里的 tx 改成 120_000 会让微信码在还能扫的时候被判过期、用户点刷新白扔一张有效码。
 * 本轮之后 `QR_TTL_MS.tx` 已无生产消费方（默认通道走表、ptlogin 走
 * `PTLOGIN_QR_TTL_MS`），它保留下来是为了**留住实测记录**并与
 * `PTLOGIN_QR_TTL_MS` 互相锁定（见 `__tests__/qr-ttl.test.ts`）。
 */
export const QR_TTL_MS: Readonly<Record<"wy" | "tx", number>> = Object.freeze({
    wy: 180_000,
    tx: 120_000,
});

/**
 * **按平台**的二维码有效期（ms）—— 表驱动，取代「不是 tx 就当 wy」的隐式回退。
 *
 * ## 为什么必须扩成整张表
 *
 * 旧的实现是 `this.platform === "tx" ? tx : wy`：只要新加一个平台（汽水 / 波点 / 酷狗），
 * 它就会**静默继承网易云的 180s**。汽水与波点的码都是 **5 分钟**（汽水包里
 * `expires: Date.now() + 300000`；波点包 `QR_TTL_MS = 5 * 60 * 1000`），
 * 继承 180s 的后果是：码其实还能扫，界面却已经判过期并提示「刷新」，
 * 用户点刷新等于白扔一张还能用的码。
 *
 * ## 取值来源（逐个都有出处，不许拍脑袋改）
 *
 * - `wy`：与 `QR_TTL_MS.wy` 同一个窗口，**逐字节相同**（回归红线，见 `__tests__`）；
 * - `tx`：**平台级默认通道 = 微信扫码**的窗口 **300s**（长轮询 402 后失效），
 *   与 `providers/tx.ts` 的 `TX_QR_TTL_MS` 同值（`__tests__` 互锁）。
 *   ⚠️ **不是** `QR_TTL_MS.tx`（那个 120s 是手机 QQ ptlogin 通道的实测窗口，
 *   由 `TxProvider.qrTtlMsOf` 做通道级覆盖）—— 两者语义不同，别合并（见 `QR_TTL_MS` 注释）；
 * - `kg`：**180_000**。取值来源：酷狗 H5 扫码页（`/v2/qrcode`）的公开行为曾被记为
 *   「码 5 分钟有效」，但**无真机实证**（改造者并未实测过 300s 这个值）。
 *   本轮按 wy 口径回退成 180s —— 保守方向：不凭未验证的「5 分钟」主张把窗口拉长。
 *   若日后真机测得酷狗码确实需要 5 分钟，再改回 `300_000` 并在本注释里记录实测日期；
 * - `qishui`：`qishui-music-api` 的 `auth.start()` 里 `expires = now + 300000`；
 * - `bodian`：`bodian-music-api` 的 `QR_TTL_MS = 5 * 60 * 1000`；
 * - `kw`：仍无扫码登录（`tier 2`），沿用 wy 的 180s 保持行为不变。
 */
export const PLATFORM_QR_TTL_MS: Readonly<Record<OnlinePlatform, number>> = Object.freeze({
    wy: 180_000,
    tx: 300_000,
    kg: 180_000,
    kw: 180_000,
    qishui: 300_000,
    bodian: 300_000,
});

/** 会话硬超时余量：超过 `expiresAt + 该值` 强制 close 并置 expired（ARCHITECTURE §4.2） */
export const SESSION_HARD_TIMEOUT_GRACE_MS = 30_000;

/** 轮询间隔硬下限（PRD 风险 2：不得高频轮询） */
export const MIN_POLL_INTERVAL_MS = 1_000;

/**
 * 各平台默认轮询间隔。
 *
 * 实测 1s 间隔连续 150s 未触发任何风控（wy 146 次 / tx 141 次），所以 1s 是安全的；
 * 这里取略大于 1s 的值留出余量，同时保证 tx 的 120s 窗口内能观察到 `67` 状态。
 */
export const DEFAULT_POLL_INTERVAL_MS: Readonly<Record<"wy" | "tx", number>> = Object.freeze({
    wy: 1_200,
    tx: 1_500,
});

/**
 * **按平台**的默认轮询间隔（ms）—— 同上，把「不是 tx 就当 wy」换成真表。
 *
 * ## 取值来源
 *
 * - `wy` / `tx`：**与上面 `DEFAULT_POLL_INTERVAL_MS` 逐字节相同**（回归红线）；
 * - `qishui`：**1500ms**。再快没有收益（汽水的码状态是秒级更新），白挨风控计数；
 * - `bodian`：**2000ms**。包文档明确写了「间隔至少两秒调用 `login_qr_check`」，
 *   低于 2 秒会被平台侧风控，是硬下限而不是经验值；
 * - `kg`：**1200ms**。酷狗 H5 的轮询节奏**无真机实证**：改造者当时设成 2s，
 *   但没有实测支撑（旧的 1200ms 也不是酷狗专属值，是复用 wy 的副产品）。
 *   本轮按 wy 同口径**回退**到 1200ms，与「改造前」的行为保持一致；
 *   若日后真机测得酷狗确实需要 2s 节奏（例如更快被判风控），再改回 `2_000`
 *   并在本注释里记录实测日期。基类仍会把它夹到 `MIN_POLL_INTERVAL_MS`（1000ms）之上；
 * - `kw`：沿用 wy 的 1200ms（无扫码登录，值不生效）。
 *
 * ⚠️ 改这里之前先想清楚：调快只会多打请求，不会更快登录 —— 平台的码状态
 * 更新频率才是上限。
 */
export const PLATFORM_POLL_INTERVAL_MS: Readonly<Record<OnlinePlatform, number>> = Object.freeze({
    wy: 1_200,
    tx: 1_500,
    kg: 1_200,
    kw: 1_200,
    qishui: 1_500,
    bodian: 2_000,
});

/** provider 交付层级：1 = P0 交付；2 = P1 预留（kw）；0 = 仅接口位，不暴露 UI（qishui） */
export type ProviderTier = 0 | 1 | 2;

// ---------------------------------------------------------------------------
// 凭证
// ---------------------------------------------------------------------------

/**
 * 交给 `SecretStore` 加密前的明文凭据。
 *
 * ⚠️ 只在「一次请求的内存生命周期」内存在：禁止落库、落盘、进日志、跨 IPC 传输。
 */
export interface IProviderCredential {
    /** cookie 串 + 可选 token / uin 等；键名由 provider 决定 */
    payload: Record<string, string>;
    /** 过期时间（平台给出时才有） */
    expiresAt?: number;
}

/** 平台用户信息（登录成功后拉取，用于展示） */
export interface IProviderUserInfo {
    nickname: string;
    avatarUrl?: string;
    userId?: string;
}

/** 登录态校验结论 */
export type CredentialVerdict = "valid" | "expired" | "unknown";

// ---------------------------------------------------------------------------
// 二维码
// ---------------------------------------------------------------------------

/**
 * provider 返回的二维码信息（**内部类型，含 pollKey**）。
 *
 * 这个类型只在主进程内部流转，**永远不要**放进 IPC 返回值或事件 payload。
 * 对外（renderer）请用 `IQrCodeView`。
 */
export interface IProviderQrCode {
    /** 二维码承载的文本内容（wy 用它本地渲染；tx 可留空） */
    qrContent: string;
    /** 平台直接给图片时使用（tx 的 ptqrshow 返回 PNG data/本地路径） */
    qrImageUrl?: string;
    /** 轮询键（unikey / qrsig），**仅内存** */
    pollKey: string;
    /** 绝对过期时间戳（ms） */
    expiresAt: number;
    /** 轮询间隔（≥ `MIN_POLL_INTERVAL_MS`） */
    pollIntervalMs: number;
}

/**
 * 对外的二维码视图：**刻意去掉 pollKey**。
 *
 * 与 `IProviderQrCode` 分成两个类型而不是靠注释约束，是为了让「pollKey 泄漏」
 * 变成编译错误而不是 code review 靠人眼（T23 验收 6 要求全仓 grep 确认不落盘）。
 */
export interface IQrCodeView {
    qrContent: string;
    qrImageUrl?: string;
    expiresAt: number;
    pollIntervalMs: number;
}

/**
 * 一个平台可选的一种**扫码通道**。
 *
 * 只有「同一平台有多条通道」时才需要它：tx 有微信扫码（`wechat`）和手机 QQ 扫码（`qq`），
 * 出的码长得不一样、能扫的 App 也不一样。wy / kg 只有一个通道，`methods` 留空，
 * 渲染层就不画选择器（默认通道 = `""`）。
 */
export interface IProviderLoginMethod {
    /** 通道 id（IPC 里原样传回 provider） */
    id: string;
    /** 面向用户的名字（「微信扫码」「手机 QQ 扫码」） */
    label: string;
    /** 一句话说明：这个码用什么 App 扫 */
    note?: string;
}

/** 单次轮询的返回（provider 层，与 `IAccount.QrLoginState` 语义一致） */
export type IProviderPollResult =
    | { status: "waiting" }
    | { status: "scanned" }
    | { status: "success"; raw: IProviderCredential }
    | { status: "expired" }
    | { status: "error"; code: string; message: string };

// ---------------------------------------------------------------------------
// 会话状态机
// ---------------------------------------------------------------------------

/**
 * 二维码会话状态。
 *
 * 迁移图（正常路径）：
 * ```
 * idle → requesting → qr_shown → scanning → confirmed → success
 *                        │           │
 *                        ├───────────┴──────→ expired   （码过期 / 硬超时）
 *                        ├──────────────────→ cancelled （用户关弹窗）
 *                        └──────────────────→ error     （平台返回错误）
 * ```
 * - `scanning`  = 平台说「已扫码，待手机端确认」（wy `802` / tx `67`）
 * - `confirmed` = 用户已确认，正在服务端换凭证 + 落盘（过渡态，通常 < 1s）
 * - `success`   = 凭证已加密落盘 + profile 已拿到
 *
 * 注：`expired` / `cancelled` / `error` 都是**终态**，但会保留会话对象，
 * 以便 `refresh()` 复用同一个 `sessionId`（P0-17 验收 4：过期后不关弹窗）。
 */
export type QrSessionStatus =
    | "idle"
    | "requesting"
    | "qr_shown"
    | "scanning"
    | "confirmed"
    | "success"
    | "expired"
    | "cancelled"
    | "error";

/** 会话快照（对 renderer 的完整状态） */
export interface IQrSessionState {
    sessionId: string;
    platform: OnlinePlatform;
    status: QrSessionStatus;
    /** 本次会话用的登录方式 id（`""` = 该平台的默认通道）；刷新时保持不变 */
    method?: string;
    /** `qr_shown` 之后才有 */
    qr?: IQrCodeView;
    /** `success` 之后才有 */
    account?: IAccount.IPlatformAccount;
    /** `error` 时才有；`code` 为平台原始码或 `WJ-6xxx` */
    error?: { code: string; message: string };
    /** 最近一次状态变更时间 */
    updatedAt: number;
}

/** 状态变更监听器 */
export type QrStateListener = (state: IQrSessionState) => void;

// ---------------------------------------------------------------------------
// Provider 接口
// ---------------------------------------------------------------------------

/**
 * 平台 provider：**唯一的平台差异收口**。
 *
 * 状态机、超时、轮询节奏、凭证落盘都由上层（`QrSessionManager` / `CredentialService`）
 * 统一负责，provider 只做「一次出码 / 一次轮询 / 一次换信息」。
 * 这样新增平台时不需要碰状态机代码。
 */
export interface IPlatformProvider {
    readonly platform: OnlinePlatform;
    readonly displayName: string;
    /** 1 = P0 交付；2 = P1 预留；0 = 仅接口位 */
    readonly tier: ProviderTier;
    /** 是否已实测可用（T03 spike 结论）；未实测的 provider 不应在 UI 暴露入口 */
    readonly verified: boolean;
    /** 本次会话二维码有效期（ms），由 provider 决定（wy/tx 不同） */
    readonly qrTtlMs: number;
    /** 建议轮询间隔（ms），必须 ≥ `MIN_POLL_INTERVAL_MS` */
    readonly pollIntervalMs: number;

    /**
     * 这个平台可选的扫码通道；只有一个通道时留空（渲染层不画选择器）。
     */
    readonly loginMethods?: readonly IProviderLoginMethod[];

    /**
     * 申请二维码。
     * @param method 登录方式 id（provider 声明的 `loginMethods` 之一；空 = 默认通道）
     * @returns 含 `pollKey` 的内部结构（上层负责剥离后再给 renderer）
     */
    createQrCode(method?: string): Promise<IProviderQrCode>;

    /**
     * 单次轮询。**由上层控制节奏，provider 内部不得 setInterval/setTimeout**。
     * @param pollKey `createQrCode()` 返回的轮询键（仅内存）
     */
    pollQrCode(pollKey: string): Promise<IProviderPollResult>;

    /**
     * 用凭证拉用户信息。
     * @param raw 明文凭证（仅在内存）
     */
    getUserInfo(raw: IProviderCredential): Promise<IProviderUserInfo>;

    /**
     * 校验登录态是否仍有效（启动时 + 业务请求鉴权失败后）。
     * @param raw 明文凭证
     */
    checkLogin(raw: IProviderCredential): Promise<CredentialVerdict>;

    /** 释放 provider 内部资源（如长连接、缓存），可选 */
    dispose?(): void;
}

/** provider 构造依赖（由 `PlatformAuth` 注入，便于单测替换） */
export interface IProviderDeps {
    /**
     * 统一出网口（T05 的 `platformRequest`）。
     * 骨架阶段允许为 `unknown`，T24 落地时收窄为具体签名。
     */
    request?: unknown;
    /** 日志器（可选） */
    logger?: { info(...args: unknown[]): void; warn(...args: unknown[]): void; error(...args: unknown[]): void };
}
