const timeReg = /\[[\d:.]+\]/g;
const metaReg = /\[(.+):(.+)\]/g;

type LyricMeta = Record<string, any>;

/** base-60 累乘：把按冒号切开的各段换算成秒（`mm:ss` / `h:mm:ss` 的标准算法）。 */
function accumulateBase60(parts: string[]): number {
    let result = 0;
    for (let i = 0; i < parts.length; ++i) {
        const n = Number(parts[i]);
        if (!Number.isFinite(n)) {
            return 0;
        }
        result = result * 60 + n;
    }
    return result;
}

/**
 * 三段冒号时间戳的解读模式：
 * - `"hms"`：`h:mm:ss`（小时*3600 + 分*60 + 秒）
 * - `"centisecond"`：`mm:ss:cc`（分*60 + 秒 + 厘秒/100，冒号当小数点）
 * - `"auto"`：逐 token 猜测（末段 > 59 视为厘秒，否则按 h:mm:ss；仅用于单独调用，
 *   解析整份歌词时由 `parseLyricImpl` 按文件级模式显式传入）
 */
export type ThreeSegmentMode = "auto" | "hms" | "centisecond";

/**
 * 解析**单个时间戳的内层串**（不含左右方括号）为「秒」。
 *
 * 为什么需要它：有的歌词不是标准 `[mm:ss.xx]`，`parseTime` 若一律 base-60 累乘会算错。
 * 已有两类真实形态：
 * 1. **标准 `mm:ss.xx` / `mm:ss`**（两段，小数点分隔厘秒）—— base-60，天然正确。
 * 2. **`mm:ss:cc`（三段、冒号当小数点用）**—— 网易云部分歌词（如《ドゥーマー》
 *    `wy:2737471087` 的 `[00:07:36]`/`[02:25:49]`）第三段是厘秒。旧实现当 `h:mm:ss`
 *    会得到 456s / 8749s（145 分钟）→ 歌词不滚动、跳转时间几百分钟。
 *
 * 三段无小数点时 `h:mm:ss` 与 `mm:ss:cc` **在单 token 层面无法区分**（`[01:02:03]`
 * 既可能是 1 时 2 分 3 秒，也可能是 1 分 2 秒 3 厘秒）。因此**解析整份歌词**时由
 * `parseLyricImpl` 先做一次**文件级消歧**再显式传入模式（见 `detectThreeSegmentMode`）：
 * 全文件只要出现任一个「三段且末段 > 59」（秒不可能 ≥ 60，只可能是厘秒）→ 判为
 * `mm:ss:cc`；否则三段无小数一律按 `h:mm:ss`。这样标准 `[01:02:03]`=3723s 不被误判，
 * 而《ドゥーマー》这类厘秒歌词整体按厘秒解读。
 *
 * 单独调用 `parseTimeToken(inner)`（如单测）时默认 `"auto"`：末段 > 59 视为厘秒，
 * 否则按 `h:mm:ss`。需要确定语义时显式传模式。
 *
 * 其余：单段纯数字 `> 1000` 视为毫秒（`[123456]`→123.456s）、否则按秒（`[999]`→999s）；
 * 两段 `[mm:ss]`/`[mm:ss.xx]` 不变；`h:mm:ss.xx`（末段带点）按 h:mm:ss；非法/空 → 0。
 */
export function parseTimeToken(
    inner: string,
    threeSegmentMode: ThreeSegmentMode = "auto",
): number {
    let raw = (inner ?? "").trim();
    // 容错：允许误传带方括号的整段（正常走 parseTime 时已由 slice 去掉）
    if (raw.startsWith("[")) {
        raw = raw.slice(1);
    }
    if (raw.endsWith("]")) {
        raw = raw.slice(0, -1);
    }
    raw = raw.trim();

    if (raw === "") {
        return 0;
    }

    // 1) 单段纯数字：无冒号、无小数点
    if (!raw.includes(":") && !raw.includes(".")) {
        if (/^\d+$/.test(raw)) {
            const n = Number(raw);
            // > 1000 视为毫秒戳（单段纯数字秒极少超过 1000，且这里优先兼容毫秒歌词）
            return n > 1000 ? n / 1000 : n;
        }
        const n = Number(raw);
        return Number.isFinite(n) ? n : 0;
    }

    const parts = raw.split(":");

    // 2) 两段 mm:ss(.xx)：base-60 天然正确
    if (parts.length === 2) {
        return accumulateBase60(parts);
    }

    // 3) 三段：h:mm:ss(.xx) 与 mm:ss:cc 的歧义消解
    if (parts.length === 3) {
        const [h, m, s] = parts;
        const hNum = Number(h);
        const mNum = Number(m);
        const sNum = Number(s);
        if (
            !Number.isFinite(hNum) ||
            !Number.isFinite(mNum) ||
            !Number.isFinite(sNum)
        ) {
            return 0;
        }
        // 末段带点：确定是秒的小数（`h:mm:ss.xx`），按 h:mm:ss 处理
        if (s.includes(".")) {
            return hNum * 3600 + mNum * 60 + sNum;
        }
        // 三段无小数：按文件级模式决定 h:mm:ss 还是 mm:ss:cc
        const isCentisecond =
            threeSegmentMode === "centisecond" ||
            (threeSegmentMode === "auto" && sNum > 59);
        if (isCentisecond) {
            return hNum * 60 + mNum + sNum / 100;
        }
        return hNum * 3600 + mNum * 60 + sNum;
    }

    // 4) 其它段数：退化 base-60 累乘（如单段带小数点 `12.34`）
    return accumulateBase60(parts);
}

interface IOptions {
    musicItem?: IMusic.IMusicItem;
    translation?: string;
    /**
     * 逐字时间轴（QQ 音乐 QRC）。
     *
     * 按「行起始毫秒」匹配而不是按行序号：解析器会按时间排序、也会删掉制作名单行，
     * 行序号会错位，时间戳不会。
     */
    charStarts?: Array<{ timeMs: number; starts: number[] }>;
}

export interface IParsedLrcItem {
    /** 时间 s */
    time: number;
    /** 歌词 */
    lrc: string;
    /** 翻译 */
    translation?: string;
    /** 位置 */
    index: number;
    /** 该行每个字符的起始毫秒（相对行首），只有逐字歌词才有 */
    charStarts?: number[];
}

export default class LyricParser {
    private _musicItem?: IMusic.IMusicItem;

    private meta: LyricMeta;
    private lrcItems: Array<IParsedLrcItem>;

    private lastSearchIndex = 0;

    public hasTranslation = false;

    get musicItem() {
        return this._musicItem;
    }

    constructor(raw: string, options?: IOptions) {
    // init
        this._musicItem = options?.musicItem;
        let translation = options?.translation;
        if (!raw && translation) {
            raw = translation;
            translation = undefined;
        }

        const { lrcItems, meta } = this.parseLyricImpl(raw);
        this.meta = meta;
        this.lrcItems = lrcItems;

        if (translation) {
            this.hasTranslation = true;
            const transLrcItems = this.parseLyricImpl(translation).lrcItems;

            // 2 pointer
            let p1 = 0;
            let p2 = 0;

            while (p1 < this.lrcItems.length) {
                const lrcItem = this.lrcItems[p1];
                while (
                    transLrcItems[p2].time < lrcItem.time &&
          p2 < transLrcItems.length - 1
                ) {
                    ++p2;
                }
                if (transLrcItems[p2].time === lrcItem.time) {
                    lrcItem.translation = transLrcItems[p2].lrc;
                } else {
                    lrcItem.translation = "";
                }

                ++p1;
            }
        }

        // 逐字时间轴按「行起始毫秒」挂到对应行（没有逐字数据的行保持 undefined）
        if (options?.charStarts?.length) {
            const timeline = new Map<number, number[]>();
            for (const item of options.charStarts) {
                if (item.starts?.length) {
                    timeline.set(Math.round(item.timeMs), item.starts);
                }
            }
            if (timeline.size) {
                for (const lrcItem of this.lrcItems) {
                    const starts = timeline.get(Math.round(lrcItem.time * 1000));
                    if (starts) {
                        lrcItem.charStarts = starts;
                    }
                }
            }
        }
    }

    getPosition(position: number): IParsedLrcItem | null {
        position = position - (this.meta?.offset ?? 0);
        let index;
        /** 最前面 */
        if (!this.lrcItems[0] || position < this.lrcItems[0].time) {
            this.lastSearchIndex = 0;
            return null;
        }
        for (
            index = this.lastSearchIndex;
            index < this.lrcItems.length - 1;
            ++index
        ) {
            if (
                position >= this.lrcItems[index].time &&
        position < this.lrcItems[index + 1].time
            ) {
                this.lastSearchIndex = index;
                return this.lrcItems[index];
            }
        }

        for (index = 0; index < this.lastSearchIndex; ++index) {
            if (
                position >= this.lrcItems[index].time &&
        position < this.lrcItems[index + 1].time
            ) {
                this.lastSearchIndex = index;
                return this.lrcItems[index];
            }
        }

        index = this.lrcItems.length - 1;
        this.lastSearchIndex = index;
        return this.lrcItems[index];
    }

    getLyricItems() {
        return this.lrcItems;
    }

    getMeta() {
        return this.meta;
    }

    toString(options?: {
        withTimestamp?: boolean;
        type?: "raw" | "translation";
    }) {
        const { type = "raw", withTimestamp = true } = options || {};

        if (withTimestamp) {
            return this.lrcItems
                .map(
                    (item) =>
                        `${this.timeToLrctime(item.time)} ${
                            type === "raw" ? item.lrc : item.translation
                        }`,
                )
                .join("\r\n");
        } else {
            return this.lrcItems
                .map((item) => (type === "raw" ? item.lrc : item.translation))
                .join("\r\n");
        }
    }

    /** [xx:xx.xx] => x s（详见 `parseTimeToken`：兼容 `mm:ss:cc` 冒号厘秒、单段毫秒等） */
    private parseTime(
        timeStr: string,
        threeSegmentMode: ThreeSegmentMode,
    ): number {
        return parseTimeToken(
            timeStr.slice(1, timeStr.length - 1),
            threeSegmentMode,
        );
    }

    /**
     * 文件级消歧：扫描全文件时间 token，决定「三段无小数」按 `h:mm:ss` 还是 `mm:ss:cc`。
     *
     * 判据：只要出现任一个「三段且末段 > 59」（秒不可能 ≥ 60，只可能是厘秒）→
     * `centisecond`（整份按 `mm:ss:cc`，如《ドゥーマー》`[00:14:66]`/`[00:21:75]`）；
     * 否则 → `hms`（标准 `[01:02:03]` 仍按 1 时 2 分 3 秒）。
     * 两段 / 单段 / 末段带点的 token 不参与判定。
     */
    private detectThreeSegmentMode(rawTimes: string[]): ThreeSegmentMode {
        for (const token of rawTimes) {
            const inner = token.slice(1, token.length - 1).trim();
            const parts = inner.split(":");
            if (parts.length !== 3) {
                continue;
            }
            const last = parts[2];
            if (last.includes(".")) {
                continue;
            }
            const lastNum = Number(last);
            if (Number.isFinite(lastNum) && lastNum > 59) {
                return "centisecond";
            }
        }
        return "hms";
    }
    /** x s => [xx:xx.xx] */
    private timeToLrctime(sec: number) {
        const min = Math.floor(sec / 60);
        sec = sec - min * 60;
        const secInt = Math.floor(sec);
        const secFloat = sec - secInt;
        return `[${min.toFixed(0).padStart(2, "0")}:${secInt
            .toString()
            .padStart(2, "0")}.${secFloat.toFixed(2).slice(2)}]`;
    }

    private parseMetaImpl(metaStr: string) {
        if (metaStr === "") {
            return {};
        }
        const metaArr = metaStr.match(metaReg) ?? [];
        const meta: any = {};
        let k, v;
        for (const m of metaArr) {
            k = m.substring(1, m.indexOf(":"));
            v = m.substring(k.length + 2, m.length - 1);
            if (k === "offset") {
                meta[k] = +v / 1000;
            } else {
                meta[k] = v;
            }
        }
        return meta;
    }

    private parseLyricImpl(raw: string) {
        raw = raw.trim();
        const rawLrcItems: Array<IParsedLrcItem> = [];
        const rawLrcs = raw.split(timeReg) ?? [];
        const rawTimes = raw.match(timeReg) ?? [];
        const len = rawTimes.length;

        const meta = this.parseMetaImpl(rawLrcs[0].trim());
        rawLrcs.shift();

        // 文件级消歧：三段无小数点时间戳整份统一按 h:mm:ss 或 mm:ss:cc 解读
        const threeSegmentMode = this.detectThreeSegmentMode(rawTimes);

        let counter = 0;
        let j, lrc;
        for (let i = 0; i < len; ++i) {
            counter = 0;
            while (rawLrcs[0] === "") {
                ++counter;
                rawLrcs.shift();
            }
            lrc = rawLrcs[0]?.trim?.() ?? "";
            for (j = i; j < i + counter; ++j) {
                rawLrcItems.push({
                    time: this.parseTime(rawTimes[j], threeSegmentMode),
                    lrc,
                    index: j,
                });
            }
            i += counter;
            if (i < len) {
                rawLrcItems.push({
                    time: this.parseTime(rawTimes[i], threeSegmentMode),
                    lrc,
                    index: j,
                });
            }
            rawLrcs.shift();
        }
        let lrcItems = rawLrcItems.sort((a, b) => a.time - b.time);
        if (lrcItems.length === 0 && raw.length) {
            lrcItems = raw.split("\n").map((_, index) => ({
                time: 0,
                lrc: _,
                index,
            }));
        }

        return {
            lrcItems,
            meta,
        };
    }
}
