/**
 * @file lx-runtime/main/music-info.ts
 * @description
 * `IMusic.IMusicItem` → 落雪脚本 `musicInfo` 的**字段超集**映射（T01 实测结论）。
 *
 * ## 为什么必须喂超集（这条踩过）
 * lx 官方对 wy 源约定的字段是 `musicId`，但实测脚本（星海 v2.3.11）读的是：
 * ```js
 * const id = musicInfo.hash ?? musicInfo.songmid ?? musicInfo.id;   // 没有 musicId
 * ```
 * 只给 `{ musicId }` → 直接抛 `缺少 songId`，且**报错不指向缺失字段**，极难排查。
 * 不同作者的脚本读的字段集各不相同（kg 还额外读 `_types[quality].hash` / `albumId` / `mainHash`），
 * 所以策略是：**能给的都给，宁可多给**。
 *
 * ## 两条硬约束（team-lead 定为 code review 检查项）
 * 1. **输出必须冻结**（`Object.freeze`）。脚本内部用 `hash ?? songmid ?? id` 做 Map 键
 *    （星海第 244/256/284 行），如果同一首歌的 `musicInfo` 在 `musicUrl` / `lyric` / `pic`
 *    三次调用之间字段不一致，**缓存键就变了 → 歌词封面静默返回 null**，
 *    表现是「有播放地址但没歌词」，日志里什么都看不出来。
 * 2. **想要改字段，必须重新走一遍本模块**（拿到新对象），不允许就地改。
 *
 * ## 关于 `hash`
 * `hash` 只在 **kg 源**有语义（脚本 `_types[quality].hash`）。实测：
 * - tx 只给 `{ hash }` → `QQ 缺少 songId/songmid`（脚本拼 `songmid || id`，不看 hash）
 * - tx `file.media_mid` 常常**就等于** `songmid`，填它收益为 0
 *
 * 所以本模块**只在该平台真的有 hash 语义时才输出 `hash`**（kg），
 * 其它平台不输出该键 —— 避免把一个"假 hash"变成脚本的缓存键。
 */

import type { IPlatformSongPayload } from "./script-types";

/** 音源字段映射表：platform → 该平台**主 id 字段名** */
export const PLATFORM_ID_FIELD: Record<string, string> = {
    wy: "musicId",
    tx: "songmid",
    kg: "hash",
    kw: "musicId",
    mg: "copyrightId",
};

/** 平台额外的固定字段 */
const PLATFORM_EXTRA_FIELDS: Record<string, readonly string[]> = {
    kg: ["albumId", "mainHash", "hash"],
    mg: ["copyrightId", "songId"],
};

/**
 * 秒数 → `mm:ss`。
 *
 * 落雪后端接口把 `interval` 原样回传，实测 `mm:ss` 形态可用（T01 的 wy/tx 取址均在带 interval 时成功）。
 *
 * @param durationSeconds 时长（秒）
 * @returns `mm:ss`；无效返回 ""
 */
export function formatInterval(durationSeconds: unknown): string {
    const total = Number(durationSeconds);
    if (!Number.isFinite(total) || total <= 0) {
        return "";
    }
    const seconds = Math.round(total);
    const minutes = Math.floor(seconds / 60);
    const rest = seconds % 60;
    return `${String(minutes).padStart(2, "0")}:${String(rest).padStart(2, "0")}`;
}

/** 映射选项 */
export interface IMusicInfoOptions {
    /**
     * 该条目在平台侧的额外数据（如 kg 的 `_types` / `file.hash` / `albumId`）。
     * 由调用方从 `IMusicItem` 的内部数据或平台适配器结果里取，本模块不猜。
     */
    platformPayload?: IPlatformSongPayload;
}

/**
 * 把音乐条目映射成落雪脚本能吃、且**读不坏**的 `musicInfo`。
 *
 * 输出字段（超集）：
 * `musicId / songmid / id / name / singer / albumName / interval`
 * + 平台相关：kg 额外 `hash / albumId / mainHash / _types`；mg 额外 `copyrightId / songId`。
 *
 * @param item 音乐条目（只读 `id/title/artist/album/duration/platform`）
 * @param options 选项
 * @returns **已冻结**的 musicInfo 对象
 *
 * @example
 * toMusicInfo({ platform: "wy", id: "2615049429", title: "x", artist: "y", duration: 211 })
 * // { musicId:"2615049429", songmid:"2615049429", id:"2615049429",
 * //   name:"x", singer:"y", albumName:"", interval:"03:31" }
 */
export function toMusicInfo(
    item: {
        platform?: string;
        id?: string;
        title?: string;
        artist?: string;
        album?: string;
        duration?: number;
    },
    options: IMusicInfoOptions = {},
): Readonly<Record<string, unknown>> {
    const platform = String(item?.platform ?? "").trim();
    const id = String(item?.id ?? "").trim();
    const payload = options.platformPayload ?? {};

    const musicInfo: Record<string, unknown> = {
        // ---- 主 id 三胞胎：哪个脚本读哪个都能命中 ----
        musicId: id,
        songmid: id,
        id,
        // ---- 展示类：后端接口会用到（tx 的 name/singer/interval 参与查询） ----
        name: String(item?.title ?? ""),
        singer: String(item?.artist ?? ""),
        albumName: String(item?.album ?? ""),
        interval: formatInterval(item?.duration),
        // ---- 专辑 ----
        albumId: String(payload.albumId ?? ""),
    };

    // kg：hash 有真实语义，且脚本会读 `_types[quality].hash`
    if (platform === "kg") {
        const kgHash = String(payload.hash ?? payload.mediaMid ?? id);
        musicInfo.hash = kgHash;
        musicInfo.mainHash = String(payload.mainHash ?? kgHash);
        if (payload.types && typeof payload.types === "object") {
            musicInfo._types = payload.types;
        }
    }

    // mg：版权 id + 数字 songId
    if (platform === "mg") {
        musicInfo.copyrightId = String(payload.copyrightId ?? id);
        musicInfo.songId = String(payload.songId ?? "");
    }

    return Object.freeze(musicInfo);
}

/**
 * 取该平台的主 id 字段名（供日志与断言使用）。
 *
 * @param platform 平台 key
 * @returns 字段名；未知平台返回 "id"
 */
export function getIdFieldOf(platform: string): string {
    return PLATFORM_ID_FIELD[platform] ?? "id";
}

/**
 * 取该平台会输出的字段集合（供单测断言「超集」是否齐全）。
 *
 * @param platform 平台 key
 * @returns 字段名数组
 */
export function getFieldNamesOf(platform: string): string[] {
    const base = ["musicId", "songmid", "id", "name", "singer", "albumName", "interval", "albumId"];
    const extra = PLATFORM_EXTRA_FIELDS[platform] ?? [];
    return [...new Set([...base, ...extra])];
}

/**
 * 校验一个 musicInfo 是否满足"超集"要求（T07 code review 用）。
 *
 * @param musicInfo 待校验对象
 * @param platform 平台 key
 * @returns 缺失的字段名数组（空数组 = 通过）
 */
export function findMissingFields(musicInfo: Record<string, unknown>, platform: string): string[] {
    return getFieldNamesOf(platform).filter((field) => !(field in musicInfo));
}
