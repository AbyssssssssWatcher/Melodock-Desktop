/**
 * @file renderer/core/media-source/failure-core.ts
 * @description
 * `playFailures` 的**纯逻辑层**（ARCHITECTURE §3.15 / §6.7 + T08 Block A）。
 *
 * ## 为什么拆成两层
 * 项目**不能新增依赖**（`fake-indexeddb` 未获批），所以纯逻辑与 Dexie 必须分开：
 * - `failure-core.ts`（本文件）：纯函数 + 端口 `IFailurePort`，**不 import Dexie** → 100% 可测
 * - `failure-store.ts`：Dexie 薄壳（约 20 行），只实现端口
 *
 * 单测传 `MemoryFailureDb` + 固定时钟 `now`，完全不碰 IndexedDB，也不需要 fake timers。
 *
 * ## 为什么 `record()` 不能直接 `put`
 * 同 id 二次写入时，Dexie 的 `put` 是**整行覆盖** —— `retryCount` 会被冲回 0、
 * `attempts` 直接替换。表面能跑，数据是错的（这也是 A2 用例存在的理由）。
 * 正确做法：`get` → merge → `put`（事务内），`retryCount` **沿用旧值**。
 */
import { PLAY_FAILURE_LIMIT } from "@/common/constant";

/** `record()` 的入参 */
export interface IRecordInput {
    /** 歌曲自身平台 */
    platform: string;
    /** 歌曲 id */
    musicId: string;
    /** 歌名 */
    title: string;
    /** 歌手 */
    artist: string;
    /** 封面 */
    cover?: string;
    /** 全部尝试（**全量存，不裁剪** —— 诊断价值就在这里） */
    attempts: IPlayFailure.IResolveAttempt[];
}

/**
 * 失败记录的持久化端口。
 *
 * Dexie 实现与内存替身都实现它，`failure-core` 只依赖这个接口。
 */
export interface IFailurePort {
    get(id: string): Promise<IPlayFailure.IPlayFailure | undefined>;
    put(row: IPlayFailure.IPlayFailure): Promise<void>;
    all(): Promise<IPlayFailure.IPlayFailure[]>;
    deleteMany(ids: string[]): Promise<void>;
}

/**
 * 构造记录主键。
 *
 * @param platform 平台
 * @param musicId 歌曲 id
 * @returns `${platform}:${musicId}`
 */
export function makeFailureId(platform: string, musicId: string): string {
    return `${platform}:${musicId}`;
}

/**
 * 幂等 upsert 的核心：合并旧行与新输入。
 *
 * 三条语义：
 * 1. `retryCount` **沿用旧值**（自动失败不自增，只有用户手动重试才 +1）；
 * 2. `resolvedAt` **复位为 undefined**（恢复后又失败 → 必须取消"已恢复"标记，
 *    否则行永远是灰色"已恢复"，用户以为已经好了）；
 * 3. `attempts` 覆盖为**最近一次**的（保留全量，不做合并去重）。
 *
 * @param prev 旧行（不存在则 undefined）
 * @param input 新输入
 * @param now 当前时间戳
 * @returns 待写入的行
 */
export function mergeFailureRow(
    prev: IPlayFailure.IPlayFailure | undefined,
    input: IRecordInput,
    now: number,
): IPlayFailure.IPlayFailure {
    return {
        id: makeFailureId(input.platform, input.musicId),
        platform: input.platform,
        musicId: input.musicId,
        title: input.title,
        artist: input.artist,
        cover: input.cover,
        attempts: input.attempts,
        failedAt: now,
        /** 自动播放失败不自增，仅在用户点击重试时 +1 */
        retryCount: prev?.retryCount ?? 0,
        resolvedAt: undefined,
    };
}

/**
 * 选出超上限要删的 id（按 `failedAt` 升序，即最旧的先删）。
 *
 * @param rows 全部行
 * @param limit 上限，默认 `PLAY_FAILURE_LIMIT`（200）
 * @returns 待删除的 id 列表；未超限返回空数组
 */
export function pickTrimIds(
    rows: IPlayFailure.IPlayFailure[],
    limit: number = PLAY_FAILURE_LIMIT,
): string[] {
    if (rows.length <= limit) {
        return [];
    }
    const sorted = [...rows].sort((left, right) => left.failedAt - right.failedAt);
    return sorted.slice(0, rows.length - limit).map((row) => row.id);
}

/**
 * 统计**未恢复**的记录数（角标用）。
 *
 * 已恢复（`resolvedAt` 有值）的置灰行不计入角标，但保留在列表里（诊断价值）。
 *
 * @param rows 全部行
 * @returns 未恢复条数
 */
export function countUnresolved(rows: IPlayFailure.IPlayFailure[]): number {
    return rows.filter((row) => row.resolvedAt === undefined || row.resolvedAt === null).length;
}

/**
 * 把 attempts 压成一句摘要（T10 列表行的「摘要」列用）。
 *
 * 六级优先级，**首个命中即返回，不拼接多原因**（§3.15.4）：
 * `blockedExt` > `probeFailed` / `probeTimeout` > `noUrl` > `error` / `timeout` >
 * `noCrossMatch` > `breakerOpen` / `noSource`
 *
 * @param attempts 尝试列表
 * @returns 摘要文案
 */
export function summarizeAttempts(attempts: IPlayFailure.IResolveAttempt[]): string {
    if (!attempts || attempts.length === 0) {
        return "无尝试记录";
    }
    const has = (verdict: IPlayFailure.ResolveVerdict): boolean =>
        attempts.some((attempt) => attempt.verdict === verdict);

    if (has("blockedExt")) {
        return "音源只提供加密格式，本产品不做解密";
    }
    if (has("probeFailed") || has("probeTimeout")) {
        return "取到了地址但打不开（链接失效或内容为空）";
    }
    if (has("noUrl")) {
        return "音源没有返回播放地址";
    }
    if (has("error") || has("timeout")) {
        return "音源执行失败";
    }
    if (has("noCrossMatch")) {
        return "其他平台没有这首歌";
    }
    if (has("breakerOpen") || has("noSource")) {
        return "没有可用音源";
    }
    return `${attempts.length} 次尝试均失败`;
}

/**
 * 按 `failedAt` 倒序取最近 N 条。
 *
 * @param rows 全部行
 * @param limit 条数，默认 50
 * @returns 倒序切片
 */
export function sortRecent(
    rows: IPlayFailure.IPlayFailure[],
    limit = 50,
): IPlayFailure.IPlayFailure[] {
    return [...rows]
        .filter((row) => Number(row.failedAt) > 0)
        .sort((left, right) => right.failedAt - left.failedAt)
        .slice(0, limit);
}
