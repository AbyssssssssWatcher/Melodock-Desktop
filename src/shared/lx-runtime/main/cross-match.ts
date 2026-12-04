/**
 * @file lx-runtime/main/cross-match.ts
 * @description
 * 跨平台匹配（ARCHITECTURE §3.12.2 + R3 三级匹配）：把一首歌匹配到目标在线平台的**同一首歌**。
 *
 * ## 三级匹配（R3）
 *
 * | 级别 | 歌名 | 歌手 | 时长 | 版本词 |
 * | --- | --- | --- | --- | --- |
 * | **强 strong** | 归一后全等（或去括号副标题后核心名全等） | **至少一位全等** | 差 ≤ 5s | 必须一致 |
 * | **弱 weak** | 核心名高相似（编辑距离 1–2 / 包含 / 拼音近似） | **不要求相等**（真名/艺名，作加分项） | 差 ≤ 3s | 必须一致 |
 * | **拒绝** | — | — | 超阈值 | **不一致（Live/伴奏/纯音乐/Remix/片段…）硬拒绝** |
 *
 * **弱匹配不要求歌手相等**：解决「徐化文 vs 四熹丸子」这类真名 / 艺名跨平台问题；
 * 歌手相等只作为「更容易判成强匹配」的加分，不作为弱匹配的硬门槛。
 *
 * **版本词硬拒绝不得放宽**：`晴天` 与 `晴天 (Live)` / `晴天【伴奏】` 即使时长相近也拒绝，
 * 防止「播错版本」。播不出来用户会重试，播错版本用户以为产品坏了（且多半听不出来）。
 *
 * ## 强匹配优先于弱匹配
 * 同一次搜索里同时出现强 / 弱命中时**取强**；只找到弱命中才返回弱。
 *
 * ## 占位歌手不参与匹配
 * 「群星」「未知」「见封面」「佚名」「Various Artists」「unknown」这类不是真歌手，
 * 拿它做歌手判据会把一堆无关歌曲判成命中（原曲只有占位歌手 → 直接判无法可靠匹配）。
 *
 * ## null 不缓存
 * 一次搜索抖动（网络错、接口 5xx、临时限流）会把这首歌**永久判死**，
 * 所以只缓存**命中**结果；未命中的下一次会重新搜。
 *
 * ## 缓存命中也要再跑一次判定（D8：同名不同版本不许串 id）
 * 缓存 key 只有 `歌名|主歌手`（`getNormKey`），**不含时长** ——
 * 「同名单曲」的录音室版（200s）与现场版（260s）会撞同一个 key。
 * 若命中分支直接返回 `targetId`，24h 内所有同名同歌手的版本都会静默串到第一次命中的那个 id。
 * 所以缓存项额外存 `duration` / `matchLevel`，命中时用它按**对应级别的时长阈值**再校验一次。
 */

/**
 * 目标平台。
 *
 * 六家适配器的 `search()` **都能给出时长**（wy/tx 映射自带，kg 是 `duration`
 * 秒、qishui 是 `duration_ms` 转秒、bodian 是 `duration`、mg 是二级专辑接口补的
 * `length`），所以扩列表在技术上成立。
 *
 * > 注意：这里只是「可以**作为匹配目标**的平台集合」；实际取址候选池由
 * > `platform-priority.ts` 的 `UNIVERSAL_POOL` 决定（R3 起纳入酷我 `kw`，T5a 起纳入咪咕 `mg`）。
 *
 * **`mg`（咪咕）已接入本列表**（W4）：`adapters/migu.ts` 提供按关键词搜索的
 * `search()`，候选带歌名 / 歌手 / 专辑 / 封面；时长由 `queryAlbumSong` 二级接口
 * 按 `albumId` 回填（缺时长按未知处理，见 {@link STRICT_DURATION_TARGETS}）。
 * 咪咕不做链接解析（`importSource: false`），但跨平台匹配只需要搜索能力。
 */
export const CROSS_MATCH_TARGETS: readonly string[] = ["wy", "tx", "kg", "qishui", "bodian", "mg"];

/**
 * 要求「**双方时长都已知**」的目标平台（新增的三家 + 咪咕）。
 *
 * - `wy` / `tx` 保持历史语义（时长缺失时不否决）——它们的搜索结构稳定、时长可信；
 * - `kg` / `qishui` / `bodian` / `mg` 是后接入的目标：搜索里时长缺失时若跳过时长判定，
 *   就只剩歌名 + 歌手，同名不同版本 / 翻唱会串 id。所以这四家：
 *   原曲缺时长 → 强/弱匹配直接拒绝（同专辑兜底仍可命中）；候选缺时长 → **不算命中**。
 */
export const STRICT_DURATION_TARGETS: readonly string[] = ["kg", "qishui", "bodian", "mg"];

/**
 * 强匹配时长容差（秒）。
 *
 * 歌名归一全等 + 至少一位歌手全等时，允许 ±5s（片头静音 / 编码差异）。
 * 该值**比旧版 15s 收紧**：强匹配要求歌名、歌手都硬命中，容差收紧后能避免
 * 「同名同歌手但明显是另一段录音」被当成同一首。
 */
export const STRONG_DURATION_TOLERANCE_SEC = 5;

/**
 * 弱匹配时长容差（秒）。
 *
 * 弱匹配只要求歌名核心名高相似、**不要求歌手相等**，判据更弱，
 * 因此时长必须更贴身（±3s），并**要求双方时长都已知**，避免「只靠歌名定案」。
 */
export const WEAK_DURATION_TOLERANCE_SEC = 3;

/** 单次跨平台搜索取的候选条数上限（R3：5 → 15，给多组合回退更多可选空间） */
export const CROSS_MATCH_CANDIDATE_LIMIT = 15;

/** 命中缓存 TTL（24h：跨平台命中关系极稳定） */
export const CROSS_MATCH_TTL_MS = 24 * 60 * 60_000;

/** 匹配失败错误码 */
export const WJ_ERROR_NO_CROSS_MATCH = "WJ-1011";

/**
 * 匹配因**限流**跳过的错误码（F1）。
 *
 * 与 {@link WJ_ERROR_NO_CROSS_MATCH} 区分开：限流是「这次没搜成」，不是「确认没有这首歌」。
 * `resolve-orchestrator` 看到它**不写负缓存**，用户下次点播还会重试。
 */
export const WJ_ERROR_SEARCH_RATE_LIMITED = "WJ-1018";

/**
 * 判断错误是否「搜索被限流」。
 *
 * @param error 错误
 * @returns 是否限流
 */
export function isSearchRateLimitedError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error ?? "");
    return /频繁|限流|rateLimited|too many requests/i.test(message);
}

/**
 * 按目标平台取时长容差（F1 分档）。
 *
 * | 目标 | 强匹配 | 弱匹配 |
 * | --- | --- | --- |
 * | `wy` / `tx` | 5s | 3s |
 * | `kg` / `qishui` / `bodian` / `mg` / **未知或其它**（元数据质量差） | 10s | 8s |
 *
 * 说明：跨平台匹配的目标平台永远在六家内；`mg` 时长来自二级专辑接口（可能缺失），
 * 与汽水 / 波点同取宽松档；「未知 / 其它」也取同一档，与 F1 口径一致
 * （宁可给宽一点也不错过可播的版本）。
 *
 * @param targetPlatform 目标平台
 * @returns 时长容差（秒）
 */
export function getDurationTolerances(targetPlatform?: string): { strong: number; weak: number } {
    if (targetPlatform === "wy" || targetPlatform === "tx") {
        return { strong: STRONG_DURATION_TOLERANCE_SEC, weak: WEAK_DURATION_TOLERANCE_SEC };
    }
    return { strong: 10, weak: 8 };
}

/** 匹配级别（强 > 弱 > 同专辑替代版本） */
export type MatchLevel = "strong" | "weak" | "album";

/**
 * 占位歌手名（小写，命中即认为"这个歌手名没有信息量"）。
 */
export const PLACEHOLDER_ARTISTS: readonly string[] = [
    "群星",
    "未知",
    "未知歌手",
    "佚名",
    "见封面",
    "无",
    "various",
    "variousartists",
    "unknown",
    "unknownartist",
    "n/a",
    "na",
];

/**
 * 归一化字符串：全角转半角、小写、去所有空白。
 *
 * @param input 原始串
 * @returns 归一化结果
 */
function normalizeText(input: string | undefined): string {
    return String(input ?? "")
        .replace(/[\uFF01-\uFF5E]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0xfee0))
        .replace(/\u3000/g, " ")
        .toLowerCase()
        .replace(/\s+/g, "")
        .trim();
}

/**
 * 歌名归一化 key。
 *
 * **保留括号内容** —— `(Live)` 是版本信息，删掉会让现场版被当成录音室版。
 *
 * @param title 歌名
 * @returns 归一化歌名
 */
export function getNormTitle(title: string | undefined): string {
    return normalizeText(title ?? "");
}

/** 括号（含内容）：全角 / 半角圆括号、方括号、书名号 */
const BRACKET_RE = /[（(【\[《][^）)】\]》]*[）)】\]》]/g;

/**
 * 歌名「核心名」：去掉括号里的副标题。
 *
 * @param title 歌名
 * @returns 去掉括号内容后的归一化歌名（可能为空）
 */
export function getCoreTitle(title?: string): string {
    return normalizeText(String(title ?? "").replace(BRACKET_RE, ""));
}

/**
 * 版本词定义：命中即视为「该歌是某个版本」。
 *
 * 英文用词边界（`\blive\b`），避免 `deliver` 这类单词被误判成 Live。
 * 中文无词边界，直接匹配。
 *
 * ⚠️ **不再把「括号里含『版』」泛化成版本词**（R3-fix）。`我要（吉他弹唱祝福版）`
 * 只是一个普通的后缀描述，把它当版本信息会让同专辑的《我要》被硬拒。
 * 只有下列**明确的版本语义**才算版本词：Live / 伴奏 / 纯音乐 / Remix / DJ / 片段 /
 * 翻唱 / Cover / Acoustic / Karaoke / Demo / 试听 / 剪辑 / 钢琴版 / 吉他版 / 女声版 / 男声版 …
 */
const VERSION_TOKEN_PATTERNS: ReadonlyArray<{ token: string; re: RegExp }> = [
    { token: "live", re: /\blive\b|现场|演唱会/i },
    { token: "instrumental", re: /\binstrumental\b|伴奏|纯音乐|off\s*vocal|钢琴版|吉他版/i },
    { token: "remix", re: /\bremix\b|混音|\bdj\b|dj版/i },
    { token: "cover", re: /\bcover\b|翻唱/i },
    { token: "acoustic", re: /\bacoustic\b|不插电/i },
    { token: "demo", re: /\bdemo\b|小样/i },
    { token: "karaoke", re: /\bkaraoke\b|ktv/i },
    { token: "clip", re: /\bclip\b|片段|剪辑|试听/i },
    { token: "vocal", re: /女声版|男声版|童声版/i },
    { token: "rerecord", re: /重制|重录|remaster/i },
];

/**
 * 提取歌名里的版本词集合（排序后便于比较）。
 *
 * @param title 歌名
 * @returns 版本词 token 数组（有序）
 */
export function extractVersionTokens(title?: string): string[] {
    const text = String(title ?? "");
    const set = new Set<string>();
    for (const { token, re } of VERSION_TOKEN_PATTERNS) {
        if (re.test(text)) {
            set.add(token);
        }
    }
    return [...set].sort();
}

/**
 * 两个歌名的「版本词」是否一致。
 *
 * @param a 歌名 a
 * @param b 歌名 b
 * @returns 是否一致
 */
function isSameVersion(a?: string, b?: string): boolean {
    const left = extractVersionTokens(a);
    const right = extractVersionTokens(b);
    if (left.length !== right.length) {
        return false;
    }
    return left.every((token, index) => token === right[index]);
}

/**
 * 歌手名拆分 + 归一化。
 *
 * 拆分符：`/` `,` `、` `&` `feat.` `ft.` `×` `;`
 *
 * @param artist 歌手串（可能是「周杰伦/费玉清」）
 * @returns 归一化后的歌手数组（去重、去空）
 */
export function splitArtists(artist: string | undefined): string[] {
    const parts = String(artist ?? "")
        .split(/[/,、&;×]|feat\.|ft\./i)
        .map((item) => normalizeText(item))
        .filter((item) => item.length > 0);
    return [...new Set(parts)];
}

/**
 * 判断一个歌手名是否是占位（无信息量）。
 *
 * @param artist 归一化后的歌手名
 * @returns 是否占位
 */
export function isPlaceholderArtist(artist: string): boolean {
    return PLACEHOLDER_ARTISTS.includes(normalizeText(artist));
}

/**
 * 兼容旧调用点的 `normKey`（歌名|主歌手）。
 *
 * 仅用于日志与缓存 key；匹配判定请用 `classifyMatch()` / `isSameSong()`。
 */
export function getNormKey(item: { title?: string; artist?: string } | null | undefined): string {
    const artists = splitArtists(item?.artist);
    return `${getNormTitle(item?.title)}|${artists[0] ?? ""}`;
}

/** 匹配所需的歌曲形状 */
interface ISongLike {
    platform?: string;
    id?: string;
    title?: string;
    artist?: string;
    duration?: number;
    album?: string;
}

/**
 * 计算两个字符串的编辑距离（Levenshtein）。
 *
 * @param a 字符串 a
 * @param b 字符串 b
 * @returns 编辑距离
 */
function levenshtein(a: string, b: string): number {
    if (a === b) {
        return 0;
    }
    if (a.length === 0) {
        return b.length;
    }
    if (b.length === 0) {
        return a.length;
    }
    let prev = Array.from({ length: b.length + 1 }, (_, index) => index);
    for (let i = 1; i <= a.length; i += 1) {
        const current = [i];
        for (let j = 1; j <= b.length; j += 1) {
            const cost = a[i - 1] === b[j - 1] ? 0 : 1;
            current[j] = Math.min(current[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
        }
        prev = current;
    }
    return prev[b.length];
}

/**
 * 拼音近似 key：仅对纯拉丁串生效（仓库未内置拼音词典，CJK 返回 null）。
 *
 * 这覆盖了「一个平台把歌名/歌手写成拼音」的场景；CJK 之间不臆造拼音。
 *
 * @param input 归一化串
 * @returns 拉丁 key 或 null
 */
function toLatinKey(input: string): string | null {
    if (!input) {
        return null;
    }
    if (/[\u3400-\u9fff]/.test(input)) {
        return null;
    }
    return input.replace(/[^a-z0-9]/g, "");
}

/**
 * 歌名「核心名高相似」判定（弱匹配用）。
 *
 * 依次看：核心名全等 → 一方包含另一方 → 编辑距离 1–2 → 拼音近似。
 *
 * @param sourceTitle 原曲歌名
 * @param candidateTitle 候选歌名
 * @returns 是否高相似
 */
export function isHighTitleSimilarity(sourceTitle?: string, candidateTitle?: string): boolean {
    const a = getCoreTitle(sourceTitle) || getNormTitle(sourceTitle);
    const b = getCoreTitle(candidateTitle) || getNormTitle(candidateTitle);
    if (!a || !b) {
        return false;
    }
    if (a === b) {
        return true;
    }
    if (a.length >= 2 && b.length >= 2 && (a.includes(b) || b.includes(a))) {
        return true;
    }
    if (Math.min(a.length, b.length) >= 2) {
        const distance = levenshtein(a, b);
        if (distance >= 1 && distance <= 2) {
            return true;
        }
    }
    const left = toLatinKey(a);
    const right = toLatinKey(b);
    if (left && right && left.length >= 2 && left === right) {
        return true;
    }
    return false;
}

/**
 * 专辑是否「差异极大」（双方都有专辑且既不相同也不互相包含、编辑距离超过一半长度）。
 *
 * @param source 原曲
 * @param candidate 候选
 * @returns 是否冲突
 */
function isAlbumConflict(source: ISongLike, candidate: ISongLike): boolean {
    const a = normalizeText(source?.album);
    const b = normalizeText(candidate?.album);
    if (!a || !b) {
        return false;
    }
    if (a === b || a.includes(b) || b.includes(a)) {
        return false;
    }
    const maxLen = Math.max(a.length, b.length);
    return levenshtein(a, b) > maxLen * 0.5;
}

/** 三级匹配判定选项 */
export interface IClassifyOptions {
    /** 是否要求双方时长都已知（严格时长目标 kg/qishui/bodian） */
    requiresKnownDuration?: boolean;
    /** 目标平台（决定时长阈值分档，见 {@link getDurationTolerances}） */
    targetPlatform?: string;
}

/**
 * 专辑名归一（忽略括号内容 / 空格 / 全半角 / 大小写）。
 *
 * @param album 专辑名
 * @returns 归一化专辑名（可能为空）
 */
function normalizeAlbumName(album?: string): string {
    return getCoreTitle(album) || normalizeText(album);
}

/**
 * 占位 / 泛化专辑名：**不能**用来做「同专辑」兜底。
 *
 * 「未知专辑」「单曲」「Single」这类名字在大量无关歌曲上重复出现，
 * 拿它当同专辑信号会把不同歌判成同一首 —— 同专辑档的误配风险主要来自这里。
 */
const PLACEHOLDER_ALBUMS: ReadonlySet<string> = new Set([
    "未知专辑",
    "未知专辑名",
    "未知",
    "无",
    "未分类",
    "unknown",
    "various",
    "variousartists",
    "单曲",
    "single",
]);

/**
 * 专辑名是否可用于「同专辑」兜底。
 *
 * @param album 归一化专辑名
 * @returns 是否可用
 */
function isUsableAlbumName(album: string): boolean {
    return album.length >= 2 && !PLACEHOLDER_ALBUMS.has(album);
}

/** 三级匹配判定结果 */
export interface IClassifyResult {
    /** `strong` / `weak`；不满足返回 `null` */
    level: MatchLevel | null;
    /** 不满足时的原因（第一个不满足的条件） */
    reason?: string;
}

/**
 * 三级匹配判定（纯函数，可单测）。
 *
 * @param source 原曲
 * @param candidate 候选
 * @param options 选项
 * @returns `{ level, reason }`
 */
export function classifyMatch(
    source: ISongLike,
    candidate: ISongLike,
    options: IClassifyOptions = {},
): IClassifyResult {
    const sourceTitle = getNormTitle(source?.title);
    const candidateTitle = getNormTitle(candidate?.title);
    if (!sourceTitle || !candidateTitle) {
        return { level: null, reason: "歌名为空" };
    }

    // ① 版本词硬拒绝：Live / 伴奏 / 纯音乐 / Remix / 片段 … 不一致直接拒绝
    if (!isSameVersion(source?.title, candidate?.title)) {
        const left = extractVersionTokens(source?.title).join("+") || "无";
        const right = extractVersionTokens(candidate?.title).join("+") || "无";
        return { level: null, reason: `版本词不一致（${left} vs ${right}）` };
    }

    // ② 歌手拆分（去占位）
    const sourceArtists = splitArtists(source?.artist).filter((name) => !isPlaceholderArtist(name));
    const candidateArtists = splitArtists(candidate?.artist).filter((name) => !isPlaceholderArtist(name));
    if (sourceArtists.length === 0) {
        return { level: null, reason: "原曲只有占位歌手名，无法可靠匹配" };
    }
    if (candidateArtists.length === 0) {
        return { level: null, reason: "候选只有占位歌手名" };
    }
    const sharedArtist = sourceArtists.some((name) => candidateArtists.includes(name));

    // ③ 时长与阈值分档（F1）
    const sourceDuration = Number(source?.duration ?? 0);
    const candidateDuration = Number(candidate?.duration ?? 0);
    const bothKnown = sourceDuration > 0 && candidateDuration > 0;
    const delta = bothKnown ? Math.abs(sourceDuration - candidateDuration) : Number.POSITIVE_INFINITY;
    const strict = options.requiresKnownDuration === true;
    const { strong: strongTolerance, weak: weakTolerance } = getDurationTolerances(options.targetPlatform);

    const titlesExactlyEqual = sourceTitle === candidateTitle;
    const sourceCore = getCoreTitle(source?.title);
    const candidateCore = getCoreTitle(candidate?.title);
    const coreEqual = Boolean(sourceCore) && sourceCore === candidateCore;
    let firstReject = "";

    // ④ 强匹配：歌名全等（或去括号后核心名全等）+ 至少一位歌手全等 + 时长 ≤ 强匹配阈值
    if ((titlesExactlyEqual || coreEqual) && sharedArtist) {
        const durationOk = titlesExactlyEqual
            // 严格同名：wy/tx 缺时长按历史语义不否决；严格时长目标（kg/qishui/bodian）必须双方已知
            ? !bothKnown
                ? !strict
                : delta <= strongTolerance
            : bothKnown && delta <= strongTolerance;
        if (durationOk) {
            return { level: "strong" };
        }
        if (!bothKnown) {
            firstReject = strict
                ? "严格时长目标：双方时长都需已知（缺时长）"
                : "歌名仅核心名相同，缺时长无法确认是同一版本";
        } else {
            firstReject = `时长差 ${delta}s > ${strongTolerance}s`;
        }
        // **不直接拒绝**：同专辑情况下这可能是替代版本（交给 ⑥ album 档兜底）
    }

    // ⑤ 弱匹配：核心名高相似 + 版本一致 + 双方时长已知且差 ≤ 弱匹配阈值 + 专辑不冲突
    //    **不要求歌手相等**（真名/艺名）；歌手相等只作为「更容易判成强匹配」的加分。
    if (!isHighTitleSimilarity(source?.title, candidate?.title)) {
        const artistHint = sharedArtist ? "" : `，歌手不同（${sourceArtists.join("/")} vs ${candidateArtists.join("/")}）`;
        firstReject = firstReject || `歌名不相似（${sourceTitle} ≠ ${candidateTitle}${artistHint}）`;
    } else if (!bothKnown) {
        firstReject = firstReject || (strict
            ? "严格时长目标：双方时长都需已知（缺时长）"
            : "弱匹配要求双方时长已知");
    } else if (delta > weakTolerance) {
        firstReject = firstReject || `时长差 ${delta}s > ${weakTolerance}s（弱匹配阈值）`;
    } else if (isAlbumConflict(source, candidate)) {
        firstReject = firstReject || "双方专辑差异极大";
    } else {
        return { level: "weak" };
    }

    // ⑥ 同专辑兜底（R3-fix）：歌名核心归一相同 + 专辑名归一相同 + 版本词不冲突
    //    不要求歌手相同、不要求时长 ≤3s；返回 album 标记为「替代版本」。
    const sourceAlbum = normalizeAlbumName(source?.album);
    const candidateAlbum = normalizeAlbumName(candidate?.album);
    if (
        coreEqual &&
        sourceAlbum &&
        candidateAlbum &&
        sourceAlbum === candidateAlbum &&
        isUsableAlbumName(sourceAlbum)
    ) {
        return { level: "album" };
    }

    return { level: null, reason: firstReject || "未达到任何匹配级别" };
}

/**
 * 强匹配判定（兼容旧调用点，可单测）。
 *
 * **只判强匹配**：`classifyMatch().level === "strong"` 才算命中。
 * 弱匹配置信度更低，不进入这个「严格」判据；需要弱匹配请用 {@link classifyMatch}。
 *
 * @param source 原曲
 * @param candidate 候选
 * @returns `{ matched, reason }`
 */
export function isSameSong(source: ISongLike, candidate: ISongLike): { matched: boolean; reason?: string } {
    const verdict = classifyMatch(source, candidate);
    if (verdict.level === "strong") {
        return { matched: true };
    }
    return { matched: false, reason: verdict.reason ?? "未达到强匹配" };
}

/**
 * 生成搜索关键词的多组回退序列（R3）。
 *
 * 依次：① 歌名 + 第一位歌手 ② 歌名 + 每一位歌手 ③ 歌名 + 专辑 ④ 歌名单独。
 *
 * @param item 原曲
 * @returns 去重后的关键词数组（保持优先级顺序）
 */
export function buildSearchKeywords(item: ISongLike): string[] {
    const title = String(item?.title ?? "").trim();
    const core = getCoreTitle(title) || getNormTitle(title);
    if (!core) {
        return [];
    }
    const artists = String(item?.artist ?? "")
        .split(/[/,、&;×]|feat\.|ft\./i)
        .map((part) => part.trim())
        .filter(Boolean);
    const album = String(item?.album ?? "").trim();

    const keywords: string[] = [];
    const push = (value: string): void => {
        const text = value.replace(/\s+/g, " ").trim();
        if (!text) {
            return;
        }
        if (keywords.some((existing) => existing.toLowerCase() === text.toLowerCase())) {
            return;
        }
        keywords.push(text);
    };

    // ① 歌名 + 第一位歌手
    if (artists[0]) {
        push(`${core} ${artists[0]}`);
    }
    // ② 歌名 + 每一位歌手
    for (const artist of artists) {
        push(`${core} ${artist}`);
    }
    // ③ 歌名 + 专辑
    if (album) {
        push(`${core} ${album}`);
    }
    // ④ 歌名单独
    push(core);

    return keywords;
}

/** 缓存项（**只存命中**） */
interface IMatchCacheEntry {
    /** 目标平台 songId */
    targetId: string;
    /** 命中时的原曲时长（秒，可能缺失）——命中缓存时按级别阈值再校验 */
    duration?: number;
    /** 命中级别（强/弱）——决定缓存复核用哪档时长阈值 */
    matchLevel: MatchLevel;
    /** 写入时间 */
    storedAt: number;
}

/** 匹配依赖（由调用方注入） */
export interface ICrossMatchDeps {
    /**
     * 在目标平台搜索。
     * T11/T12 未完成时不传 → `matchMusicItem` 恒返回 null（不阻塞 T07）。
     */
    search?: (
        platform: string,
        keyword: string,
        limit: number,
    ) => Promise<Array<{ id: string; title: string; artist: string; duration?: number; album?: string }>>;
    /** 当前时间（单测注入） */
    now?: () => number;
    /** 告警 */
    onWarn?: (message: string, extra?: unknown) => void;
}

/** 匹配结果 */
export interface ICrossMatchResult {
    /** 命中时非 null */
    matched: { platform: string; id: string } | null;
    /** 命中级别（强/弱）；未命中 undefined。R5「查找其它版本」/ UI 标注用 */
    matchLevel?: MatchLevel;
    /** 未命中原因码（命中时 undefined） */
    code?: string;
    /** 说明 */
    message: string;
    /** 是否走了缓存 */
    fromCache: boolean;
    /** 候选数量（诊断） */
    candidateCount: number;
}

/** 全局匹配缓存（`歌名|主歌手@platform` → 命中；**只存命中**） */
const matchCache = new Map<string, IMatchCacheEntry>();

/** 默认 TTL，可被单测改小 */
let matchCacheTtlMs = CROSS_MATCH_TTL_MS;

/** 清空匹配缓存 */
export function clearCrossMatchCache(): void {
    matchCache.clear();
}

/**
 * 改匹配缓存 TTL（单测用）。
 *
 * @param ttlMs 新 TTL
 */
export function setCrossMatchCacheTtl(ttlMs: number): void {
    matchCacheTtlMs = ttlMs;
}

/** 取匹配缓存条数（单测断言） */
export function crossMatchCacheSize(): number {
    return matchCache.size;
}

/**
 * 把一首歌匹配到目标平台。
 *
 * @param item 原曲
 * @param target 目标平台（{@link CROSS_MATCH_TARGETS}：wy / tx / kg / qishui / bodian / mg）
 * @param deps 依赖注入
 * @returns 匹配结果（永不抛错）
 */
export async function matchMusicItem(
    item: ISongLike,
    target: string,
    deps: ICrossMatchDeps = {},
): Promise<ICrossMatchResult> {
    const platform = String(target ?? "").trim();
    if (!CROSS_MATCH_TARGETS.includes(platform)) {
        return {
            matched: null,
            code: WJ_ERROR_NO_CROSS_MATCH,
            message: `不支持跨平台匹配到 ${platform}（只支持 ${CROSS_MATCH_TARGETS.join(" / ")}）`,
            fromCache: false,
            candidateCount: 0,
        };
    }

    const requiresKnownDuration = STRICT_DURATION_TARGETS.includes(platform);
    const sourceDuration = Number(item?.duration ?? 0);
    const { strong: strongTolerance, weak: weakTolerance } = getDurationTolerances(platform);

    const sourcePlatform = String(item?.platform ?? "").trim();
    const sourceId = String(item?.id ?? "").trim();
    const key = `${getNormKey(item)}@${platform}`;
    const now = deps.now ?? (() => Date.now());

    // 同平台直接复用原 id，不需要搜索
    if (sourcePlatform === platform && sourceId) {
        return {
            matched: { platform, id: sourceId },
            matchLevel: "strong",
            message: "同平台，直接复用原 id",
            fromCache: false,
            candidateCount: 0,
        };
    }

    /**
     * 严格时长目标**不再提前短路**（F1）：原曲缺时长时，强/弱匹配仍会被
     * `classifyMatch` 的严格条件拒绝，但「同专辑」档**不要求时长** —— 提前 return
     * 会把 album 兜底一起拦掉（正是《我要》类问题的一个变体）。
     */

    // 只查命中缓存（null 不缓存）
    //
    // 缓存 key 不含时长：同名同歌手的现场版 / 重制版会撞同一个 key。命中时必须用
    // 缓存项里记录的 `duration` + `matchLevel` 按对应阈值再校验，校验不过就当作
    // 未命中继续搜索（条目本身不删，对另一个版本可能仍是对的）。
    const cached = matchCache.get(key);
    if (cached && now() - cached.storedAt < matchCacheTtlMs) {
        const cachedDuration = Number(cached.duration ?? 0);
        const level = cached.matchLevel ?? "strong";
        const tolerance = level === "strong" ? strongTolerance : weakTolerance;
        // album 档不要求时长，命中缓存时无需再校验时长；
        // 严格时长目标的强/弱命中，必须「双方时长都已知」才能复用缓存。
        const cacheVerifiable =
            level === "album"
                ? true
                : requiresKnownDuration
                    ? cachedDuration > 0 && sourceDuration > 0
                    : true;
        const durationOk =
            level === "album" ||
            !(cachedDuration > 0 && sourceDuration > 0) ||
            Math.abs(sourceDuration - cachedDuration) <= tolerance;
        if (cacheVerifiable && durationOk) {
            return {
                matched: { platform, id: cached.targetId },
                matchLevel: level,
                message: "命中缓存（24h 内已确认过同一首）",
                fromCache: true,
                candidateCount: 0,
            };
        }
        deps.onWarn?.("匹配缓存里的条目与本次不是同一版本，改走搜索", {
            platform,
            cachedTargetId: cached.targetId,
            cachedDuration: cached.duration,
            cachedMatchLevel: level,
            itemDuration: item?.duration,
        });
    }

    if (!deps.search) {
        return {
            matched: null,
            code: WJ_ERROR_NO_CROSS_MATCH,
            message: "跨平台搜索未接入（平台适配器未就绪），本轮跳过跨平台兜底",
            fromCache: false,
            candidateCount: 0,
        };
    }

    const keywords = buildSearchKeywords(item);
    if (keywords.length === 0) {
        return {
            matched: null,
            code: WJ_ERROR_NO_CROSS_MATCH,
            message: "原曲缺少 title/artist，无法搜索",
            fromCache: false,
            candidateCount: 0,
        };
    }

    let candidateCount = 0;
    let firstReason = "";
    let searchError: unknown = null;
    let searchRateLimited = false;
    let strongHit: { id: string; matchLevel: MatchLevel } | null = null;
    let weakHit: { id: string; matchLevel: MatchLevel } | null = null;
    let albumHit: { id: string; matchLevel: MatchLevel } | null = null;

    for (const keyword of keywords) {
        let candidates: Array<{ id: string; title: string; artist: string; duration?: number; album?: string }> = [];
        try {
            candidates = (await deps.search(platform, keyword, CROSS_MATCH_CANDIDATE_LIMIT)) ?? [];
        } catch (error) {
            if (!searchError) {
                searchError = error;
            }
            if (isSearchRateLimitedError(error)) {
                searchRateLimited = true;
            }
            deps.onWarn?.("跨平台搜索失败", { platform, keyword, error });
            continue;
        }
        candidateCount = Math.max(candidateCount, candidates.length);
        if (candidates.length === 0) {
            continue;
        }

        for (const candidate of candidates) {
            if (!candidate?.id) {
                continue;
            }
            /**
             * 严格时长目标**不再按候选时长缺失预筛**（F1）：强/弱匹配由 `classifyMatch`
             * 的严格条件拒绝，但同专辑档不要求时长 —— 预筛会把 album 一起拦掉。
             */
            const verdict = classifyMatch(item, candidate, { requiresKnownDuration, targetPlatform: platform });
            if (verdict.level === "strong") {
                // 全局最优：出现强命中直接定案，不再搜后续组合
                strongHit = { id: String(candidate.id), matchLevel: "strong" };
                break;
            }
            if (verdict.level === "weak" && !weakHit) {
                weakHit = { id: String(candidate.id), matchLevel: "weak" };
            }
            if (verdict.level === "album" && !albumHit) {
                albumHit = { id: String(candidate.id), matchLevel: "album" };
            }
            if (!verdict.level && !firstReason) {
                firstReason = verdict.reason ?? "";
            }
        }
        // 优先级：强 > 弱 > album。只有找到强匹配才提前结束；
        // 弱 / album 继续试后续组合，看能否找到更强的命中。
        if (strongHit) {
            break;
        }
    }

    const hit = strongHit ?? weakHit ?? albumHit;

    if (!hit) {
        if (searchRateLimited) {
            /**
             * 限流不是「确认没有」：返回专用错误码，让 `resolve-orchestrator` **不写负缓存**，
             * 用户下次点播还能重试（F1）。
             */
            return {
                matched: null,
                code: WJ_ERROR_SEARCH_RATE_LIMITED,
                message: `在 ${platform} 搜索被限流，本轮跳过（不写负缓存）`,
                fromCache: false,
                candidateCount,
            };
        }
        if (searchError) {
            return {
                matched: null,
                code: WJ_ERROR_NO_CROSS_MATCH,
                message: `搜索失败：${searchError instanceof Error ? searchError.message : String(searchError)}`,
                fromCache: false,
                candidateCount,
            };
        }
        return {
            matched: null,
            code: WJ_ERROR_NO_CROSS_MATCH,
            message:
                `在 ${platform} 未找到匹配版本（候选 ${candidateCount} 条` +
                `${firstReason ? `，首个不满足：${firstReason}` : ""}）`,
            fromCache: false,
            candidateCount,
        };
    }

    matchCache.set(key, {
        targetId: hit.id,
        duration: Number(item?.duration ?? 0),
        matchLevel: hit.matchLevel,
        storedAt: now(),
    });
    while (matchCache.size > 500) {
        const oldest = matchCache.keys().next();
        if (oldest.done) {
            break;
        }
        matchCache.delete(oldest.value);
    }

    const levelLabel =
        hit.matchLevel === "strong" ? "强匹配" : hit.matchLevel === "weak" ? "弱匹配" : "同专辑替代版本";
    return {
        matched: { platform, id: hit.id },
        matchLevel: hit.matchLevel,
        message: `命中 ${platform}:${hit.id}（${levelLabel}）`,
        fromCache: false,
        candidateCount,
    };
}
