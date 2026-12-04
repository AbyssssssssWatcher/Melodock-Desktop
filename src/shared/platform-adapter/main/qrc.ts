/**
 * @file QRC（QQ 音乐逐字歌词）解密与解析
 *
 * ## 为什么需要这个文件
 *
 * QQ 音乐的逐字歌词走 `musicu.fcg` 的 `GetPlayLyricInfo` 接口，匿名可用，但返回的
 * `data.lyric` 是**十六进制密文**。解密算法是腾讯改过的 3DES（S 盒 / P 盒与标准
 * DES 不同），自己实现风险高，直接用 `qrc-decoder` 这个已逆向好的库。
 *
 * ## 解密后的形态
 *
 * 不是纯文本，而是 XML：
 *
 * ```xml
 * <QrcInfos>
 *   <LyricInfo LyricCount="1">
 *     <Lyric_1 LyricType="1" LyricContent="[ti:晴天]
 * [ar:周杰伦]
 * [0,2250]晴(0,160)天(160,160) ..."/>
 *   </LyricInfo>
 * </QrcInfos>
 * ```
 *
 * `LyricContent` 里才是 QRC 正文，且 XML 实体会转义（`&quot;` 等），要先 `he.decode`。
 *
 * ## QRC 正文格式
 *
 * ```
 * [行起始ms,行时长ms]字(字起始ms,字时长ms)字(字起始ms,字时长ms)...
 * ```
 *
 * 注意三个坑：
 * 1. 每个字的 `(起始,时长)` 是**绝对毫秒**，不是相对行首 —— 转 `charStarts` 时要做差；
 * 2. 一个 token 可能包含**多个字符**（英文按单词给时间，`Shape(0,476)`），
 *    要按字符数把这段时间均分，才能和「每个字一个下标」的渲染层对齐；
 * 3. 日文歌有 `[kana:...]` 这类非数字 meta 行，其中也带 `(x,y)`，必须按行首正则过滤掉。
 *
 * 翻译不在 QRC 里（`LyricCount` 恒为 1，`trans` 字段另给），所以翻译行仍是行级时间轴。
 */

import he from "he";

/** 解密 QRC 密文（hex）为明文 */
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { decryptQrc: decryptQrcHex } = require("qrc-decoder") as {
    decryptQrc: (encryptedHex: string) => string;
};

/** QRC 的一行 */
export interface IQrcLine {
    /** 行起始毫秒 */
    timeMs: number;
    /** 行持续毫秒 */
    durationMs: number;
    /** 行文本（已去掉尾部空白） */
    text: string;
    /**
     * 每个字符相对行首的起始毫秒，与 `Array.from(text)` 一一对应、单调不减。
     * 渲染层 `charFillBoundary` 直接用它推进边界。
     */
    starts: number[];
}

/** QRC 解析结果 */
export interface IQrcParseResult {
    /** 每行数据 */
    lines: IQrcLine[];
    /** 等价 LRC 文本（`[mm:ss.xxx]` 时间轴，供现有 LyricParser 消费） */
    lrc: string;
}

/** QRC 正文行：`[起始ms,时长ms]内容` */
const QRC_LINE_RE = /^\[(\d+),(\d+)\](.*)$/;

/** 行内的逐字时间戳：`(起始ms,时长ms)` */
const QRC_CHAR_RE = /\((\d+),(\d+)\)/g;

/** XML 里的歌词正文属性（`Lyric_2` 等翻译段不取） */
const QRC_XML_CONTENT_RE = /<Lyric_1\b[^>]*\bLyricContent="([\s\S]*?)"/;

/**
 * 毫秒转 LRC 时间戳 `[mm:ss.xxx]`。
 *
 * 保留三位小数，解析回来（`parseTime`）能精确还原到毫秒，
 * 这样 `charStarts` 按行起始毫秒匹配时不会因为浮点误差对不上。
 *
 * @param ms 毫秒
 */
export function formatQrcLrcTime(ms: number): string {
    const totalSec = Math.max(0, ms) / 1000;
    const minute = Math.floor(totalSec / 60);
    const second = totalSec - minute * 60;
    return `[${String(minute).padStart(2, "0")}:${second.toFixed(3).padStart(6, "0")}]`;
}

/**
 * 解密 QRC 密文。
 *
 * @param hex 接口返回的 `data.lyric`（十六进制）
 * @returns 解密后的 XML 文本
 */
export function decryptQrc(hex: string): string {
    return decryptQrcHex(String(hex ?? "").trim());
}

/**
 * 解析 QRC 正文（不含 XML 外壳）。
 *
 * @param content `[行起始,行时长]字(字起始,字时长)...` 形式的多行文本
 * @returns 行数据（已跳过 meta 行与空行）
 */
export function parseQrcContent(content: string): IQrcLine[] {
    const lines: IQrcLine[] = [];
    for (const rawLine of String(content ?? "").split(/\r?\n/)) {
        const match = QRC_LINE_RE.exec(rawLine.trim());
        if (!match) {
            // meta 行（`[ti:]` / `[kana:]` / `[offset:]`）一律跳过
            continue;
        }
        const timeMs = Number(match[1]);
        const durationMs = Number(match[2]);
        const body = match[3];

        const chars: string[] = [];
        const starts: number[] = [];
        const charRe = new RegExp(QRC_CHAR_RE.source, "g");
        let lastIndex = 0;
        let token: RegExpExecArray | null;

        while ((token = charRe.exec(body))) {
            const chunk = body.slice(lastIndex, token.index);
            lastIndex = charRe.lastIndex;

            const tokenStart = Number(token[1]);
            const tokenDuration = Number(token[2]);
            const tokenChars = Array.from(chunk);
            const charCount = tokenChars.length;
            if (charCount === 0) {
                continue;
            }
            for (let index = 0; index < charCount; index++) {
                chars.push(tokenChars[index]);
                const offset = Math.max(0, tokenStart - timeMs);
                starts.push(offset + Math.round((tokenDuration * index) / charCount));
            }
        }

        // 行尾没有时间戳的残留文本：按行末处理
        const tail = Array.from(body.slice(lastIndex));
        for (const char of tail) {
            chars.push(char);
            starts.push(Math.max(0, durationMs));
        }

        // 去掉尾部空白（LRC 解析器也会 trim，先对齐可以保证 starts 与文本一一对应）
        let end = chars.length;
        while (end > 0 && /\s/.test(chars[end - 1])) {
            end--;
        }
        if (end === 0) {
            continue;
        }

        const text = chars.slice(0, end).join("");
        const charStarts: number[] = [];
        for (let index = 0; index < end; index++) {
            // 保证单调不减：个别行的时间戳会互相重叠
            charStarts.push(
                index === 0
                    ? Math.max(0, starts[index])
                    : Math.max(charStarts[index - 1], starts[index]),
            );
        }

        lines.push({ timeMs, durationMs, text, starts: charStarts });
    }
    return lines;
}

/**
 * 解析解密后的 QRC（自动剥离 XML 外壳）。
 *
 * @param decrypted `decryptQrc` 的输出
 * @returns 行数据 + 等价 LRC
 */
export function parseQrc(decrypted: string): IQrcParseResult {
    const raw = String(decrypted ?? "");
    const xmlMatch = QRC_XML_CONTENT_RE.exec(raw);
    const content = xmlMatch ? he.decode(xmlMatch[1]) : he.decode(raw);
    const lines = parseQrcContent(content);
    return {
        lines,
        lrc: lines
            .map((line) => `${formatQrcLrcTime(line.timeMs)}${line.text}`)
            .join("\n"),
    };
}
