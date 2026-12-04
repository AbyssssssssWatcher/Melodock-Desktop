/**
 * @file renderer/core/media-source/song-social.ts
 * @description
 * 一首歌的「跨平台互动数据」：收藏数 + 评论数。
 *
 * ## 为什么必须跨平台
 *
 * 两家平台的接口各缺一半能力（实测 2026-11）：
 * - **收藏数只有 QQ 音乐有**（`music.musicasset.SongFavRead/GetSongFansNumberById`
 *   返回 `m_show: "5700w+"`）；网易云 / 酷我的网页端根本没有这个数字；
 * - **评论数三家都有**，但 `getSongStats` 只有 tx 实现 —— 所以不能靠它拿评论数。
 *
 * 于是「一首歌到底能显示什么」取决于它从哪个平台播出来：从网易云播就只有评论数，
 * 从 QQ 播就只有收藏数。用户看到的就是「每首歌只能显示其一」。
 *
 * 这个模块的做法：**先把歌跨平台找一遍**。
 * - 源平台是 tx → 收藏数直接查 tx；
 * - 源平台不是 tx → 去 tx 搜同一首歌，拿到 tx 的 id 再查收藏数；
 * - 评论数 → 源平台能查就查（省一次搜索），否则依次去 wy / tx / kw 找。
 *
 * ## 匹配判据（与取址链路的跨平台兜底保持一致）
 *
 * 1. 歌名**归一化后全等**（去括号内容、去空白标点、小写）；
 * 2. 至少一位歌手相等（`/`、`、`、`&` 等分隔后逐个比）；
 * 3. 时长差 **≤ 15s**（任一方缺时长时跳过这条）。
 *
 * 三条里「歌名」是硬条件；2 / 3 都**无法比较**时（双方都没歌手、也都没时长）
 * 直接放弃匹配 —— 只靠歌名会在「晴天」这种歌上匹配到别人的现场版。
 *
 * ## 缓存纪律
 *
 * - 10 分钟 TTL：收藏数 / 评论数都是变化很慢的大数字，切歌来回不该重复请求；
 * - 并发去重：播放条和播放页同一帧要同一首歌的数据时只发一次；
 * - **失败不缓存**：`failed` 的结果（网络抖动 / 接口异常码 / 搜索抛错）不落盘，
 *   下次挂载会重试 —— 否则一次抖动会让这首歌 10 分钟内都缺一块数字。
 *
 * 失败时**已拿到的另一半仍然返回**（比如评论数拿到了、收藏数请求失败），
 * 只是这一份不写缓存：宁可多问一次，也不要让用户看着「收藏数时有时无」。
 *
 * ## 为什么依赖全是注入的
 *
 * 这个文件要能被 `node:test` 直接跑（假搜索 / 假接口，不打真实网络）。
 * 真实实现（`PlatformAdapter`）在 `useSongSocial.ts` 里组装 —— 那边会 import
 * `@shared/platform-adapter/renderer`，依赖 `window`，不能进单测。
 */
import type {
    IRemoteCommentPage,
    IRemoteSong,
    IRemoteSongStats,
    SheetPlatform,
} from "@shared/platform-adapter/main/types";

/** 默认缓存有效期：10 分钟 */
export const SONG_SOCIAL_TTL_MS = 10 * 60 * 1000;

/** 时长容差（秒）：跨平台同一首歌的时长常差 1~5s（前奏 / 试听裁剪） */
export const MATCH_DURATION_TOLERANCE_SEC = 15;

/**
 * 有评论能力的平台（按优先级排列）。
 *
 * `wy` 在最前：它的评论总数最完整（`total` 是真实值，`tx` 的热评池只有几千条）。
 * `kg` / `qishui` 不在列表里 —— 它们没有可用的评论接口。
 */
const COMMENT_PLATFORMS: readonly SheetPlatform[] = ["wy", "tx", "kw"];

/** 收藏数只有 QQ 音乐有 */
const FAVORITE_PLATFORM: SheetPlatform = "tx";

/**
 * 合法的平台 key。
 *
 * ⚠️ 刻意**不**复用 `renderer/core/artist` 的 `toSheetPlatform`：那个模块顶层
 * import 了 `PlatformAdapter`（依赖 `window`），会让本文件没法在单测里跑。
 */
const SHEET_PLATFORMS: readonly SheetPlatform[] = ["wy", "tx", "kg", "kw", "qishui"];

/** 歌曲社交数据（只含能展示的字段，`undefined` = 没有 / 这次没拿到） */
export interface ISongSocial {
    /** 收藏数展示文案（只有 QQ 音乐给，如 `"5700w+"`） */
    favoriteText?: string;
    /** 评论总数 */
    commentCount?: number;
}

/**
 * 解析输入。
 *
 * `platform` / `id` 是**实际播放来源**（`useActualSongSource` 的返回值），
 * 不是歌单来源平台 —— 一首网易云的歌可能是从 QQ 音乐播出来的。
 */
export interface ISongSocialInput {
    platform?: string | null;
    id?: string | null;
    /** 歌名（跨平台搜索用） */
    title?: string | null;
    /** 歌手串（`/` 分隔，跨平台匹配用） */
    artist?: string | null;
    /** 时长（秒，跨平台匹配用） */
    duration?: number | null;
}

/** 依赖（注入以便单测） */
export interface ISongSocialDeps {
    /** 在某个平台按关键词搜索，返回候选歌曲（失败时抛错） */
    search: (platform: SheetPlatform, keyword: string) => Promise<IRemoteSong[]>;
    /** 取歌曲互动数据（收藏数） */
    getSongStats: (platform: SheetPlatform, songId: string) => Promise<IRemoteSongStats>;
    /** 取评论第一页（只要 `total`） */
    getComments: (
        platform: SheetPlatform,
        songId: string,
        page: number,
        limit: number,
    ) => Promise<IRemoteCommentPage>;
}

/** 缓存依赖 */
export interface ISongSocialCacheDeps extends ISongSocialDeps {
    /** 有效期（默认 `SONG_SOCIAL_TTL_MS`） */
    ttlMs?: number;
    /** 当前时间（默认 `Date.now`，单测注入可控时钟） */
    now?: () => number;
}

/** 缓存对外接口 */
export interface ISongSocialCache {
    /** 只读缓存，不发请求（未命中返回 `null`） */
    peek(input: ISongSocialInput): ISongSocial | null;
    /** 读缓存；未命中则解析一次（同一 key 并发只发一次） */
    load(input: ISongSocialInput): Promise<ISongSocial>;
    /** 清空缓存 */
    clear(): void;
}

/** 内部结果：`failed` 只给缓存层看，不会暴露给 UI */
interface IResolvedSocial extends ISongSocial {
    /** 这次有请求失败（不写缓存，下次重试） */
    failed?: boolean;
}

/**
 * 校验平台 key。
 *
 * @param value 原始字符串
 * @returns 合法平台；非法返回 `undefined`
 */
function asSheetPlatform(value?: string | null): SheetPlatform | undefined {
    const key = typeof value === "string" ? value.trim() : "";
    return (SHEET_PLATFORMS as readonly string[]).includes(key)
        ? (key as SheetPlatform)
        : undefined;
}

/** 括号及其内容（中英文括号 / 方括号 / 书名号都算） */
const BRACKET_RE = /[（(【\[《][^）)】\]》]*[）)】\]》]/g;

/**
 * 歌名比较用的噪声字符：空白、标点、连接符。
 *
 * `"晴天 (Live)"` 与 `"晴天"` 要能归一成同一个 key；`"Hello, World!"` 与
 * `"hello world"` 也一样。
 */
const TITLE_NOISE_RE = /[\s\-_·・.,，。:：;；'"“”‘’!！?？~～&＆+/／|｜]/g;

/**
 * 归一化歌名。
 *
 * @param title 原始歌名
 * @returns 小写、去括号内容、去空白标点的字符串（可能为空）
 */
export function normalizeSongTitle(title?: string | null): string {
    return String(title ?? "")
        .replace(BRACKET_RE, "")
        .toLowerCase()
        .replace(TITLE_NOISE_RE, "");
}

/** 歌手分隔符：与列表中展示用的 `/` 口径一致，兼容各种全角写法 */
const ARTIST_SEPARATOR_RE = /\s*[/／、,，&＆;；×✕]\s*|\s+vs\.?\s+|\s+feat\.?\s+|\s+ft\.?\s+/i;

/**
 * 拆分歌手串（保留原名，只 trim + 去空）。
 *
 * @param artist 歌手串
 * @returns 歌手名数组
 */
export function splitArtistNames(artist?: string | null): string[] {
    if (!artist) {
        return [];
    }
    const names: string[] = [];
    for (const raw of String(artist).split(ARTIST_SEPARATOR_RE)) {
        const name = raw.trim();
        if (name && !names.includes(name)) {
            names.push(name);
        }
    }
    return names;
}

/**
 * 归一化歌手名（比较用）。
 *
 * @param name 歌手名
 * @returns 小写、去空白标点
 */
function normalizeArtistName(name: string): string {
    return name.toLowerCase().replace(TITLE_NOISE_RE, "");
}

/**
 * 把时长归一成正数秒。
 *
 * @param value 原始时长
 * @returns 正数；无效返回 `undefined`
 */
function toDuration(value?: number | null): number | undefined {
    const num = Number(value);
    return Number.isFinite(num) && num > 0 ? num : undefined;
}

/**
 * 在候选列表里挑出「同一首歌」。
 *
 * @param source 源歌曲（只需要 title / artist / duration）
 * @param candidates 目标平台的搜索结果
 * @returns 命中的候选；没有可靠命中时 `undefined`
 */
export function pickSongMatch(
    source: Pick<ISongSocialInput, "title" | "artist" | "duration">,
    candidates: readonly IRemoteSong[],
): IRemoteSong | undefined {
    const sourceTitle = normalizeSongTitle(source.title);
    if (!sourceTitle) {
        return undefined;
    }
    const sourceArtists = splitArtistNames(source.artist).map(normalizeArtistName).filter(Boolean);
    const sourceDuration = toDuration(source.duration);

    for (const candidate of candidates) {
        if (!candidate?.id) {
            continue;
        }
        if (normalizeSongTitle(candidate.title) !== sourceTitle) {
            continue;
        }

        const candidateArtists = splitArtistNames(candidate.artist)
            .map(normalizeArtistName)
            .filter(Boolean);
        // 双方都有歌手信息时，必须至少命中一位
        if (sourceArtists.length > 0 && candidateArtists.length > 0) {
            const artistHit = candidateArtists.some((name) => sourceArtists.includes(name));
            if (!artistHit) {
                continue;
            }
        }

        const candidateDuration = toDuration(candidate.duration);
        if (
            sourceDuration != null &&
            candidateDuration != null &&
            Math.abs(sourceDuration - candidateDuration) > MATCH_DURATION_TOLERANCE_SEC
        ) {
            continue;
        }

        // 歌名全等是硬条件；歌手 / 时长至少要有一条能作为佐证，否则太容易错配
        const hasArtistEvidence = sourceArtists.length > 0 && candidateArtists.length > 0;
        const hasDurationEvidence = sourceDuration != null && candidateDuration != null;
        if (!hasArtistEvidence && !hasDurationEvidence) {
            continue;
        }

        return candidate;
    }

    return undefined;
}

/**
 * 拼跨平台搜索关键词。
 *
 * 优先用**去掉括号后缀**的歌名（`"晴天 (Live)"` → `"晴天"`）：平台搜索对
 * 括号内容很敏感，带上反而搜不到主版本。歌手只取第一位，多歌手串会把结果
 * 收窄到零。
 *
 * @param source 源歌曲
 * @returns 关键词；拼不出来时为空串
 */
export function buildSearchKeyword(
    source: Pick<ISongSocialInput, "title" | "artist">,
): string {
    const rawTitle = String(source.title ?? "").trim();
    const title = rawTitle.replace(BRACKET_RE, "").trim() || rawTitle;
    const firstArtist = splitArtistNames(source.artist)[0] ?? "";
    return [title, firstArtist].filter(Boolean).join(" ").trim();
}

/**
 * 在目标平台里找同一首歌。
 *
 * @param input 源歌曲
 * @param platform 目标平台
 * @param deps 搜索依赖
 * @returns 命中平台的 `{ platform, id }`；搜不到返回 `undefined`
 * @throws 搜索本身失败时抛错（调用方据此标记 `failed`，不缓存）
 */
async function searchSongOnPlatform(
    input: ISongSocialInput,
    platform: SheetPlatform,
    deps: ISongSocialDeps,
): Promise<{ platform: SheetPlatform; id: string } | undefined> {
    const keyword = buildSearchKeyword(input);
    if (!keyword) {
        return undefined;
    }
    const candidates = await deps.search(platform, keyword);
    const matched = pickSongMatch(input, candidates);
    return matched ? { platform, id: String(matched.id) } : undefined;
}

/**
 * 解析一首歌的社交数据（不做缓存）。
 *
 * @param input 源歌曲（实际播放平台 + id + 元信息）
 * @param deps 依赖
 * @returns 已拿到的字段；任一路请求失败时带 `failed: true`
 */
export async function resolveSongSocial(
    input: ISongSocialInput,
    deps: ISongSocialDeps,
): Promise<IResolvedSocial> {
    const platform = asSheetPlatform(input.platform);
    const songId = typeof input.id === "string" ? input.id.trim() : "";
    // 信息不全（插件音源 / 歌曲还没取到址）→ 不发请求，当作「没有数据」
    if (!platform || !songId) {
        return {};
    }

    const result: IResolvedSocial = {};

    // ---- 评论数 ----
    // 源平台有评论能力就先直接查（省一次搜索）；失败再走跨平台匹配
    if (COMMENT_PLATFORMS.includes(platform)) {
        try {
            const page = await deps.getComments(platform, songId, 1, 1);
            if (page?.ok && typeof page.total === "number") {
                result.commentCount = page.total;
            } else {
                result.failed = true;
            }
        } catch {
            result.failed = true;
        }
    }

    if (result.commentCount == null) {
        // 源平台没有评论能力（kg / qishui）或这次没查到 → 依次去其他平台找
        for (const target of COMMENT_PLATFORMS) {
            if (target === platform) {
                continue;
            }
            try {
                const matched = await searchSongOnPlatform(input, target, deps);
                if (!matched) {
                    continue;
                }
                const page = await deps.getComments(matched.platform, matched.id, 1, 1);
                if (page?.ok && typeof page.total === "number") {
                    result.commentCount = page.total;
                    break;
                }
                result.failed = true;
            } catch {
                result.failed = true;
            }
        }
    }

    // ---- 收藏数（只有 QQ 音乐有）----
    try {
        const favoriteTarget =
            platform === FAVORITE_PLATFORM
                ? { platform: FAVORITE_PLATFORM, id: songId }
                : await searchSongOnPlatform(input, FAVORITE_PLATFORM, deps);

        if (favoriteTarget) {
            const stats = await deps.getSongStats(favoriteTarget.platform, favoriteTarget.id);
            if (stats?.failed) {
                result.failed = true;
            } else if (stats?.favoriteText) {
                result.favoriteText = stats.favoriteText;
            }
        }
    } catch {
        result.failed = true;
    }

    return result;
}

/**
 * 这个平台是否自带评论能力。
 *
 * @param platform 平台 key（任意字符串）
 * @returns 能否直接调 `getComments`
 */
export function supportsComments(platform?: string | null): boolean {
    const key = asSheetPlatform(platform);
    return key != null && COMMENT_PLATFORMS.includes(key);
}

/**
 * 解析「评论应该问哪个平台」。
 *
 * 评论面板用：源平台自带评论能力就原样返回（**零搜索**），否则按
 * `wy → tx → kw` 的顺序跨平台找同一首歌。
 *
 * 与 `resolveSongSocial` 里的评论分支保持同一套判据，保证「角标显示的数字」
 * 和「点开看到的列表」来自同一个平台。
 *
 * @param input 源歌曲
 * @param deps 依赖
 * @returns 可用的 `{ platform, id }`；找不到返回 `undefined`
 * @throws 搜索本身失败时抛错（调用方按「无法获取评论」处理）
 */
export async function resolveCommentSource(
    input: ISongSocialInput,
    deps: ISongSocialDeps,
): Promise<{ platform: SheetPlatform; id: string } | undefined> {
    const platform = asSheetPlatform(input.platform);
    const songId = typeof input.id === "string" ? input.id.trim() : "";
    if (!platform || !songId) {
        return undefined;
    }
    if (COMMENT_PLATFORMS.includes(platform)) {
        return { platform, id: songId };
    }
    for (const target of COMMENT_PLATFORMS) {
        const matched = await searchSongOnPlatform(input, target, deps);
        if (matched) {
            return matched;
        }
    }
    return undefined;
}

/**
 * 拼缓存 key。
 *
 * 只认 `platform:id`：同一首歌的元信息不会变，把歌名塞进 key 会让
 * 「标题里多了个空格」这类无关变化产生两份缓存。
 *
 * @param input 源歌曲
 * @returns 缓存 key（信息不全时为空串）
 */
export function songSocialKey(input: ISongSocialInput): string {
    const platform = asSheetPlatform(input.platform);
    const songId = typeof input.id === "string" ? input.id.trim() : "";
    return platform && songId ? `${platform}:${songId}` : "";
}

/**
 * 创建歌曲社交数据缓存。
 *
 * @param deps 依赖 + 可选的 TTL / 时钟
 * @returns 缓存实例
 */
export function createSongSocialCache(deps: ISongSocialCacheDeps): ISongSocialCache {
    const ttlMs = deps.ttlMs ?? SONG_SOCIAL_TTL_MS;
    const now = deps.now ?? (() => Date.now());

    /** 已完成的结果 */
    const entries = new Map<string, { value: ISongSocial; at: number }>();
    /** 进行中的请求（并发去重） */
    const inflight = new Map<string, Promise<ISongSocial>>();

    const peek = (input: ISongSocialInput): ISongSocial | null => {
        const key = songSocialKey(input);
        if (!key) {
            return null;
        }
        const entry = entries.get(key);
        if (!entry) {
            return null;
        }
        // 过期就当没命中（顺手删掉，避免 Map 无限长）
        if (now() - entry.at > ttlMs) {
            entries.delete(key);
            return null;
        }
        return entry.value;
    };

    const load = (input: ISongSocialInput): Promise<ISongSocial> => {
        const key = songSocialKey(input);
        if (!key) {
            return Promise.resolve({});
        }

        const cached = peek(input);
        if (cached) {
            return Promise.resolve(cached);
        }

        const running = inflight.get(key);
        if (running) {
            return running;
        }

        const task = resolveSongSocial(input, deps)
            .then((resolved) => {
                const { failed, ...value } = resolved;
                /**
                 * 失败**不写缓存**，但仍然把已拿到的部分返回给 UI：
                 * 评论数拿到了、收藏数请求失败时，用户至少能看到评论数，
                 * 下次挂载会重新问一次收藏数（而不是 10 分钟内一直缺着）。
                 */
                if (!failed) {
                    entries.set(key, { value, at: now() });
                }
                return value;
            })
            .finally(() => {
                // 无论成败都要清掉 inflight，否则失败后这首歌永远「正在请求」
                inflight.delete(key);
            });

        inflight.set(key, task);
        return task;
    };

    return {
        peek,
        load,
        clear: () => {
            entries.clear();
            inflight.clear();
        },
    };
}
