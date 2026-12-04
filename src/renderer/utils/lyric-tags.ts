/**
 * @file renderer/utils/lyric-tags.ts
 * @description
 * 剥离 LRC 行首的「时间标签 / 元信息标签」，拿到纯文本。
 *
 * ## 为什么不能简单地删掉所有 `[...]`
 *
 * 歌词正文里本来就有方括号内容（`[笑]`、`[OS]`、`[Chorus]`），
 * 无差别删除会把它们一起吃掉。这里只认两种标签：
 * - **时间标签**：`[mm:ss]` / `[mm:ss.xx]` / `[hh:mm:ss]`（数字 + 冒号）；
 * - **元信息标签**：`[ti:…]` / `[ar:…]` / `[offset:…]`（字母 key + 冒号）。
 *
 * `[笑]` 既没有数字时间、也没有 `key:`，会被原样保留。
 */

/** 行首的时间标签（可连续多个） */
const LEADING_TIME_TAG_RE = /^\s*(?:\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\])+/;

/** 行首的 LRC 元信息标签（`[ti:标题]` 这类，key 只含字母） */
const LEADING_META_TAG_RE = /^\s*\[[a-zA-Z]{1,12}:[^\]]*\]/;

/**
 * 去掉行首标签，返回纯文本。
 *
 * @param line 一行 LRC
 * @returns 去掉标签后的文本（可能为空串）
 */
export function stripLrcTags(line: string): string {
    let text = line ?? "";
    // 标签可能交替出现（`[ti:x][00:01.00]歌词` / 多个时间标签），最多剥 4 轮
    for (let round = 0; round < 4; round += 1) {
        const next = text.replace(LEADING_TIME_TAG_RE, "").replace(LEADING_META_TAG_RE, "");
        if (next === text) {
            break;
        }
        text = next;
    }
    return text;
}
