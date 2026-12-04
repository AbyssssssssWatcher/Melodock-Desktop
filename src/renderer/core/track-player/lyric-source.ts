/**
 * @file renderer/core/track-player/lyric-source.ts
 * @description
 * 「这首歌该去哪几个平台取歌词」的纯逻辑（不依赖 React / 网络，可单测）。
 *
 * ## 为什么要跨平台
 *
 * 内置歌词接口**只有网易云 / QQ 音乐**两家（`shared/platform-adapter/main/lyric.ts`）。
 * 汽水 / 酷狗 / 咪咕导入的歌，自己的平台没有歌词实现 —— 如果只按
 * 「歌单来源平台」去问，永远是空。
 *
 * 正确顺序：
 * 1. **实际播放平台**（跨平台兜底成功后它就是 wy / tx，直接用对方的 id，零搜索）；
 * 2. **歌曲自身平台**（同平台播放时与 1 相同，去重后只留一个）；
 * 3. 前两者都不可用 / 都拿不到时，再**跨平台搜索同曲**（见 `buildLyricAttemptPlan`）。
 *
 * **汽水导入的歌例外**：用户实测 QQ 一侧歌词更全，所以汽水歌固定「先 QQ 后网易」，
 * 即使取址落在网易云，也会先去 QQ 搜一遍（`QISHUI_LYRIC_PRIORITY`）。
 *
 * ## 取址没完成时先等
 *
 * 汽水歌在取址完成前，`actualPlatform` 还是 `qishui`。此时直接跑去跨平台搜索，
 * 会和取址链路的搜索抢配额（实测会把网易云打到 405）。取址完成后
 * `actualPlatform` 会变成 `wy` / `tx`，那时直接取歌词即可。
 *
 * ## 本地歌：先本地，再在线
 *
 * 本地歌（`platform = 本地`，含 `.mdc` 播放缓存与下载文件）**没有在线平台可问**，
 * 所以不参与上面那套「实际播放平台 → 自身平台 → 搜索」：
 * 1. 文件 / 本地库优先（内嵌标签 → 同名 lrc → 用户手动关联，见 `track-player`）；
 * 2. 都没有才回落在线匹配（`buildLocalOnlineLyricPlan`）：`.mdc` 用 `$$cacheKey`
 *    反解出原平台原 id **零搜索直取**，裸文件才按元数据搜索，整体 4s 上限。
 */

import { localPluginName } from "@/common/constant";
import { splitCacheKey } from "@/renderer/core/local-music/cache-key";

/**
 * 本地歌曲的平台 key（与 `localPluginName` 同源，避免两处硬编码漂移）。
 *
 * 本地歌**优先**读文件本身：内嵌标签 / 同名 `.lrc` / 用户手动关联；
 * 都没有时才回落到在线匹配（见 `buildLocalOnlineLyricPlan`），
 * 且不参与 `shouldWaitForResolve`（它没有取址这回事）。
 */
export const LOCAL_LYRIC_PLATFORM = localPluginName;

/**
 * 本地歌回落在线匹配的时间上限（毫秒）。
 *
 * 3~5s 是用户能接受的上限：本地歌本来就该「立刻有词或立刻没有」，
 * 卡在「加载中」比暂无歌词更难受。超时按「这次没歌词」处理，
 * 排队中的请求仍由 `social-search` 的 8s 过期 / 按平台冷却兜住。
 */
export const LOCAL_LYRIC_ONLINE_TIMEOUT_MS = 4000;

/** 内置歌词支持的平台 */
export const BUILTIN_LYRIC_PLATFORMS = ["wy", "tx"] as const;

/** 内置歌词平台 key */
export type BuiltinLyricPlatform = (typeof BUILTIN_LYRIC_PLATFORMS)[number];

/**
 * 汽水导入歌曲的歌词平台顺序。
 *
 * 用户实测：同一批汽水歌，QQ 音乐一侧歌词更全（现在还有 QRC 逐字），网易云经常空。
 * 所以汽水歌固定「先 QQ 后网易」，其它平台维持原来的 wy → tx。
 */
export const QISHUI_LYRIC_PRIORITY = ["tx", "wy"] as const;

/** 一个歌词来源（平台 + 该平台上的歌曲 id） */
export interface ILyricTarget {
    platform: BuiltinLyricPlatform;
    id: string;
}

/**
 * 一次歌词尝试。
 *
 * - 带 `id`：直接取该平台的歌词，零搜索；
 * - 不带 `id`：先跨平台搜索同曲，命中后取歌词。
 */
export interface ILyricAttempt {
    platform: BuiltinLyricPlatform;
    id?: string;
}

/**
 * 这个平台有没有内置歌词接口。
 *
 * @param platform 平台 key（任意字符串）
 * @returns 是否支持
 */
export function isBuiltinLyricPlatform(platform?: string | null): platform is BuiltinLyricPlatform {
    const key = String(platform ?? "").trim();
    return (BUILTIN_LYRIC_PLATFORMS as readonly string[]).includes(key);
}

/**
 * 是不是本地歌曲。
 *
 * 本地歌的歌词来自文件本身（内嵌标签 / 同名 lrc），**没有任何在线平台可问**，
 * 所以调用方不能按「在线取词」那套流程处理它。
 *
 * @param platform 平台 key（任意字符串）
 * @returns 是否本地歌曲
 */
export function isLocalLyricPlatform(platform?: string | null): boolean {
    return String(platform ?? "").trim() === LOCAL_LYRIC_PLATFORM;
}

/**
 * 取词前是否需要「等取址完成」。
 *
 * 汽水 / 酷狗这类外包平台的歌，要等取址链路把歌映射到 wy / tx 才有歌词接口；
 * 抢在取址完成前搜索会打满配额。但下面两类**不需要等**：
 * - **本地歌**：歌词全在文件里，直接读（等取址只会把本地歌词挡在门外）；
 * - **wy / tx 歌**：自己就有内置歌词接口。
 *
 * @param input 歌曲自身平台 + 实际播放来源是否来自取址结果
 * @returns 是否应该先返回、等 `currentResolveMetaStore` 变化再重取
 */
export function shouldWaitForResolve(input: {
    songPlatform?: string | null;
    fromResolveMeta?: boolean;
}): boolean {
    if (isLocalLyricPlatform(input.songPlatform)) {
        return false;
    }
    if (isBuiltinLyricPlatform(input.songPlatform)) {
        return false;
    }
    return !input.fromResolveMeta;
}

/**
 * 「等取址完成」的最长时间（毫秒）。
 *
 * ## 为什么必须有上限（真机取证，2026-12-01）
 *
 * 汽水 / 波点 / 酷狗的歌在取址完成前会先等 —— 因为取址会把歌映射到 wy / tx，
 * 那时才有内置歌词接口可用。但**取址失败时这条路径是死路**：
 * `currentResolveMetaStore` 只在**成功**取到地址时才会写值，全失败就永远不写，
 * 于是「等取址」的守卫每次都命中、每次都 `setCurrentLyric({})` 直接返回，
 * **歌词一次都不会去试** —— 用户看到的就是「歌放不出、歌词也不出」。
 *
 * 而歌词其实**不依赖取址**：跨平台搜索（`searchSongIdOnPlatform`，节流并带按平台冷却）
 * 同样是 歌名 + 歌手 + 时长 的三条件匹配，和取址链路是两条独立的网络路径。
 * 真机日志里 wy 搜索被限流时，tx 搜索一直是通的。
 *
 * 所以超时后放弃等待、直接走跨平台搜索：**宁可多花一次搜索，也不要死等一个永远不会来的信号**。
 *
 * 1500ms 的取法（R7，用户实测 2.5s 仍偏慢）：正常取址（同平台同 id，一次脚本请求）
 * 远快于此；而慢路径（跨平台匹配 + 多源降档）动辄 5~15s，等它只是把「暂无歌词」
 * 拖成「一直暂无歌词」。把上限从 2500ms 收到 1500ms，让外部平台歌更快落到
 * 「跨平台搜索」这条独立链路上，切歌后歌词 P95 明显下降。
 */
export const LYRIC_RESOLVE_WAIT_TIMEOUT_MS = 1_500;

/**
 * 等取址等了这么久，是否该放弃等待、改用跨平台搜索出词。
 *
 * 抽成纯函数是为了让「超时放行」这条判定可以被单测钉住 —— 它一旦写反
 * （例如永远返回 false），症状就是「歌词永远不出」，且**没有任何异常日志**。
 *
 * @param input 已等待时长 + 可选的自定义上限
 * @returns 是否放弃等待
 *
 * @example
 * shouldGiveUpResolveWait({ waitedMs: 1000 })              // false（继续等）
 * shouldGiveUpResolveWait({ waitedMs: 3000 })              // true（放弃等待）
 * shouldGiveUpResolveWait({ waitedMs: 300, timeoutMs: 0 }) // true（上限置 0 = 立刻不等待）
 */
export function shouldGiveUpResolveWait(input: {
    waitedMs: number;
    timeoutMs?: number;
}): boolean {
    const timeout =
        typeof input?.timeoutMs === "number" && Number.isFinite(input.timeoutMs)
            ? input.timeoutMs
            : LYRIC_RESOLVE_WAIT_TIMEOUT_MS;
    const waited = Number(input?.waitedMs);
    // 非法时长（NaN / 负数）按「还没等够」处理：不因为脏值提前放行
    if (!Number.isFinite(waited) || waited < 0) {
        return false;
    }
    return waited >= timeout;
}

/**
 * 歌词平台的优先顺序。
 *
 * @param songPlatform 歌曲自身平台
 * @returns 汽水歌为 `tx → wy`，其它为 `wy → tx`
 */
export function getLyricPlatformOrder(songPlatform?: string | null): readonly BuiltinLyricPlatform[] {
    return String(songPlatform ?? "").trim() === "qishui"
        ? QISHUI_LYRIC_PRIORITY
        : BUILTIN_LYRIC_PLATFORMS;
}

/**
 * 列出**不需要搜索**就能直接试的歌词来源（按优先级）。
 *
 * @param input 歌曲自身身份 + 实际播放来源
 * @returns 去重后的候选（最多 2 个）
 */
export function buildDirectLyricTargets(input: {
    songPlatform?: string | null;
    songId?: string | null;
    actualPlatform?: string | null;
    actualId?: string | null;
}): ILyricTarget[] {
    const targets: ILyricTarget[] = [];
    const push = (platform?: string | null, id?: string | null): void => {
        const key = String(platform ?? "").trim();
        const songId = String(id ?? "").trim();
        if (!key || !songId || !isBuiltinLyricPlatform(key)) {
            return;
        }
        if (targets.some((item) => item.platform === key && item.id === songId)) {
            return;
        }
        targets.push({ platform: key, id: songId });
    };

    // 实际播放平台优先：跨平台兜底时它才是「歌真正在哪」
    push(input.actualPlatform, input.actualId);
    // 歌曲自身平台（同平台时会被上面的去重挡掉）
    push(input.songPlatform, input.songId);
    return targets;
}

/**
 * 生成**按顺序执行**的歌词尝试计划。
 *
 * - 普通歌曲：先试所有「零搜索」的直接来源（实际播放平台 → 自身平台），
 *   再按 `wy → tx` 搜索尚未试过的平台 —— 与接入汽水优先前完全一致。
 * - **汽水歌曲**：按 `tx → wy` 逐个平台走，该平台有现成 id 就直接取，
 *   没有就先搜同曲。这样即使取址落到网易云，歌词也会先去 QQ 找一遍。
 *
 * @param input 歌曲自身身份 + 实际播放来源
 * @returns 尝试计划（可能为空：汽水歌取址未完成时）
 */
export function buildLyricAttemptPlan(input: {
    songPlatform?: string | null;
    songId?: string | null;
    actualPlatform?: string | null;
    actualId?: string | null;
}): ILyricAttempt[] {
    const directTargets = buildDirectLyricTargets(input);

    if (String(input.songPlatform ?? "").trim() !== "qishui") {
        return [
            ...directTargets.map((target) => ({ platform: target.platform, id: target.id })),
            ...BUILTIN_LYRIC_PLATFORMS.filter(
                (platform) => !directTargets.some((target) => target.platform === platform),
            ).map((platform) => ({ platform })),
        ];
    }

    return QISHUI_LYRIC_PRIORITY.map((platform) => {
        const direct = directTargets.find((target) => target.platform === platform);
        return direct ? { platform, id: direct.id } : { platform };
    });
}

/**
 * 解析本地条目的「原始平台身份」。
 *
 * 两个来源，按可信度排序：
 * 1. **`.mdc` 播放缓存**的 `$$cacheKey`（`${platform}:${songId}:${quality}`，
 *    见 `shared/media-cache/main/index.ts`）—— 反解出原平台 + 原 songId，
 *    这是**精确身份**，可以零搜索直取歌词；
 * 2. 下载 sidecar 回填的 `$$originPlatform` / `$$originId`（字段存在时才用）。
 *
 * 平台必须是有内置歌词接口的 wy / tx，否则当作「没有身份」，退回元数据搜索。
 *
 * @param input 缓存键 + sidecar 回填的原平台身份
 * @returns `{ platform, id }`；解不出 / 平台不支持 → `undefined`
 */
export function resolveLocalLyricOrigin(input: {
    cacheKey?: string | null;
    originPlatform?: string | null;
    originId?: string | null;
}): ILyricTarget | undefined {
    const fromCache = splitCacheKey(String(input.cacheKey ?? "").trim());
    if (
        fromCache.length === 2 &&
        fromCache[1] &&
        isBuiltinLyricPlatform(fromCache[0])
    ) {
        return { platform: fromCache[0], id: fromCache[1] };
    }

    const platform = String(input.originPlatform ?? "").trim();
    const id = String(input.originId ?? "").trim();
    if (id && isBuiltinLyricPlatform(platform)) {
        return { platform, id };
    }

    return undefined;
}

/**
 * 本地歌在「内嵌标签 / 同名 lrc / 关联歌词」全部落空后的在线匹配计划。
 *
 * 顺序：
 * 1. **有原始身份**（`.mdc` 的 `$$cacheKey` / sidecar）→ 先直取原平台，零搜索；
 * 2. 其余平台按 `wy → tx` 逐个**按元数据搜索**（裸文件只有这一条路）；
 *    已经直取过的平台不再重复搜索 —— 同一平台同一首再搜一遍只是白烧配额。
 *
 * 平台顺序沿用 `getLyricPlatformOrder`（本地歌固定 wy → tx）。
 *
 * @param input 本地条目（缓存键 / sidecar 身份 / 自身平台）
 * @returns 尝试计划；一定非空（最长 2 条：直取 + 另一平台搜索）
 */
export function buildLocalOnlineLyricPlan(input: {
    cacheKey?: string | null;
    originPlatform?: string | null;
    originId?: string | null;
    songPlatform?: string | null;
}): ILyricAttempt[] {
    const origin = resolveLocalLyricOrigin(input);
    const plan: ILyricAttempt[] = origin
        ? [{ platform: origin.platform, id: origin.id }]
        : [];

    for (const platform of getLyricPlatformOrder(input.songPlatform)) {
        if (origin && origin.platform === platform) {
            continue;
        }
        plan.push({ platform });
    }

    return plan;
}

/**
 * 「当前正在取歌词的歌」登记表（`platform:id`）。
 *
 * ## 为什么需要它（R7）
 *
 * 歌词跨平台搜索与预加载歌词共用 `social-search` 的歌词通道。要让「当前曲的
 * 搜索」插到「预加载下一首的搜索」前面、并能取消排队中的预加载，就必须知道
 * **哪个 `platform:id` 是当前曲**。但 `track-player/index.ts` 的调用点此刻不能改
 * （R6 正在改它），所以改由 `preloader.ts` 在 `MusicChanged` 时调用
 * {@link setCurrentLyricSongKey} 把当前曲登记进来。
 *
 * 登记表是**进程级单例状态**，仅用于「优先级判定」，不参与任何歌词内容逻辑。
 */
let currentLyricSongKey = "";

/**
 * 登记「当前正在播的歌」（`platform:id`）。
 *
 * @param key 当前曲键；传空串表示无（清理）
 */
export function setCurrentLyricSongKey(key: string): void {
    currentLyricSongKey = String(key ?? "").trim();
}

/** 读取当前登记的当前曲键（空串 = 未登记） */
export function getCurrentLyricSongKey(): string {
    return currentLyricSongKey;
}

/**
 * 某个 `platform:id` 是否是「当前正在播的歌」。
 *
 * **未登记时一律返回 `true`**：任何降级路径（例如预加载器没接上）都不能把
 * 当前曲误判成预加载而压低优先级 —— 宁可预加载享受高优先，也不能让当前曲挨饿。
 *
 * @param platform 歌曲平台
 * @param id 歌曲 id
 * @returns 是否当前曲
 */
export function isCurrentLyricSong(platform?: string | null, id?: string | null): boolean {
    if (!currentLyricSongKey) {
        return true;
    }
    const key = `${String(platform ?? "").trim()}:${String(id ?? "").trim()}`;
    return key === currentLyricSongKey;
}
