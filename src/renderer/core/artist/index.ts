/**
 * @file renderer/core/artist/index.ts
 * @description
 * 「点歌手名 → 进歌手页」的唯一入口。
 *
 * ## 为什么需要这一层
 *
 * 全站（歌曲列表、播放栏、详情面板、搜索页…）只有**歌手名字符串**，没有歌手 id。
 * 而歌手页需要 `platform + id` 才能拉数据 —— 中间必须有一次「按名字搜歌手」。
 *
 * 这一层把这件事收口成两个纯函数 + 一个带缓存的异步解析：
 * 1. `splitArtistDisplayNames`：`"周杰伦 / 方文山"` → `["周杰伦","方文山"]`（**保留原名**）；
 * 2. `resolveArtist`：按 `tx → kw → wy` 优先级搜索，返回第一个名字对得上的结果；
 * 3. `buildArtistPath`：拼歌手页路由（名字走 query，刷新后仍能先渲染标题）。
 *
 * ## 平台优先级
 *
 * 用户明确指定：**QQ 音乐 > 酷我 > 网易云**。
 * 依据是实测：`tx` 是唯一同时有「简介 + 歌手写真大图 + 真热度排序」的平台，
 * `kw` 没有简介、排序参数无效（默认即热门），`wy` 没有简介也没有粉丝数。
 *
 * 所以哪怕当前这首歌来自网易云，点歌手名也会先去 QQ 音乐找 —— 拿到的页面更好看。
 * 找不到再依次降级。
 *
 * ## 为什么不做「预解析」
 *
 * 列表里可能有几百行、几百个歌手。hover 时批量预解析会打出一堆请求（还可能触发风控）。
 * 这里只在**点击那一刻**解析，并且按名字做进程内缓存 —— 同一个歌手点第二次是同步命中。
 */

import type {
    IRemoteArtistBrief,
    SheetPlatform,
} from "@shared/platform-adapter/main/types";
import PlatformAdapter from "@shared/platform-adapter/renderer";

/** 歌手数据源优先级（用户指定：QQ 音乐 > 酷我 > 网易云） */
export const ARTIST_PLATFORM_PRIORITY: SheetPlatform[] = ["tx", "kw", "wy", "kg"];

/**
 * 可以做「歌手搜索」的平台集合。
 *
 * 与 `SheetPlatform` 联合类型一一对应 —— 这里维护的是一份**运行时可用的白名单**，
 * 因为调用方拿到的几乎都是 `IMusic.IMusicItem.platform`（类型是 `string`，
 * 还可能是插件平台名）。`ArtistLink` 的 `platform` prop 要的是窄化后的
 * `SheetPlatform`，中间必须过一次运行时校验，不能直接 `as` ——
 * 插件平台的 key 一旦被当成 `SheetPlatform` 传下去，桥那边会走错分支。
 */
const SHEET_PLATFORM_SET = new Set<string>(["wy", "tx", "kg", "kw", "qishui", "bodian"]);

/**
 * 类型守卫：把 `string` 收窄成 `SheetPlatform`。
 *
 * @param value 任意平台标识（通常来自 `musicItem.platform`）
 * @returns 是内置平台返回 `true`
 */
export function isSheetPlatform(value?: string | null): value is SheetPlatform {
    return typeof value === "string" && SHEET_PLATFORM_SET.has(value);
}

/**
 * 把 `string` 平台标识转成 `SheetPlatform | undefined`（窄化版）。
 *
 * 单独抽出来是因为调用点几乎都是 `platform={...}` 这种内联写法：
 * 写成 `isSheetPlatform(x) ? x : undefined` 时 TypeScript 对**可选链表达式**
 * （`musicItem?.platform`）的窄化不稳定，容易逼出 `as`；用函数返回则干净且类型确定。
 *
 * @param value 任意平台标识
 * @returns 内置平台原样返回，其它一律 `undefined`
 */
export function toSheetPlatform(value?: string | null): SheetPlatform | undefined {
    return isSheetPlatform(value) ? value : undefined;
}

/** 解析结果：够拼路由 + 够先渲染标题/头像 */
export interface IResolvedArtist {
    platform: SheetPlatform;
    id: string;
    name: string;
    avatar?: string;
}

/**
 * 歌手分隔符。**故意不用 `normalize.ts` 的 `splitArtists`**：
 * 那个函数服务的是去重口径，会顺手把括号内容、`feat.`、重音全清掉；
 * 这里要做的是「拿原名去平台上搜」，清掉就搜不到了。
 */
const DISPLAY_SEPARATORS = /\s*[/／、,，&＆;；×✕]\s*|\s+vs\.?\s+|\s+feat\.?\s+|\s+ft\.?\s+/i;

/** 把展示用的歌手串拆成独立名字（保留原样，只 trim + 去空） */
export function splitArtistDisplayNames(artist?: string | null): string[] {
    if (!artist) {
        return [];
    }
    const seen = new Set<string>();
    const names: string[] = [];
    for (const raw of artist.split(DISPLAY_SEPARATORS)) {
        const name = raw.trim();
        if (!name || seen.has(name)) {
            continue;
        }
        seen.add(name);
        names.push(name);
    }
    return names;
}

/**
 * 名字对比用的归一化：只做「大小写 + 空白 + 全半角括号」三件事。
 *
 * 不做去括号内容 —— `Beyond` 和 `Beyond (黄家驹)` 在平台上确实可能是同一个歌手，
 * 但把括号删掉会把 `周杰伦（ Jay ）` 这种也归一成 `周杰伦`，反而容易误配到别人。
 * 这里只用它判断「搜索结果里哪一条才是我们要的」。
 */
export function normalizeForMatch(name: string): string {
    return name
        .replace(/[\s\u3000]+/g, "")
        .replace(/[（]/g, "(")
        .replace(/[）]/g, ")")
        .replace(/[【]/g, "[")
        .replace(/[】]/g, "]")
        .toLowerCase();
}

/**
 * 「名字包含关键词」的候选子集。
 *
 * 归一化后 `候选名.includes(关键词)` —— 用来解决「平台把正规艺人的名字写成
 * 带注记的形式」这类问题：实测 QQ 音乐搜 `宇多田ヒカル` 会返回
 * `宇多田光 (宇多田ヒカル)`，归一化后**不等于**关键词（不等于 → 精确匹配集合为空），
 * 但它**包含**关键词，所以能进这个子集。
 *
 * ## 已知残余：关键词是别人名字的**后缀**时会命中错人
 *
 * 实测酷我：搜 `冠佑`（五月天鼓手）时，平台索引里没有这个歌手，返回的是
 * `亿轩_Kingston / 刘冠佑 / 段星星 / 连淮伟 / LISA` —— `刘冠佑`（另一个艺人）
 * 包含「冠佑」，于是走了「无精确同名 → 取首条」这条路，进了别人的页面。
 *
 * **不做启发式修补**，因为两条修补路都会误杀正常案例：
 * - 「长度 ≤ 2 只认精确同名」会杀掉 `阿信` → `五月天 阿信`（2 个字，靠包含命中，是对的）；
 * - 「前缀匹配优先」区分不了 `刘冠佑`（前缀不匹配）和 `五月天 阿信`（后缀匹配），两者结构一样。
 *
 * 这就是「用不可信信号加启发式」的老坑。宁可留这个残余：它只在
 * 「平台根本没有这个歌手、且有别人的名字恰好包含它」时出现，概率低；
 * 而误杀会让 `阿信` 这种高频歌手直接不可点。
 */
function pickNameRelated(target: string, candidates: IRemoteArtistBrief[]): IRemoteArtistBrief[] {
    const want = normalizeForMatch(target);
    if (!want) {
        return [];
    }
    return candidates.filter((item) => normalizeForMatch(item.name).includes(want));
}

/**
 * 在候选里按 `精确同名 → 别名 → 首条` 挑一个。**顺序始终沿用平台给的顺序。**
 *
 * ## 为什么多个精确同名也不排序
 *
 * 一度想按 `songCount` 挑「更像真人」的那个，实测被两个反例打穿：
 * - 搜 `玛莎`（五月天成员）：平台首条是真歌手（5 首），后面还挂着一个同名幽灵号，
 *   而幽灵号报 **27 首**（QQ 音乐的 `songNum` 对死号能报到 833，纯属垃圾值）；
 *   按歌曲数排会把用户送进幽灵号；
 * - 搜 `Taylor`：`Taylor Swift`(1214) 与 `James Taylor`(1796) 都在，
 *   按歌曲数排会选出一个名字都不相等的。
 *
 * 结论：**「歌曲数」不是可信信号，任何按数量重排都会制造新的错配。**
 * 平台的相关性排序（26 条 tx + 12 条 kw 全量验证，首条即本人）比任何启发式都准。
 *
 * 那「同名空壳号」怎么办？交给**歌手页兜底**：拿到的 `name` 为空就显示
 * 「该歌手暂无资料」，一次点击的事，比在几百行列表里赌一把便宜得多。
 */
function pickByTier(
    target: string,
    candidates: IRemoteArtistBrief[],
): IRemoteArtistBrief | undefined {
    if (!candidates.length) {
        return undefined;
    }
    const want = normalizeForMatch(target);

    const exactMatches = candidates.filter((item) => normalizeForMatch(item.name) === want);
    if (exactMatches.length) {
        // 多个同名时取平台首条 —— 不按歌曲数、不按任何启发式重排
        return exactMatches[0];
    }

    const byAlias = candidates.find((item) =>
        (item.alias ?? []).some((alias) => normalizeForMatch(alias) === want),
    );
    if (byAlias) {
        return byAlias;
    }

    return candidates[0];
}

/**
 * 在候选里挑「最像目标」的那一条。
 *
 * ## 两件事，只做这两件
 *
 * 1. **按名字相关性收窄**：只留归一化后「包含关键词」的候选 —— 这一条能顺手挡掉
 *    「搜 `邱凯伟` 时混进来的 `周杰伦`」这类无关大牌；
 * 2. 在存活项里按 **精确同名 → 别名 → 首条** 挑，**顺序完全沿用平台**。
 *
 * 名字全都对不上时（平台把正规艺人写成带注记的形式，或者繁简/全半角有差异），
 * 别名还有一次机会；再不行，**只在唯一候选时接受**，多条一律返回 `undefined`。
 *
 * ## 为什么最后一步是「不猜」
 *
 * 早期实现无论什么情况都 `return candidates[0]`。后果是用户点
 * 「周杰伦 / 杨瑞代」这种没拆干净的串时，平台照样返回一堆人，页面照样打开，
 * **只是歌手换了个人** —— 这种错配比「点了没反应」恶劣得多，用户还会以为是数据错了。
 * 宁可返回空让上层降级到下一家平台（最后弹一句「没找到」），也不进错门。
 *
 * ## 为什么这里不剔「空壳号」
 *
 * 试过按歌曲数剔（子集内最大值的 10% 作为下限），被 `玛莎` 那个反例推翻 ——
 * 幽灵号报的歌曲数比真歌手还高，阈值判定反而是帮凶。空壳交给歌手页兜底
 * （`name === ""` → 「暂无资料」），那里是确定性的，不赌。
 */
export function pickBestArtist(
    target: string,
    candidates: IRemoteArtistBrief[],
): IRemoteArtistBrief | undefined {
    if (!candidates.length) {
        return undefined;
    }

    const matched = pickNameRelated(target, candidates);
    if (matched.length) {
        return pickByTier(target, matched);
    }

    /**
     * 名字全都对不上时，**别名还有一次机会**。
     *
     * 这是 `Jay Chou` / `A-Mei` 这类场景：平台返回的候选名全是中文名，
     * 归一化后谁都不包含关键词，但其中一条的 `alias` 正好是它。
     */
    const want = normalizeForMatch(target);
    const byAlias = candidates.find((item) =>
        (item.alias ?? []).some((alias) => normalizeForMatch(alias) === want),
    );
    if (byAlias) {
        return byAlias;
    }

    // 没有任何候选的名字和关键词有包含关系，别名也不沾边：唯一候选才接受，多条不猜
    if (candidates.length === 1) {
        return candidates[0];
    }
    return undefined;
}

/**
 * 进程内缓存。`null` 表示「确认搜不到」，也要缓存 ——
 * 否则用户反复点同一个查不到的歌手，会反复打三个平台的请求。
 */
const resolvedCache = new Map<string, IResolvedArtist | null>();
/** 同一歌手的并发点击只发一次请求（连点两下不会打两轮） */
const inflightCache = new Map<string, Promise<IResolvedArtist | null>>();

/** 测试用：清空缓存（生产不调用） */
export function __clearArtistResolveCache(): void {
    resolvedCache.clear();
    inflightCache.clear();
}

/** 平台搜索单次返回条数：5 条足够覆盖「首条是目标」的情况，再多人就慢 */
const SEARCH_LIMIT = 5;

/**
 * **页签解析**时每个平台要多少条候选。
 *
 * 比 {@link SEARCH_LIMIT} 大，原因只有一个平台：**酷狗**。它的 `search/singer`
 * 索引里塞满了山寨号 / 粉丝号（搜「周杰伦」前十条是「十分想见周杰伦」「情敌周杰伦」
 * 「黄高周杰伦」…），冷门歌手的**真身**经常排在第 6~10 位。只取前 5 条时，
 * 名字反查会认为「酷狗没有这个人」→ 页签里没有酷狗 → 点酷狗歌手卡进来的页面
 * 拿到的是别家的数据（或整页空态）。
 *
 * 10 是酷狗接口的硬上限（`KG_ARTIST_SEARCH_PAGE_SIZE`），其余三家多给几条也不亏。
 */
export const ARTIST_TAB_SEARCH_LIMIT = 10;

/** 匹配质量，从好到差 */
type ArtistMatchKind = "exact" | "alias" | "contains";

const MATCH_RANK: Record<ArtistMatchKind, number> = {
    exact: 0,
    alias: 1,
    contains: 2,
};

/** 判断某个候选与目标名字的匹配质量；完全不相关返回 `null` */
export function classifyMatch(target: string, brief: IRemoteArtistBrief): ArtistMatchKind | null {
    const want = normalizeForMatch(target);
    if (!want) {
        return null;
    }
    const name = normalizeForMatch(brief.name ?? "");
    if (name && name === want) {
        return "exact";
    }
    if ((brief.alias ?? []).some((alias) => normalizeForMatch(alias) === want)) {
        return "alias";
    }
    if (name && name.includes(want)) {
        return "contains";
    }
    return null;
}

/**
 * 歌名归一化：去括号附注、去版本词、去空白与连字符、小写。
 *
 * 本地曲库里的歌名和平台上的写法经常差一个括号（`Bo Peep Bo Peep (Japanese Ver.)`）、
 * 一个连字符（`T-ara` 的歌名里带 `-`）、或者全角空格。不归一化的话
 * 「用歌名反查歌手」这一步会大批匹配不上。
 */
export function normalizeSongTitle(title: string): string {
    return title
        // 开括号字符类把 `[` 放最后（字符类里的 `[` 无需转义，放开头才会有歧义）
        .replace(/[（(【[].*?[）)】\]]/g, "")
        /**
         * 截断 ` - xxx` 这种版本后缀（`夜に駆ける - From THE FIRST TAKE`）。
         *
         * 只认**两侧带空格**的连字符：`Bo-Peep` 这种名字里本来就有的连字符不能动，
         * 而「空格 - 空格」在歌名里几乎总是版本注记。
         */
        .replace(/\s+[-–—]\s+.*$/, "")
        .replace(/\b(feat|ft|with|ver|version|remaster|remastered|live|cover|inst)\b\.?/gi, "")
        .replace(/[\s\u3000\-_·]+/g, "")
        .toLowerCase();
}

/**
 * 宽松归一化：**只保留字母与数字**（CJK 也算字母），其余（连字符、点、空格、
 * 括号、斜杠、全角符号）全部丢掉。
 *
 * 用途是「这两个名字是不是同一个人」，所以要比 `normalizeForMatch` 更宽容：
 * - `T-ara` 与 `TARA` → 都是 `tara`（同一个人，韩国组合）
 * - `G.E.M.邓紫棋` 与 `邓紫棋` → `gem邓紫棋` 包含 `邓紫棋`（同一个人，带前缀）
 * - `MattyB` 与 `明透` → `mattyb` 与 `明透`，既不相等也不互相包含（**不是同一个人**）
 */
function normalizeLoose(name?: string | null): string {
    return (name ?? "").replace(/[^\p{L}\p{N}]/gu, "").toLowerCase();
}

/**
 * 反查到的歌手串里，有没有一个能对上「用户点的那个名字」。
 *
 * 这一步是「明透 → MattyB」错配的修复点。`明透` 有首歌叫《Little Bit》，
 * 而 `MattyB` **也有一首同名的《Little Bit》**——只按歌名匹配会命中 MattyB 那条，
 * 于是把 `MattyB` 当成「这首歌真正归属的歌手」，再拿它去搜歌手，就进了别人的页面。
 *
 * 加了歌手名校验之后：MattyB 那条的 artist 是 `MattyB/Haschak Sisters`，
 * 拆开没有一个是「明透」，直接跳过；搜到明透自己那条才会采用。
 */
export function artistMatchesExpected(artistField: string, expected: string): boolean {
    const wantLoose = normalizeLoose(expected);
    if (!wantLoose) {
        return false;
    }
    return splitArtistDisplayNames(artistField).some((name) => {
        const loose = normalizeLoose(name);
        if (!loose) {
            return false;
        }
        if (loose === wantLoose) {
            return true;
        }
        /**
         * 互相包含也认，但要求较短的一方至少 2 个字符 —— 单字（`明`）太容易撞车，
         * 拿它当「同一个人」的证据等于不设防。
         */
        if (wantLoose.length >= 2 && loose.includes(wantLoose)) {
            return true;
        }
        if (loose.length >= 2 && wantLoose.includes(loose)) {
            return true;
        }
        return false;
    });
}

/**
 * 用**歌名**反查这首歌真正属于谁。
 *
 * ## 为什么必须有这一步
 *
 * 只靠歌手名搜，在两类情况下必错，而且实测都撞到过：
 *
 * 1. **平台的歌手名是错的**：QQ 音乐把 `YOASOBI` 索引成了 `YOASO BIRU`
 *    （同一批歌、514/3004 首，名字就是拼错的）。搜 `YOASOBI` 时它返回
 *    `YOASO BIRU`，而 `YOASO BIRU` 在归一化后**包含** `YOASOBI`，
 *    所以「包含匹配」会把它当成命中 —— 用户点 YOASOBI 进了 YOASO BIRU 的页面。
 * 2. **同名的不是同一个人**：用户点 `TARA`（韩国组合 T-ara 的常见写法），
 *    QQ 音乐返回的是另一个叫 `Tara` 的歌手（353 首），而 `T-ara` 要搜 `T-ara` 才出。
 *    这不是大小写问题（大小写早就归一化了），是两个不同的人同名。
 *
 * 而**歌名是唯一的**：搜「Bo Peep Bo Peep」，三个平台首条都是 `T-ara`；
 * 搜「夜に駆ける」，首条都是 `YOASOBI`。用歌名反查出来的歌手名，比用户手上
 * 那个可能被上游数据写错的名字**权威得多**。
 *
 * ## ⚠️ 但歌名会撞车，所以必须同时校验歌手名
 *
 * `明透` 有首《Little Bit》，`MattyB` 也有一首同名的 —— 只按歌名匹配会拿到
 * `MattyB`，把日系歌手送进另一个人的页面。所以 `find` 的条件是
 * 「歌名相等 **且** artist 能对上」两个同时成立（见 `artistMatchesExpected`）。
 * 两个都满足的找不到，就返回 `null` 让调用方退回原名，**绝不瞎猜**。
 *
 * @param songTitle 当前这首歌的歌名
 * @param expectedArtist 用户点进来的那个名字（校验用，也是合唱串里挑回本人的依据）
 * @returns 权威歌手名；查不到返回 `null`
 */
export async function resolveArtistNameBySong(
    songTitle: string,
    expectedArtist: string,
): Promise<string | null> {
    const want = normalizeSongTitle(songTitle ?? "");
    if (!want) {
        return null;
    }
    for (const platform of ARTIST_PLATFORM_PRIORITY) {
        try {
            const pages = await PlatformAdapter.searchPlatform(platform, songTitle, 1);
            const songs = pages?.[0]?.songs ?? [];
            const hit = songs.find(
                (song) =>
                    normalizeSongTitle(song.title ?? "") === want &&
                    artistMatchesExpected(song.artist ?? "", expectedArtist),
            );
            if (!hit?.artist) {
                continue;
            }
            /**
             * `hit.artist` 可能是 `A/B` 这种合唱串。如果用户点的本来就是其中一位，
             * 那就保留他自己点的那个 —— 反查的目的是**纠正错误**，不是**换人**。
             */
            const names = splitArtistDisplayNames(hit.artist);
            if (!names.length) {
                continue;
            }
            const expected = normalizeForMatch(expectedArtist);
            const sameOne = expected
                ? names.find((name) => normalizeForMatch(name) === expected)
                : undefined;
            return sameOne ?? names[0];
        } catch {
            // 单平台失败继续下一家；全部失败时返回 null，调用方退回原名
        }
    }
    return null;
}

/**
 * 跨平台收集候选，按「匹配质量 → 平台优先级」挑一个。
 *
 * ## 为什么不再「先搜到的平台先赢」
 *
 * 早期是「按 `tx → kw → wy` 顺序搜，第一个给出非空结果就返回」。这在
 * `YOASOBI` 上直接翻车：`tx` 返回的是名字错的 `YOASO BIRU`（包含匹配也算命中），
 * 于是根本没机会去看 `kw` / `wy` 里那个名字完全正确的 `YOASOBI`。
 *
 * 现在改成：**先把各平台的候选都摊开，按匹配质量排序，质量相同才比平台优先级**。
 * 提前退出只有一个条件 —— 已经拿到「精确同名」，因为更低优先级的平台
 * 不可能给出比它更好的结果（同名也算同级，而同一级里 `tx` 本来就更靠前）。
 *
 * @param targetName 权威歌手名（可能来自歌名反查）
 */
async function pickAcrossPlatforms(targetName: string): Promise<IResolvedArtist | null> {
    interface ICandidate {
        platform: SheetPlatform;
        brief: IRemoteArtistBrief;
        match: ArtistMatchKind;
        /** 平台优先级下标，越小越优先 */
        priority: number;
    }

    const collected: ICandidate[] = [];

    for (let priority = 0; priority < ARTIST_PLATFORM_PRIORITY.length; priority += 1) {
        const platform = ARTIST_PLATFORM_PRIORITY[priority];
        try {
            const list = await PlatformAdapter.searchArtists(platform, targetName, SEARCH_LIMIT);
            for (const brief of list ?? []) {
                const match = classifyMatch(targetName, brief);
                if (match && brief.id) {
                    collected.push({ platform, brief, match, priority });
                }
            }
        } catch {
            // 适配器失败会回空；这里只兜「桥没装好」之类的意外，继续下一家
        }
        if (collected.some((item) => item.match === "exact")) {
            break;
        }
    }

    if (!collected.length) {
        return null;
    }

    collected.sort((left, right) => {
        const byMatch = MATCH_RANK[left.match] - MATCH_RANK[right.match];
        return byMatch !== 0 ? byMatch : left.priority - right.priority;
    });

    const best = collected[0];
    return {
        platform: best.platform,
        id: String(best.brief.id),
        name: best.brief.name || targetName,
        avatar: best.brief.avatar,
    };
}

/** 一个平台能给出的候选（页签解析的中间结果） */
export interface IArtistPlatformCandidates {
    /** 平台 key */
    platform: SheetPlatform;
    /** 该平台按关键词搜到的一批歌手（可能为空） */
    briefs: readonly IRemoteArtistBrief[];
}

/**
 * 从「每个平台各自的一批候选」里挑出**每个平台最多一条**，按平台优先级排列。
 *
 * 抽成纯函数是为了能离线断言（`resolveArtistAllPlatforms` 本体要打网络请求，
 * 单测里跑不起来）：这里只有匹配质量排序与清洗，正是容易写错的部分。
 *
 * 规则：
 * 1. 匹配质量 `精确 > 别名 > 包含`，质量相同**沿用平台给的顺序**（平台相关性排序最可信）；
 * 2. 一条都没匹配上 / `id` 为空的平台不出页签（点了也拉不到数据）；
 * 3. 输出顺序恒等于入参顺序（调用方按 `ARTIST_PLATFORM_PRIORITY` 传，页签顺序就固定）。
 *
 * @param entries 各平台的候选
 * @param keyword 歌手名（匹配目标）
 * @returns 每个平台至多一条解析结果
 */
export function pickBestArtistPerPlatform(
    entries: readonly IArtistPlatformCandidates[],
    keyword: string,
): IResolvedArtist[] {
    const results: IResolvedArtist[] = [];
    for (const entry of entries ?? []) {
        const scored = (entry?.briefs ?? [])
            .map((brief) => ({ brief, match: classifyMatch(keyword, brief) }))
            .filter(
                (item): item is { brief: IRemoteArtistBrief; match: ArtistMatchKind } =>
                    item.match !== null && Boolean(item.brief.id),
            )
            .sort((left, right) => MATCH_RANK[left.match] - MATCH_RANK[right.match]);
        const best = scored[0];
        if (!best) {
            continue;
        }
        results.push({
            platform: entry.platform,
            id: String(best.brief.id),
            name: best.brief.name || keyword,
            avatar: best.brief.avatar,
        });
    }
    return results;
}

/**
 * 按名字在**所有**平台里找，返回每个平台能匹配上的那一条。
 *
 * 歌手页的「平台页签」用它：搜到几个平台就显示几个页签，页签均分宽度。
 * 与 `resolveArtist` 的区别是「**全都要**」而不是「只要最好的一个」——
 * 用户需要在 QQ 音乐（84 首）和网易云（163 首）之间自己选，那就得把两边都列出来。
 *
 * 每个平台只取**匹配质量最高**的那一条（精确 > 别名 > 包含），同一平台不会出现两个页签。
 * 平台顺序固定 `ARTIST_PLATFORM_PRIORITY`，页签顺序也就固定，不会因为某次请求快慢而跳动。
 *
 * ## 为什么改成并行 + 打日志
 *
 * 改造前是**串行**的：`tx → kw → wy → kg` 逐个 `await`。四个平台的耗时相加，
 * 页面要先看着「正在查找这个歌手」等完最慢的那一家；任何一家卡在
 * `platformRequest` 的 15s 超时上，整页就跟着卡住 —— 用户看到的就是「点进去什么都没有」。
 * 现在四家同时发、谁先回来先记着，整页耗时 = 最慢的那一家。
 *
 * 失败也**必须留痕**：改造前 `catch {}` 把适配器异常全吞了，页签少一个的时候
 * 只能在「平台没有这个人 / 接口挂了 / 桥没装好」之间猜。
 *
 * @param name 歌手名
 * @returns 按平台优先级排列的结果（可能为空数组，表示一个平台都没匹配上）
 */
export async function resolveArtistAllPlatforms(
    name: string,
): Promise<IResolvedArtist[]> {
    const keyword = name?.trim();
    if (!keyword) {
        return [];
    }

    const settled = await Promise.all(
        ARTIST_PLATFORM_PRIORITY.map(async (platform): Promise<IArtistPlatformCandidates> => {
            try {
                const briefs = await PlatformAdapter.searchArtists(
                    platform,
                    keyword,
                    ARTIST_TAB_SEARCH_LIMIT,
                );
                return { platform, briefs: briefs ?? [] };
            } catch (error) {
                // 单平台失败只影响它自己那一个页签，不让整页失败
                console.warn(
                    `[artist] 平台页签解析失败（platform=${platform} keyword=${keyword}）`,
                    error,
                );
                return { platform, briefs: [] };
            }
        }),
    );

    return pickBestArtistPerPlatform(settled, keyword);
}

/**
 * 按名字解析歌手，返回一个能跳转的结果。
 *
 * 搜不到返回 `null`（不抛错）——调用方负责给用户一个「没找到」的提示。
 *
 * ## 两层验证（用户要求的那条）
 *
 * 1. **先按歌手名解析**；
 * 2. 如果调用方给了**歌名**，先拿歌名反查一遍「这首歌真正属于谁」
 *    （见 `resolveArtistNameBySong`），用查到的名字作为更权威的目标名。
 *
 * 只靠歌手名不行的两个实测反例（`YOASOBI` → 平台的 `YOASO BIRU`、
 * `TARA` → 另一个 `Tara`）都写在 `resolveArtistNameBySong` 的注释里。
 * 歌名这一步是**可选**的：歌单页头那种「只有歌手名、没有具体歌曲」的场景传不了，
 * 那时就退回单靠名字，行为与之前一致。
 *
 * @param name 歌手名（`splitArtistDisplayNames` 的产出，或用户直接输入）
 * @param songTitle 当前这首歌的歌名，用于二次验证；没有就不传
 */
export async function resolveArtist(
    name: string,
    songTitle?: string,
): Promise<IResolvedArtist | null> {
    const keyword = name?.trim();
    if (!keyword) {
        return null;
    }
    const title = songTitle?.trim() ?? "";
    /**
     * 缓存键带上歌名：同一个歌手名、不同歌，反查出来的目标名可能不同
     * （合唱曲尤其明显），只按名字缓存会让后点的那首歌用上前一首的结论。
     */
    const cacheKey = `${normalizeForMatch(keyword)}::${normalizeSongTitle(title)}`;
    if (resolvedCache.has(cacheKey)) {
        return resolvedCache.get(cacheKey) ?? null;
    }
    const inflight = inflightCache.get(cacheKey);
    if (inflight) {
        return inflight;
    }

    const task = (async (): Promise<IResolvedArtist | null> => {
        // ① 歌名反查：拿到这首歌真正归属的歌手名
        const authoritative = title
            ? await resolveArtistNameBySong(title, keyword)
            : null;

        /**
         * ② 用权威名去搜歌手。**权威名优先**，但原名也要留给下一轮兜底 ——
         * 反查偶尔会拿到一个平台的别名写法（`G.E.M. 邓紫棋` 带空格），
         * 用原名反而更稳。
         */
        const targets = authoritative && normalizeForMatch(authoritative) !== normalizeForMatch(keyword)
            ? [authoritative, keyword]
            : [keyword];

        for (const target of targets) {
            const hit = await pickAcrossPlatforms(target);
            if (hit) {
                // 展示名用平台返回的那个（它是平台自己的写法），不是反查出来的中间值
                resolvedCache.set(cacheKey, hit);
                return hit;
            }
        }

        resolvedCache.set(cacheKey, null);
        return null;
    })();

    inflightCache.set(cacheKey, task);
    try {
        return await task;
    } finally {
        inflightCache.delete(cacheKey);
    }
}

/**
 * 拼歌手页路径。
 *
 * 名字与头像走 query 而不是 `history.state`：刷新 / 从侧栏回退时
 * `history.state.usr` 会丢，但 query 一直在，页面能先把标题和照片渲染出来，
 * 再去拉详情（不让用户盯着空白）。
 */
export function buildArtistPath(artist: IResolvedArtist): string {
    const params = new URLSearchParams();
    if (artist.name) {
        params.set("name", artist.name);
    }
    if (artist.avatar) {
        params.set("avatar", artist.avatar);
    }
    const query = params.toString();
    return `/main/artist/${encodeURIComponent(artist.platform)}/${encodeURIComponent(artist.id)}${
        query ? `?${query}` : ""
    }`;
}

/** 专辑页路径（同样的 query 兜底思路） */
export function buildAlbumPath(album: {
    platform: string;
    id: string;
    title?: string;
    artwork?: string;
}): string {
    const params = new URLSearchParams();
    if (album.title) {
        params.set("title", album.title);
    }
    if (album.artwork) {
        params.set("artwork", album.artwork);
    }
    const query = params.toString();
    return `/main/album/${encodeURIComponent(album.platform)}/${encodeURIComponent(album.id)}${
        query ? `?${query}` : ""
    }`;
}
