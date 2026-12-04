/**
 * @file src/main/remote-api/kugou-bridge.ts
 * @description
 * 酷狗音乐的**统一请求桥**（把 `kugoumusicapi` 包成 `IRemoteApiBridge`）。
 *
 * ## 这个包和其它两个完全不是一个物种
 *
 * - 汽水 / 波点是「协议客户端」：一个 `request(operation)` 入口，返回结构化结果；
 * - `kugoumusicapi` 是「服务端程序被拆出来的库」：`main.js` 导出 **171 个**函数，
 *   自己管理 cookie 串、自己做签名、失败时直接 `throw` 一个裸对象
 *   （`{ status, body, cookie, headers }`，**里面带 cookie**）。
 *
 * 所以本文件承担三件别人没有的活：
 *
 * 1. **`process.env.platform = 'lite'` 必须在 `require` 之前设置**。
 *    包的 `util/index.js` 在模块顶层就 `const isLite = process.env.platform === 'lite'`
 *    （拿它构建设备参数）。require 之后再设**完全无效**，而结果不是报错、
 *    是「请求被风控拦下」，极难排查。
 * 2. **设备注册（`register_dev`）**：没有 `dfid` 时所有请求都会被判为未注册设备。
 *    拿到后持久化到 `device.json`；遇到 `errcode 20028` / 「本次请求需要验证」
 *    就重注册一次再试（**最多 1 次**，否则会打成死循环）。
 * 3. **错误脱敏**：包抛出来的对象里有 `cookie` 字段（含 token）。
 *    日志只写 `operation` / `status` / `error_code`，**绝不**把对象整个打出去。
 *
 * ## 懒加载（不是优化，是正确性）
 *
 * `require('kugoumusicapi')` 会同步读 150+ 个模块文件。主进程启动阶段
 * `safeStorage` 还没 ready、窗口还没出来，没必要抢这几百毫秒。
 * 首次 `request()` 才 require；require 失败把错误缓存住，不重复尝试。
 */

import { isAuthRequiredOperation, isOperationAllowed } from "./allowlist";
import type { IRemoteDeviceStore } from "./device-store";
import {
    classifyUpstreamError,
    remoteFailure,
    remoteSuccess,
    summarizeUpstreamFailure,
    type IRemoteApiBridge,
    type IRemoteApiLogger,
    type IRemoteApiResult,
    type IRemoteApiStatus,
} from "./types";

/** 酷狗登录态（来自 `PlatformAuth` 的 kg 凭证 payload，**不扁平化到别处**） */
export interface IKugouSession {
    /** 登录 token（未登录时不存在） */
    token?: string;
    /** 用户 id（未登录时不存在） */
    userid?: string;
    /** cookie 串（`token=..; userid=..`，保留原样以防签名需要） */
    cookie?: string;
    /** 昵称（只用于展示，不参与请求） */
    nickname?: string;
    /** 头像（只用于展示） */
    avatar?: string;
}

/** 会话端口：同步 `peek` 只服务 `status()` */
export interface IKugouSessionPort {
    /** 取当前会话（**每次请求都读真源**，避免换号后用到旧 token） */
    get(): Promise<IKugouSession | null>;
    /** 同步快照（只用于 `status()`；允许比真源旧一次） */
    peek(): IKugouSession | null;
}

/** 酷狗模块的一次返回（只声明用到的字段） */
export interface IKugouAnswer {
    /** HTTP 层状态（包内 axios 的 status；失败时才会是 4xx/5xx） */
    status?: number;
    /** 业务体（各家 module 的形状不同） */
    body?: Record<string, unknown>;
    /** 响应 Set-Cookie 列表（**含账号 token，绝不出本层**） */
    cookie?: string[];
    /** 响应头 */
    headers?: Record<string, unknown>;
}

/** 包导出的扁平函数表（`module/xxx.js` → `xxx`） */
export type IKugouModule = Record<
    string,
    (params: Record<string, unknown>) => Promise<IKugouAnswer>
>;

/** 构造参数 */
export interface IKugouBridgeOptions {
    /** 设备存储（dfid 落这里） */
    deviceStore: IRemoteDeviceStore;
    /** 会话端口 */
    session: IKugouSessionPort;
    /** 日志口 */
    logger: IRemoteApiLogger;
    /** 模块加载器（缺省 = 设置 env 后 `require('kugoumusicapi')`；单测注入假实现） */
    loadModule?: () => IKugouModule;
}

/**
 * 操作 → 候选模块名（顺序即优先级）。
 *
 * 为什么是「候选数组」：酷狗的 `playlist_track_all` 有新旧两个模块，
 * 新版缺失时要能退回旧的，否则整个「收藏夹读取」直接不可用。
 *
 * ⚠️ 这张表**必须**与 `allowlist.KUGOU_ALLOWED_OPERATIONS` 同集合：
 * 白名单放行了但这里没有对应 module，请求会在「找不到模块」处失败（报 unavailable）。
 */
export const KUGOU_OPERATION_MODULES: Readonly<Record<string, readonly string[]>> =
    Object.freeze({
        register_dev: Object.freeze(["register_dev"] as const),
        user_detail: Object.freeze(["user_detail"] as const),
        user_playlist: Object.freeze(["user_playlist"] as const),
        playlist_detail: Object.freeze(["playlist_detail"] as const),
        playlist_track_all: Object.freeze(["playlist_track_all", "playlist_track_all_new"] as const),
        playlist_tracks_add: Object.freeze(["playlist_tracks_add"] as const),
        playlist_tracks_del: Object.freeze(["playlist_tracks_del"] as const),
        search: Object.freeze(["search"] as const),
        // 私人 FM（`/v2/personal_recommend`，只读无限流；首页「电台」酷狗 FM 卡用）
        personal_fm: Object.freeze(["personal_fm"] as const),
        // 场景音乐推荐流（`/genesisapi/v1/scene_music/rec_music`，按 scene_id + page 取歌）
        scene_music: Object.freeze(["scene_music"] as const),
    });

/** 设备验证失败的信号（重注册一次再试） */
const DEVICE_VERIFICATION_ERRCODES = new Set([20028]);

/**
 * 判断是不是「需要重新做设备注册」。
 *
 * 酷狗对未注册 / 指纹漂移的设备返回 `errcode 20028` 或一句中文提示。
 * 这两种都要重注册，但**只能重试一次**（见 `request`）。
 *
 * @param body 业务体
 * @returns 需要重注册返回 true
 */
export function isDeviceVerificationRequired(body: unknown): boolean {
    if (!body || typeof body !== "object") {
        return false;
    }
    const record = body as Record<string, unknown>;
    const rawCode = record.errcode ?? record.error_code;
    const code = typeof rawCode === "number" ? rawCode : Number(rawCode);
    if (DEVICE_VERIFICATION_ERRCODES.has(code)) {
        return true;
    }
    const message = record.error ?? record.error_msg ?? record.msg ?? "";
    return typeof message === "string" && message.includes("本次请求需要验证");
}

/** 敏感键（这些字段**绝不返回给上层**） */
const SECRET_KEYS = new Set(["token", "dfid", "cookie"]);

/**
 * 剥掉业务体里的敏感字段（只处理两层：`body` 与 `body.data`）。
 *
 * 为什么必须剥：`register_dev` 的回包带 `dfid`，`user_detail` 可能带 `token`。
 * 桥自己已经把 `dfid` 存进 `device-store`，上层不需要也不应该看到它 ——
 * 一旦它跟着 `data` 进了 IPC，就违反了「dfid 不进 IPC」的硬约束。
 *
 * @param body 业务体
 * @returns 脱敏后的业务体
 */
export function sanitizeKugouBody(body: unknown): unknown {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
        return body;
    }
    const strip = (value: Record<string, unknown>): Record<string, unknown> => {
        const next: Record<string, unknown> = {};
        for (const [key, item] of Object.entries(value)) {
            if (SECRET_KEYS.has(key.toLowerCase())) {
                continue;
            }
            next[key] = item;
        }
        return next;
    };

    const top = strip(body as Record<string, unknown>);
    const nested = top.data;
    if (nested && typeof nested === "object" && !Array.isArray(nested)) {
        top.data = strip(nested as Record<string, unknown>);
    }
    return top;
}

/**
 * 从响应 `Set-Cookie` 里取 `dfid`（只取这一个键）。
 *
 * @param entries `Set-Cookie` 列表
 * @returns dfid；没有则空串
 */
function readDfidFromCookies(entries: unknown): string {
    if (!Array.isArray(entries)) {
        return "";
    }
    for (const entry of entries) {
        const pair = String(entry ?? "").split(";", 1)[0];
        const separator = pair.indexOf("=");
        if (separator <= 0) {
            continue;
        }
        if (pair.slice(0, separator).trim().toLowerCase() !== "dfid") {
            continue;
        }
        const value = pair.slice(separator + 1).trim();
        if (value && value !== "undefined" && value !== "null") {
            return value;
        }
    }
    return "";
}

/**
 * 默认模块加载器。
 *
 * ⚠️ `process.env.platform` 必须在 `require` 之前设置（包的 `util/index.js`
 * 在模块顶层就把它读进常量了）。
 *
 * @returns 扁平函数表
 */
function defaultLoadKugouModule(): IKugouModule {
    process.env.platform = "lite";
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require("kugoumusicapi") as IKugouModule;
}

/**
 * 创建酷狗桥。
 *
 * @param options 构造参数
 * @returns 桥实例
 */
export function createKugouBridge(options: IKugouBridgeOptions): IRemoteApiBridge {
    const { deviceStore, session, logger } = options;
    const loadModule = options.loadModule ?? defaultLoadKugouModule;

    /** 模块表（惰性） */
    let module: IKugouModule | null = null;
    /** 加载失败原因（缓存，不重复 require） */
    let loadFailure: string | null = null;
    /** 设备注册进行中的 promise（并发请求只注册一次） */
    let registration: Promise<void> | null = null;

    /**
     * 取（必要时加载）模块表。
     * @returns 模块表
     * @throws 加载失败时抛固定文案错误
     */
    function ensureModule(): IKugouModule {
        if (module) {
            return module;
        }
        if (loadFailure) {
            throw new Error(loadFailure);
        }
        try {
            module = loadModule();
            return module;
        } catch (error) {
            loadFailure = "kugou api is unavailable";
            logger.error("[remote-api][kugou] module could not be loaded", {
                kind: error instanceof Error ? error.name : "object",
            });
            throw new Error(loadFailure);
        }
    }

    /**
     * 调一个操作对应的模块函数。
     *
     * @param operation 操作名
     * @param params 参数
     * @param current 当前会话（用于补 userid / token）
     * @returns 模块回包
     */
    async function invoke(
        operation: string,
        params: Record<string, unknown>,
        current: IKugouSession | null,
    ): Promise<IKugouAnswer> {
        const loaded = ensureModule();
        const candidates = KUGOU_OPERATION_MODULES[operation];
        if (!candidates || candidates.length === 0) {
            throw new Error("kugou operation has no module");
        }
        const name = candidates.find((candidate) => typeof loaded[candidate] === "function");
        if (!name) {
            throw new Error("kugou module is missing");
        }

        const userid = current?.userid;
        const token = current?.token;
        // cookie 里必须同时带 token 与 userid；设备身份（dfid / KUGOU_API_*）由这里补齐，
        // 因为包只认 `cookie` 对象，不认单独的 dfid 参数。
        const identity = deviceStore.kugouIdentity();
        const cookie: Record<string, string> = {
            KUGOU_API_PLATFORM: "lite",
            KUGOU_API_GUID: identity.guid,
            KUGOU_API_MID: identity.mid,
            KUGOU_API_DEV: identity.dev,
            KUGOU_API_MAC: identity.mac,
            KUGOU_API_WEBGL: identity.webgl,
        };
        if (identity.dfid) {
            cookie.dfid = identity.dfid;
        }
        if (userid) {
            cookie.userid = userid;
        }
        if (token) {
            cookie.token = token;
        }

        return loaded[name]({
            ...params,
            ...(userid ? { userid, uid: userid } : {}),
            ...(token ? { token } : {}),
            cookie,
        });
    }

    /**
     * 确保设备已注册（并发只注册一次）。
     *
     * @param force 强制重注册（先清掉旧 dfid）
     */
    async function ensureRegistered(force: boolean): Promise<void> {
        const identity = deviceStore.kugouIdentity();
        if (registration) {
            await registration;
            return;
        }
        if (!force && identity.dfid) {
            return;
        }

        registration = (async () => {
            if (force) {
                deviceStore.setKugouDfid("");
            }
            try {
                const answer = await invoke("register_dev", {}, null);
                const body = (answer?.body ?? {}) as Record<string, unknown>;
                const data = (body.data ?? {}) as Record<string, unknown>;
                const fromBody =
                    typeof data.dfid === "string"
                        ? data.dfid
                        : typeof body.dfid === "string"
                          ? body.dfid
                          : "";
                const dfid = fromBody || readDfidFromCookies(answer?.cookie);
                if (dfid) {
                    deviceStore.setKugouDfid(dfid);
                } else {
                    logger.warn("[remote-api][kugou] device registration returned no dfid");
                }
            } finally {
                registration = null;
            }
        })();

        await registration;
    }

    return {
        platform: "kugou",

        async request<T = unknown>(
            operation: string,
            params: Record<string, unknown> = {},
        ): Promise<IRemoteApiResult<T>> {
            // 1. 白名单（先于一切：不加载模块、不发请求）
            if (!isOperationAllowed("kugou", operation)) {
                logger.warn("[remote-api][kugou] operation refused by allowlist", { operation });
                return remoteFailure("unsupported");
            }

            // 2. 登录态
            const current = await session.get();
            if (isAuthRequiredOperation("kugou", operation) && !current?.token) {
                return remoteFailure("auth-required");
            }

            // 3. 设备注册（register_dev 自己不用先注册）
            try {
                if (operation !== "register_dev") {
                    await ensureRegistered(false);
                }
            } catch (error) {
                logger.warn(
                    "[remote-api][kugou] device registration failed",
                    summarizeUpstreamFailure(operation, error),
                );
                return remoteFailure("unavailable");
            }

            // 4. 调用（设备验证失败时重注册一次再试）
            try {
                let answer = await invoke(operation, params, current);

                if (operation !== "register_dev" && isDeviceVerificationRequired(answer?.body)) {
                    logger.warn("[remote-api][kugou] device verification required; re-registering once", {
                        operation,
                    });
                    await ensureRegistered(true);
                    answer = await invoke(operation, params, current);
                    if (isDeviceVerificationRequired(answer?.body)) {
                        // 重注册也不管用：风控，不是我们的 bug，别继续打
                        logger.warn("[remote-api][kugou] device verification still required", {
                            operation,
                        });
                        return remoteFailure("unavailable");
                    }
                }

                const body = answer?.body ?? answer;
                // register_dev 的 dfid 已经在 ensureRegistered 里落盘了
                return remoteSuccess(sanitizeKugouBody(body) as T);
            } catch (error) {
                logger.error(
                    "[remote-api][kugou] request failed",
                    summarizeUpstreamFailure(operation, error),
                );
                const record =
                    error && typeof error === "object"
                        ? (error as Record<string, unknown>)
                        : undefined;
                const status = typeof record?.status === "number" ? record.status : undefined;
                if (status === 401 || status === 403) {
                    return remoteFailure("auth-required");
                }
                if (error instanceof Error && error.message === loadFailure) {
                    return remoteFailure("unavailable");
                }
                const mapped = classifyUpstreamError(error);
                // 裸对象抛错（包内 axios 失败）一律按网络层失败处理，业务码能取到就带上
                return remoteFailure(
                    mapped.code === "invalid-response" ? "network" : mapped.code,
                    mapped.upstreamCode,
                );
            }
        },

        status(): IRemoteApiStatus {
            // ⚠️ `status()` 在启动时就会被调用，而 `require('kugoumusicapi')` 会同步读
            // 150+ 个模块文件。这里**绝不**触发加载：`available` 的含义是
            // 「尚未发现不可用」（没有缓存的加载失败），真正的可用性由首次 `request()` 揭示。
            const available = loadFailure === null;
            const current = session.peek();
            return {
                available,
                authenticated: Boolean(current?.token),
                error: available ? null : "kugou api is unavailable",
            };
        },

        dispose(): void {
            module = null;
            loadFailure = null;
            registration = null;
        },
    };
}
