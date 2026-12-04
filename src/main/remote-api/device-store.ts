/**
 * @file src/main/remote-api/device-store.ts
 * @description
 * **设备标识**的明文存储（`userData/remote-api/device.json`）。
 *
 * ## 为什么和凭证分开存
 *
 * 设备 id 不是凭证：它只影响平台侧的「设备画像 / 风控分组」，泄露它拿不到账号。
 * 反过来说，如果把它和凭证一起加密存，登出时会被一起清掉 —— 下次登录就变成
 * 「一台新设备」，平台的异地登录风控会立刻拦下扫码，用户体验上就是「刚退出就登不上」。
 *
 * 所以这里刻意：
 * 1. **明文 JSON**（不是密文，不进 `secrets/`）；
 * 2. **登出不清**（只有读不出来 / 格式非法时才重新生成）；
 * 3. **读不出来不算错误**：重新生成一个即可，只影响风险画像，不影响正确性。
 *
 * ## 三个平台的口径（各不相同，不能统一）
 *
 * | 平台 | 字段 | 格式 | 硬件来源 |
 * | --- | --- | --- | --- |
 * | `qishui` | `qishui` | 包生成（`createQishuiDeviceId()`），用 `isQishuiDeviceId()` 校验 | 包内部算法 |
 * | `bodian` | `bodian` | **32 位小写 hex**（包内强校验 `/^[a-f0-9]{32}$/`，不符直接 `TypeError`） | `randomBytes(16).toString('hex')` |
 * | `kugou` | `kugou` | 一套 `KUGOU_API_*` cookie 值 + 后续注册拿到的 `dfid` | 见 `createKugouDeviceIdentity()` |
 *
 * 文件损坏 / 字段类型不对时**整份按空处理并重写**，绝不抛错 —— 这是启动路径。
 */

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { IRemoteApiLogger } from "./types";

/** 存储文件的 schema 版本（结构变了才 +1，并在这里写迁移） */
export const REMOTE_DEVICE_FILE_VERSION = 1;

/** 相对 `userData` 的目录名 */
export const REMOTE_DEVICE_DIR_NAME = "remote-api";

/** 文件名 */
export const REMOTE_DEVICE_FILE_NAME = "device.json";

/** 酷狗的设备身份（`KUGOU_API_*` 那组 cookie + 后续注册得到的 dfid） */
export interface IKugouDeviceIdentity {
    /** 设备指纹（`register_dev` 之后才有；空串表示还没注册） */
    dfid: string;
    /** `KUGOU_API_GUID`：32 位大写 hex */
    guid: string;
    /** `KUGOU_API_MID`：guid 的 md5 的十进制大整数串 */
    mid: string;
    /** `KUGOU_API_DEV`：10 位大写 hex */
    dev: string;
    /** `KUGOU_API_MAC`：`AA:BB:CC:DD:EE:FF` 形态 */
    mac: string;
    /** `KUGOU_API_WEBGL`：随机指纹的十进制大整数串 */
    webgl: string;
}

/** 落盘结构 */
export interface IRemoteDeviceSnapshot {
    /** schema 版本 */
    version: number;
    /** 汽水设备 id */
    qishui: string;
    /** 波点设备 id（32 位小写 hex） */
    bodian: string;
    /** 酷狗设备身份 */
    kugou: IKugouDeviceIdentity;
}

/** 设备存储端口 */
export interface IRemoteDeviceStore {
    /** 落盘路径（诊断用） */
    readonly filePath: string;
    /** 汽水设备 id（格式非法就重新生成并落盘） */
    qishuiDeviceId(): string;
    /** 波点设备 id（32 位小写 hex；非法就重新生成并落盘） */
    bodianDeviceId(): string;
    /** 酷狗设备身份（首次调用时生成并落盘） */
    kugouIdentity(): IKugouDeviceIdentity;
    /**
     * 记录酷狗 `dfid`（`register_dev` 成功后调用）。
     *
     * @param dfid 设备指纹；传空串 = 清除（重注册前用）
     */
    setKugouDfid(dfid: string): void;
    /** 取当前快照（**含敏感字段，只允许主进程内部使用**） */
    snapshot(): IRemoteDeviceSnapshot;
}

/** 32 位小写 hex（波点包内的硬校验口径） */
const BODIAN_DEVICE_ID_PATTERN = /^[a-f0-9]{32}$/;

/**
 * 波点设备 id 校验（与 `bodian-music-api` 的 `TypeError` 条件逐字一致）。
 *
 * @param value 任意值
 * @returns 合法返回 true
 */
export function isValidBodianDeviceId(value: unknown): value is string {
    return typeof value === "string" && BODIAN_DEVICE_ID_PATTERN.test(value);
}

/**
 * 汽水设备 id 校验。
 *
 * 优先用包导出的 `isQishuiDeviceId()`（唯一真源）；包加载失败时退回
 * 「非空 + 无空白 + 长度合理」的宽松判定 —— 宁可接受一个旧 id 让包自己去拒，
 * 也不要因为一次 `require` 失败就把用户的设备画像重置掉。
 *
 * @param value 任意值
 * @returns 合法返回 true
 */
export function isValidQishuiDeviceId(value: unknown): value is string {
    if (typeof value !== "string" || value.length === 0) {
        return false;
    }
    try {
        // 惰性 require：只有真正用到汽水时才把包拉进进程
        const module = require("qishui-music-api") as {
            isQishuiDeviceId?: (input: unknown) => boolean;
        };
        if (typeof module.isQishuiDeviceId === "function") {
            return module.isQishuiDeviceId(value) === true;
        }
    } catch {
        // 包加载失败：走下面的宽松判定
    }
    return value.length >= 8 && value.length <= 128 && !/\s/.test(value);
}

/**
 * 酷狗 `dfid` 校验（只做形态约束：去空白后的可打印串，长度合理）。
 *
 * @param value 任意值
 * @returns 合法返回 true
 */
export function isValidKugouDfid(value: unknown): value is string {
    if (typeof value !== "string") {
        return false;
    }
    const trimmed = value.trim();
    return trimmed.length >= 8 && trimmed.length <= 128 && !/\s/.test(trimmed);
}

/** 生成 32 位小写 hex */
function createHex32(): string {
    return randomBytes(16).toString("hex");
}

/** 生成 N 字节的大写 hex */
function createUpperHex(bytes: number): string {
    return randomBytes(bytes).toString("hex").toUpperCase();
}

/**
 * 生成酷狗的设备身份（**不联网**，纯本地随机）。
 *
 * 这组值对应 KuGouMusicApi 的 `KUGOU_API_*` cookie：包的 `server.js` 里也是这么造的
 * （guid + 其 md5 作 mid + 随机 mac/dev/webgl）。我们不走它的 HTTP 服务，
 * 所以自己造一份、持久化、之后每次请求原样带上 —— 换机器就换一份，符合设备口径。
 *
 * @returns 设备身份（`dfid` 为空串）
 */
export function createKugouDeviceIdentity(): IKugouDeviceIdentity {
    const guid = randomUUID().replace(/-/g, "").toUpperCase();
    const digest = createHash("md5").update(guid).digest("hex");
    const mac = Array.from(randomBytes(6))
        .map((value) => value.toString(16).padStart(2, "0"))
        .join(":")
        .toUpperCase();

    return {
        dfid: "",
        guid,
        mid: BigInt(`0x${digest}`).toString(10),
        dev: createUpperHex(5),
        mac,
        webgl: BigInt(`0x${createUpperHex(8)}`).toString(10),
    };
}

/** 把任意值收敛成「非空字符串」 */
function asString(value: unknown): string {
    return typeof value === "string" ? value : "";
}

/**
 * 把读到的 JSON 收敛成合法快照（**逐字段校验，坏的字段就地重生成**）。
 *
 * @param raw 解析后的任意值
 * @returns 合法快照
 */
function normalizeSnapshot(raw: unknown): IRemoteDeviceSnapshot {
    const record = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
    const rawKugou =
        record.kugou && typeof record.kugou === "object"
            ? (record.kugou as Record<string, unknown>)
            : {};

    const kugou = createKugouDeviceIdentity();
    const dfid = asString(rawKugou.dfid).trim();

    return {
        version: REMOTE_DEVICE_FILE_VERSION,
        qishui: asString(record.qishui),
        bodian: asString(record.bodian),
        kugou: {
            // dfid 可以是空串（还没注册），非空时必须形态合法
            dfid: dfid && isValidKugouDfid(dfid) ? dfid : "",
            guid: /^[A-F0-9]{32}$/.test(asString(rawKugou.guid))
                ? asString(rawKugou.guid)
                : kugou.guid,
            // mid 是 guid 的 md5 十进制形态：32 位 hex 最大约 39 位十进制，所以放到 40
            mid: /^\d{1,40}$/.test(asString(rawKugou.mid)) ? asString(rawKugou.mid) : kugou.mid,
            dev: /^[A-F0-9]{10}$/.test(asString(rawKugou.dev)) ? asString(rawKugou.dev) : kugou.dev,
            mac: /^[A-F0-9]{2}(?::[A-F0-9]{2}){5}$/.test(asString(rawKugou.mac))
                ? asString(rawKugou.mac)
                : kugou.mac,
            webgl: /^\d{1,40}$/.test(asString(rawKugou.webgl))
                ? asString(rawKugou.webgl)
                : kugou.webgl,
        },
    };
}

/**
 * 创建设备存储。
 *
 * @param options.filePath `device.json` 的绝对路径
 * @param options.logger 日志口（只写固定短文案，不写 deviceId 本身）
 * @returns 存储端口
 */
export function createDeviceStore(options: {
    filePath: string;
    logger: IRemoteApiLogger;
}): IRemoteDeviceStore {
    const { filePath, logger } = options;

    /** 内存缓存（读一次之后不再重读文件） */
    let snapshot: IRemoteDeviceSnapshot | null = null;

    /**
     * 从磁盘读一份合法快照（失败按空处理）。
     * @returns 快照
     */
    function load(): IRemoteDeviceSnapshot {
        try {
            const text = readFileSync(filePath, "utf8");
            const parsed = JSON.parse(text) as unknown;
            const normalized = normalizeSnapshot(parsed);
            // 读到的结构里有字段被重建过 → 立刻写回，避免每次启动都重新随机
            // （逐字段比较整份 JSON：kugou 的六个字段任何一个被重建都要落盘）
            const needsRewrite = JSON.stringify(parsed) !== JSON.stringify(normalized);
            if (needsRewrite) {
                persist(normalized);
            }
            return normalized;
        } catch (error) {
            const code = (error as NodeJS.ErrnoException)?.code;
            if (code !== "ENOENT") {
                // 只报「读不动」，不报路径与内容
                logger.warn("[remote-api] device store could not be read; regenerating");
            }
            const fresh = normalizeSnapshot(null);
            persist(fresh);
            return fresh;
        }
    }

    /**
     * 落盘（原子写：先写临时文件再 rename，避免半截 JSON）。
     * @param value 快照
     */
    function persist(value: IRemoteDeviceSnapshot): void {
        try {
            mkdirSync(dirname(filePath), { recursive: true });
            const temporary = `${filePath}.tmp`;
            writeFileSync(temporary, JSON.stringify(value, undefined, 4), "utf8");
            renameSync(temporary, filePath);
        } catch {
            // 写不动不影响本次运行：内存里已经有值，只是下次启动会重新生成
            logger.warn("[remote-api] device store could not be written; using in-memory values");
        }
    }

    /**
     * 取（必要时创建）当前快照。
     * @returns 快照
     */
    function ensure(): IRemoteDeviceSnapshot {
        if (!snapshot) {
            snapshot = load();
        }
        return snapshot;
    }

    return {
        filePath,

        qishuiDeviceId(): string {
            const current = ensure();
            if (isValidQishuiDeviceId(current.qishui)) {
                return current.qishui;
            }
            let generated = "";
            try {
                const module = require("qishui-music-api") as {
                    createQishuiDeviceId?: () => string;
                };
                generated =
                    typeof module.createQishuiDeviceId === "function"
                        ? module.createQishuiDeviceId()
                        : "";
            } catch {
                generated = "";
            }
            if (!isValidQishuiDeviceId(generated)) {
                // 极端兜底：包不可用时用 32 位 hex（形态与包的 id 同构，足以做画像）
                generated = createHex32();
            }
            current.qishui = generated;
            persist(current);
            logger.info("[remote-api] qishui device id generated");
            return generated;
        },

        bodianDeviceId(): string {
            const current = ensure();
            if (isValidBodianDeviceId(current.bodian)) {
                return current.bodian;
            }
            const generated = createHex32();
            current.bodian = generated;
            persist(current);
            logger.info("[remote-api] bodian device id generated");
            return generated;
        },

        kugouIdentity(): IKugouDeviceIdentity {
            const current = ensure();
            // normalizeSnapshot 已保证六个字段都合法，这里直接给副本
            return { ...current.kugou };
        },

        setKugouDfid(dfid: string): void {
            const current = ensure();
            const next = typeof dfid === "string" ? dfid.trim() : "";
            if (next && !isValidKugouDfid(next)) {
                logger.warn("[remote-api] kugou dfid rejected: invalid format");
                return;
            }
            if (current.kugou.dfid === next) {
                return;
            }
            current.kugou.dfid = next;
            persist(current);
            logger.info(next ? "[remote-api] kugou dfid stored" : "[remote-api] kugou dfid cleared");
        },

        snapshot(): IRemoteDeviceSnapshot {
            return { ...ensure(), kugou: { ...ensure().kugou } };
        },
    };
}

/**
 * 拼默认落盘路径。
 *
 * @param userDataDir `app.getPath("userData")`
 * @returns `.../remote-api/device.json`
 */
export function resolveDefaultDeviceFile(userDataDir: string): string {
    return join(userDataDir, REMOTE_DEVICE_DIR_NAME, REMOTE_DEVICE_FILE_NAME);
}
