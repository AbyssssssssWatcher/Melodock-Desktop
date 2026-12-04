/**
 * @file artist-view/hooks/artist-page.ts
 * @description
 * 歌手页的**纯逻辑层**：分页合并、请求状态推断、标题栏统计文案。
 *
 * ## 为什么要把这几段抽出来
 *
 * `useArtistData` 里有 React 状态、有适配器请求、有卸载/竞态处理，
 * 直接测它就得 mock `PlatformAdapter` + React 渲染环境。
 * 而这里的三件事（去重合并、`hasMore` → `RequestStateCode`、统计文案）
 * 才是真正容易写错的地方，它们是零依赖纯函数，能直接在 Node 里断言。
 *
 * ## 一个必须守住的现实约束
 *
 * `tx`（QQ 音乐）的 `getArtistSongs` 在 `page >= 2` 时**恒定返回空 + `hasMore: false`**
 * —— 实测它的 `fcg_v8_singer_detail_cp.fcg` 里 `begin` / `num` 参数无效，一次只给 30 首热门。
 * 所以「空页」是**正常结束**，不是错误：`nextArtistState` 对空页一律返回 `FINISHED`。
 */

import { RequestStateCode } from "@/common/constant";
import type {
    IRemoteArtist,
    IRemoteSong,
    SheetPlatform,
} from "@shared/platform-adapter/main/types";

/**
 * 歌手页认可的平台上界。
 *
 * 路由里的平台是 URL 原文（手改地址栏 / 历史脏数据都可能是任意字符串），
 * 必须收敛成 `SheetPlatform` 才能喂给适配器。
 * 这里带上 `kg` / `qishui` 只是为了让历史链接不白屏 —— 它们的歌手能力弱，
 * 适配器自己会返回空歌手，页面会走「没有拿到这个歌手的信息」。
 */
export const ARTIST_PLATFORMS: readonly SheetPlatform[] = [
    "tx",
    "kw",
    "wy",
    "kg",
    "qishui",
];

/** 首页一次拉多少首热门歌曲（QQ 音乐实际只给 30 首，传大了它也不给） */
export const ARTIST_PAGE_SIZE = 100;

/**
 * 判断路由里的平台 key 是否可用。
 *
 * @param value URL 里的平台原文
 * @returns 是否为受支持的平台（类型收窄成 `SheetPlatform`）
 */
export function isArtistPlatform(
    value: string | undefined | null,
): value is SheetPlatform {
    return (ARTIST_PLATFORMS as readonly string[]).includes(value ?? "");
}

/**
 * 歌曲去重 key。
 *
 * 用 `platform:id` 而不是 `id`：跨平台同一首歌 id 可能撞（数字 id 尤其容易），
 * 而这里的列表理论上只会是同平台，写全一点不影响正确性。
 *
 * @param song 歌曲
 * @returns 去重 key
 */
export function artistSongKey(song: IRemoteSong): string {
    return `${song?.platform ?? ""}:${song?.id ?? ""}`;
}

/** 合并结果 */
export interface IArtistPageMerge {
    /** 合并后的完整列表（新数组，不修改入参） */
    songs: IRemoteSong[];
    /** 本次真正新增的条数（去重后） */
    appendedCount: number;
}

/**
 * 把新一页追加到已有列表后面，并按 `platform:id` 去重。
 *
 * 为什么要去重：平台的「页码」并不可靠（同一个歌手的热门列表在两次请求之间
 * 可能有顺序抖动），不去重就会出现重复行，`MusicList` 的 `key` 也会撞。
 *
 * @param prev 已有列表
 * @param next 新一页
 * @returns 合并结果
 */
export function mergeArtistPage(
    prev: readonly IRemoteSong[] | undefined | null,
    next: readonly IRemoteSong[] | undefined | null,
): IArtistPageMerge {
    const songs: IRemoteSong[] = Array.isArray(prev) ? prev.slice() : [];
    const seen = new Set<string>();
    for (const song of songs) {
        seen.add(artistSongKey(song));
    }

    let appendedCount = 0;
    for (const song of Array.isArray(next) ? next : []) {
        // 没有 id 的条目喂给 MusicList 会撞 key，直接丢
        if (!song || !song.id) {
            continue;
        }
        const key = artistSongKey(song);
        if (seen.has(key)) {
            continue;
        }
        seen.add(key);
        songs.push(song);
        appendedCount += 1;
    }

    return { songs, appendedCount };
}

/** 推断状态需要的上下文 */
export interface IArtistPageContext {
    /** 合并后的列表总数 */
    songCount: number;
    /** 适配器声明的「还有下一页」 */
    hasMore: boolean;
    /** 本页去重后真正新增的条数 */
    appendedCount: number;
}

/**
 * 根据「合并后总数 + hasMore + 本页新增数」推断下一个 `RequestStateCode`。
 *
 * 规则（每条都对应一个真实场景）：
 * 1. 一首歌都没有 → `FINISHED`。适配器失败时返回的就是空歌手，用户看到的是
 *    「没有拿到这个歌手的信息」而不是一个永远转圈的列表；
 * 2. `hasMore === false` → `FINISHED`（正常到底）；
 * 3. `hasMore === true` 但**一条新的都没拿到** → `FINISHED`。
 *    平台分页参数无效时会一直回同一批（或直接回空），继续翻就是死循环；
 * 4. 其余情况 → `PARTLY_DONE`（还能继续加载）。
 *
 * @param context 推断上下文
 * @returns 下一状态
 */
export function nextArtistState(context: IArtistPageContext): RequestStateCode {
    const { songCount, hasMore, appendedCount } = context;

    if (!(songCount > 0)) {
        return RequestStateCode.FINISHED;
    }
    if (!hasMore) {
        return RequestStateCode.FINISHED;
    }
    if (!(appendedCount > 0)) {
        return RequestStateCode.FINISHED;
    }
    return RequestStateCode.PARTLY_DONE;
}

/**
 * 首屏（`getArtistDetail`）之后「还有没有下一页」。
 *
 * 读适配器的 `hasMoreSongs`：它表达的是「`getArtistSongs(page + 1)` 会不会给新数据」。
 * 缺失时当 `false` —— 宁可少翻页，也不要发注定为空的请求。
 *
 * ## 为什么不能靠 `total > songs.length` 推断
 *
 * `getArtistDetail` 一次只给平台开放的**热门前 N 首**（`tx` 30 / `wy` 100 / `kw` 100），
 * 早期用「总数 > 已拿到条数」硬推，`tx`（周杰伦 `total_song = 979`、首屏 30 首）
 * 必然被判成「还有下一页」：列表底部 `IntersectionObserver` 立刻发一次
 * `getArtistSongs(page = 2)`，而 `tx` 的 `begin` / `num` 无效（第 2 页必然空）——
 * 用户看到**一次注定为空的请求 + 底部闪一下 loading** 才变「已经到底了」。
 *
 * 所以：`total` 只负责「共 979 首」这句话，翻页与否由适配器明说。
 *
 * @param detail 歌手详情
 */
export function resolveFirstPageHasMore(detail?: IRemoteArtist | null): boolean {
    return detail?.hasMoreSongs === true;
}

/** 首屏归一化结果 */
export interface IArtistFirstPage {
    /** 歌手详情（拿不到时为 `null`） */
    detail: IRemoteArtist | null;
    /** 第一页热门歌曲 */
    songs: IRemoteSong[];
    /** 首屏之后的状态 */
    state: RequestStateCode;
}

/**
 * 把 `getArtistDetail` 的返回值归一化成「首屏状态」。
 *
 * **这里是「换歌手必须清空重来」的落点**：首屏永远是**覆盖**，绝不 append。
 * 用户在歌手页之间跳转时，上一个歌手的歌不能残留在新页面上 ——
 * 所以这个函数只吃 `detail`，拿不到任何「之前的列表」。
 *
 * 顺带处理适配器的降级返回：失败时给的是「空歌手」（`songs: []`），
 * 这里落到 `FINISHED`，页面显示「没有拿到这个歌手的信息」，而不是一直转圈。
 *
 * @param detail 歌手详情
 * @returns 归一化后的首屏状态
 */
export function buildArtistFirstPage(detail: IRemoteArtist | null): IArtistFirstPage {
    const songs = Array.isArray(detail?.songs) ? detail.songs.slice() : [];
    return {
        detail,
        songs,
        state: nextArtistState({
            songCount: songs.length,
            hasMore: resolveFirstPageHasMore(detail),
            appendedCount: songs.length,
        }),
    };
}

/**
 * 首屏拿到的是不是**空壳歌手**（第 3 层兜底，见下）。
 *
 * ## 判据只有一条：名字为「空 / 纯空白」
 *
 * **不能**用 `songs.length === 0` 当判据 —— 「有名字但一首歌都没有」是**合法状态**
 * （刚注册的歌手号、平台只给了资料没给曲目），那时该显示「该歌手暂无歌曲」，
 * 和「这个 id 压根不是个真歌手」是两回事。混用会让合法歌手被误判成空壳。
 *
 * ## 为什么留在渲染层做兜底
 *
 * 跳歌手页的链路是「只有歌手名 → 按名字搜歌手 → 拿 id 进页面」（见 `core/artist`）。
 * 前两层（名字包含收窄、精确/别名匹配）已经保证「猜不到就不猜」，
 * 但平台仍可能给出一个**名字对得上、内容全空**的壳号（同名小号、已注销号）。
 * 那种情况下请求是成功的（`getArtistDetail` 不抛错），页面却什么也没有 ——
 * 用户看到的是一个空标题 + 空列表，只能自己按返回。
 * 这一层就是给这种情况一个明确的出口，而不是让用户对着空白页发懵。
 *
 * @param detail 歌手详情
 * @returns 是否为「没拿到资料」的空壳
 */
export function isArtistPayloadMissing(detail?: IRemoteArtist | null): boolean {
    if (!detail) {
        return true;
    }
    // ① 平台连歌手名都没给 —— 死号 / 空壳，最确定的形态
    if ((detail.name ?? "").trim().length === 0) {
        return true;
    }

    /**
     * ② 有名字，但平台**明说**一首作品都没有（`total === 0`）。
     *
     * 实测来源：网易云 `冠佑`（artistid `30525174`）返回
     * `name="冠佑" / songs=[] / total=0`（`musicSize` 为 0）。
     * 同批 5 条候选里只有这一条是零作品，另外 4 条分别是 2 / 23 / 2 / 9 首
     * （`122925679` / `刘冠佑Neil` / `黎冠佑` / `刘冠佑粉丝后援会`）。
     *
     * ⚠️ 这是**防御性**判据，不是修了什么线上缺陷：同一个名字在网易云有 5 条候选，
     * 平台首条是 2 首的正常页，这条零作品号**当前不会被选中**。加它是因为
     * 「平台把零作品号排到第一」这件事没有约束会永远不发生 —— 而一旦发生，
     * 用户看到的是一个有头像、有标题、0 首歌的页面，没有任何出口。
     * 不要按「已修复线上缺陷」复述这条改动。
     *
     * ⚠️ 三个边界，改这里之前必须看：
     * 1. **必须用 `total === 0`，不能用 `!total`**：`undefined` 是「平台没声明」，
     *    不是「平台说没有」。把它算成空壳，会把所有不返回总数的平台（或哪天字段改名）
     *    全判成死号。主理人的验收表里 `{ name:"冠佑", songs:[], total:undefined }`
     *    要求**不判空壳**，正是这一条。
     * 2. **不能只判 `songs.length === 0`**：新注册、还没发歌的真歌手也是 0 首歌，
     *    那种应该显示「该歌手暂无歌曲」，不是「没有资料」。
     * 3. **酷我 `artistid=0` 的退化查询会被这条挡住**（这是好事）：它返回
     *    `name="0" / songs=[] / total=9943`（脏数据），`total === 0` 不成立 → 不判空壳。
     *    这一条是「`total` 那一半不能省」的直接反证。
     *
     * ⚠️ 前提：`IRemoteArtist.total` 必须是**平台声明值**（没给就是 `undefined`）。
     * 目前 `kw` 有 `total ?? songs.length` 的兜底（空歌时会被算成 0 → 命中本判据），
     * 那种情况下我们确实**没有任何作品证据**，进空态是可接受的兜底；
     * 但若哪天有适配器把 `total` **无条件**派生自 `songs.length`，
     * 「平台声明 0 作品」与「我们没取到歌」就再也分不开了，本判据会开始误伤。
     *
     * 取舍：真正的「新歌手 + 平台明说 0 首」会进空态显示「没有拿到这个歌手的资料」。
     * 有名字、有 0 首、页面什么都放不出来时，给一个明确出口比给一个空列表好。
     */
    const songs = Array.isArray(detail.songs) ? detail.songs : [];
    return songs.length === 0 && detail.total === 0;
}

/** 「加载更多」一页的结果 */
export interface IArtistPageResult {
    /** 合并后的完整列表 */
    songs: IRemoteSong[];
    /** 合并后应处于的状态 */
    state: RequestStateCode;
}

/**
 * 把 `getArtistSongs` 的一页结果合并进已有列表。
 *
 * ⚠️ `page` 为 `null`（请求抛错）或「空页 + `hasMore: false`」（QQ 音乐翻页的常态）
 * 都走这里：列表不变，状态收敛到 `FINISHED` —— **不报错、不重试**。
 * 「空页也算正常结束」这个判断放在 `nextArtistState` 里，此处只负责把参数备齐。
 *
 * @param prev 已有列表
 * @param page 适配器返回的一页（可为 `null`）
 * @returns 合并结果
 */
export function applyArtistPage(
    prev: readonly IRemoteSong[] | undefined | null,
    page: { songs?: IRemoteSong[]; hasMore?: boolean } | null | undefined,
): IArtistPageResult {
    const merged = mergeArtistPage(prev, page?.songs);
    return {
        songs: merged.songs,
        state: nextArtistState({
            songCount: merged.songs.length,
            hasMore: Boolean(page?.hasMore),
            appendedCount: merged.appendedCount,
        }),
    };
}

/**
 * 该歌手的歌曲总数。
 *
 * 优先级：`total` > `songCount` > 首屏实际条数。
 * 全都没有时返回 0（标题栏据此不渲染「共 N 首」）。
 *
 * @param detail 歌手详情
 * @returns 歌曲总数
 */
export function resolveArtistTotal(
    detail?: Partial<Pick<IRemoteArtist, "total" | "songCount" | "songs">> | null,
): number {
    const candidates = [
        detail?.total,
        detail?.songCount,
        Array.isArray(detail?.songs) ? detail.songs.length : undefined,
    ];
    for (const candidate of candidates) {
        if (typeof candidate === "number" && Number.isFinite(candidate) && candidate > 0) {
            return candidate;
        }
    }
    return 0;
}

/**
 * 标题栏的统计文案（「共 N 首歌曲」「M 张专辑」）。
 *
 * **有才显示** —— 平台不给的字段直接不进数组，调用方不需要再判 `undefined`；
 * 两个都没有时返回空数组，那一行整行不渲染。
 *
 * @param detail 歌手详情
 * @returns 统计文案列表
 */
export function buildArtistStats(
    detail?: Partial<
        Pick<IRemoteArtist, "total" | "songCount" | "albumCount" | "songs">
    > | null,
): string[] {
    const stats: string[] = [];

    const total = resolveArtistTotal(detail);
    if (total > 0) {
        stats.push(`共 ${total} 首歌曲`);
    }

    const albumCount = detail?.albumCount;
    if (typeof albumCount === "number" && Number.isFinite(albumCount) && albumCount > 0) {
        stats.push(`${albumCount} 张专辑`);
    }

    return stats;
}

/**
 * 「展示情况」三件套：平台一共有多少、列表里现在展示多少、还能不能再拿一页。
 *
 * 这三个数必须**分开**看：`total` 是平台声明（`tx` 979），
 * `shownCount` 是列表真实条数（首屏 30），`hasMore` 是「还能不能再要」。
 * 把 `total` 当 `hasMore` 用，就会在首屏白请求一次注定为空的页面（见
 * `resolveFirstPageHasMore` 的说明）。
 */
export interface IArtistShownInfo {
    /** 平台声明的总数（`resolveArtistTotal` 的产出；0 = 不知道） */
    total: number;
    /** 列表里实际展示的条数 */
    shownCount: number;
    /** 还能不能再拿一页（`state === PARTLY_DONE`） */
    hasMore: boolean;
}

/**
 * 是不是「只展示了平台开放的一部分」。
 *
 * 条件就是「`total > shownCount` 且 `!hasMore`」：
 * - 还能继续加载（`hasMore`）时不算截断 —— 用户滚下去还能拿到，不需要解释；
 * - 已知总数比展示的多，且平台不会再给 → 这才是需要向用户说明的「只开放了热门前 N 首」。
 *
 * 这里**不认平台名**：`tx`（979 / 30）会命中，`wy`（589 / 100）同样会命中，
 * 都走同一句说明，不需要 `if (platform === "tx")`。
 *
 * @param info 展示情况
 * @returns 是否需要说明
 */
export function isArtistListPartial(info: IArtistShownInfo): boolean {
    if (info.hasMore) {
        return false;
    }
    const total = Number.isFinite(info.total) && info.total > 0 ? info.total : 0;
    const shown = Number.isFinite(info.shownCount) && info.shownCount > 0 ? info.shownCount : 0;
    // 一首都没展示时由「没有拿到这个歌手的信息」空态负责，不要再叠一句截断说明
    if (shown === 0) {
        return false;
    }
    return total > shown;
}

/**
 * 页头的小字注：「展示热门前 30 首」。
 *
 * 只跟着 `共 979 首歌曲` 一起出现，字号与统计行一致（不是标题级），
 * 让用户知道「数字为什么对不上」即可，不抢视觉。
 *
 * @param info 展示情况
 * @returns 文案（不需要说明时为 `null`）
 */
export function buildArtistPartialNote(info: IArtistShownInfo): string | null {
    return isArtistListPartial(info) ? `展示热门前 ${info.shownCount} 首` : null;
}

/**
 * 列表底部的说明行：「QQ 音乐仅开放该歌手热门前 30 首」。
 *
 * 平台名由调用方传进来（`getPlatformName(platform)`），
 * 这样文案对四平台都成立，也不用在 UI 里写死 `tx`。
 *
 * @param platformName 平台中文名（可空，空则去掉前缀）
 * @param shownCount 列表里实际展示的条数
 * @returns 说明文案
 */
export function buildArtistAvailabilityHint(
    platformName: string,
    shownCount: number,
): string {
    const name = (platformName ?? "").trim();
    const count = Number.isFinite(shownCount) && shownCount > 0 ? shownCount : 0;
    // 中文不加空格：`QQ 音乐仅开放…` 读起来是一句话，加了空格会像两个词
    return `${name}仅开放该歌手热门前 ${count} 首`;
}

/** 别名对比用的归一化（只去空白 + 转小写，不做任何内容删改） */
function normalizeAlias(value: string): string {
    return value.replace(/[\s\u3000]+/g, "").toLowerCase();
}
/**
 * 标题栏的副标题（外文名 / 别名）。
 *
 * 平台返回的 `alias` 里经常混着歌手名本身（`tx` 的 `周杰伦` 可能同时出现在
 * `name` 和 `alias` 里），渲染出来就是「周杰伦 / 周杰伦」，所以要按归一化后的名字去重。
 *
 * @param detail 歌手详情
 * @returns 去重后的别名列表（可能为空）
 */
export function resolveArtistAlias(
    detail?: Partial<Pick<IRemoteArtist, "name" | "alias">> | null,
): string[] {
    const name = (detail?.name ?? "").trim();
    const seen = new Set<string>();
    if (name) {
        seen.add(normalizeAlias(name));
    }

    const alias: string[] = [];
    for (const raw of detail?.alias ?? []) {
        const value = (raw ?? "").trim();
        if (!value) {
            continue;
        }
        const key = normalizeAlias(value);
        if (seen.has(key)) {
            continue;
        }
        seen.add(key);
        alias.push(value);
    }

    return alias;
}
