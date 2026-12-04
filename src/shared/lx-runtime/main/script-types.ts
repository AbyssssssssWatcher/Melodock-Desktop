/**
 * @file lx-runtime/main/script-types.ts
 * @description
 * 落雪运行时的**内部结构类型**（不进 `src/types/`，因为它们含不可序列化的实现细节；
 * 要过 IPC 的形态已显式标注）。
 *
 * 与相邻类型的分工：
 * - `src/types/lx.d.ts`：脚本作者能看到的 lx API 契约
 * - `src/types/source.d.ts`：要落盘/要过 IPC 的源与脚本元数据（T04）
 * - 本文件：运行时内存形态 + **取址编排的对外契约**（T08/T10 直接依赖这里）
 */

import type { IAudioFormat } from "../../media-probe/main/audio-format";

/** 平台在脚本侧需要的额外 id 数据（kg 的 hash / mg 的版权 id 等） */export interface IPlatformSongPayload {
    /** kg 的 hash（等价于 media_media） */
    hash?: string;
    /** kg 的 media_mid */
    mediaMid?: string;
    /** kg 的 mainHash */
    mainHash?: string;
    /** kg 的 `_types[quality].hash` 表 */
    types?: Record<string, { hash?: string }>;
    /** 专辑 id（wy 数字 / tx albummid） */
    albumId?: string;
    /** mg 版权 id */
    copyrightId?: string;
    /** mg 数字 song id */
    songId?: string;
}

/** 脚本初始化状态 */
export type LxScriptState = "ok" | "error" | "disabled";

/** 脚本里声明的一个源（运行时形态，含不可序列化以外的一切） */
export interface ILxRuntimeSource {
    /** 源的稳定唯一 id：`${scriptId}::${sourceKey}`（跨脚本同名源不会混） */
    sourceId: string;
    /** 所属脚本 id */
    scriptId: string;
    /**
     * 脚本声明的源 key（**原样**，如 `qs` / `wy`）。
     *
     * 它是脚本内部路由的依据（`callMusicUrl(sourceKey, …)`），**绝不能归一化**；
     * 与歌曲 `platform` 的匹配请用下面的 {@link platform}。
     */
    sourceKey: string;
    /**
     * 归一后的平台 key（= `canonicalPlatformKey(sourceKey)`，如 `qs → qishui`）。
     *
     * 用于「按平台取源」（`resolveByPlatform`）、探测候选与编排层平台归属。
     * `sourceId` 仍由**原始** `sourceKey` 组成，历史 `manualOrder` / 统计 key 不迁移。
     */
    platform: string;
    /** 展示名 */
    displayName: string;
    /** 类型，通常 "music" */
    type: string;
    /** 支持的 action；缺 musicUrl 的源不能用于取址 */
    actions: string[];
    /** 声明的原生档位 */
    qualities: string[];
    /** 用户是否启用 */
    enabled: boolean;
    /** 排序（决定同平台内换源顺序） */
    order: number;
}

/** 脚本运行时信息（可序列化，供 IPC） */
export interface ILxRuntimeScriptInfo {
    scriptId: string;
    name: string;
    author?: string;
    version?: string;
    state: LxScriptState;
    errorMessage?: string;
    sources: ILxRuntimeSource[];
    initElapsedMs?: number;
    updateAlert?: { log: string; updateUrl?: string };
    /**
     * 脚本访问过但**我们没实现**的 `lx.utils.*` 属性（如 `utils.crypto2`）。
     *
     * 兜底返回 `undefined` 能提高兼容性，但会把"漏实现某个 API"掩盖成
     * "拿到 undefined 然后静默出错"。所以带记录，在 `retryScript()` 的诊断里汇总。
     */
    unknownApiAccess?: string[];
}

/**
 * 一次取址尝试的失败归因（**九态，key 一字不许改**）。
 *
 * T10 的文案表用 `satisfies Record<ResolveVerdict, IVerdictCopy>` 做穷尽性检查，
 * 改名会在 T10 侧编译失败。语义与 ARCHITECTURE §3.15.4 逐条对应：
 *
 * | verdict | 含义 | 计熔断 |
 * | --- | --- | --- |
 * | `noUrl` | 音源调用成功但没给地址 | ✅ |
 * | `blockedExt` | 只给加密容器（.mgg/.mflac/.qmc*） | ✅ |
 * | `probeFailed` | 地址探测失败（失效 / 空 body / 非 audio） | ✅ |
 * | `probeTimeout` | 地址 3s 无响应 | ✅ |
 * | `timeout` | 音源 15s 没返回 | ✅ |
 * | `error` | 音源报错（含 init 失败、WJ-1001/1003，统一归这一档） | ✅ |
 * | `noCrossMatch` | 其他平台搜不到同一首（**不是源坏了**） | ❌ |
 * | `breakerOpen` | 该源熔断中（本次根本没请求） | ❌ |
 * | `noSource` | 该平台没有启用中的源（没有源可坏） | ❌ |
 */
export type ResolveVerdict =
    | "noUrl"
    | "blockedExt"
    | "probeFailed"
    | "probeTimeout"
    | "timeout"
    | "error"
    | "noCrossMatch"
    | "breakerOpen"
    | "noSource";

/**
 * 计熔断的 verdict 白名单（**唯一真源**）。
 *
 * `noCrossMatch` / `breakerOpen` / `noSource` 一律不计：
 * - 前者是"没这首歌"，后者是"没请求" / "没源"，都不是"源坏了"。
 */
export const COUNTED_VERDICTS: readonly ResolveVerdict[] = [
    "noUrl",
    "blockedExt",
    "probeFailed",
    "probeTimeout",
    "timeout",
    "error",
];

/**
 * 该 verdict 是否计入熔断。
 *
 * @param verdict 归因
 * @returns 是否计数
 */
export function isCountedVerdict(verdict: ResolveVerdict): boolean {
    return COUNTED_VERDICTS.includes(verdict);
}

/** 一次失败尝试的记录（写进 `playFailures.attempts`，T10 明细表逐行展示） */
export interface IResolveAttempt {
    /** 脚本展示名 */
    scriptName: string;
    /** 源唯一 id（熔断 key） */
    sourceId: string;
    /** 源 key（= 平台 key） */
    sourceKey: string;
    /**
     * **本次尝试的平台**。
     *
     * 跨平台兜底时会 ≠ 歌曲自身 `platform` —— 这是"这首歌其实是从别的平台播的"
     * 的唯一证据，T10 的明细表要单列这一列。**不要**写成歌曲自身平台。
     */
    platform: string;
    /** 试的原生档位 */
    quality: string;
    /** 归因（九态之一） */
    verdict: ResolveVerdict;
    /** 错误码（WJ-xxxx 或平台业务码；`error` 类的细分放这里，不新增 verdict） */
    code?: string;
    /** 人类可读摘要 */
    message?: string;
    /** 耗时 */
    elapsedMs?: number;
}

/** 取址成功的结果 */
export interface IResolveSuccess {
    /** 判别字段（**必须存在**，禁止用 `url` 是否为空判断成功） */
    ok: true;
    /** 播放地址（已过后缀拦截 + 流探测） */
    url: string;
    /** **实测**的原生档位（由容器头反推；推不出时缺省，**不回落请求档位**） */
    nativeQuality?: string;
    /** 命中的源 id（`${scriptId}::${sourceKey}`） */
    sourceId: string;
    /** 源 key */
    sourceKey: string;
    /** 脚本 id */
    scriptId: string;
    /** 脚本展示名 */
    scriptName: string;
    /**
     * **实际出地址的平台**（`PlatformKey`）。
     *
     * 跨平台兜底时 ≠ `item.platform`；用户要能看出"这首歌其实是从哪个平台播的"。
     * 渲染侧推不出来：`sourceId` 里的 scriptId 是随机串，且跨平台源常走中转代理
     * （念心源走 `mcp.nianxinxz.com`），域名与平台无关。
     */
    actualPlatform: string;
    /**
     * **实际出地址的那首曲子在目标平台上的 id**。
     *
     * 同平台取址时等于 `item.id`；跨平台兜底时是匹配到的目标 id（`workingId`）。
     *
     * 为什么要单独给：评论 / 收藏数这类**平台侧数据**必须用「正在播放的那首」的 id 去查。
     * 跨平台时手头只有原歌单平台的 id（比如汽水的 track_id），拿它去问网易云就是错的。
     * 渲染侧推不出来（匹配发生在主进程），只能由这里回传。
     */
    actualId?: string;
    /** 探测通过时间（UI 可显示"已验证"） */
    verifiedAt?: number;
    /**
     * 从容器头实测出的编码参数。
     *
     * 这是「音质标签」唯一的**原始依据**：`nativeQuality` 也是由它（+ `measuredBytes`）
     * 反推出来的档位 key；两者读不出来时都为 undefined（UI 显示「未知」，不猜）。
     */
    measured?: IAudioFormat;
    /** 文件总字节数（实测；用于粗筛「这是不是真无损」） */
    measuredBytes?: number;
    /** 是否来自解析缓存 */
    fromCache: boolean;
}

/** 取址失败的结果 */
export interface IResolveFailure {
    /** 判别字段 */
    ok: false;
    /**
     * 全部失败尝试（**必非空**）。
     *
     * 空数组视为 bug：连一次尝试都没有，说明调用参数就错了，
     * 那种情况有独立错误码（`WJ-1014`），不该走这个分支。
     */
    attempts: IResolveAttempt[];
    /** 顶层错误码 */
    code: string;
    /** 人类可读摘要 */
    message: string;
}

/** 取址结果（判别联合） */
export type LxResolveResult = IResolveSuccess | IResolveFailure;

/**
 * 判断取址是否成功。
 *
 * @param result 取址结果
 * @returns 是否成功（**只看 `ok`**，不看 `url` 是否为空）
 */
export function isResolveSuccess(result: LxResolveResult): result is IResolveSuccess {
    return Boolean(result && result.ok === true);
}
