/**
 * @file renderer/core/shuffle-fm/source.ts
 * @description
 * 刷歌的「按平台个人 FM」取歌源：**纯逻辑 + 进程内状态**（零 IPC、零桥）。
 *
 * ## 为什么单独一层
 *
 * 刷歌（`shuffle-view`）原本只吃本地推荐引擎（本地池 + 日推）。用户要求
 * 「点电台 / 私人FM → 直接进刷歌、一直推新歌」，于是需要一条「按平台拉个人 FM」
 * 的取歌源。把「平台是否合法 / 当前源是什么 / 去重」这些**纯函数 + 状态**放在
 * 本文件，真正打平台接口的取数在 `./fetch.ts`：
 *
 * - 本文件不 import 任何桥 / 网络模块，单测可直接在 Node 里跑；
 * - `fetch.ts` 才 import `PlatformAdapter` / `account-feed`。
 *
 * ## 无平台 = 不启用
 *
 * `activeSource` 默认 `null`，表示「走原来的本地推荐引擎」。只有从账号卡片区点了
 * 「电台」才会被 `setShuffleFmSource()` 写成具体平台。**没有源时，刷歌的所有取歌
 * 路径逐字保持改造前的行为**（`controller.ts` 里的分支只认 `getShuffleFmSource()`）。
 *
 * ## 为什么状态是进程内变量
 *
 * 刷歌会话本身也不是跨重启的（见 `controller.ts` 的 `shuffleSession`），
 * FM 源同理：重启应用后默认回到本地推荐。退出刷歌 / 切平台时必须清掉，
 * 否则下次「无平台」进刷歌会串到上一次的平台 FM 上。
 */

import { songKeyOf } from "@renderer/core/recommend/keys";
import type { IRemoteSong } from "@shared/platform-adapter/main/types";

/**
 * 支持「个人 FM」的账号平台。
 *
 * 与 `core/account-feed` 的聚合平台一致（wy / tx / kg / qishui / bodian）。
 * `kw` **不在其中**：它没有个人 FM 能力，给进来会被 fetch 层当成空数据。
 */
export type ShuffleFmPlatform = "wy" | "tx" | "kg" | "qishui" | "bodian";

/** 合法平台清单（顺序与账号聚合器一致，便于阅读） */
export const SHUFFLE_FM_PLATFORMS: readonly ShuffleFmPlatform[] = [
    "wy",
    "tx",
    "kg",
    "qishui",
    "bodian",
];

/**
 * 判断一个值是不是合法的 FM 平台（纯函数，单测用）。
 *
 * @param value 任意值（来自歌曲的 `platform` 字段 / 调用方入参）
 * @returns 是否合法
 */
export function isShuffleFmPlatform(value: unknown): value is ShuffleFmPlatform {
    return (
        typeof value === "string" &&
        (SHUFFLE_FM_PLATFORMS as readonly string[]).includes(value)
    );
}

/**
 * 账号卡片区「电台」卡片被点击时，应该以哪个平台进刷歌（纯函数，单测用）。
 *
 * 优先级：**被点那首歌的来源平台** > **当前筛选平台**。
 * 两者都不是合法 FM 平台时返回 `null` —— 调用方据此回落旧的「固定队列播放」，
 * 绝不把歌塞进一个取不到的未知平台。
 *
 * 抽成纯函数是为了让「点卡片 = 进刷歌（带平台）」这条交互可被单测钉住，
 * 而不是只藏在 tsx 的 `onClick` 里。
 *
 * @param itemPlatform 被点歌曲的 `platform`
 * @param filterPlatform 当前筛选平台（`AccountCardPlatform`，可能为 `all`）
 * @returns 合法的 FM 平台；都不是则为 `null`
 */
export function resolveCardFmTarget(
    itemPlatform: unknown,
    filterPlatform: unknown,
): ShuffleFmPlatform | null {
    if (isShuffleFmPlatform(itemPlatform)) {
        return itemPlatform;
    }
    if (isShuffleFmPlatform(filterPlatform)) {
        return filterPlatform;
    }
    return null;
}

/**
 * 一个「按平台个人 FM」的刷歌源。
 *
 * `mode` / `scene` 只对汽水有意义（汽水推荐场景 = 以某个 `scene` 起一条 FM）；
 * 卡片点击时通常没有 scene（用平台默认 FM），这里留出字段以便将来「场景卡」
 * 能原样透传（对齐 `provider-source.ts` 的 `resolvePersonalFm`）。
 */
export interface IShuffleFmSource {
    /** 目标平台 */
    platform: ShuffleFmPlatform;
    /**
     * 取歌通道（默认 `"fm"` = 平台私人 FM）。
     *
     * - `"fm"`：私人 FM / 平台电台流（wy/tx/kg/qishui/bodian 的默认无限流）；
     * - `"guessYouLike"`：QQ「猜你喜欢」（`/user/guess-you-like`，另一条独立的
     *   歌曲流，和私人 FM 内容不同）。只有 tx 支持，其它平台会被 fetch 层回落到 `fm`。
     */
    channel?: ShuffleChannel;
    /** 汽水启动模式（可选，透传给 `getPersonalFm`） */
    mode?: string;
    /**
     * 平台侧的「选择 id」（可选）。语义由**平台自己**定义，不做跨平台翻译：
     *
     * - `qishui`：推荐场景 id（`SCENE_RCMD` 的 scene）；
     * - `tx`：猜你喜欢模式目录条目的 `poolId`（`tracks?pool=`）；
     * - `kg`：私人 FM 的 AI 池 id（`song_pool_id`，`0/1/2`）；
     * - `wy`：`SCENE_RCMD` 的场景 id（`submode`）；
     * - `bodian`：无（忽略）。
     */
    scene?: string | null;
    /**
     * QQ 私人 FM 的续批页码（1 起）。
     *
     * 上游 `/user/personal-fm?page=` 每页固定 10 首、最多 100 页；每次续批
     * 由 fetch 层读它、请求后自增，做到「一直往下推新歌」而不是反复第 1 页。
     * 其它平台不用它（各自内部是状态化的连续流）。
     */
    page?: number;
}

/** 无限播放卡的取歌通道 */
export type ShuffleChannel = "fm" | "guessYouLike";

/** 当前生效的 FM 源（`null` = 走本地推荐引擎，与改造前一致） */
let activeSource: IShuffleFmSource | null = null;

/**
 * 设置当前刷歌源（UI / controller 唯一写入口）。
 *
 * 传非法平台 / `null` / `undefined` 一律**清空**：宁可回到本地推荐，也不要因为
 * 一个脏值把整条取数链断在一个未知平台上。
 *
 * @param input `{ platform, mode?, scene? }`；`platform` 非法即视为清空
 * @returns 实际生效的源（清空时为 `null`）
 */
export function setShuffleFmSource(
    input:
        | {
              platform?: unknown;
              channel?: unknown;
              mode?: unknown;
              scene?: unknown;
          }
        | null
        | undefined,
): IShuffleFmSource | null {
    if (!input || !isShuffleFmPlatform(input.platform)) {
        activeSource = null;
        return null;
    }
    const source: IShuffleFmSource = { platform: input.platform };
    if (input.channel === "fm" || input.channel === "guessYouLike") {
        source.channel = input.channel;
    }
    if (typeof input.mode === "string" && input.mode) {
        source.mode = input.mode;
    }
    if (typeof input.scene === "string" && input.scene) {
        source.scene = input.scene;
    }
    activeSource = source;
    return activeSource;
}

/**
 * 取当前生效的刷歌源。
 *
 * @returns 源（`null` = 本地推荐引擎）
 */
export function getShuffleFmSource(): IShuffleFmSource | null {
    return activeSource;
}

/**
 * 就地改写当前源的「模式 / 选择 id」（刷歌页切平台模式时用）。
 *
 * 只改 `mode` / `scene`，**保留** `platform` / `channel` / `page` ——
 * 切模式不该把平台或取歌通道一起切掉。没有生效源时返回 `null`（调用方据此忽略）。
 *
 * 空字符串 / `null` / `undefined` 一律视为「没有选择」，把字段**删掉**而不是存空串：
 * `fetch.ts` 对 `source.mode` / `source.scene` 的判定是 `Boolean(...)`，
 * 存 `""` 虽然也能工作，但会让「当前选择」的比较（UI 打勾）变得含糊。
 *
 * @param mode 平台模式（如 `FAMILIAR` / `small`）
 * @param scene 平台选择 id（如 QQ poolId / 酷狗池 id / 场景 id）
 * @returns 改写后的源（没有生效源时为 `null`）
 */
export function setShuffleFmSourceSelection(
    mode?: unknown,
    scene?: unknown,
): IShuffleFmSource | null {
    if (!activeSource) {
        return null;
    }
    const next: IShuffleFmSource = { ...activeSource };
    const nextMode = typeof mode === "string" ? mode.trim() : "";
    const nextScene = typeof scene === "string" ? scene.trim() : "";
    if (nextMode) {
        next.mode = nextMode;
    } else {
        delete next.mode;
    }
    if (nextScene) {
        next.scene = nextScene;
    } else {
        delete next.scene;
    }
    activeSource = next;
    return activeSource;
}

/**
 * 清空当前刷歌源（退出刷歌 / 切平台时调用）。
 *
 * 不清的话，下一次「无平台」进刷歌会继续拉上一次那个平台的 FM（串台）。
 */
export function clearShuffleFmSource(): void {
    activeSource = null;
}

/**
 * 按「歌曲键」去重一批 FM 歌曲（纯函数，单测用）。
 *
 * 两个用途：
 * 1. **单批内**去重：平台一次回的歌可能自带重复（跨接口拼接 / 同曲多版本）；
 * 2. **与已播放队列**去重：续批时把当前队列的歌键传进来，只留新歌，
 *    避免「刚放过的又塞回队列」（`appendMusicQueue` 还会按 `platform+id` 再排一次，
 *    但这里先排掉能减少无效追加、也方便单测断言）。
 *
 * 键必须由 `keys.songKeyOf()` 生成 —— 手写 `platform:id` 一条都排不掉。
 *
 * @param songs 候选歌曲（可含脏数据）
 * @param exclude 需要排除的歌曲键集合（`platform|musicId`）
 * @param limit 最多保留多少首；不传 = 不截断
 * @returns 去重后的歌曲（保持原顺序）
 */
export function dedupeFmSongs<T extends { platform?: string; id?: string; musicId?: string }>(
    songs: readonly T[] | null | undefined,
    exclude: ReadonlySet<string> = new Set<string>(),
    limit?: number,
): T[] {
    const seen = new Set<string>(exclude);
    const result: T[] = [];
    for (const song of songs ?? []) {
        if (!song || !song.platform || !(song.id || song.musicId)) {
            continue;
        }
        const key = songKeyOf(song);
        if (seen.has(key)) {
            continue;
        }
        seen.add(key);
        result.push(song);
        if (typeof limit === "number" && limit > 0 && result.length >= limit) {
            break;
        }
    }
    return result;
}

/**
 * 把平台统一的 `IRemoteSong[]` 收敛成能进播放队列的 `IMusic.IMusicItem[]`。
 *
 * `IRemoteSong` 本身就是 `IMusic.IMusicItem` 的超集（`extends`），所以这里只做
 * **脏数据过滤**（没有 id / platform 的歌进队列会让取址直接失败），不做字段重映射 ——
 * 让 `$raw` 等平台原始字段原样保留，播放取址时可能用得上。
 *
 * @param songs 平台返回的歌曲
 * @returns 可直接进队列的歌曲
 */
export function normalizeFmSongs(
    songs: readonly IRemoteSong[] | null | undefined,
): IMusic.IMusicItem[] {
    return (songs ?? []).filter(
        (song): song is IRemoteSong => Boolean(song?.platform && song?.id),
    );
}
