/**
 * @file src/main/remote-api/index.ts
 * @description
 * 统一请求桥的**装配入口**：`createRemoteApi({ auth, logger })`。
 *
 * ## 一张图看懂数据流
 *
 * ```
 * PlatformAuth.CredentialService   （safeStorage 密文，唯一真源）
 *        │  getCredentialPayload() / onAccountsChanged
 *        ▼
 *   createRemoteApi
 *     ├── device-store      userData/remote-api/device.json（明文，登出不清）
 *     ├── session-cache     同步镜像 + revision（喂两个包的 sessions 端口）
 *     ├── qishui-bridge ── fetch（代理跟随，无 cookie jar）
 *     ├── bodian-bridge ── requestFactory（代理跟随）
 *     └── kugou-bridge  ── 自己读 kg 凭证 + lite env + dfid
 * ```
 *
 * ## 为什么 `auth` 是注入的而不是 `import PlatformAuth`
 *
 * 桥要能被单测直接加载（`node:test`，没有 Electron）。所以这里只依赖一个
 * **三方法端口**：读凭证、订阅账号变更、（可选）读账号列表。
 * 生产由 `src/main/remote-api-setup.ts` 把 `PlatformAuth` 适配上来。
 *
 * ## `syncSessions()` 的两个时机
 *
 * 1. **启动**：`bootstrap()` 之后调一次，把已恢复的凭证灌进镜像；
 * 2. **账号变更**：`onAccountsChanged` 触发时再调一次（登录 / 登出 / 换号）。
 *
 * 两次都走同一个函数，保证「镜像 = 真源」只有一条代码路径。
 */

import type { BodianSession } from "bodian-music-api";
import type { QishuiSession } from "qishui-music-api";

import {
    createBodianBridge,
    type BodianApiFactory,
    type IBodianBridgeOptions,
} from "./bodian-bridge";
import {
    createDeviceStore,
    isValidQishuiDeviceId,
    resolveDefaultDeviceFile,
    type IRemoteDeviceStore,
} from "./device-store";
import { createBridgeFetch, createBridgeRequestFactory, type BridgeFetch } from "./http-fetch";
import {
    createKugouBridge,
    type IKugouModule,
    type IKugouSession,
    type IKugouSessionPort,
} from "./kugou-bridge";
import { createQishuiBridge, type IQishuiBridgeOptions, type QishuiApiFactory } from "./qishui-bridge";
import { BridgeSessionCache, type IBridgeSessionCache } from "./session-cache";
import type { IRemoteApiBridge, IRemoteApiLogger, RemotePlatform } from "./types";

/** 桥需要的账号端口（生产由 `PlatformAuth` 适配） */
export interface IRemoteApiAuthPort {
    /**
     * 取明文凭证 payload。
     *
     * @param platform 平台
     * @returns 凭证键值；未登录返回 null
     */
    getCredentialPayload(platform: OnlinePlatform): Promise<Record<string, string> | null>;
    /**
     * 订阅账号变更。
     *
     * @param listener 回调
     * @returns 取消订阅
     */
    onAccountsChanged(listener: (accounts: IAccount.IPlatformAccount[]) => void): () => void;
}

/** 装配参数 */
export interface IRemoteApiOptions {
    /** 账号端口 */
    auth: IRemoteApiAuthPort;
    /** 日志口 */
    logger: IRemoteApiLogger;
    /** `app.getPath("userData")` */
    userDataDir: string;
    /** 注入的出网实现（缺省按 `platform-http` 的代理策略构建） */
    fetch?: BridgeFetch;
    /** 注入的设备存储（缺省落在 `userData/remote-api/device.json`） */
    deviceStore?: IRemoteDeviceStore;
    /** 注入的汽水包工厂（单测用） */
    qishuiApiFactory?: QishuiApiFactory;
    /** 注入的波点包工厂（单测用） */
    bodianApiFactory?: BodianApiFactory;
    /** 注入的酷狗模块加载器（单测用） */
    kugouModuleLoader?: () => IKugouModule;
}

/** 装配结果 */
export interface IRemoteApi {
    /** 汽水桥 */
    qishui: IRemoteApiBridge;
    /** 波点桥 */
    bodian: IRemoteApiBridge;
    /** 酷狗桥 */
    kugou: IRemoteApiBridge;
    /**
     * 用真源（`CredentialService`）重建同步镜像。
     *
     * **幂等**：同一份凭证重复调用不会制造 revision 噪声（见 `BridgeSessionCache.replace`）。
     *
     * @returns 无
     */
    syncSessions(): Promise<void>;
    /**
     * 按平台取桥。
     *
     * @param platform 平台
     * @returns 桥实例
     */
    bridge(platform: RemotePlatform): IRemoteApiBridge;
    /** 释放资源（取消订阅 + 清镜像） */
    dispose(): void;
}

/** 汽水凭证 payload 里的键名（`{ session: JSON.stringify(QishuiSession) }`） */
export const QISHUI_SESSION_PAYLOAD_KEY = "session";

/** 波点凭证 payload 里的键名（同上，**不扁平化**） */
export const BODIAN_SESSION_PAYLOAD_KEY = "session";

/** 波点 uid 形态（与包内 `loginIdentity` 的校验一致） */
const BODIAN_UID_PATTERN = /^[1-9]\d{0,19}$/;

/**
 * 从凭证 payload 解出汽水会话。
 *
 * 形状：`{ session: JSON.stringify(QishuiSession) }` —— **不是**扁平化的键值。
 * 解不出来返回 null（由调用方把镜像清空，等价于「未登录」）。
 *
 * @param payload 凭证 payload
 * @param fallbackDeviceId 会话里 `deviceId` 缺失 / 非法时用的设备 id
 * @returns 会话或 null
 */
export function decodeQishuiSession(
    payload: Record<string, string> | null | undefined,
    fallbackDeviceId: string,
): QishuiSession | null {
    const text = payload?.[QISHUI_SESSION_PAYLOAD_KEY];
    if (typeof text !== "string" || text === "") {
        return null;
    }
    try {
        const parsed = JSON.parse(text) as Record<string, unknown>;
        if (!parsed || typeof parsed !== "object") {
            return null;
        }
        const ticket = parsed.ticket;
        const userId = parsed.userId;
        const expiresAt = parsed.expiresAt;
        if (typeof ticket !== "string" || ticket === "") {
            return null;
        }
        if (typeof userId !== "string" || userId === "") {
            return null;
        }
        if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) {
            return null;
        }
        const deviceId = isValidQishuiDeviceId(parsed.deviceId)
            ? parsed.deviceId
            : fallbackDeviceId;
        // 其余字段原样保留（guard 相关字段包自己会校验，缺了它会自己判 auth-required）
        return { ...(parsed as unknown as QishuiSession), deviceId };
    } catch {
        return null;
    }
}

/**
 * 从凭证 payload 解出波点会话。
 *
 * 形状：`{ session: JSON.stringify({ uid, token, user }) }`。
 *
 * @param payload 凭证 payload
 * @returns 会话或 null
 */
export function decodeBodianSession(
    payload: Record<string, string> | null | undefined,
): BodianSession | null {
    const text = payload?.[BODIAN_SESSION_PAYLOAD_KEY];
    if (typeof text !== "string" || text === "") {
        return null;
    }
    try {
        const parsed = JSON.parse(text) as Record<string, unknown>;
        if (!parsed || typeof parsed !== "object") {
            return null;
        }
        const uid = typeof parsed.uid === "string" ? parsed.uid : "";
        const token = parsed.token;
        const user = parsed.user as Record<string, unknown> | undefined;
        if (!BODIAN_UID_PATTERN.test(uid)) {
            return null;
        }
        if (typeof token !== "string" || token === "") {
            return null;
        }
        if (!user || typeof user !== "object" || String(user.id ?? "") !== uid) {
            return null;
        }
        return {
            uid,
            token,
            user: {
                id: uid,
                nickname: typeof user.nickname === "string" ? user.nickname : "",
                avatarUrl: typeof user.avatarUrl === "string" ? user.avatarUrl : "",
            },
        };
    } catch {
        return null;
    }
}

/**
 * 把 kg 的凭证 payload 收敛成会话（**保持现状，不扁平化到别处**）。
 *
 * @param payload 凭证 payload
 * @returns 会话或 null
 */
export function decodeKugouSession(
    payload: Record<string, string> | null | undefined,
): IKugouSession | null {
    if (!payload || typeof payload !== "object") {
        return null;
    }
    const token = typeof payload.token === "string" ? payload.token : "";
    const userid = typeof payload.userid === "string" ? payload.userid : "";
    if (!token) {
        return null;
    }
    return {
        token,
        ...(userid ? { userid } : {}),
        ...(typeof payload.cookie === "string" ? { cookie: payload.cookie } : {}),
        ...(typeof payload.nickname === "string" ? { nickname: payload.nickname } : {}),
        ...(typeof payload.avatar === "string" ? { avatar: payload.avatar } : {}),
    };
}

/**
 * 装配统一请求桥。
 *
 * @param options 装配参数
 * @returns 门面
 */
export function createRemoteApi(options: IRemoteApiOptions): IRemoteApi {
    const { auth, logger, userDataDir } = options;

    const deviceStore =
        options.deviceStore ??
        createDeviceStore({
            filePath: resolveDefaultDeviceFile(userDataDir),
            logger,
        });

    // 汽水 / 波点：同步镜像（喂包的 sessions 端口）
    const qishuiSessions: IBridgeSessionCache<QishuiSession> = new BridgeSessionCache<QishuiSession>(
        {
            deviceId: deviceStore.qishuiDeviceId(),
            onChange: (_value, revision) => {
                logger.info(`[remote-api][qishui] session mirror updated (revision ${revision})`);
            },
        },
    );
    const bodianSessions: IBridgeSessionCache<BodianSession> = new BridgeSessionCache<BodianSession>({
        deviceId: deviceStore.bodianDeviceId(),
        onChange: (_value, revision) => {
            logger.info(`[remote-api][bodian] session mirror updated (revision ${revision})`);
        },
    });

    // 酷狗：自己读凭证（`kg` 的 payload 形状是既有的，不动）
    let kugouSnapshot: IKugouSession | null = null;
    const kugouSessionPort: IKugouSessionPort = {
        async get(): Promise<IKugouSession | null> {
            try {
                const payload = await auth.getCredentialPayload("kg");
                kugouSnapshot = decodeKugouSession(payload);
            } catch {
                // 读凭证失败按未登录处理（未登录是正常态）
                kugouSnapshot = null;
            }
            return kugouSnapshot;
        },
        peek(): IKugouSession | null {
            return kugouSnapshot;
        },
    };

    const fetchImpl = options.fetch ?? createBridgeFetch();

    const qishuiOptions: IQishuiBridgeOptions = {
        sessions: qishuiSessions,
        fetch: fetchImpl,
        logger,
        /**
         * 登录广播后镜像可能晚一拍：桥在「auth-required 且镜像为空」时回调这里，
         * 从已落盘凭证重建一次再复核（修「汽水要退出重登才读到」）。
         * `syncSessions` 是同一作用域内的函数声明（已提升），此处引用安全。
         */
        refreshSessions: () => syncSessions(),
        ...(options.qishuiApiFactory ? { createApi: options.qishuiApiFactory } : {}),
    };
    const bodianOptions: IBodianBridgeOptions = {
        sessions: bodianSessions,
        requestFactory: createBridgeRequestFactory(),
        logger,
        refreshSessions: () => syncSessions(),
        ...(options.bodianApiFactory ? { createApi: options.bodianApiFactory } : {}),
    };

    const qishui = createQishuiBridge(qishuiOptions);
    const bodian = createBodianBridge(bodianOptions);
    const kugou = createKugouBridge({
        deviceStore,
        session: kugouSessionPort,
        logger,
        ...(options.kugouModuleLoader ? { loadModule: options.kugouModuleLoader } : {}),
    });

    const bridges: Record<RemotePlatform, IRemoteApiBridge> = { qishui, bodian, kugou };

    /**
     * 用真源重建镜像（幂等）。
     */
    async function syncSessions(): Promise<void> {
        const [qishuiPayload, bodianPayload, kugouPayload] = await Promise.all([
            safePayload("qishui"),
            safePayload("bodian"),
            safePayload("kg"),
        ]);

        qishuiSessions.replace(
            decodeQishuiSession(qishuiPayload, qishuiSessions.deviceId),
        );
        bodianSessions.replace(decodeBodianSession(bodianPayload));
        kugouSnapshot = decodeKugouSession(kugouPayload);
    }

    /**
     * 读某个平台的凭证 payload（失败按 null 处理）。
     *
     * @param platform 平台
     * @returns payload 或 null
     */
    async function safePayload(
        platform: OnlinePlatform,
    ): Promise<Record<string, string> | null> {
        try {
            return await auth.getCredentialPayload(platform);
        } catch {
            return null;
        }
    }

    const unsubscribe = auth.onAccountsChanged(() => {
        // 账号变更 → 重建镜像。失败只记日志：镜像旧一次不影响正确性
        // （下一次请求前 `status()` / 包自己的 revision 判断都会兜住）。
        void syncSessions().catch(() => {
            logger.warn("[remote-api] session mirror could not be rebuilt after account change");
        });
    });

    return {
        qishui,
        bodian,
        kugou,

        syncSessions,

        bridge(platform: RemotePlatform): IRemoteApiBridge {
            return bridges[platform];
        },

        dispose(): void {
            try {
                unsubscribe();
            } catch {
                // 取消订阅失败无所谓
            }
            qishui.dispose?.();
            bodian.dispose?.();
            kugou.dispose?.();
            qishuiSessions.clear();
            bodianSessions.clear();
            kugouSnapshot = null;
        },
    };
}

export * from "./types";
export * from "./allowlist";
export { BridgeSessionCache, createBridgeSessionCache } from "./session-cache";
export type { IBridgeSessionCache, IBridgeSessionCacheOptions } from "./session-cache";
export {
    createDeviceStore,
    createKugouDeviceIdentity,
    isValidBodianDeviceId,
    isValidKugouDfid,
    isValidQishuiDeviceId,
    resolveDefaultDeviceFile,
    REMOTE_DEVICE_DIR_NAME,
    REMOTE_DEVICE_FILE_NAME,
    REMOTE_DEVICE_FILE_VERSION,
} from "./device-store";
export type { IKugouDeviceIdentity, IRemoteDeviceSnapshot, IRemoteDeviceStore } from "./device-store";
export { createBridgeFetch, createBridgeRequestFactory } from "./http-fetch";
export type {
    BridgeFetch,
    BridgeProxyConfig,
    BridgeRequestFactory,
    IBridgeFetchInit,
    IBridgeFetchResponse,
} from "./http-fetch";
export { createQishuiBridge } from "./qishui-bridge";
export type { IQishuiBridgeOptions, QishuiApiFactory } from "./qishui-bridge";
export { createBodianBridge } from "./bodian-bridge";
export type { BodianApiFactory, IBodianBridgeOptions } from "./bodian-bridge";
export {
    createKugouBridge,
    isDeviceVerificationRequired,
    KUGOU_OPERATION_MODULES,
    sanitizeKugouBody,
} from "./kugou-bridge";
export type {
    IKugouAnswer,
    IKugouBridgeOptions,
    IKugouModule,
    IKugouSession,
    IKugouSessionPort,
} from "./kugou-bridge";
