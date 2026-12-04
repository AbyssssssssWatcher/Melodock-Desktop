/**
 * @file renderer/utils/lyric-clean.ts
 * @description
 * 从歌词里剥离「制作人员名单 / 版权声明」，只留下**歌词正文**。
 *
 * ## 为什么需要
 *
 * 各平台的歌词文件里普遍夹着一整段头尾信息，例如：
 *
 * ```
 * [00:00.00] 作词 : 唐恬
 * [00:00.00] 作曲 : 钱雷
 * [00:00.00] 编曲 : 钱雷
 * [00:00.00] 制作人 : 钱雷
 * [00:00.00] 出品：某某音乐
 * [00:00.00] 本歌曲来自网易云音乐
 * [00:01.20] 故事的小黄花……
 * ```
 *
 * 这些行在播放器里会当成「歌词」逐句滚动，前 10 秒全是制作名单，非常吵。
 *
 * ## 判据要保守
 *
 * 只删「明确是元信息」的行，宁可漏删也不要误删歌词：
 * 1. `key: value` 形式且 key 在**已知名单**里（`作词` / `作曲` / `Producer` …）；
 * 2. 整行是版权声明（必须同时出现「未经许可」与「不得/禁止」这类强约束词）；
 * 3. 整行是平台宣传语（`本歌曲来自…`）。
 *
 * 歌词正文里恰好出现「出品：」这种极端情况会被误删 —— 相比把 20 行制作名单
 * 当歌词滚出来，这个代价可以接受。
 *
 * ## 保留什么
 *
 * - `[offset:xxx]` 标签**保留**：它影响时间轴偏移，删了歌词会整体错位；
 * - 只有时间标签的空行**保留**：LRC 解析器用它对齐时间轴。
 */
import { stripLrcTags } from "./lyric-tags";

/**
 * 制作人员名单里常见的 key（已归一化：小写、去空格）。
 *
 * 中英文都收：平台歌词混用两套写法（`Producer : …` / `制作人 : …`）。
 */
const CREDIT_KEYS = new Set([
    // 中文
    "作词", "作曲", "编曲", "词", "曲", "作词人", "作曲人", "词作者", "曲作者",
    "制作人", "制作", "制作统筹", "监制", "监制人", "出品", "出品人", "出品方",
    "发行", "发行方", "发行公司", "唱片公司", "厂牌", "版权", "版权方",
    "混音", "混音师", "母带", "母带工程师", "录音", "录音师", "录音室", "录音棚",
    "和声", "合声", "配唱", "配唱制作人", "吉他", "贝斯", "鼓", "弦乐", "钢琴",
    "统筹", "企划", "策划", "营销", "宣发", "美术", "封面", "设计", "视觉",
    "演唱", "演唱者", "原唱", "歌手", "音乐总监", "制作公司", "音乐制作",
    "人声", "人声编辑", "音频编辑", "后期", "后期制作", "母带工作室",
    // 常见组合写法（拆不开的整词）
    "词曲", "词曲作者", "作词作曲", "出品发行", "制作发行", "混音母带",
    "制作团队", "制作助理", "艺人统筹", "企划统筹", "营销推广", "封面设计",
    "字体设计", "视觉设计", "录音工程", "混音工程",
    // 英文
    "producer", "produced", "composer", "composed", "lyricist", "lyrics", "lyric",
    "arranger", "arranged", "arrangement", "mixing", "mixed", "mix",
    "mastering", "mastered", "master", "recording", "recorded", "recorder",
    "vocals", "vocal", "singer", "artist", "guitar", "bass", "drums", "drum",
    "strings", "piano", "keyboard", "label", "publisher", "publishing",
    "written", "words", "music", "op", "sp", "isrc", "upc", "eancode",
    "background vocal", "backing vocal", "vocal editor", "recording engineer",
]);

/** `key: value`（key 里不允许空格/冒号，最长 14 字符） */
const CREDIT_LINE_RE = /^([^\s:：]{1,14})\s*[:：]\s*(.*)$/;

/** 归一化 key：小写 + 去所有空白 */
function normalizeKey(raw: string): string {
    return raw.replace(/\s+/g, "").toLowerCase();
}

/**
 * 是否是「制作名单」的 key。
 *
 * 支持组合写法：`作词/作曲`、`混音&母带` —— 拆开后每一段都在名单里才算，
 * 避免把 `爱/恨` 这种带斜杠的歌词误判成元信息。
 *
 * @param rawKey 冒号前的原文
 * @returns 是否属于制作名单
 */
function isCreditKey(rawKey: string): boolean {
    const key = rawKey.trim();
    if (CREDIT_KEYS.has(normalizeKey(key))) {
        return true;
    }
    const parts = key
        .split(/[/／&＆、]/)
        .map(normalizeKey)
        .filter(Boolean);
    return parts.length > 1 && parts.every((part) => CREDIT_KEYS.has(part));
}

/**
 * 是否是「制作名单」文本（不含时间标签）。
 *
 * @param text 去掉时间标签后的行内容
 * @returns 是否应整行删除
 */
function isCreditText(text: string): boolean {
    const trimmed = text.trim();
    if (!trimmed) {
        return false;
    }

    const match = CREDIT_LINE_RE.exec(trimmed);
    if (match) {
        // 归一化 / 组合 key 都交给 `isCreditKey`（`Background Vocal` 也走这条）
        if (isCreditKey(match[1])) {
            return true;
        }
    }

    // 英文「Mixed by: 某某」形式（key 里允许空格，所以上面那条正则匹配不到）
    if (/^[a-zA-Z][a-zA-Z\s]{0,30}\bby\s*[:：]/i.test(trimmed)) {
        return true;
    }

    // 版权声明：必须同时出现「未经许可/授权」与「不得/禁止/严禁」这类强约束词，
    // 避免误删歌词正文（比如「未经许可的梦」）。
    if (
        /(未经|未获).{0,8}(许可|授权)/.test(trimmed) &&
        /(不得|禁止|严禁|不可)/.test(trimmed)
    ) {
        return true;
    }
    if (/(版权|著作权).{0,8}(所有|归)/.test(trimmed) || /侵权.{0,4}(必究|自负)/.test(trimmed)) {
        return true;
    }
    // 平台宣传语（短行才删，避免误伤长句歌词）
    if (trimmed.length <= 40 && /^本(歌曲|音乐|曲目).{0,10}(来自|由)/.test(trimmed)) {
        return true;
    }

    return false;
}

/**
 * 清洗歌词：删掉制作名单 / 版权声明行，保留歌词正文与时间轴。
 *
 * @param raw 原始 LRC（可能含时间标签）
 * @returns 清洗后的 LRC；入参为空时返回空串
 */
export function stripLyricCredits(raw?: string | null): string {
    if (!raw) {
        return "";
    }

    const kept: string[] = [];
    for (const line of String(raw).split(/\r?\n/)) {
        const text = stripLrcTags(line);
        // 只有时间标签 / 空行：保留，解析器靠它对齐时间轴
        if (!text.trim()) {
            kept.push(line);
            continue;
        }
        if (isCreditText(text)) {
            continue;
        }
        kept.push(line);
    }

    // 全是名单（没有任何歌词正文）时给出空串，调用方据此继续找下一个来源
    return kept.join("\n");
}

/**
 * 清洗后是否还有「歌词正文」。
 *
 * 只有时间标签的空行不算正文 —— 一份只剩时间轴的 LRC 对用户等于没有歌词。
 *
 * @param raw 原始 LRC
 * @returns 是否还有内容
 */
export function hasLyricContent(raw?: string | null): boolean {
    if (!raw) {
        return false;
    }
    return String(raw)
        .split(/\r?\n/)
        .some((line) => stripLrcTags(line).trim().length > 0);
}
