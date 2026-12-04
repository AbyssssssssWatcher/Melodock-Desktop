/**
 * 验证搜索结果排序策略（v2：括号修饰词降权 + 去重）。
 * 用完可删。
 */
import { searchAllPlatforms } from "../src/shared/platform-adapter/main";
import type { IRemoteSong } from "../src/shared/platform-adapter/main/types";

/** 基础归一化：全角转半角、去空格、小写（**保留括号内容**） */
function baseNormalize(text: string): string {
    return String(text ?? "")
        .replace(/[\s\u3000]+/g, "")
        .replace(/[！-～]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
        .toLowerCase();
}

/** 去掉括号及括号内的修饰词 */
function stripBrackets(text: string): string {
    return text.replace(/[（(【\[].*?[）)】\]]/g, "");
}

/**
 * 相关性打分（0-100）。
 *
 * 拿不到热度数据（两家搜索接口都不返回播放量/收藏数/评论数，
 * 网易云 detail 的 popularity 恒为 100、playedNum 全 0），
 * 所以用「歌名匹配结构 + 翻唱特征」作为可观测的代理信号。
 */
function scoreSong(song: IRemoteSong, keyword: string): number {
    const kw = baseNormalize(keyword);
    const fullTitle = baseNormalize(song.title);
    const bareTitle = stripBrackets(fullTitle);
    let score = 0;

    if (fullTitle === kw) {
        // 歌名与关键词完全一致，没有任何修饰
        score = 100;
    } else if (bareTitle === kw) {
        // 去掉括号修饰后一致：「晴天(钢琴版)」这类变体
        score = 82;
    } else if (fullTitle.startsWith(kw)) {
        score = 70;
    } else if (fullTitle.includes(kw)) {
        score = 55;
    } else {
        score = 30;
    }

    // 专辑名与歌名相同 → 大概率是单曲/翻唱 EP（原唱通常在正式专辑里）
    if (song.album && baseNormalize(song.album) === bareTitle) {
        score -= 12;
    }

    // 明确是翻唱/伴奏/改编的字样
    if (/原唱|翻唱|cover|致敬|伴奏|纯音乐|remix|dj版|女声版|男声版|钢琴版|吉他版/i.test(song.title)) {
        score -= 8;
    }

    return score;
}

/** 去重键：同平台 + 同歌名（去修饰）+ 同歌手 视为同一条 */
function dedupKey(song: IRemoteSong): string {
    return [
        song.platform,
        stripBrackets(baseNormalize(song.title)),
        baseNormalize(song.artist).split(/[、,，&/]/)[0] ?? "",
    ].join("|");
}

async function main() {
    const keyword = process.argv[2] || "晴天";
    const results = await searchAllPlatforms(keyword, 1);

    const all: Array<{ song: IRemoteSong; score: number }> = [];
    const seen = new Set<string>();
    for (const result of results) {
        for (const song of result.songs) {
            const key = dedupKey(song);
            if (seen.has(key)) continue;
            seen.add(key);
            all.push({ song, score: scoreSong(song, keyword) });
        }
    }

    // 按分数分桶，桶内按平台交替，避免一个平台霸屏
    const buckets = new Map<number, IRemoteSong[]>();
    for (const item of all) {
        const list = buckets.get(item.score) ?? [];
        list.push(item.song);
        buckets.set(item.score, list);
    }

    const ordered: IRemoteSong[] = [];
    const scores = [...buckets.keys()].sort((a, b) => b - a);
    for (const score of scores) {
        const list = buckets.get(score) ?? [];
        const byPlatform = new Map<string, IRemoteSong[]>();
        for (const song of list) {
            const arr = byPlatform.get(song.platform) ?? [];
            arr.push(song);
            byPlatform.set(song.platform, arr);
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

    console.log(`关键词「${keyword}」排序后前 15 条（去重后共 ${ordered.length} 条）：\n`);
    ordered.slice(0, 15).forEach((song, i) => {
        console.log(
            `${String(i + 1).padStart(2)}. [${song.platform}] ${song.title} — ${song.artist}  专辑《${song.album ?? "-"}》 (${scoreSong(song, keyword)}分)`,
        );
    });

    const firstJay = ordered.findIndex((s) => /周杰伦/.test(s.artist));
    console.log(`\n周杰伦版本位置：第 ${firstJay + 1} 条`);
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
