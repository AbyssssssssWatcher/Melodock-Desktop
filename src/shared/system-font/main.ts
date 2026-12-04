/**
 * 系统字体列表
 *
 * 播放页的歌词字体要能从本机已安装的字体里选。
 *
 * 做法：主进程读 Windows 字体注册表，拿到的是**字体族名**（多为英文，
 * 如 "Microsoft YaHei"）。为了让下拉框里的人能看懂，这里再配一张常见的
 * 「英文名 → 中文名」映射；CSS 里仍然用英文名（中英文名浏览器都认，
 * 但英文名在跨语言环境下更稳）。
 */

import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** 字体项 */
export interface ISystemFont {
    /** 传给 CSS 的字体族名（英文优先） */
    value: string;
    /** 给人看的名字（中文优先） */
    label: string;
    /** 是否含中文字形 */
    cjk: boolean;
}

/** 常见 Windows 字体的中英文对照 */
const FONT_LABELS: Record<string, string> = {
    "microsoft yahei": "微软雅黑",
    "microsoft yahei ui": "微软雅黑 UI",
    "microsoft jhenghei": "微软正黑体",
    "microsoft jhenghei ui": "微软正黑体 UI",
    simsun: "宋体",
    nsimsun: "新宋体",
    simhei: "黑体",
    simkai: "楷体",
    kaiti: "楷体",
    simfang: "仿宋",
    fangsong: "仿宋",
    "dengxian": "等线",
    "microsoft sans serif": "微软雅黑（旧）",
    "pingfang sc": "苹方",
    "source han sans sc": "思源黑体",
    "source han serif sc": "思源宋体",
    "noto sans sc": "思源黑体",
    "noto serif sc": "思源宋体",
    "fzshuti": "方正舒体",
    "fzyaoti": "方正姚体",
    "stxihei": "华文细黑",
    "stkaiti": "华文楷体",
    "stsong": "华文宋体",
    "stfangsong": "华文仿宋",
    "stzhongsong": "华文中宋",
    "lisu": "隶书",
    "youyuan": "幼圆",
    segoeui: "Segoe UI",
    arial: "Arial",
    "times new roman": "Times New Roman",
    calibri: "Calibri",
    consolas: "Consolas",
    "cascadia code": "Cascadia Code",
    "cascadia mono": "Cascadia Mono",
};

/** 明显不是给人读歌词用的字体，直接排除 */
const EXCLUDE_PATTERN = /^(Wingdings|Webdings|Marlett|Symbol|MT Extra|Bookshelf|MS Outlook|MS Reference)/i;

/** 缓存 */
let cachedFonts: ISystemFont[] | null = null;

/**
 * 判断字体名是否含中文字形。
 *
 * 判据：映射表里标了中文名，或者名字自身含 CJK 字符，或者属于已知中文字体。
 *
 * @param name 字体族名
 * @returns 是否可能支持中文
 */
function isCjkFont(name: string): boolean {
    const lower = name.toLowerCase();
    if (FONT_LABELS[lower] && /[\u4e00-\u9fa5]/.test(FONT_LABELS[lower])) {
        return true;
    }
    if (/[\u4e00-\u9fa5]/.test(name)) {
        return true;
    }
    return /yahei|jhenghei|simsun|simhei|kaiti|fangsong|dengxian|pingfang|han sans|han serif|noto sans sc|noto serif sc|stxihei|stkaiti|stsong|lisu|youyuan/i.test(
        name,
    );
}

/**
 * 从注册表读字体族名。
 *
 * @returns 字体名列表；失败返回空数组
 */
async function readFontsFromRegistry(): Promise<string[]> {
    try {
        const { stdout } = await execFileAsync("reg", [
            "query",
            "HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts",
        ]);
        const names = new Set<string>();
        for (const line of stdout.split(/\r?\n/)) {
            const match = line.match(/^\s{4}(.+?)\s+REG_SZ\s+(.+)$/);
            if (!match) {
                continue;
            }
            // "Microsoft YaHei & Microsoft YaHei UI (TrueType)" → 去掉后缀与 "&" 别名
            const raw = match[1]
                .replace(/\s*\((TrueType|OpenType|Type)[^)]*\)\s*$/i, "")
                .split("&")[0]
                .trim();
            if (raw) {
                names.add(raw);
            }
        }
        return [...names];
    } catch {
        return [];
    }
}

/**
 * 扫字体目录（退化方案）。
 *
 * @returns 字体文件名列表
 */
async function readFontsFromDir(): Promise<string[]> {
    try {
        const fontDir = path.join(process.env.WINDIR ?? "C:\\Windows", "Fonts");
        const files = await readdir(fontDir);
        return files
            .filter((file) => /\.(ttf|otf|ttc)$/i.test(file))
            .map((file) => file.replace(/\.(ttf|otf|ttc)$/i, ""));
    } catch {
        return [];
    }
}

/**
 * 拿系统已安装字体。
 *
 * 结果里中文排前面，方便直接选；同时标出是否支持中文。
 *
 * @returns 字体列表
 */
export async function listSystemFonts(): Promise<ISystemFont[]> {
    if (cachedFonts) {
        return cachedFonts;
    }

    let names = await readFontsFromRegistry();
    if (!names.length) {
        names = await readFontsFromDir();
    }

    const fonts: ISystemFont[] = [];
    const seen = new Set<string>();
    for (const name of names) {
        const key = name.toLowerCase();
        if (seen.has(key) || EXCLUDE_PATTERN.test(name)) {
            continue;
        }
        seen.add(key);
        fonts.push({
            value: name,
            label: FONT_LABELS[key] ?? name,
            cjk: isCjkFont(name),
        });
    }

    // 中文优先，其次按名字排序
    fonts.sort((a, b) => {
        if (a.cjk !== b.cjk) {
            return a.cjk ? -1 : 1;
        }
        return a.label.localeCompare(b.label, "zh-Hans-CN");
    });

    cachedFonts = fonts;
    return fonts;
}
