/**
 * @file renderer/core/folia/play-queue.ts
 * @description
 * 把 Folia 资料库回传的**播放 id** 还原成 MeloDock 的播放队列。
 *
 * ## 两种 id（资料库改成在线 provider 之后）
 *
 * | 形态 | 来源 | 谁持有完整条目 |
 * | --- | --- | --- |
 * | `tx::<songmid>` | QQ provider（歌单 / 日推 / 榜单 / FM） | **主进程**的 QQ 歌曲池 |
 * | `sheet:<sheetId>/song/<platform>::<id>` | 渲染层回落分支（本地歌单 / 日推） | **渲染层**的 provider 池 |
 * | `local::<MD5>` | 本地曲库（`provider-local`） | **渲染层**的 `localMusicListStore`（自带 url） |
 *
 * 所以解析必须两边都问：先问渲染层（本地条目带着 `$` / `qualities` 等音源脚本要用的
 * 字段，不能丢），问不到再按 raw id 找主进程补元数据。
 *
 * ## 为什么不允许「半截条目」
 *
 * 曾经为了「先播起来」构造过 `{ platform, id, title: "" }`：落雪脚本读到 `song.$`
 * 是 undefined，直接崩成 `Cannot read properties of undefined (reading 'code')`，
 * 表面现象是「点了歌、MD 没反应、日志一堆音源错误」。所以这里宁可不播（返回 null +
 * 一条日志），也不构造残缺条目。
 *
 * ## 依赖为什么是动态 import
 *
 * `library-snapshot.ts` 静态 import 本模块（它要调 {@link resolveFoliaPlayQueue}），
 * 反向再静态 import 就成环；而且 `provider-source.ts` 会拉 IndexedDB / 推荐引擎，
 * 单测进程里不该被带进来。默认实现用 `import()` 惰性拿，单测注入假实现即可。
 */

import logger from "@shared/logger/renderer";

/**
 * Folia provider 的歌曲 raw（与主进程 `provider-qq.ts` 的 `toSongRaw` 同构）。
 *
 * 本地声明而不从 `@main/...` 导入：渲染进程不该引用主进程模块（打包边界 + 单测都更干净）。
 */
export interface IFoliaSongRaw {
    /** 歌曲在宿主侧的 id（`tx::<songmid>`） */
    id: string;
    name?: string;
    artists?: string[];
    album?: string;
    albumId?: string;
    coverUrl?: string;
    durationMs?: number;
}

/**
 * 可注入的解析依赖（生产用默认实现，单测注入假实现）。
 */
export interface IFoliaPlayQueueDeps {
    /** 旧版 Subsonic 快照池（`s<n>`） */
    getLegacySong?: (id: string) => IMusic.IMusicItem | undefined | Promise<IMusic.IMusicItem | undefined>;
    /** 渲染层 provider 池（`sheet:<sheet>/song/<platform>::<id>`，含回源重建） */
    findLocalSong?: (id: string) => Promise<IMusic.IMusicItem | null>;
    /** 按 raw id 向主进程补详情 */
    resolveSongs?: (ids: string[]) => Promise<unknown[]>;
}

/** raw id 分隔符：`<platform>::<id>` */
const RAW_ID_SEPARATOR = "::";

/** 平台令牌：只允许 `tx` / `wy` / `kw` 这种短标识 */
const RAW_PLATFORM_PATTERN = /^[a-z][a-z0-9_]*$/;

/**
 * 拆 raw id。
 *
 * 平台段必须是一个**短令牌**：这样 `sheet:1/song/tx::abc` 这种带外壳的 id 不会被误判成
 * 「平台 = sheet:1/song/tx」（那会让整队列跑去问主进程一个不存在的平台）。
 *
 * `local::<MD5>`（渲染层本地曲库）也**不算** raw id：它长得像 `<platform>::<id>`，
 * 但平台侧什么都没有。放它过去会让 `toPlayItem` 造出没有 `url` 的半截条目（本地插件
 * 取址只读 `musicItem.url`），表现为「点了本地歌没声音」。本地歌的解析入口是
 * `findLocalPlayItem`（`provider-local.ts`）。
 *
 * @param id Folia 侧的 raw id
 * @returns 平台与平台侧 id；不是 raw 形态（`sheet:` / `s<n>` / `local::`）时为 null
 */
export function splitRawId(id: string): { platform: string; mediaId: string } | null {
    // `local::<MD5>` 是渲染层本地曲库（约定源 provider-local 的 LOCAL_SONG_ID_PREFIX），
    // 不是平台 raw id：拆开会被当成「平台 = local」，并造出没有 url 的半截条目。
    if (id.startsWith("local::")) {
        return null;
    }
    const index = id.indexOf(RAW_ID_SEPARATOR);
    if (index <= 0) {
        return null;
    }
    const platform = id.slice(0, index);
    const mediaId = id.slice(index + RAW_ID_SEPARATOR.length);
    if (!RAW_PLATFORM_PATTERN.test(platform) || !mediaId) {
        return null;
    }
    return { platform, mediaId };
}

/**
 * raw 歌曲 → 播放条目。
 *
 * @param raw 主进程补回来的详情
 * @returns `IMusic.IMusicItem`；id 形态不对时为 null
 */
export function toPlayItem(raw: IFoliaSongRaw): IMusic.IMusicItem | null {
    const parsed = splitRawId(String(raw?.id ?? ""));
    if (!parsed) {
        return null;
    }
    const artists = Array.isArray(raw.artists) ? raw.artists.filter((name) => Boolean(name)) : [];
    const seconds = Math.round(Number(raw.durationMs ?? 0) / 1000);
    const item: IMusic.IMusicItem = {
        platform: parsed.platform,
        id: parsed.mediaId,
        title: raw.name || "未知歌曲",
        artist: artists.join(" / ") || "未知歌手",
    };
    if (raw.album) {
        item.album = raw.album;
    }
    if (raw.coverUrl) {
        item.artwork = raw.coverUrl;
    }
    if (Number.isFinite(seconds) && seconds > 0) {
        item.duration = seconds;
    }
    return item;
}

/** 默认依赖：渲染层池 + 主进程补详情（全部惰性加载，单测注入时不会触发） */
function defaultDeps(): Required<IFoliaPlayQueueDeps> {
    return {
        getLegacySong: async (id) => {
            const snapshot = await import("./library-snapshot");
            return snapshot.getSnapshotSong(id);
        },
        findLocalSong: async (id) => {
            const source = await import("./provider-source");
            return source.findSongForStream(id);
        },
        resolveSongs: async (ids) => {
            const bridge = window["@main/folia"];
            return bridge?.resolveSongs ? bridge.resolveSongs(ids) : [];
        },
    };
}

/**
 * 把 Folia 的播放 id 列表还原成播放队列。
 *
 * **返回值与入参等长**：解析失败的槽位是 `null`。这样 `index` 还能按原样对齐，
 * 不会出现「点了第 3 首、播了第 2 首」。
 *
 * @param ids Folia 回传的歌曲 id 列表
 * @param overrides 解析依赖覆盖（不传则用真实实现）
 * @returns 等长的条目数组（解析不到为 null）
 */
export async function resolveFoliaPlayQueue(
    ids: readonly string[],
    overrides: IFoliaPlayQueueDeps = {},
): Promise<Array<IMusic.IMusicItem | null>> {
    const deps = { ...defaultDeps(), ...overrides };
    const resolved: Array<IMusic.IMusicItem | null> = new Array(ids.length).fill(null);
    /** 需要问主进程的槽位：raw id → 槽位下标（同一首歌可能在队列里出现多次） */
    const pending = new Map<string, number[]>();

    for (let index = 0; index < ids.length; index += 1) {
        const id = String(ids[index] ?? "");
        if (!id) {
            continue;
        }

        // 1. 旧版 Subsonic 快照 id（`s<n>`）：只在跨版本队列里出现
        const legacy = await deps.getLegacySong(id);
        if (legacy) {
            resolved[index] = legacy;
            continue;
        }

        // 2. 渲染层 provider 池（`sheet:<sheet>/song/<platform>::<id>`，含回源重建）
        const local = await deps.findLocalSong(id);
        if (local) {
            resolved[index] = local;
            continue;
        }

        // 3. provider 的 raw id（`tx::<songmid>` 等）：元数据在主进程
        if (splitRawId(id)) {
            const slots = pending.get(id);
            if (slots) {
                slots.push(index);
            } else {
                pending.set(id, [index]);
            }
        }
    }

    if (pending.size) {
        let answers: unknown[] = [];
        try {
            answers = await deps.resolveSongs([...pending.keys()]);
        } catch (error) {
            logger.logError("[folia] 补歌曲详情失败", error as Error);
        }
        const byId = new Map<string, IFoliaSongRaw>();
        for (const answer of answers) {
            const raw = answer as IFoliaSongRaw;
            if (raw && typeof raw.id === "string") {
                byId.set(raw.id, raw);
            }
        }
        for (const [id, slots] of pending) {
            const raw = byId.get(id);
            const item = raw ? toPlayItem(raw) : null;
            for (const slot of slots) {
                resolved[slot] = item;
            }
        }
    }

    const missingIds = ids.filter((id, index) => !resolved[index] && id);
    if (missingIds.length) {
        // 只报条数 + 样例，避免把整队列打进日志
        logger.logInfo(`[folia] 队列里有 ${missingIds.length} 首没解析出来，跳过`, {
            sample: missingIds.slice(0, 3),
        });
    }
    return resolved;
}