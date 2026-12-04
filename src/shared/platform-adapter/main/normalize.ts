/**
 * @file platform-adapter/main/normalize.ts
 * @description
 * 歌曲元数据归一化（T11 验收 1）：**聚合去重与「不喜欢」跨平台屏蔽的唯一口径**。
 *
 * 规则来源：
 * - PRD P0-14 验收 2：去空格 / 去括号内附注（`(Live)`、`【】`）/ 统一半角全角 / 歌手分隔符统一；
 * - PRD P0-22 验收 2：黑名单按 `platform + musicId` 与 `normKey` 双键；
 * - TASKS T11 验收 1：额外覆盖大小写、`feat.`、`/` `&` `、` vs、重音、空歌手、**嵌套括号**。
 *
 * 设计取舍（**故意保守**）：
 * 1. 只删「几乎一定是噪音」的词（live / remix / remastered / cover / feat…），
 *    不碰「现场」「伴奏」这类中文词 —— 它们经常是标题的一部分（`现场` 可能是歌名）；
 * 2. 括号内容一律删（含中文【】），这是 PRD 明确要求的；
 * 3. `normKey` 只由「歌名 + 歌手」组成，**不含专辑**：同一首歌出现在不同专辑里必须能去重。
 */

/** 歌手分隔符 → 统一为 `/`（与 MF 的 `IMusicItem.artist` 展示习惯一致） */
const ARTIST_SEPARATORS = [/[／/]/g, /[&＆]/g, /[、]/g, /[,，;；]/g, /\s+vs\.?\s+/gi, /\s+feat\.?\s+/gi, /\s+ft\.?\s+/gi, /[×✕]/g];

/**
 * 成对括号（**分开写而不是拼正则**：`[` 在字符类里需要转义，拼字符串很容易写错）。
 * 每轮只删「最内层」括号，循环多轮即可处理嵌套（`((A)B)`）。
 */
const BRACKET_PATTERNS: RegExp[] = [
    /\([^()]*\)/g,
    /（[^（）]*）/g,
    /\[[^[\]]*\]/g,
    /【[^【】]*】/g,
    /\{[^{}]*\}/g,
    /《[^《》]*》/g,
];

/**
 * 几乎一定是噪音的 ASCII 词（**导出供 R3 聚合去重复用**）。
 *
 * 只收「出现在任何位置都基本是附注」的词；中文的「现场 / 伴奏」故意不收 ——
 * 它们经常是歌名的一部分（`现场` 可能是正经歌名），只在括号里才该删（已由 `stripBracketed` 处理）。
 */
export const NOISE_WORDS: readonly string[] = [
    "live",
    "remix",
    "remastered",
    "remaster",
    "version",
    "ver",
    "cover",
    "demo",
    "instrumental",
    "karaoke",
    "acoustic",
    "edit",
    "mix",
    "featuring",
    "feat",
    "ft",
    "explicit",
    "clean",
];

/** 由 `NOISE_WORDS` 拼出的匹配式（**词边界**匹配，避免误伤 `deliver` / `livehouse`） */
const NOISE_WORDS_PATTERN = new RegExp(`\\b(${NOISE_WORDS.join("|")})\\b\\.?`, "gi");

/** 需要整体删掉的标点（转成空格后统一压缩） */
const PUNCTUATION = /[·・’'`"“”‘’\-_—–~～!！?？:：;；,，.。+*#@$%^|\\]+/g;

/**
 * 去掉所有配对的括号及其内容（**支持嵌套**）。
 *
 * @param text 原始文本
 */
export function stripBracketed(text: string): string {
    let result = String(text ?? "");
    // 最多 8 轮：每轮删一层最内层括号，足以覆盖现实里的嵌套深度
    for (let round = 0; round < 8; round++) {
        const before = result;
        for (const pattern of BRACKET_PATTERNS) {
            result = result.replace(pattern, " ");
        }
        if (result === before) {
            break;
        }
    }
    return result;
}

/**
 * 去掉拉丁字母上的重音（`Beyoncé` → `beyonce`）。
 *
 * 做法是 NFD 分解后删掉组合附加符号；对中文/日文无影响。
 *
 * @param text 文本
 */
export function stripDiacritics(text: string): string {
    return String(text ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

/**
 * 基础归一：全角转半角（NFKC）→ 去重音 → 小写 → 去标点 → 压缩空白。
 *
 * @param text 原始文本
 */
export function normalizeBase(text: string): string {
    let result = String(text ?? "");
    // NFKC：全角字母/数字/空格 → 半角（`Ｌｉｖｅ` → `Live`，U+3000 全角空格 → 普通空格）
    result = result.normalize("NFKC");
    result = stripDiacritics(result);
    result = result.toLowerCase();
    result = result.replace(PUNCTUATION, " ");
    result = result.replace(/\s+/g, " ").trim();
    return result;
}

/**
 * 归一化歌名。
 *
 * 顺序很关键：**先删括号内容，再删噪音词** —— 否则 `曹操 (Live)` 会先被当成
 * 「含 live 的标题」，删完噪音留下一个空括号，再删括号时把空格也吃掉，容易粘连。
 *
 * @param title 歌名
 */
export function normalizeTitle(title: string): string {
    let result = String(title ?? "").normalize("NFKC");
    result = stripBracketed(result);
    // feat. 之后的内容是「合作信息」，不属于歌名
    result = result.replace(/\s*(?:feat\.?|ft\.?|featuring)\s+.*$/i, " ");
    // 注意：这里只用 replace、不用 test —— `g` 标志的正则 `test()` 会改 lastIndex，
    // 先 test 再 replace 会出现「第一次命中、第二次漏」的状态泄漏。
    result = result.replace(NOISE_WORDS_PATTERN, " ");
    return normalizeBase(result);
}

/**
 * 归一化歌手串：分隔符统一为 `/`，再做基础归一。
 *
 * @param artist 歌手（可能是 `周杰伦/费玉清`、`A & B`、`A、B`、`A vs B`）
 */
export function normalizeArtist(artist: string): string {
    let result = String(artist ?? "").normalize("NFKC");
    for (const pattern of ARTIST_SEPARATORS) {
        result = result.replace(pattern, "/");
    }
    // 去掉空段（`A//B`、首尾分隔符）
    result = result
        .split("/")
        .map((part) => normalizeBase(part))
        .filter((part) => part.length > 0)
        .join("/");
    return result;
}

/**
 * 把歌手串拆成数组（与 `normalizeArtist` 同口径）。
 *
 * @param artist 歌手串
 */
export function splitArtists(artist: string): string[] {
    const normalized = normalizeArtist(artist);
    return normalized ? normalized.split("/") : [];
}

/**
 * 去重键：`歌名|歌手`。
 *
 * - **不含专辑**：同一首歌出现在精选集/原专辑里必须能去重；
 * - 空歌手不会产生歧义：`getNormKey("稻香", "")` → `"稻香|"`，
 *   与「歌名相同但歌手非空」的键不同（后者是 `"稻香|周杰伦"`）。
 *
 * @param title 歌名
 * @param artist 歌手
 */
export function getNormKey(title: string, artist: string): string {
    return `${normalizeTitle(title)}|${normalizeArtist(artist)}`;
}

/**
 * 判断两条歌曲记录是否「同一首歌」（跨平台去重 / 黑名单匹配都用它）。
 *
 * @param left 左
 * @param right 右
 */
export function isSameSongByNormKey(
    left: { title?: string; artist?: string },
    right: { title?: string; artist?: string },
): boolean {
    if (!left || !right) {
        return false;
    }
    return getNormKey(left.title ?? "", left.artist ?? "") === getNormKey(right.title ?? "", right.artist ?? "");
}
