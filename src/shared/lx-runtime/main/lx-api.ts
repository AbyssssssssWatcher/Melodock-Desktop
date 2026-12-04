/**
 * `globalThis.lx` 的实现（T01 spike 最小版）。
 *
 * 落雪自定义源脚本只依赖 `lx` 上的 5 个 API：
 * - `EVENT_NAMES` : 事件名常量表（request / inited / updateAlert）
 * - `on(name, handler)` : 脚本注册事件处理器
 * - `send(name, payload)` : 脚本向客户端发事件（inited / updateAlert）
 * - `request(url, options, cb)` : 唯一的出网口，回调式
 * - `env` : 运行环境信息
 *
 * 另加 `utils.buffer`（部分脚本用它替代全局 Buffer）。
 *
 * 关键时序（见 docs/ARCHITECTURE.md §3.5）：
 * 脚本末尾通常是 `(async () => { ... send(EVENT_NAMES.inited, ...) })()`，
 * 所以 `inited` 一定在**微任务**里到达，宿主必须先把监听器挂好再执行脚本，
 * 然后异步等待，不能同步取返回值。
 */
import { RequestBridge, type LxRequestFn, type ILxRequestOptions, type ILxResponse } from "./request-bridge";
import type { LxLogger } from "./sandbox";
import {
    createHash,
    createCipheriv,
    createDecipheriv,
    publicEncrypt,
    randomBytes as nodeRandomBytes,
    constants as cryptoConstants,
} from "node:crypto";
import { Buffer } from "node:buffer";
import { inflateSync, deflateSync } from "node:zlib";

/** 事件名常量表 */
export interface ILxEventNames {
    /** 脚本 → 客户端：请求 action（musicUrl / lyric / pic） */
    request: "request";
    /** 脚本 → 客户端：初始化完成 */
    inited: "inited";
    /** 脚本 → 客户端：有更新 */
    updateAlert: "updateAlert";
}

/** 单个音源声明 */
export interface ILxSourceInfo {
    /** 展示名，如「网易云音乐」 */
    name: string;
    /** 类型，通常 "music" */
    type: string;
    /** 支持的操作，如 ["musicUrl", "lyric", "pic"] */
    actions: string[];
    /** 支持的音质档位，如 ["128k", "320k", "flac"] */
    qualitys: string[];
}

/** `inited` 事件 payload */
export interface ILxInitedPayload {
    /** 脚本是否初始化成功 */
    status: boolean;
    /** 音源列表，key 为源 key（wy / tx / kg / kw / mg ...） */
    sources?: Record<string, ILxSourceInfo>;
    /** 是否请求客户端打开 devtools（部分脚本会用） */
    openDevTools?: boolean;
}

/** `updateAlert` 事件 payload */
export interface ILxUpdateAlertPayload {
    /** 提示文案 */
    log: string;
    /** 更新地址 */
    updateUrl?: string;
}

/** `lx.env` */
export interface ILxEnv {
    /** 操作系统标识，如 "windows" / "macos" / "linux" / "android" */
    os: string;
    /**
   * 平台标识。**注意**：这不是落雪官方字段，但实测脚本（星海 v2.3.11）
   * 读的是 `env.platform`，所以这里给超集，两个字段都填。
   */
    platform: string;
    /** 语言，如 "zh-cn" */
    lang: string;
    /** 客户端版本 */
    version: string;
}

/** `lx.utils.buffer` */
export interface ILxBufferUtils {
    /** 字符串 → Buffer */
    from(data: string | ArrayBuffer | ArrayLike<number>, encoding?: BufferEncoding): Buffer;
    /** Buffer → 字符串 */
    bufToString(buffer: Buffer | Uint8Array, encoding?: string): string;
    /** 是否 Buffer */
    isBuffer(value: unknown): boolean;
    /** 拼接 Buffer 数组 */
    concat(list: (Buffer | Uint8Array)[]): Buffer;
}

/**
 * `lx.utils.crypto`
 *
 * 落雪官方协议里这一组是给「需要自己算签名」的脚本用的（QQ/网易云的加密接口类音源）。
 * 实测：`lx-music-source-v6/v7`（Unicode 混淆那两份）初始化时就要求 `crypto.md5`，
 * 缺了直接 `TypeError: Cannot read properties of undefined (reading 'md5')`。
 */
export interface ILxCryptoUtils {
    /** MD5，返回 hex 字符串 */
    md5(data: string | Buffer): string;
    /** SHA1，返回 hex 字符串 */
    sha1(data: string | Buffer): string;
    /** SHA256，返回 hex 字符串 */
    sha256(data: string | Buffer): string;
    /** 随机字节 */
    randomBytes(size: number): Buffer;
    /** AES 加解密（ECB/CBC），返回 Buffer */
    aesEncrypt(buffer: Buffer | string, mode: string, key: Buffer | string, iv?: Buffer | string): Buffer;
    /** AES 解密 */
    aesDecrypt(buffer: Buffer | string, mode: string, key: Buffer | string, iv?: Buffer | string): Buffer;
    /** RSA 加密（PKCS1），返回 Buffer */
    rsaEncrypt(buffer: Buffer | string, key: Buffer | string): Buffer;
    /** 本模块是否可用（Linux 无 keyring 等场景下可能为 false） */
    available: boolean;
}

/** `lx.utils` */
export interface ILxUtils {
    buffer: ILxBufferUtils;
    crypto: ILxCryptoUtils;
    /** zlib 压缩/解压（部分脚本解压接口响应用） */
    zlib?: {
        inflate(buffer: Buffer | Uint8Array): Buffer;
        deflate(buffer: Buffer | Uint8Array): Buffer;
    };
}

/** 事件处理器 */
export type LxEventHandler = (payload: any) => any;

/** `globalThis.lx` 的完整形态 */
export interface ILx {
    /** lx 协议版本 */
    version: string;
    /** 运行环境 */
    env: ILxEnv;
    /** 事件名常量 */
    EVENT_NAMES: ILxEventNames;
    /** 注册事件处理器，返回反注册函数 */
    on(eventName: string, handler: LxEventHandler): () => void;
    /** 向客户端发事件 */
    send(eventName: string, payload: unknown): void;
    /** 唯一的出网口 */
    request: LxRequestFn;
    /** 工具集 */
    utils: ILxUtils;
}

/** 宿主侧的处理器注册表（脚本 `on()` 注册的内容） */
export interface ILxHandlerRegistry {
    /** 事件名 → 处理器数组 */
    handlers: Map<string, LxEventHandler[]>;
}

/** `LxApiFactory.create()` 的参数 */
export interface ILxApiFactoryOptions {
    /** 脚本 id，日志前缀用 */
    scriptId: string;
    /** 日志器 */
    logger?: LxLogger;
    /** 自定义 request 实现（默认用 RequestBridge） */
    request?: LxRequestFn;
    /** 覆盖 env 的部分字段 */
    env?: Partial<ILxEnv>;
    /** 默认超时 */
    defaultTimeoutMs?: number;
    /** 是否校验 URL 白名单，默认 true */
    validateUrl?: boolean;
    /**
   * 代理策略。默认 `false` = 直连（忽略 `HTTP_PROXY` 环境变量）。
   * T07 应把它接到应用自己的代理设置，见 `IRequestBridgeOptions.proxy`。
   */
    proxy?: false | { protocol?: string; host: string; port: number };
    /**
     * 脚本访问了未实现的 `lx.utils.*` 时的回调（team-lead 要求：兜底必须**带记录**）。
     *
     * 只记账不抛错：直接抛错会让整份脚本废掉；但如果只返回 undefined 而不记录，
     * 这种"漏实现某个 API"的失败会被掩盖成"拿到 undefined 然后静默出错"，比直接报错更难查。
     * 调用方（`LxScriptInstance`）把它汇总进 `retryScript` 的诊断信息。
     */
    onUnknownUtilsAccess?: (propertyPath: string, stack: string) => void;
}

/** 由 `send()` 送达客户端的回调签名 */
export type LxClientEventListener = (eventName: string, payload: unknown) => void;

/** ILx → 宿主注册表的映射（避免往沙箱对象上挂不可枚举属性） */
const HANDLER_REGISTRIES = new WeakMap<ILx, ILxHandlerRegistry>();

/** ILx → 客户端事件监听器 */
const CLIENT_LISTENERS = new WeakMap<ILx, LxClientEventListener[]>();

/**
 * `lx.utils.crypto` 的实现。
 *
 * 用 `node:crypto` 兜底实现落雪协议里暴露的那一组加密能力。
 * 目的不是「完整复刻 lx-music 内部实现」，而是让需要自算签名的脚本
 * （QQ `sign`、网易云 weapi 等）在初始化阶段不因为 `utils.crypto` 不存在而崩。
 *
 * mode 兼容三种写法：
 * - `"aes-128-cbc"`（完整算法名，直接用）
 * - `"cbc"` / `"ecb"`（按 key 长度推导 `aes-{128|192|256}-{mode}`）
 * - 大小写混写
 *
 * @returns crypto 工具对象
 */
/**
 * 给 `lx.utils` 套一层未知属性兜底（T07 验收 9）。
 *
 * 落雪官方 `utils` 随版本演进（crypto / zlib / buffer / request ...），我们只实现了一部分。
 * 未实现的属性如果直接 `undefined`，脚本里 `lx.utils.crypto.aesEncrypt(...)` 会抛
 * `TypeError: Cannot read properties of undefined`，**整个脚本直接废掉**；
 * 更糟的是这种错误看起来像"脚本坏了"，实际是客户端能力缺失（R-1 风险）。
 *
 * 所以：未知属性 → 记 warning + 返回 undefined，让脚本自己 walk 到它的降级分支。
 *
 * @param utils 已实现的 utils
 * @param scriptId 脚本 id（日志前缀）
 * @param logger 日志器
 * @returns 带兜底的 utils
 */
function wrapUtilsWithFallback(
    utils: ILxUtils,
    scriptId: string,
    logger?: LxLogger,
    onUnknownAccess?: (propertyPath: string, stack: string) => void,
): ILxUtils {
    const warned = new Set<string>();
    return new Proxy(utils, {
        get(target, property, receiver) {
            if (typeof property === "symbol" || property in target) {
                return Reflect.get(target, property, receiver);
            }
            const key = String(property);
            if (!warned.has(key)) {
                warned.add(key);
                // 调用栈只留前 2 帧：足够定位是谁用的，又不会把日志刷爆
                const stack = (new Error().stack ?? "")
                    .split("\n")
                    .slice(4, 6)
                    .map((line) => line.trim())
                    .join(" <- ");
                logger?.warn(
                    `脚本访问了未实现的 lx.utils.${key}（返回 undefined，脚本应自行降级）`,
                    { scriptId, propertyPath: `utils.${key}`, stack },
                );
                onUnknownAccess?.(`utils.${key}`, stack);
            }
            return undefined;
        },
    });
}

function createCryptoUtils(): ILxCryptoUtils {
    const toBuf = (data: string | Buffer | Uint8Array): Buffer => {
        if (typeof data === "string") return Buffer.from(data, "utf-8");
        return Buffer.isBuffer(data) ? data : Buffer.from(data);
    };

    const hashOf = (algo: string) => (data: string | Buffer): string =>
        createHash(algo).update(toBuf(data)).digest("hex");

    const resolveAlgorithm = (mode: string, key: Buffer): string => {
        const raw = (mode || "cbc").toLowerCase();
        if (raw.startsWith("aes-")) return raw;
        const bits = key.length * 8;
        return `aes-${bits}-${raw}`;
    };

    const cipherRun = (
        worker: typeof createCipheriv,
        buffer: string | Buffer,
        mode: string,
        key: string | Buffer,
        iv?: string | Buffer,
    ): Buffer => {
        const keyBuf = toBuf(key);
        const algorithm = resolveAlgorithm(mode, keyBuf);
        const isEcb = algorithm.endsWith("-ecb");
        // ECB 不接受 iv，传 null 会抛错，必须传 undefined
        const ivBuf = isEcb ? null : iv !== undefined && iv !== null ? toBuf(iv) : null;
        const cipher = worker(algorithm, keyBuf, ivBuf as never);
        return Buffer.concat([cipher.update(toBuf(buffer)), cipher.final()]);
    };

    return {
        available: true,
        md5: hashOf("md5"),
        sha1: hashOf("sha1"),
        sha256: hashOf("sha256"),
        randomBytes(size: number): Buffer {
            return nodeRandomBytes(size);
        },
        aesEncrypt(buffer, mode, key, iv) {
            return cipherRun(createCipheriv, buffer, mode, key, iv);
        },
        aesDecrypt(buffer, mode, key, iv) {
            return cipherRun(createDecipheriv as never, buffer, mode, key, iv);
        },
        rsaEncrypt(buffer, key) {
            return publicEncrypt(
                {
                    key: toBuf(key),
                    padding: cryptoConstants.RSA_PKCS1_PADDING,
                },
                toBuf(buffer),
            );
        },
    };
}

/**
 * 修复 `Buffer.from` 在传入 `ArrayBuffer` 时的行为差异，并统一 encoding 兜底。
 *
 * @param data 源数据
 * @param encoding 编码
 * @returns Buffer
 */
function bufferFrom(data: string | ArrayBuffer | ArrayLike<number>, encoding?: BufferEncoding): Buffer {
    if (typeof data === "string") {
        return Buffer.from(data, encoding || "utf-8");
    }
    return Buffer.from(data as ArrayBuffer);
}

/**
 * 把 Buffer / Uint8Array 转成字符串。
 *
 * @param buffer 源数据
 * @param encoding 目标编码，默认 utf-8
 * @returns 字符串
 */
function bufToString(buffer: Buffer | Uint8Array, encoding = "utf-8"): string {
    const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
    try {
        return buf.toString((encoding as BufferEncoding) || "utf-8");
    } catch {
        return buf.toString("utf-8");
    }
}

/**
 * 判断是否为 Buffer（跨 realm 安全：也认 constructor.name === "Buffer"）。
 *
 * @param value 任意值
 * @returns 是否 Buffer
 */
function isBufferLike(value: unknown): boolean {
    if (Buffer.isBuffer(value)) {
        return true;
    }
    return Boolean(
        value &&
      typeof value === "object" &&
      typeof (value as { constructor?: { name?: string } }).constructor?.name === "string" &&
      (value as { constructor: { name: string } }).constructor.name === "Buffer",
    );
}

/** 默认 env */
function buildEnv(scriptId: string, override?: Partial<ILxEnv>): ILxEnv {
    const osMap: Record<string, string> = {
        win32: "windows",
        darwin: "macos",
        linux: "linux",
    };
    const os = osMap[process.platform] || process.platform;
    return {
        os,
        platform: os,
        lang: "zh-cn",
        version: "2.0.0",
        ...override,
    };
}

/**
 * `LxApiFactory`（对齐 class-diagram.mermaid 的同名类）。
 */
export class LxApiFactory {
    /**
   * 创建一个 `lx` 对象。
   *
   * @param options 工厂参数
   * @returns 可直接注入沙箱的 `lx` 对象
   */
    public static create(options: ILxApiFactoryOptions): ILx {
        const logger = options.logger;
        const scriptId = options.scriptId;

        const registry: ILxHandlerRegistry = { handlers: new Map() };
        const listeners: LxClientEventListener[] = [];

        const requestImpl: LxRequestFn =
      options.request ||
      RequestBridge.create({
          logger,
          defaultTimeoutMs: options.defaultTimeoutMs,
          validateUrl: options.validateUrl,
          proxy: options.proxy,
      });

        const EVENT_NAMES: ILxEventNames = {
            request: "request",
            inited: "inited",
            updateAlert: "updateAlert",
        };

        const lx: ILx = {
            version: "2.0.0",
            env: buildEnv(scriptId, options.env),
            EVENT_NAMES,
            on(eventName: string, handler: LxEventHandler): () => void {
                if (typeof eventName !== "string" || typeof handler !== "function") {
                    logger?.warn("lx.on 参数非法", { scriptId, eventName });
                    return () => undefined;
                }
                const list = registry.handlers.get(eventName) || [];
                list.push(handler);
                registry.handlers.set(eventName, list);
                return () => {
                    const current = registry.handlers.get(eventName) || [];
                    const index = current.indexOf(handler);
                    if (index >= 0) {
                        current.splice(index, 1);
                    }
                };
            },
            send(eventName: string, payload: unknown): void {
                if (typeof eventName !== "string") {
                    logger?.warn("lx.send 参数非法", { scriptId, eventName });
                    return;
                }
                logger?.debug?.("lx.send", { scriptId, eventName });
                for (const listener of listeners) {
                    try {
                        listener(eventName, payload);
                    } catch (error) {
                        logger?.error("lx.send 监听器抛错", error);
                    }
                }
            },
            request: requestImpl,
            utils: {
                buffer: {
                    from: bufferFrom,
                    bufToString,
                    isBuffer: isBufferLike,
                    concat(list: (Buffer | Uint8Array)[]): Buffer {
                        if (!Array.isArray(list) || list.length === 0) {
                            return Buffer.alloc(0);
                        }
                        return Buffer.concat(list.map((item) => (Buffer.isBuffer(item) ? item : Buffer.from(item))));
                    },
                },
                crypto: createCryptoUtils(),
                zlib: {
                    inflate: (buf: Buffer | Uint8Array) => Buffer.from(inflateSync(buf)),
                    deflate: (buf: Buffer | Uint8Array) => Buffer.from(deflateSync(buf)),
                },
            },
        };

        HANDLER_REGISTRIES.set(lx, registry);
        CLIENT_LISTENERS.set(lx, listeners);
        // 未知 utils 属性兜底（T07 验收 9）：脚本访问 `lx.utils.crypto2` 这类未实现能力
        // 不能抛 TypeError 打断脚本，而是记 warning + 返回 undefined。
        lx.utils = wrapUtilsWithFallback(lx.utils, scriptId, logger, options.onUnknownUtilsAccess);
        return lx;
    }

    /**
   * 取回脚本通过 `on()` 注册的处理器注册表。
   *
   * @param lx `LxApiFactory.create()` 的产物
   * @returns 注册表，非本工厂创建的对象返回 undefined
   */
    public static getHandlerRegistry(lx: ILx): ILxHandlerRegistry | undefined {
        return HANDLER_REGISTRIES.get(lx);
    }

    /**
   * 订阅脚本通过 `send()` 发出的客户端事件。
   *
   * @param lx `LxApiFactory.create()` 的产物
   * @param listener 监听器
   * @returns 反注册函数
   */
    public static onClientEvent(lx: ILx, listener: LxClientEventListener): () => void {
        const listeners = CLIENT_LISTENERS.get(lx);
        if (!listeners) {
            return () => undefined;
        }
        listeners.push(listener);
        return () => {
            const index = listeners.indexOf(listener);
            if (index >= 0) {
                listeners.splice(index, 1);
            }
        };
    }
}

/** 供外部构造请求参数的类型透出 */
export type { ILxRequestOptions, ILxResponse, LxRequestFn };
