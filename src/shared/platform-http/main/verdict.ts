/**
 * @file platform-http/main/verdict.ts
 * @description
 * 响应判定的**唯一真源**：互斥五态 + verdict→动作映射表 + `classifyResponse()`。
 *
 * ⚠️ 本文件是 T05 从 `platform-auth/main/auth-failure.ts` **下沉**过来的：
 * 架构 CS 规则要求「P0-A/B 绝不 import P0-D」，而 `platformRequest` 必须返回 verdict，
 * 所以判定逻辑必须待在更底层的 `platform-http`；`platform-auth` 反向 re-export（P0-D → P0-A 允许）。
 * `auth-failure.ts` 的公共 API 保持不变，T03/T23 的引用无需改动。
 *
 * 三条来自 T03 实测的坑（详见 `docs/spike-auth-findings.md` §4）：
 * 1. wy 账号接口未登录也返回 `code:200`，只是 `account/profile` 为 null → 只判 code 判不出失效；
 * 2. tx `code:0` 是伪成功（`c.y.qq.com` 缺 Referer → `subcode:1` + 空数据）；
 * 3. tx 日推卡片只按 cookie 是否存在下发，卡片存在 ≠ 登录有效。
 */

/** 请求结局：互斥五态 */
export type RequestVerdict =
    | "ok" // 正常
    | "headerOrParam" // 请求头/参数问题 → 告警 + 修代码，绝不 markExpired
    | "rateLimited" // 频率风控   → 静默退避，绝不改登录态
    | "authFailed" // 登录态失效 → markExpired + 匿名降级 + 引导重扫
    | "unknown"; // 未识别     → 只记日志，不做任何自动处置

/** verdict → 动作的**唯一**映射表 */
export type RequestAction = "none" | "warn" | "backoff" | "markExpired";

/**
 * verdict → 动作。
 *
 * 集中成表的理由：`platformRequest.autoDowngrade`、推荐卡空态、设置页「重新扫码」
 * 三处都会消费同一份判定结果。各自写 switch 的话，将来新增一档必然是漏改其中一处，
 * 症状是「某处不提示、某处重复提示」。集中成 `Record<RequestVerdict, ...>` 后，
 * 漏改会在编译期报错。
 */
export const VERDICT_ACTION: Readonly<Record<RequestVerdict, RequestAction>> = Object.freeze({
    ok: "none",
    headerOrParam: "warn",
    rateLimited: "backoff",
    authFailed: "markExpired",
    unknown: "none",
});

/** 判定所需的最小响应形态（兼容 `platformRequest` 的返回结构） */
export interface IVerdictPayload {
    /** HTTP 状态码（`platformRequest` 返回的 `status`） */
    status?: number;
    /**
     * **业务**状态码，用于那些把业务码也命名为 `status` 的平台（目前只有 kg：1=成功 / 0=参数错）。
     *
     * 单独占一个字段的理由：kg 的业务码与 HTTP 状态码同名，`platformRequest` 组装 payload 时
     * 会把 HTTP 状态写进 `status`，业务码只能另存 —— 否则两者的语义会互相踩。
     */
    bizStatus?: number;
    /** 业务码（wy / tx 都在这一层） */
    code?: number;
    /** tx 专属：二级码 */
    subcode?: number;
    /** wx 账号接口的 account 字段（未登录为 null） */
    account?: unknown;
    /** wx 账号接口的 profile 字段（未登录为 null） */
    profile?: unknown;
    /** tx 的 `req_0` 包装（未解包时存在） */
    req_0?: { code?: number; subcode?: number };
}

/**
 * 取出业务码所在层：tx 把码放在 `req_0` 里，wy 在顶层。
 * @param payload 响应体
 * @returns 归一化后的 `{ code, subcode }`
 */
function extractCode(payload: IVerdictPayload): { code: number | undefined; subcode: number | undefined } {
    if (payload.req_0 && typeof payload.req_0 === "object") {
        return { code: payload.req_0.code, subcode: payload.req_0.subcode };
    }
    return { code: payload.code, subcode: payload.subcode };
}

/**
 * 判定请求结局。**唯一入口**，调用方不得自己组合布尔判断。
 *
 * ⚠️ 判定顺序 = 隐性优先级，**改动顺序会静默改变行为，禁止重排**：
 * `headerOrParam` → `rateLimited` → `authFailed` → `ok`
 *
 * - 为什么 `headerOrParam` 最先：tx 的 `code: 0 + subcode: 1` 数值上就是「成功码 0」，
 *   若 `authFailed` 里存在任何宽松规则（如「code 非 0 且 msg 含 login」），它会被先吞掉
 *   → 请求头坏了被当成登录过期 → 无意义 `markExpired` + 骗用户重扫码。
 * - 为什么 `rateLimited` 早于 `authFailed`：tx 的 `500001` 在部分文档里被归为「登录异常」，
 *   但实际是**频控**。若被 `authFailed` 先命中，用户会莫名被下线，而且**越重试越糟**
 *   （正解是退避）。
 *
 * 当前实现全部是精确匹配，所以顺序暂不影响结果；但一旦有人补一条宽松兜底，
 * 顺序就变成唯一防线。**请保持下面的书写顺序。**
 *
 * @param platform 平台标识
 * @param payload 响应体（`platformRequest` 的返回，或已解包的 `data`）
 * @returns 互斥结论
 */
export function classifyResponse(
    platform: OnlinePlatform | string,
    payload: IVerdictPayload | null | undefined,
): RequestVerdict {
    if (!payload || typeof payload !== "object") {
        return "unknown";
    }

    // ---- 0. HTTP 层限流（走 status，不依赖 body）----
    //     `platformRequest` 返回 { data, status, url, rawText, authed, degraded }，
    //     status 已在 payload 内，所以不需要额外入参，也不破「单一判定入口」。
    //     429 没有可解析的 body，因此不能靠 code 判定。
    if (payload.status === 429) {
        return "rateLimited";
    }

    const { code, subcode } = extractCode(payload);

    // ---- 1. 请求头 / 参数问题（优先级最高）----
    if (platform === "tx" && code === 0 && subcode === 1) {
        // invalid referer（c.y.qq.com 系列）：数据为空但 code 是 0
        return "headerOrParam";
    }
    if (platform === "tx" && (code === 10006 || code === 40000)) {
        // 10006 = 参数错误或权限不足；40000 = method 不存在
        return "headerOrParam";
    }
    if (platform === "tx" && code === 1101) {
        // `code:1101 subcode:1101 message:"para error!"`（实测：传错 albummid 时返回）。
        // 语义是**我们传了非法参数**，不是接口异常 —— 落到 `unknown` 会让
        // 「参数写错」和「接口改版」在日志里长得一模一样，排查时只能靠猜。
        return "headerOrParam";
    }
    if (platform === "wy" && code === 404) {
        // 资源不存在（歌单/用户不存在）——**不是**鉴权失败，别误判
        return "headerOrParam";
    }
    if (platform === "kg" && payload.bizStatus === 0) {
        // kg 的 `status:0` + `error:"参数不合法"`：我们的请求参数写错了 → 告警修代码
        return "headerOrParam";
    }

    // ---- 2. 频率风控（必须早于 authFailed）----
    if (platform === "wy" && (code === -460 || code === 405)) {
        // `-460` 与 `405` 都是「请求过于频繁」→ 退避，**不要** markExpired。
        // ⚠️ `405` 是**业务码**不是 HTTP 状态（HTTP 仍 200），原文「操作频繁，请稍候再试」；
        // 实测连打 12 次搜索就会触发，且持续十几分钟。以前它落到 `unknown` →
        // 上层抛「接口异常」，与「接口真的挂了」症状完全相同，最难排查。
        return "rateLimited";
    }
    if (platform === "tx" && code === 500001) {
        return "rateLimited";
    }

    // ---- 3. 登录态失效 ----
    if (platform === "wy") {
        // ⚠️ 账号接口 code 恒为 200，必须特判 account === null
        if (payload.account === null && payload.profile === null) {
            return "authFailed";
        }
        if (code === 301) {
            // 「获取用户信息失败」：v2 每日推荐 / 推荐歌单 未登录时返回
            return "authFailed";
        }
        if (code === 401 || code === -447) {
            return "authFailed";
        }
        if (code === -462) {
            // 未实测（采信 T02 代码路径推断）；若疑为风控，调用方可先退避一次再判定
            return "authFailed";
        }
    }
    if (platform === "tx") {
        if (code === 500003) {
            // 未登录（subcode 860100001）：GetLoginUserInfo / get_recommend_song
            return "authFailed";
        }
        if (code === 1000) {
            // 资产/收藏类接口未登录：IsSongFanByMid
            return "authFailed";
        }
        if (code === 10004) {
            // 日推歌单无权限（真实登录才返回 0）
            return "authFailed";
        }
    }

    // ---- 4. 正常 ----
    if (platform === "wy" && code === 200) {
        return "ok";
    }
    if (platform === "tx" && code === 0) {
        return "ok";
    }
    if (platform === "kg" && payload.bizStatus === 1) {
        // kg 用 `status:1` 表示成功。⚠️ 注意它**不是** HTTP 状态，见 `IVerdictPayload.bizStatus`
        return "ok";
    }
    if (platform === "kw" && payload.status === 200) {
        // 酷我 NPL 接口：HTTP 200 即成功。真正的「伪成功」（total:0 / 空 musiclist）
        // 由 kw 适配器判 `WJ-2003`（该歌单没有可解析歌曲），不在这里当接口失败 ——
        // 否则「空歌单」会被误报成「接口挂了」。
        return "ok";
    }

    return "unknown";
}

/**
 * 便捷判断：是否应标记登录态失效。
 *
 * ⚠️ 只用于「已经知道要做什么」的调用点。需要区分动作时请直接用
 * `classifyResponse()` + `VERDICT_ACTION`，不要散落布尔判断。
 *
 * @param platform 平台
 * @param payload 响应体
 * @returns 是否 authFailed
 */
export function isAuthFailure(
    platform: OnlinePlatform | string,
    payload: IVerdictPayload | null | undefined,
): boolean {
    return classifyResponse(platform, payload) === "authFailed";
}

/** 是否属于「请求头/参数」问题（调用方据此告警修代码，绝不 markExpired） */
export function isHeaderOrParamError(verdict: RequestVerdict): boolean {
    return verdict === "headerOrParam";
}

/** 是否应触发重新扫码（**只有** authFailed） */
export function shouldMarkExpired(verdict: RequestVerdict): boolean {
    return VERDICT_ACTION[verdict] === "markExpired";
}

/** 是否应退避重试（**只有** rateLimited） */
export function shouldBackoff(verdict: RequestVerdict): boolean {
    return VERDICT_ACTION[verdict] === "backoff";
}
