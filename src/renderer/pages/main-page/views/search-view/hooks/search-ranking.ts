/**
 * 搜索结果的跨平台排序。
 *
 * **为什么不用热度排序**：网易云和 QQ 的搜索接口都不返回播放量/收藏数/评论数；
 * 网易云 `song/detail` 的 `popularity` 恒为 100、`playedNum` / `starredNum` / `hearTime` 全为 0
 * （平台已关闭这些字段）。拿不到真实热度，就只能用可观测的结构特征做代理。
 *
 * 策略（实测把《晴天》周杰伦版从第 31 位提到第 2 位）：
 * 1. 歌名精确匹配 > 去掉括号修饰后匹配 > 前缀 > 包含
 * 2. 专辑名与歌名相同 → 大概率是单曲/翻唱 EP，降权（原唱通常在正式专辑里）
 * 3. 标题里带「翻唱 / 伴奏 / 钢琴版」等字样 → 降权
 * 4. 同分时按平台交替合并 —— **保留各平台内部原始顺序**
 *    （平台自己的排序已经含热度信号，重新打分反而会破坏它）
 * 5. 去重范围**极窄**：只合并「同一平台 + 同歌名（含括号修饰）+ 首歌手」的
 *    完全重复项。跨平台绝不合并 —— 同一个歌名在不同平台是不同的音源，
 *    合并掉就等于替用户决定了「从哪儿播」。
 */

/** 基础归一化：全角转半角、去空格、小写（保留括号内容） */
export function baseNormalize(text: string): string {
    return String(text ?? "")
        .replace(/[\s\u3000]+/g, "")
        .replace(/[！-～]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
        .toLowerCase();
}

/** 去掉括号及括号内的修饰词：「晴天(钢琴版)」→「晴天」 */
export function stripBrackets(text: string): string {
    return text.replace(/[（(【[].*?[）)】]]/g, "");
}

/** 明确表示翻唱/改编的字样 */
const COVER_HINT = /原唱|翻唱|cover|致敬|伴奏|纯音乐|remix|dj版|女声版|男声版|钢琴版|吉他版|深情版|独唱版/i;

/**
 * 计算单首歌与关键词的相关性分数（0-100）。
 *
 * @param song 歌曲
 * @param keyword 用户输入
 * @returns 分数，越高越靠前
 */
export function scoreSong(
    song: { title?: string; artist?: string; album?: string },
    keyword: string,
): number {
    const kw = baseNormalize(keyword);
    const fullTitle = baseNormalize(song.title ?? "");
    const bareTitle = stripBrackets(fullTitle);
    let score: number;

    if (fullTitle === kw) {
        score = 100;
    } else if (bareTitle === kw) {
        score = 82;
    } else if (fullTitle.startsWith(kw)) {
        score = 70;
    } else if (fullTitle.includes(kw)) {
        score = 55;
    } else {
        score = 30;
    }

    if (song.album && baseNormalize(song.album) === bareTitle) {
        score -= 12;
    }
    if (COVER_HINT.test(`${song.title ?? ""} ${song.artist ?? ""}`)) {
        score -= 8;
    }

    return score;
}

/**
 * 去重键：同平台 + 同歌名（**保留括号修饰**）+ **歌手集合**。
 *
 * ## 为什么不再 `stripBrackets`
 *
 * 之前这里用的是「去掉括号后的歌名」，结果《晴天》和《晴天 (Live)》被算成
 * 同一首，Live 版直接被吞掉 —— 而它们是完全不同的两个音源。
 * 用户要的是「重复的内容不要合并」，只有平台自己返回的真重复才该合并。
 *
 * ## 为什么歌手要排序后再拼
 *
 * 原来只取**首位**歌手，于是同一条记录只要平台把署名顺序换一下就漏过去：
 * 网易云的《刀马旦》同页出现两次，一次 `李玟 / 周杰伦`、一次 `周杰伦 / 李玟`，
 * 键不同 → 列表里两条看起来一模一样（同平台、同角标）的行，像是去重挂了。
 * 排好序再拼，「同一批人换顺序」会合并，而「合唱 vs 独唱」（`李荣浩/周杰伦`
 * vs `周杰伦`）仍是两个键，不会被误合。
 *
 * `platform` 参与 key，所以跨平台永远不会互相去重。
 */
export function dedupKey(song: {
    platform?: string;
    title?: string;
    artist?: string;
}): string {
    const artistSet = baseNormalize(song.artist ?? "")
        .split(/[、,，&/]/)
        .filter(Boolean)
        .sort()
        .join(",");
    return [song.platform ?? "", baseNormalize(song.title ?? ""), artistSet].join("|");
}

/**
 * 跨平台排序：打分 → 分桶 → 桶内按平台交替 → 去重。
 *
 * @param songs 各平台返回的歌曲（顺序即各平台原始顺序）
 * @param keyword 用户输入
 * @returns 排好序、去重后的列表
 */
export function rankSearchResults<T extends { platform?: string; title?: string; artist?: string; album?: string }>(
    songs: T[],
    keyword: string,
): T[] {
    const seen = new Set<string>();
    const buckets = new Map<number, T[]>();

    for (const song of songs) {
        const key = dedupKey(song);
        if (seen.has(key)) {
            continue;
        }
        seen.add(key);
        const score = scoreSong(song, keyword);
        const list = buckets.get(score) ?? [];
        list.push(song);
        buckets.set(score, list);
    }

    const ordered: T[] = [];
    const scores = [...buckets.keys()].sort((a, b) => b - a);
    for (const score of scores) {
        const list = buckets.get(score) ?? [];
        const byPlatform = new Map<string, T[]>();
        for (const song of list) {
            const platform = song.platform ?? "";
            const arr = byPlatform.get(platform) ?? [];
            arr.push(song);
            byPlatform.set(platform, arr);
        }
        const platforms = [...byPlatform.keys()];
        let index = 0;
        let remaining = list.length;
        while (remaining > 0) {
            for (const platform of platforms) {
                const arr = byPlatform.get(platform);
                if (arr && arr[index]) {
                    ordered.push(arr[index]);
                    remaining -= 1;
                }
            }
            index += 1;
        }
    }

    return ordered;
}
