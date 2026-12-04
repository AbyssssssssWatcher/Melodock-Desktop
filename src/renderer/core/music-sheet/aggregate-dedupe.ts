/**
 * @file renderer/core/music-sheet/aggregate-dedupe.ts
 * @description
 * 聚合歌单的**归一化去重**（T39 纯函数部分，零 IO）。
 *
 * ## 这个模块解决什么
 * 一个聚合歌单挂着多个源（wy 歌单 A、wy 歌单 B、kg 歌单 C…），每个源各自解析出一份曲目。
 * 同一首歌可能出现在多个源里 —— 需要「合并」掉重复，但**合并的粒度有严格边界**。
 *
 * ## ⚠️ 两套去重不是一回事，绝不能混
 *
 * | 维度 | 谁负责 | 用途 |
 * | --- | --- | --- |
 * | `normKey`（歌名+歌手[+专辑]） | **本文件** | 识别「这是同一首歌」，在一个源的多次出现之间挑代表项 |
 * | `platform + id` | T13 `replaceSheetMusicList` | 引用计数（`$$ref`），决定 `musicStore` 行的存亡 |
 *
 * 本文件**不碰** `platform + id`，也**不负责**写库。它只做一件纯计算：
 * 给定一串歌曲，返回「挑过的」那一串。
 *
 * ## ⚠️ 本文件现在有**两套口径**，聚合歌单请用第二套
 *
 * | 口径 | 函数 | 键 | 跨平台同曲 |
 * | --- | --- | --- | --- |
 * | 旧口径（T39） | `dedupeByNormKey` | `platform + normKey` | 各留一条 |
 * | **无界口径**（用户确认） | `dedupeBySongIdentity` | `名\|歌手\|专辑`（不含 platform） | **合并成一条** |
 *
 * 聚合歌单（`type === "aggregate"`）走**无界口径** —— 用户要的是「三个平台导入的歌单
 * 聚成一个后，同一首歌只出现一次」，与无界音乐行为对齐（无界侧逆向结论见
 * `music-free/app-rea/outs/04_report/04_歌单广场·评论·音质·聚合歌单.md` §4.3/§4.4）。
 *
 * 旧口径仍被首页 feed 合并（`core/home-feed/merge.ts`）使用，那里**必须**保留跨平台条目
 * （feed 卡片上要显示「wy / tx / kg 都有」），所以两套口径共存、互不替换。
 * 新的聚合实现只允许改调用点，不要改 `dedupeByNormKey` 的语义。
 *
 * ## ⚠️ 为什么旧口径的去重键里要带 `platform`
 *
 * 同一首歌在 wy 和 kg 各有一条时，**两条都必须留着**：
 * 换源链路（P0-3 跨平台播放）要在「当前源播不了」时切到另一家，
 * 它需要的是**对面平台自己的 id**。把 kg 那条删掉，就等于把这个平台上的可播地址丢了，
 * 跨平台播放直接挂。
 *
 * 所以正确的心智模型是：
 * - **同一个平台内**重复出现的同一首歌 → 合成 1 条（这是本文件做的事）；
 * - **跨平台**的同一首歌 → 全部保留，由 UI 层把它们**视觉上**归成一行（T40 的事）。
 *
 * 这也解释了一个看起来矛盾的地方：验收要求「输出里任两项 `normKey` 不相等」，
 * 同时又要求「wy + kg 各一条 → 输出 2 条」。两条要求同时成立的唯一前提是：
 * **前者针对同平台输入**，后者针对跨平台输入。别为了「让 normKey 全局唯一」去删跨平台条目。
 *
 * ## 为什么**旧口径**专辑缺失时不退化成「名|歌手|时长」
 * 跨平台的时长经常差 1–3 秒（片头留白、编码裁剪），把时长塞进键里会让**同一首歌判成两首**，
 * 正好和去重的目的相反。所以 `strict` 模式下专辑缺失就退化成「名|歌手」。
 *
 * （**无界口径相反**：专辑缺失时它就是拿时长兜底的，因为那套算法把「同名同歌手无专辑」
 * 的确定性交给时长这一维，见 `getSongIdentity`。两套口径的取舍不同，不要互相套用。）
 */

import { getNormKey, normalizeBase, normalizeTitle, normalizeArtist } from "@shared/platform-adapter/main/normalize";

/**
 * 去重只看这几个字段（结构化类型，不绑死某个具体接口）。
 *
 * `IRemoteSong`（`platform-adapter/main/types.ts`）与 `IMusic.IMusicItem` 都天然满足它。
 */
export interface IDedupeSongLike {
    /** 来源平台（`wy` / `tx` / `kg` / 插件的 `localPluginName`…） */
    platform?: string;
    /** 平台内 id */
    id?: string;
    /** 歌名 */
    title?: string;
    /** 歌手（`/` 分隔的整串） */
    artist?: string;
    /** 专辑名 */
    album?: string;
}

/** `dedupeByNormKey` 的选项 */
export interface IDedupeOptions<T extends IDedupeSongLike> {
    /**
     * 严格去重（R3 验收 4 的开关）：
     * - `false`（默认）：键 = `归一(歌名)|归一(歌手)`
     * - `true`：键 = `归一(歌名)|归一(歌手)|归一(专辑)`，专辑缺失时退化为两段
     */
    strict?: boolean;
    /**
     * 取专辑名的函数（默认读 `song.album`）。
     *
     * 留这个口子是因为上层模型的专辑字段不一定叫 `album`
     * （例如本地歌曲可能是 `albumName`），T40 的开关可以按需注入。
     */
    albumOf?: (song: T) => string | undefined;
}

/** 键分隔符：用 `\u0000` 而不是 `|`，避免和 `getNormKey` 内部的 `|` 混淆 */
const KEY_SEPARATOR = "\u0000";

/**
 * 严格键：`归一(歌名)|归一(歌手)|归一(专辑)`。
 *
 * 专辑缺失 / 空串 / 纯空白 → **退化为 `getNormKey(歌名, 歌手)`**（不塞时长，理由见文件头）。
 *
 * 专辑用 `normalizeBase` 而不是 `normalizeTitle`：
 * - `normalizeTitle` 会删括号内容与 `live`/`remastered` 这类噪音词，但**专辑名里的括号
 *   经常就是版本信息**（`(Deluxe Edition)`、`（现场版）`）；
 * - `strict` 模式的用意恰恰是「把不同版本区分开」，所以专辑只做大小写/重音/标点/空白归一，
 *   不删任何语义内容。
 *
 * @param title 歌名
 * @param artist 歌手
 * @param album 专辑名（可空）
 * @returns 去重键
 */
export function getStrictKey(title: string, artist: string, album?: string): string {
    const base = getNormKey(title, artist);
    const albumKey = normalizeBase(album ?? "");
    return albumKey ? `${base}|${albumKey}` : base;
}

/**
 * 取一首歌的去重键（`strict` 开关在这里收口，便于 T40 复用同一口径）。
 *
 * @param song 歌曲
 * @param options 选项
 */
export function getDedupeKey<T extends IDedupeSongLike>(song: T, options: IDedupeOptions<T> = {}): string {
    const title = typeof song.title === "string" ? song.title : "";
    const artist = typeof song.artist === "string" ? song.artist : "";
    if (options.strict === true) {
        const albumOf = options.albumOf ?? ((item: T) => item.album);
        return getStrictKey(title, artist, albumOf(song));
    }
    return getNormKey(title, artist);
}

/**
 * 归一化去重：**同一个平台内**的同一首歌只留第一条，跨平台的一律保留。
 *
 * 返回值是**原对象**（引用不变），顺序 = 首次出现顺序（即「代表性排序」）。
 * 入参不会被修改。
 *
 * @param songs 歌曲列表（可来自多个源，顺序即源的拼接顺序）
 * @param options 选项
 * @returns 去重后的新数组
 *
 * @example
 * // 两个 wy 歌单有 40 首重合 → 160 条
 * dedupeByNormKey([...sourceA, ...sourceB]).length === 160
 *
 * @example
 * // 同一首歌，wy 与 kg 各一条 → 2 条都留着（换源要用各自的 id）
 * dedupeByNormKey([wySong, kgSong]).length === 2
 */
export function dedupeByNormKey<T extends IDedupeSongLike>(
    songs: readonly T[],
    options: IDedupeOptions<T> = {},
): T[] {
    const seen = new Set<string>();
    const result: T[] = [];

    for (const song of songs) {
        if (!song) {
            continue;
        }
        const normKey = getDedupeKey(song, options);

        // 没有任何身份信息（歌名与歌手都归一成空串）→ 不敢合并，原样保留。
        // 理由：这种条目之间「相等」毫无证据，合并掉就是凭空删数据。
        const identity = isEmptyIdentity(normKey);

        const platform = normalizePlatform(song.platform);
        const bucket = `${platform}${KEY_SEPARATOR}${normKey}`;

        if (!identity && seen.has(bucket)) {
            continue;
        }
        if (!identity) {
            seen.add(bucket);
        }
        result.push(song);
    }

    return result;
}

// ──────────────────────────────────────────────────────────────────────────
// 无界口径（跨平台合并）—— 聚合歌单专用
// ──────────────────────────────────────────────────────────────────────────

/**
 * 无界口径的文本归一：`trim` → 空白压缩成一个空格 → 小写。
 *
 * ⚠️ **不要用 `normalizeTitle` / `normalizeBase` 替代**：那两个会删标点、删括号内容、
 * 删 `live` / `remastered` 这类噪音词，粒度比无界更粗 —— 会导致「`Song!` 和 `Song`
 * 被误合并」。无界不合并这两条，用户那 576 首也是人工清理过的精确结果，
 * 我们的合并结果不能比无界更少。
 *
 * 全角空格（U+3000）落在 JS `\s` 的字符集里，因此「全角空格」与「半角空格／多空格」
 * 归一后完全一致。
 *
 * @param value 原始文本
 * @returns 归一化文本（非字符串一律当空串）
 */
function wujieNorm(value?: string): string {
    if (typeof value !== "string") {
        return "";
    }
    return value.trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * 无界口径的「同一首歌」身份键：**跨平台的同一首歌判为同一首**（键不含 platform）。
 *
 * 公式（照无界 §4.3 逆向结果实现）：
 *
 * ```
 * 专辑非空   →  norm(歌名) + "|" + norm(歌手) + "|" + norm(专辑)
 * 专辑为空   →  norm(歌名) + "|" + norm(歌手) + "||" + 时长秒
 * ```
 *
 * 三个要点：
 * 1. 键里**没有** `platform` / `source` / `id` —— 这是与 `dedupeByNormKey` 的根本差别；
 * 2. **专辑优先**，专辑缺失时用**时长秒**兜底（不是丢掉这一维，否则同名同歌手的
 *    不同曲目会被误合并）；
 * 3. `norm` 只做 `trim + 空白压缩 + 小写`，**不删标点、不删括号、不删 live/remastered**。
 *
 * 歌名与歌手都为空的条目返回**空串**，调用方据此不合并（没有身份信息就合并等于凭空删数据）。
 *
 * @param song 歌曲（`duration` 单位是**秒**，与 `IMusic.IMusicItem.duration` 一致）
 * @returns 身份键；空身份返回 `""`
 *
 * @example
 * // wy / tx / qishui 各一条同曲 → 同一个键
 * getSongIdentity({ title: "晴天", artist: "周杰伦", album: "叶惠美" }) ===
 *     getSongIdentity({ title: " 晴天 ", artist: "周杰伦", album: "叶惠美" });
 *
 * @example
 * // 专辑缺失 → 时长兜底
 * getSongIdentity({ title: "晴天", artist: "周杰伦", duration: 269 }) === "晴天|周杰伦||269";
 */
export function getSongIdentity(song: IDedupeSongLike & { duration?: number }): string {
    const name = wujieNorm(song?.title);
    const singer = wujieNorm(song?.artist);

    // 歌名和歌手都没信息 → 空身份。
    // 专辑/时长不能单独构成身份：只有专辑名相同的两条，很可能是整张专辑的不同曲目。
    if (!name && !singer) {
        return "";
    }

    const album = wujieNorm(song?.album);
    if (album) {
        return `${name}|${singer}|${album}`;
    }

    const rawDuration = song?.duration;
    const durationSec =
        typeof rawDuration === "number" && Number.isFinite(rawDuration) && rawDuration > 0
            ? Math.round(rawDuration)
            : 0;
    return `${name}|${singer}||${durationSec}`;
}

/**
 * 聚合歌单选代表项时的平台优先顺序（越靠前越优先）。
 *
 * 含义仅仅是「同身份有多条时留哪一条」，**不影响去重后的条数**。
 * 顺序依据：这些平台有稳定的取址链路（`wy` / `tx` / `kg` / `kw` 为主，汽水/咪咕/华为/苹果次之），
 * 排前面的更容易在同平台直接拿到播放地址，省掉跨平台匹配的几百毫秒。
 */
export const AGGREGATE_PREFER_PLATFORMS: readonly string[] = [
    "wy",
    "tx",
    "kg",
    "kw",
    "qishui",
    "mg",
    "hw",
    "am",
];

/** `dedupeBySongIdentity` 的选项 */
export interface ISongIdentityDedupeOptions {
    /**
     * 同身份时优先保留这些平台的条目（越靠前越优先）；不传则保留首次出现。
     *
     * 无界保留「首次出现」，但我们的播放要跨平台匹配（几百毫秒开销）。
     * 优先保留有音源支持的平台，去重后的**数量完全不变**，只换「留哪一条」。
     */
    preferPlatforms?: readonly string[];
}

/**
 * 无界口径去重：**跨平台**的同一首歌只留一条（`getSongIdentity` 相同即合并）。
 *
 * 行为与无界「多次导入为同名歌单」一致：重复的拦掉、不重复的追加。
 * 差异只有一处 —— 传了 `preferPlatforms` 时，代表项会换成更优先平台的那一条，
 * 但**占位不变**（仍在「该身份首次出现」的位置），条数也不变。
 *
 * 空身份条目（`getSongIdentity` 返回 `""`）原样保留、不参与合并。
 *
 * @param songs 歌曲列表（顺序即各源拼接顺序）
 * @param options 选项
 * @returns 去重后的新数组（元素是**原对象引用**，按首次出现位置排序）
 *
 * @example
 * // wy / tx / qishui 各一条同曲 → 1 条
 * dedupeBySongIdentity([wySong, txSong, qishuiSong]).length === 1;
 *
 * @example
 * // 同身份有 wy 和 qishui 两条 → 保留 wy
 * dedupeBySongIdentity([qishuiSong, wySong], { preferPlatforms: ["wy", "qishui"] })[0].platform === "wy";
 */
export function dedupeBySongIdentity<T extends IDedupeSongLike & { duration?: number }>(
    songs: readonly T[],
    options: ISongIdentityDedupeOptions = {},
): T[] {
    const preferPlatforms = options.preferPlatforms ?? [];

    /**
     * 平台优先级：数组下标越小越优先；不在列表里（含 `undefined` / 空串）统一排最后。
     */
    const rankOf = (platform?: string): number => {
        const normalized = normalizePlatform(platform);
        const index = preferPlatforms.indexOf(normalized);
        return index >= 0 ? index : preferPlatforms.length;
    };

    const result: T[] = [];
    /** 身份键 → 代表项在 `result` 里的下标 */
    const positionByIdentity = new Map<string, number>();

    for (const song of songs) {
        if (!song) {
            continue;
        }

        const identity = getSongIdentity(song);

        // 空身份 → 原样保留，不参与合并（也不敢合并）。
        if (!identity) {
            result.push(song);
            continue;
        }

        const existing = positionByIdentity.get(identity);

        // 首次出现 → 占位，成为代表项。
        if (existing === undefined) {
            positionByIdentity.set(identity, result.length);
            result.push(song);
            continue;
        }

        // 已出现过 → 默认丢弃（与无界一致：保留首次出现）。
        if (preferPlatforms.length === 0) {
            continue;
        }

        // 传了优先平台 → 只在「更优先」时替换代表项，位置不变、条数不变。
        const current = result[existing];
        if (rankOf(song.platform) < rankOf(current.platform)) {
            result[existing] = song;
        }
    }

    return result;
}

/**
 * 把一批曲目按无界口径合并成聚合歌单的内容，并报告**水合是否成功**。
 *
 * 这一层存在的唯一原因是：聚合的输入很容易是「空壳」。
 * `IDBMusicSheetItem.musicList` 落库形态只有 `{platform, id}`，
 * 直接喂给 `dedupeBySongIdentity` 会让**每一条**都成为空身份 → 一条都不合并，
 * 而且**不报错**（用户看到的就是「777 首一首没去重」）。
 *
 * 所以这里多说一句话：把空身份条数算出来，`hydrated === false` 时调用方必须报警。
 * 阈值只是**诊断告警**用，不参与任何合并决策。
 */

/** 聚合合并的选项 */
export interface IAggregateMergeOptions extends ISongIdentityDedupeOptions {
    /**
     * 允许的空身份比例上限（默认 `0.05`）。
     *
     * 超过它 → `hydrated: false`，说明调用方大概忘了解析 thin refs。
     * 真实数据里专辑缺失的条目会是空身份的万分之一量级，绝不会到 5%。
     */
    unhydratedRatioTolerance?: number;
}

/** 聚合合并结果 */
export interface IAggregateMergeResult<T extends IDedupeSongLike & { duration?: number }> {
    /** 合并后的曲目（顺序 = 身份首次出现顺序） */
    musicList: T[];
    /** 输入条数（各源曲目数之和） */
    total: number;
    /** 被拦掉的重复条数 = `total - musicList.length` 里可合并的那部分 */
    merged: number;
    /** 缺身份信息（歌名与歌手都空）而被原样保留的条数 */
    unmergeable: number;
    /**
     * 输入是否像「水合过」的完整曲目。
     *
     * `false` 时上层必须告警（典型原因：直接把 `useAllSheets()[].musicList` 传进来了）。
     */
    hydrated: boolean;
}

/**
 * 聚合歌单内容构建：无界口径去重 + 水合自检。
 *
 * @param songs 已水合的完整曲目（`{platform, id}` 空壳会被识别为未水合）
 * @param options 选项
 * @returns 合并结果与诊断信息
 *
 * @example
 * // 正常路径：777 首完整曲目 → 合并到 5xx
 * const { musicList, hydrated } = mergeAggregateMusicList(songs, {
 *     preferPlatforms: AGGREGATE_PREFER_PLATFORMS,
 * });
 * if (!hydrated) {
 *     // 说明有人把 thin refs 传进来了，去重等于没做
 * }
 */
export function mergeAggregateMusicList<T extends IDedupeSongLike & { duration?: number }>(
    songs: readonly T[],
    options: IAggregateMergeOptions = {},
): IAggregateMergeResult<T> {
    const input = (songs ?? []).filter((song) => Boolean(song));
    const musicList = dedupeBySongIdentity(input, options);

    let unmergeable = 0;
    for (const song of input) {
        if (!getSongIdentity(song)) {
            unmergeable++;
        }
    }

    const tolerance = options.unhydratedRatioTolerance ?? 0.05;
    const hydrated =
        input.length === 0 || unmergeable / input.length <= tolerance;

    return {
        musicList,
        total: input.length,
        merged: input.length - musicList.length,
        unmergeable,
        hydrated,
    };
}

/**
 * 平台标识归一：`undefined` / 空串统一成 `""`（当成同一个「未知平台」桶）。
 *
 * 不做大小写折叠 —— 平台标识是我们自己的常量（`wy` / `tx` / `kg`）或插件的
 * `localPluginName`，大小写可能是有意义的，擅自折叠反而会误合并。
 *
 * @param platform 平台标识
 */
function normalizePlatform(platform?: string): string {
    return typeof platform === "string" ? platform.trim() : "";
}

/**
 * 键是否是「空身份」（歌名与歌手都归一为空）。
 *
 * `getNormKey("", "")` → `"|"`；`getStrictKey("", "", "某专辑")` → `"||某专辑"`，
 * 这两种都算空身份（歌手和歌名都没信息）。
 *
 * @param normKey 归一化键
 */
function isEmptyIdentity(normKey: string): boolean {
    const segments = normKey.split("|");
    return !segments[0] && !segments[1];
}

/**
 * 给 UI 用的「同一首歌」分组键（**不含 platform**）。
 *
 * 与 `dedupeByNormKey` 的关系：`dedupeByNormKey` 按「platform + normKey」去重，
 * 而展示层需要按「normKey」把跨平台的同一首歌收成一行 —— 两者用同一套归一实现。
 *
 * @param title 歌名
 * @param artist 歌手
 * @param album 专辑名（`strict` 时传）
 * @param strict 是否严格
 */
export function getDisplayGroupKey(
    title: string,
    artist: string,
    album?: string,
    strict = false,
): string {
    if (strict) {
        return getStrictKey(title, artist, album);
    }
    return getNormKey(title, artist);
}

/** 便于调用方判断「两个条目是不是同一首歌」（忽略 platform） */
export function isSameSongIgnoringPlatform(
    left: IDedupeSongLike,
    right: IDedupeSongLike,
    options: IDedupeOptions<IDedupeSongLike> = {},
): boolean {
    if (!left || !right) {
        return false;
    }
    return getDedupeKey(left, options) === getDedupeKey(right, options);
}

// 重新导出归一化原语，避免上层为了做展示分组再去 import 一次 shared 路径。
// 只导出纯函数（`normalize.ts` 无任何 IO / 无 node 依赖，渲染进程可安全引用）。
export { getNormKey, normalizeArtist, normalizeBase, normalizeTitle };
