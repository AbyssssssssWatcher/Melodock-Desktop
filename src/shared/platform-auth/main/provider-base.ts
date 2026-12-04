/**
 * @file src/shared/platform-auth/main/provider-base.ts
 * @description
 * provider 抽象基类：**模板方法**把「出码 → 轮询 → 换凭证」里平台无关的部分
 * （有效期算法、轮询间隔下限、错误归一化）固定在基类，子类只实现
 * 「一次网络请求 + 状态码映射」。
 *
 * 这样做的收益（T23 的核心目标）：
 * - 两个平台共用一套状态机 → 状态机 bug 只需修一处；
 * - 新增平台（kw / qishui）不需要碰 `QrSessionManager`；
 * - 「轮询间隔 ≥1s」「过期为绝对时间戳」这类 PRD 硬约束在基类一次性保证，
 *   不依赖每个 provider 作者自觉（这是最容易漏的地方）。
 */

import {
    platformRequest,
    type IPlatformRequestOptions,
    type IPlatformResponse,
} from "@shared/platform-http/main";
import {
    DEFAULT_POLL_INTERVAL_MS,
    MIN_POLL_INTERVAL_MS,
    PLATFORM_POLL_INTERVAL_MS,
    PLATFORM_QR_TTL_MS,
    QR_TTL_MS,
    type CredentialVerdict,
    type IPlatformProvider,
    type IProviderCredential,
    type IProviderDeps,
    type IProviderPollResult,
    type IProviderQrCode,
    type IProviderUserInfo,
    type ProviderTier,
} from "./types";

/** 出码时平台侧真正需要提供的最小信息（有效期/间隔由基类补） */
export type IRawQrCode = Pick<IProviderQrCode, "qrContent" | "qrImageUrl" | "pollKey">;

/**
 * 出网函数签名（`platformRequest` 的形态）。
 *
 * 抽成类型是为了让单测/探针脚本能塞一个假实现进来：
 * 真实实现走 `@shared/platform-http/main`（代理、重试、去重、verdict 都在里面），
 * 单测只关心「平台返回码 → 状态」的映射，不应该打真网络。
 */
export type PlatformRequestFn = <T = unknown>(
    options: IPlatformRequestOptions,
) => Promise<IPlatformResponse<T>>;

/** provider 日志器（与 `IProviderDeps.logger` 同构） */
export type ProviderLogger = NonNullable<IProviderDeps["logger"]>;

/**
 * 平台返回码映射出的**确定性状态**（不含 `error`）。
 *
 * 为什么不直接用 `IProviderPollResult["status"]`：那个联合里还有 `error`，
 * 于是「`status !== "success"` 之后 `return { status }`」会因为可能带 `error`
 * 而缺 `code`/`message` 两个字段、编译不过。映射函数本身永远不产出 `error`
 * （能映射出来就说明平台给的是已知码），所以这里把类型收窄一次，
 * 让调用方少写一段永远走不到的兜底分支。
 */
export type MappedPollStatus = Extract<
    IProviderPollResult["status"],
    "waiting" | "scanned" | "success" | "expired"
>;

/**
 * 平台 provider 抽象基类。
 *
 * 子类必须实现：
 * - 4 个只读属性：`platform` / `displayName` / `tier` / `verified`
 * - 3 个方法：`requestQrCode` / `pollQrCode` / `getUserInfo` / `checkLogin`
 */
export abstract class AbstractPlatformProvider implements IPlatformProvider {
    /**
     * 出网口。默认 `platformRequest`（唯一出网口，带代理/重试/去重）。
     *
     * 注入点存在的意义只有两个：单测用假传输、验收脚本要打真网络但不想走重试。
     * **生产路径上不要传** —— 绕过 `platformRequest` 等于绕过代理设置。
     */
    protected readonly request: PlatformRequestFn;

    /** 日志器（可选；凭证一律不得进日志） */
    protected readonly logger?: ProviderLogger;

    /**
     * @param deps 依赖（`request` 出网口 / `logger` 日志）
     */
    constructor(deps: IProviderDeps = {}) {
        const injected = deps.request;
        this.request =
            typeof injected === "function" ? (injected as PlatformRequestFn) : platformRequest;
        this.logger = deps.logger;
    }

    abstract readonly platform: OnlinePlatform;

    abstract readonly displayName: string;

    abstract readonly tier: ProviderTier;

    abstract readonly verified: boolean;

    /**
     * 二维码有效期（ms）。
     *
     * 取 `PLATFORM_QR_TTL_MS[platform]`（**表驱动**，每个平台一个值）。
     *
     * ⚠️ 这里**曾经**是 `this.platform === "tx" ? "tx" : "wy"`：新平台一律静默继承
     * 网易云的 180s。汽水 / 波点的码都是 5 分钟，继承 180s 会让界面提前判过期
     * （码其实还能扫），用户点「刷新」等于白扔一张有效码。现在改成查表，
     * `wy` / `tx` 的返回值**逐字节没变**（回归红线，见 `__tests__/qr-ttl.test.ts`）。
     *
     * 平台行为变化时子类仍可覆盖。
     */
    get qrTtlMs(): number {
        return PLATFORM_QR_TTL_MS[this.platform] ?? QR_TTL_MS.wy;
    }

    /**
     * 建议轮询间隔（ms）。基类强制 ≥ `MIN_POLL_INTERVAL_MS`。
     *
     * 同样是表驱动（见 `PLATFORM_POLL_INTERVAL_MS`）：`bodian` 的包文档要求
     * **至少 2 秒**一次 `login_qr_check`，低于它会被平台风控。
     */
    get pollIntervalMs(): number {
        const table = PLATFORM_POLL_INTERVAL_MS[this.platform];
        const fallback = DEFAULT_POLL_INTERVAL_MS[this.platform === "tx" ? "tx" : "wy"];
        return Math.max(MIN_POLL_INTERVAL_MS, typeof table === "number" ? table : fallback);
    }

    /**
     * **子类实现**：发一次出码请求。
     *
     * 注意只返回 `qrContent` / `qrImageUrl` / `pollKey`：
     * `expiresAt` 与 `pollIntervalMs` 由基类统一计算，避免各 provider 自算
     * 导致「有的用相对时间、有的用绝对时间」这类不一致。
     *
     * @param method 这一次选的登录方式（同一平台的多种扫码通道；只有一个通道的平台忽略它）
     * @returns 原始出码信息
     */
    protected abstract requestQrCode(method: string): Promise<IRawQrCode>;

    /**
     * 这一次出码的有效期（ms）。
     *
     * 默认就是 `qrTtlMs`；**同一平台的多条通道有效期不同**时（tx 的微信 300s / 手机 QQ 120s）
     * 子类按 `method` 覆盖，避免把两条通道的最短有效期套到另一条上。
     *
     * @param _method 登录方式
     * @returns 有效期（ms）
     */
    protected qrTtlMsOf(_method: string): number {
        return this.qrTtlMs;
    }

    /**
     * **子类实现**：单次轮询（只发一次请求，不得内部起定时器）。
     * @param pollKey 轮询键
     */
    abstract pollQrCode(pollKey: string): Promise<IProviderPollResult>;

    /**
     * **子类实现**：用凭证拉用户信息。
     * @param raw 明文凭证
     */
    abstract getUserInfo(raw: IProviderCredential): Promise<IProviderUserInfo>;

    /**
     * **子类实现**：校验登录态。
     * @param raw 明文凭证
     */
    abstract checkLogin(raw: IProviderCredential): Promise<CredentialVerdict>;

    /**
     * 申请二维码（模板方法）。
     *
     * 固定做三件事：校验 `pollKey` 非空、把有效期算成**绝对时间戳**、
     * 把轮询间隔夹到「≥1s」。子类不需要重复这些判断。
     *
     * @param method 登录方式（`""` = 该平台的默认通道）
     * @returns 完整的内部二维码信息（含 pollKey，不可跨 IPC）
     */
    async createQrCode(method = ""): Promise<IProviderQrCode> {
        const raw = await this.requestQrCode(method);

        if (!raw || typeof raw.qrContent !== "string") {
            throw new Error(`${this.displayName}：出码返回缺少 qrContent`);
        }
        if (!raw.pollKey) {
            throw new Error(`${this.displayName}：出码返回缺少 pollKey（无法轮询）`);
        }
        if (!raw.qrContent && !raw.qrImageUrl) {
            throw new Error(`${this.displayName}：qrContent 与 qrImageUrl 不能同时为空`);
        }

        const now = Date.now();
        return {
            qrContent: raw.qrContent,
            qrImageUrl: raw.qrImageUrl,
            pollKey: raw.pollKey,
            expiresAt: now + Math.max(1_000, this.qrTtlMsOf(method)),
            pollIntervalMs: Math.max(MIN_POLL_INTERVAL_MS, this.pollIntervalMs),
        };
    }

    /**
     * 构造一个 `error` 轮询结果（统一错误码格式）。
     *
     * @param code 平台原始码或 `WJ-6xxx`
     * @param message 面向用户的中文
     * @returns 轮询结果
     */
    protected errorResult(code: string, message: string): IProviderPollResult {
        return { status: "error", code, message };
    }
}
