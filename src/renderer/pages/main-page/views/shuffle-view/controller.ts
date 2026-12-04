/**
 * @file pages/main-page/views/shuffle-view/controller.ts
 * @description
 * 刷歌模式的**进出编排**：窗口变形 + 模式状态 + 首批播放。
 *
 * 三件事必须按顺序发生，所以集中在这里，不散落在组件里：
 * 1. 切模式状态（`shuffleActiveStore`）→ 渲染层隐藏侧栏 / 播放条、铺开 `ShuffleView`；
 * 2. 窗口变形成 2:3 竖屏（`@main/window` IPC）；
 * 3. 拉第一批推荐并开播（`nextShuffleBatch` → `playMusicWithReplaceQueue`）。
 *
 * ## 为什么先切状态再变形窗口
 *
 * 窗口 `setSize` 是同步生效的，如果先变形再切页面，用户会看到一帧
 * 「横排布局被挤进 640 宽的竖窗」—— 侧栏、播放条全挤在一起，非常难看。
 * 反过来先切页面，最坏也只是竖屏页面在横窗里停一帧（内容居中，不丑）。
 *
 * ## 刷歌会话：只在应用启动时挑一次歌单
 *
 * `ShuffleView` 一退出就卸载，组件里的「首屏只拉一次」开关跟着重置。没有本层的
 * `shuffleSession` 的话，每次进刷歌页都会重新拉一批歌、把用户正在听的那首换掉。
 * 所以「队列是不是还是我们挑的那份」由本层按队列指纹判定（见 `hasShuffleSession`），
 * 组件只需要问一句「还能接着听吗」。
 *
 * ## 补歌为什么是 5 首
 *
 * 用户要求「播到倒数第 5 首时，再加载 5 首」。小批量补歌带来一个副作用：
 * 配比（每 30 首 N 首熟悉）必须按**会话内的全局序号**算，否则每批都从 0 起算，
 * 30 首的尺度会被切成六个小窗、实际掺入比例远低于档位说明 —— 见 `appendShuffleBatch`。
 *
 * ## 预生成队列：歌在启动时就挑好
 *
 * 用户要求「刷歌的播放列表在应用启动时生成」，并且首页刷歌卡片要拿这批
 * 第一首的封面当底图。所以本模块有第二份内存态（`preparedShuffle` /
 * `preparedShuffleStore`）：启动时 `prepareShuffleQueue()` 只**取歌**，
 * 不碰播放器也不出声；用户点进刷歌页时 `playPreparedShuffleQueue()` 才消费。
 * 消费后 `preparedShuffle` 置空、store 保留 —— 首页封面不会忽然变空。
 *
 * ## 推荐侧从哪来：本地候选池优先，池子没铺开就回落旧路径
 *
 * 取歌统一走 `requestFirstSongs` / `requestAppendSongs`，两处都先问一句
 * `pickPoolCandidates`：池子里有足够多「按标签权重排好序」的候选就用它，
 * 否则传 `undefined`，`nextShuffleBatch` 完全落回「歌手 / 专辑扩展」——
 * 也就是说池子出问题时，刷歌只是「变回接入前的样子」，不会出错、不会空批。
 *
 * ## 候选池的数据库坏掉时（1.1.5 真机事故）
 *
 * `indexedDB.open("melodock-shuffle-pool")` 可能整个打不开
 * （`Internal error opening backing store`）。本模块**不自己处理降级** ——
 * 那件事在 `core/shuffle-pool/pool-store.ts`：先尝试打开，失败就换成内存版
 * `IPoolStore`（本次会话有效），于是「刷歌」照常能跑。这里只负责两件用户可见的事：
 *
 * 1. 文案：`describeShuffleFailure` 把原文换成一句人话（原文进主进程日志）；
 * 2. 恢复入口：`rebuildShuffleIndex()`（删库重建，见文件末尾）。
 */

import { toast } from "react-toastify";
import Store from "@/common/store";
import trackPlayer from "@renderer/core/track-player";
import {
    invalidateProfileCache,
    nextShuffleBatch,
    recordDislike,
    REC,
} from "@renderer/core/recommend";
import { songKeyOf } from "@renderer/core/recommend/keys";
import musicSheetDB from "@renderer/core/db/music-sheet-db";
import { isSubscribedLikeSheet } from "@renderer/core/music-sheet/aggregate-mode";
import {
    requestEnterShuffleWindow,
    requestExitShuffleWindow,
} from "@renderer/core/shuffle-window";
import { startBlurTransition } from "@renderer/core/fullscreen-blur-transition";
import {
    describeShuffleFailure,
    pickPoolSongs,
    rebuildShufflePoolIndex,
    recordPoolFeedback,
    reportShufflePoolFailure,
} from "@renderer/core/shuffle-pool";
import { loadDailyAll } from "@renderer/core/home-feed/daily-all";
import {
    clearShuffleFmSource,
    getShuffleFmSource,
    setShuffleFmSource,
} from "@renderer/core/shuffle-fm/source";
import { fetchPlatformFmSongs } from "@renderer/core/shuffle-fm/fetch";
import { resetFmSelectionAvailability } from "@renderer/core/shuffle-fm/mode-availability";
import { getShuffleModeMeta, shuffleActiveStore } from "./store";

/**
 * 刷歌模式的单首取址总预算（R2）。
 *
 * 刷歌是「连续听、快速跳过」的场景：单首最多等 6s，拿不到就交给自动连跳，
 * 不再让平台×源×档位叠加到十几秒。普通播放不传，由主进程默认 12s。
 */
const SHUFFLE_RESOLVE_BUDGET_MS = 6_000;

/** 一批刷歌候选的条数：首次进入 / 换档位时拉的一批（30 是用户说配比时用的窗口，也够听一阵） */
export const SHUFFLE_BATCH_SIZE = REC.DEFAULT_BATCH_SIZE;

/**
 * 队列见底时补的条数。
 *
 * 用户要的是「播到**倒数第 5 首**时，再加载 **5 首**新歌」—— 补的量和预留量是同一个数，
 * 所以剩 5 首时补 5 首，队列永远比播放位置长 5 首，既不会听到最后忽然卡住，
 * 也不会一次灌几百首让「下一首」变成漫长的等待。
 */
export const SHUFFLE_APPEND_SIZE = 5;

/**
 * 进入刷歌模式的选项。
 *
 * 不传（或 `platform` 非法）= 走原来的**本地推荐引擎**，行为与改造前逐字一致。
 * 传了合法平台 = 切到「按平台个人 FM」取歌（账号卡片区点「电台」走这条）。
 */
export interface IStartShuffleModeOptions {
    /** 目标平台的个人 FM（wy / tx / kg / qishui / bodian）；非法值忽略 */
    platform?: string;
    /** 取歌通道（`"fm"` 私人 FM / `"guessYouLike"` QQ 猜你喜欢；非法值按 fm） */
    channel?: string;
    /** 汽水启动模式（可选，透传给 `getPersonalFm`） */
    mode?: string;
    /** 汽水场景 id（可选） */
    scene?: string | null;
}

/**
 * 进入刷歌模式。
 *
 * @param options 可选：带平台则切到该平台「个人 FM」取歌；不带则保持本地推荐（旧行为）
 * @returns 是否成功进入（窗口变形失败时保持普通布局，不让用户卡在竖屏里）
 */
export async function startShuffleMode(
    options: IStartShuffleModeOptions = {},
): Promise<boolean> {
    /**
     * 先落 FM 源：`ShuffleView` 首屏 effect 会读它决定「消费预生成队列 / 续用旧会话 /
     * 现场拉一批」，所以必须在切页面之前写好。无平台时这里会把源清空 ——
     * 保证「从电台进来过、退出后又从首页刷歌卡进来」不会串到上一个平台的 FM。
     */
    setShuffleFmSource(
        options.platform
            ? {
                  platform: options.platform,
                  channel: options.channel,
                  mode: options.mode,
                  scene: options.scene,
              }
            : null,
    );
    /**
     * 每次重新进入刷歌，清掉「某档取不到歌」的记忆：上次的空批次可能是网络抖动，
     * 不能永久把用户挡在模式菜单外面（`mode-availability.ts` 是会话级记忆）。
     */
    resetFmSelectionAvailability();

    if (shuffleActiveStore.getValue()) {
        return true;
    }

    // 1. 先切页面：见文件头注释
    shuffleActiveStore.setValue(true);

    // 2. 再变形窗口
    const resized = await requestEnterShuffleWindow();
    if (!resized) {
        // 拿不到窗口桥（理论上只会在扩展窗口 / 测试环境发生）：退回普通布局
        shuffleActiveStore.setValue(false);
        clearShuffleFmSource();
        toast.error("进入刷歌模式失败：窗口无法变形");
        return false;
    }

    return true;
}

/**
 * 退出刷歌模式：解锁比例并精确还原窗口，然后才收起 `ShuffleView`。
 *
 * @returns 是否成功退出
 */
export async function stopShuffleMode(): Promise<boolean> {
    if (!shuffleActiveStore.getValue()) {
        return true;
    }

    /**
     * 先起整页高模糊，再还原窗口。
     *
     * `requestExitShuffleWindow()` 是主进程逐帧动画（380ms），而整壳硬切要等它
     * 跑完才发生（下面的 `setValue(false)`）。若等硬切时才糊，用户会先看一段
     * 「清晰的窗口在变形」再突然糊一下，观感断裂。这里先把 UI 糊住并 hold，
     * 等 `shuffleActiveStore` 变 false 时由 FoliaTransitionOverlay 调
     * `releaseBlurTransition()` 放行渐变清晰。
     */
    startBlurTransition({ holdUntilRelease: true, maxHoldMs: 8000 });

    // 先还原窗口再切页面：反过来的话会有一帧「横排布局挤在竖窗里」。
    // 用 try/finally 保证窗口桥抛异常时也会硬切，否则过渡只能等 8s 兜底。
    let restored = false;
    try {
        restored = await requestExitShuffleWindow();
    } finally {
        shuffleActiveStore.setValue(false);
        /**
         * 退出刷歌时清 FM 源：否则「从电台进来 → 退出 → 再从首页刷歌卡进来」
         * 会继续拉上一次那个平台的 FM（串台）。下次从电台卡片进来会重新写入。
         */
        clearShuffleFmSource();
        // 「某档取不到歌」的记忆同样只对本次会话有效
        resetFmSelectionAvailability();
    }

    if (!restored) {
        toast.error("窗口还原失败，请手动调整窗口大小");
        return false;
    }
    return true;
}

/* ------------------------------------------------------------- 熟悉歌曲池 */

/**
 * 熟悉池的内存缓存时长。
 *
 * 30 秒是个折中：一次刷歌（30 + 30 + …）里不会重复扫三张表，
 * 而用户刚收藏一首歌、十几秒后想刷到它，也不需要重启应用。
 */
const FAMILIAR_POOL_TTL_MS = 30_000;

/**
 * 熟悉池的数量上限。
 *
 * 配比函数只需要「按比例抽样」，几千首全塞进去既慢（`bulkGet` 一次几百条
 * 就要几十毫秒）又没必要 —— 400 首里随机抽，分布已经足够均匀。
 */
const FAMILIAR_POOL_LIMIT = 400;

/** 熟悉池缓存（`null` = 无缓存） */
let familiarPoolCache: { at: number; songs: IMusic.IMusicItem[] } | null = null;

/**
 * 清空熟悉池缓存（收藏变化 / 点了不喜欢之后调用）。
 */
export function invalidateFamiliarPoolCache(): void {
    familiarPoolCache = null;
}

/**
 * 这张歌单里的歌算不算「熟悉」。
 *
 * 用户定义：**我喜欢 + 收藏歌单 + 订阅歌单**。
 * 本库的 `SheetType` 只有四种，逐一对应：
 * - `favorite`：「我喜欢」；
 * - `subscribed` / `aggregate + subscribe`：订阅歌单（用现成的语义判定，
 *   不自己写 `type === "subscribed"`，否则聚合订阅会被漏掉）；
 * - `local` / `aggregate`（快照）：用户自己的收藏歌单；
 * - `type` 缺省：老数据，等同 `local`。
 *
 * 换句话说「所有歌单都算」—— 这个结论要写出来，否则将来有人看到
 * `isSubscribedLikeSheet` 会以为漏了 local。
 *
 * @param sheet 库里的歌单行
 * @returns 是否计入熟悉池
 */
function isFamiliarSheet(sheet: IMusic.IDBMusicSheetItem): boolean {
    if (sheet?.type === "favorite") {
        return true;
    }
    if (isSubscribedLikeSheet(sheet)) {
        return true;
    }
    return (
        sheet?.type === undefined ||
        sheet?.type === "local" ||
        sheet?.type === "aggregate"
    );
}

/**
 * 取「熟悉歌曲池」：我喜欢 + 收藏歌单 + 订阅歌单里的全部歌曲。
 *
 * 读法与 `recommend/singleton.ts` 的 `dexieFavoriteSource` 一致：
 * `sheets` 里的 `musicList` 只存 `{ platform, id }` 引用，详情要去 `musicStore` 批量取。
 *
 * 为什么不复用 `dexieFavoriteSource.loadFavorites`：那个只读「我喜欢」一张表，
 * 而且带了 `slice(0, limit)`；这里要跨全部歌单汇总、按歌曲键去重。
 *
 * 缓存 30 秒：每批追加都全表扫一遍的话，切歌会明显发涩（见 `FAMILIAR_POOL_TTL_MS`）。
 *
 * @returns 熟悉歌曲（去重、最多 `FAMILIAR_POOL_LIMIT` 首；失败返回空数组，不抛）
 */
export async function loadFamiliarPool(): Promise<IMusic.IMusicItem[]> {
    const now = Date.now();
    if (familiarPoolCache && now - familiarPoolCache.at < FAMILIAR_POOL_TTL_MS) {
        return familiarPoolCache.songs;
    }

    try {
        const sheets = await musicSheetDB.sheets.toArray();
        const refs: [string, string][] = [];
        const seen = new Set<string>();

        for (const sheet of sheets ?? []) {
            if (!isFamiliarSheet(sheet)) {
                continue;
            }
            for (const ref of sheet.musicList ?? []) {
                if (!ref?.platform || !ref?.id) {
                    continue;
                }
                /**
                 * 按 `songKeyOf` 去重而不是 `platform|id` 字符串拼接：
                 * 同一首歌可能同时出现在「我喜欢」和收藏歌单里，
                 * 键的生成规则只认 `keys.ts` 一家（手拼会漏掉归一化）。
                 */
                const key = songKeyOf(ref as IMusic.IMusicItem);
                if (seen.has(key)) {
                    continue;
                }
                seen.add(key);
                refs.push([String(ref.platform), String(ref.id)]);
            }
        }

        if (refs.length === 0) {
            familiarPoolCache = { at: now, songs: [] };
            return [];
        }

        /**
         * 先打散再截断，而不是「读到第 400 条就停」。
         *
         * 库里的歌单加起来轻松上千首：按表顺序截断的话，超过 400 的那部分
         * **永远**进不了熟悉池（用户收藏的歌单有 500 首，后 100 首就再也刷不到）。
         * 打散后每 30 秒换一批样本，长期看分布是均匀的，代价只是一次数组洗牌。
         */
        shuffleInPlace(refs);
        const picked = refs.slice(0, FAMILIAR_POOL_LIMIT);

        const rows = await musicSheetDB.musicStore.bulkGet(picked);
        // 存量库里可能有「引用还在、详情行已没」的孤儿引用，过滤掉。
        // 用断言收窄而不是类型谓词：表里的行类型带 `$$ref` 内部字段（`musicRefSymbol`），
        // 谓词写成 `IMusic.IMusicItem` 会被 TS 判为「不比原类型更窄」。
        const songs = rows.filter(
            (row) => Boolean(row?.platform && row?.id),
        ) as IMusic.IMusicItem[];
        familiarPoolCache = { at: now, songs };
        return songs;
    } catch {
        // 读库失败不该让刷歌停摆：这一批退化成「不掺熟悉歌」
        return [];
    }
}

/**
 * 原地洗牌（Fisher-Yates）。
 *
 * 项目里没有现成的通用洗牌工具（播放器的 `shuffle` 在 `track-player` 内部），
 * 而这里只需要对 `[platform, id][]` 洗一下，不值得为此新增一个依赖或导出。
 *
 * @param list 待洗牌的数组（原地修改）
 */
function shuffleInPlace<T>(list: T[]): void {
    for (let i = list.length - 1; i > 0; i -= 1) {
        const j = Math.floor(Math.random() * (i + 1));
        const tmp = list[i];
        list[i] = list[j];
        list[j] = tmp;
    }
}

/* ------------------------------------------------------------- 刷歌会话 */

/**
 * 本次应用运行期间的刷歌会话。
 *
 * 为什么要有它：`ShuffleView` 每次退出都会卸载，重新进入时组件里的 `bootstrappedRef`
 * 会重置 —— 没有这层会话记录的话，每进一次刷歌页都会重新拉一批歌、把队列和
 * 正在播放的歌一起换掉。用户明确要求「只在应用启动时加载一次歌单」。
 *
 * 进程内变量（不是 localStorage）：重启应用本来就该重新挑歌，
 * 而且队列本身也不是跨重启连续播放的。
 */
interface IShuffleSession {
    /** 队列指纹：`长度|首曲键|尾曲键` —— 见 `queueSignature` */
    signature: string;
    /** 本会话已经生成过多少首（配比的全局序号；补歌时作为 `familiarOffset`） */
    generated: number;
}

let shuffleSession: IShuffleSession | null = null;

/**
 * 队列指纹。
 *
 * 只认「长度 + 首曲 + 尾曲」而不是整队列哈希：一次会话能长到几百首，
 * 每次进页面都算一遍全量哈希不值当；而队列被外部替换（用户去放别的歌单）
 * 时长度几乎必然变化，长度相同的巧合再被首尾两首卡住。
 * 用户只是在刷歌队列里切歌 / 上一首，这三个值都不变 —— 正是我们要的「还是那一份」。
 *
 * @param queue 当前播放队列
 * @returns 指纹字符串（空队列为 `"0"`）
 */
function queueSignature(queue: readonly IMusic.IMusicItem[]): string {
    if (queue.length === 0) {
        return "0";
    }
    return `${queue.length}|${songKeyOf(queue[0])}|${songKeyOf(queue[queue.length - 1])}`;
}

/**
 * 当前播放队列是否仍是本次运行里的刷歌队列。
 *
 * `false` = 用户正在播别的歌单（或队列已被替换），进刷歌页时应该重新拉一批。
 *
 * @returns 是否还是刷歌会话的队列
 */
export function hasShuffleSession(): boolean {
    if (!shuffleSession) {
        return false;
    }
    return shuffleSession.signature === queueSignature(trackPlayer.musicQueue);
}

/* --------------------------------------------------------------- 取一批歌 */

/**
 * 从**本地候选池**取这一批的「推荐侧」候选（标签推荐）。
 *
 * ## 为什么取 2 倍数量
 *
 * `nextShuffleBatch` 拿到 `candidateSongs` 后**先过滤再截断**：
 * 黑名单（`exclude` ∪ `dislikedSongs`）会先剔掉一批，之后才 `slice(0, size)`，
 * 且这批用不完的部分还会被配比掺熟悉歌顶掉。按 2 倍取，过滤 + 掺配之后
 * 推荐侧仍有 `size` 首可用；池子本来就按权重排好序，多抽几首的代价只是几十行打分。
 *
 * ## 为什么不够就整批不传
 *
 * 池子太少（不足目标量的一半）说明它还没铺开 —— 首次启动同步要跑一两分钟，
 * 期间池子是空的。这时**返回 `undefined`**（等价于不传），
 * 管线会完全落回旧的「歌手 / 专辑扩展」路径，刷歌行为与接入前一致。
 * 半桶水地传两三首反而会让新会话几乎全是熟悉歌，用户会觉得「推荐变窄了」。
 *
 * ## 为什么还要 try/catch
 *
 * `pickPoolSongs` 自己保证不抛（内部已吞掉 IndexedDB / 打分异常），
 * 但这是「刷歌的主路径」：任何一处漏网的 reject 都会让用户点了「换一批」却毫无反应。
 * 所以这里再兜一层 —— 失败就当池子为空，本批回落旧路径，**绝不让刷歌失败**。
 *
 * @param size 这一批要几首（用于换算取多少候选、以及「够不够」的门槛）
 * @param exclude 需要排除的歌曲键集合（当前队列 / 队尾最近若干首）
 * @returns 候选歌曲；池子为空或太少时为 `undefined`（= 调用方不要传这个选项）
 */
async function pickPoolCandidates(
    size: number,
    exclude: ReadonlySet<string>,
): Promise<IMusic.IMusicItem[] | undefined> {
    try {
        const pooled = await pickPoolSongs(size * 2, exclude);
        /**
         * 刷歌候选里加入各平台「每日推荐」（用户规则 8）。
         *
         * `loadDailyAll` 自带 60 秒缓存，换批不会重复打平台接口；它已经包含
         * 平台日推 + 本地池，所以合并时按 `songKeyOf` 去重即可。
         * 取数失败就当没有日推，绝不影响刷歌主路径。
         */
        const dailySongs = await loadDailyAll()
            .then((result) => result.songs)
            .catch((error) => {
                console.warn("[shuffle] 取每日推荐失败（本批只用本地池）", error);
                return [] as IMusic.IMusicItem[];
            });

        const merged: IMusic.IMusicItem[] = [];
        const seen = new Set<string>(exclude);
        for (const song of [...dailySongs, ...pooled]) {
            const key = songKeyOf(song);
            if (!key || seen.has(key)) {
                continue;
            }
            seen.add(key);
            merged.push(song);
        }

        return merged.length >= Math.ceil(size * 0.5) ? merged.slice(0, size * 2) : undefined;
    } catch (error) {
        console.warn("[shuffle-pool] 取候选失败（本批回落平台扩展）", error);
        return undefined;
    }
}

/**
 * 取「第一批」候选（首批播放 / 启动预生成共用同一套口径）。
 *
 * 抽出来的原因：`playShuffleBatch` 与启动时的 `prepareShuffleQueue` 只差
 * 「排不排当前队列 / 播不播」，取歌这半段（熟悉池 + 档位配比 + 全局序号从 0 起算）
 * 必须完全一致 —— 复制一遍的话，将来改配比参数只改一处，
 * 「启动预生成的那一批」和「进页面现场拉的那一批」就会按不同规则出歌。
 *
 * `familiarOffset` 显式写 0：首批就是刷歌序列的第 0 首。不写虽然默认也是 0，
 * 但读代码的人得去翻 `pipeline.ts` 才知道。
 *
 * 推荐侧优先用本地候选池（`pickPoolCandidates`）：池子够大时按标签权重出歌，
 * 池子还没铺开（首次启动同步中）时 `candidateSongs` 为 `undefined`，管线自然回落旧路径。
 *
 * @param exclude 需要排除的歌曲键集合
 * @returns 候选歌曲（可能为空数组；异常向上抛，由调用方决定怎么提示）
 */
async function requestFirstSongs(
    exclude: ReadonlySet<string>,
): Promise<IMusic.IMusicItem[]> {
    /**
     * 指定了平台 FM 源：首批直接拉该平台「个人 FM」，**不走本地推荐引擎**
     * （这正是「点电台 = 像汽水 App 一样一直推平台新歌」的核心）。
     * 无源时走下面的旧路径，逐字不变。
     */
    const fmSource = getShuffleFmSource();
    if (fmSource) {
        return await fetchPlatformFmSongs(fmSource, {
            limit: SHUFFLE_BATCH_SIZE,
            exclude,
        });
    }

    const familiarPool = await loadFamiliarPool();
    const { familiar } = getShuffleModeMeta();
    const candidateSongs = await pickPoolCandidates(SHUFFLE_BATCH_SIZE, exclude);
    const batch = await nextShuffleBatch(SHUFFLE_BATCH_SIZE, {
        exclude,
        familiarPool,
        familiarRatio: familiar,
        familiarOffset: 0,
        candidateSongs,
    });
    return batch.songs ?? [];
}

/**
 * 拉一批刷歌候选，替换播放队列并播放第一首。
 *
 * 首批与「换一批」都按当前档位掺熟悉歌 —— 只让追加批次遵守档位的话，
 * 用户切换档位后点「换一批」会觉得完全没生效。
 *
 * @param exclude 需要排除的歌曲键集合（当前队列，避免「换一批」立刻重复）
 * @returns 是否成功开播
 */
export async function playShuffleBatch(
    exclude: ReadonlySet<string> = new Set<string>(),
): Promise<boolean> {
    try {
        const songs = await requestFirstSongs(exclude);
        if (songs.length === 0) {
            /**
             * 空批次**不写「未登录」**：这里拿不到歌的原因可能是断网、平台抽风、
             * 该模式当前没有内容…… 单看这个返回值**无法区分**，写「可能未登录」就是
             * 拿猜测冒充结论（真机已出现「明明登录了却提示未登录」）。
             *
             * 已登录但某个模式取不到歌的情况在 `fetch.ts` 就回落到默认电台流了，
             * 走到这里的只剩「真的一首都拿不到」，给中性文案即可。
             */
            toast.error(
                getShuffleFmSource()
                    ? "该平台暂时没有返回歌曲，请稍后再试"
                    : "暂时没有可推荐的歌曲，稍后再试",
            );
            return false;
        }

        // 标记播放来源：回响统计按「推荐」分桶
        trackPlayer.setPlayContext({ type: "recommend", recommendId: "shuffle" });
        // 用新队列替换旧的：刷歌模式下的「上一首 / 下一首」就在这批里走
        await trackPlayer.playMusicWithReplaceQueue(songs, songs[0], {
            budgetMs: SHUFFLE_RESOLVE_BUDGET_MS,
            source: "shuffle",
        });

        /**
         * 队列刚被整批替换，指纹要按**替换后**的队列读 —— 不能用入参 `songs` 拼：
         * `playMusicWithReplaceQueue` 会补 `sortIndexSymbol`，随机播放模式下还会再洗一次牌，
         * 用入参算出来的首尾两首可能和真正躺在队列里的那两首不是一回事。
         */
        shuffleSession = {
            signature: queueSignature(trackPlayer.musicQueue),
            generated: songs.length,
        };
        return true;
    } catch (error) {
        /**
         * 失败（连同上面「空批次」的提前返回）都**不动** `shuffleSession`：保留旧会话，
         * 免得「换一批」偶尔失败一次就把用户的队列判成「非刷歌」，
         * 下次进页面又把正在听的歌换掉。
         *
         * 文案走 `describeShuffleFailure`：本机存储打不开时
         * （真机报障 `UnknownError Internal error opening backing store…`）
         * 用户看到的是「已切到临时模式」而不是一串英文 —— 原文进日志，
         * 而且带库名 / `databases()` 列表 / 配额，下一次报障能直接定位。
         */
        toast.error(describeShuffleFailure(error, "加载刷歌队列"));
        void reportShufflePoolFailure(error, "read");
        return false;
    }
}

/* ------------------------------------------------------------- 预生成队列 */

/**
 * 预生成队列的**可订阅视图**（首页卡片读它取封面）。
 *
 * 与下面 `preparedShuffle` 的分工：
 * - `preparedShuffle` 是「还没被消费的那一份」，消费掉就置 `null`；
 * - 本 store **消费后不清空**。首页卡片拿它渲染封面，用户点进刷歌页播起来、
 *   再回首页时，那张封面不该突然变回紫色渐变（看起来像「丢了」）。
 * 只在「重新预生成成功」与「显式失效」两个时机变化。
 */
export const preparedShuffleStore = new Store<IMusic.IMusicItem[]>([]);

/**
 * 一份尚未消费的预生成队列。
 *
 * `generated` 记的是**本批生成数**：消费后进会话时作为 `generated` 起点，
 * 追加批次的配比全局序号才接得上（否则补歌又从头按 30 首的节拍数一遍）。
 */
interface IPreparedShuffleQueue {
    /** 预生成的歌曲（`[0]` 就是首页卡片的底图来源） */
    songs: IMusic.IMusicItem[];
    /** 本批生成数（= `songs.length`），进会话时作为 `generated` 起点 */
    generated: number;
}

/** 未消费的预生成队列（`null` = 没有可消费的） */
let preparedShuffle: IPreparedShuffleQueue | null = null;

/** 生成中标记：启动预生成可能被重复触发（StrictMode / 重进首页），并发时直接返回 */
let preparing = false;

/**
 * 应用启动时预生成一批刷歌队列（**只生成，不播放**）。
 *
 * 为什么要有它：用户要求「刷歌的播放列表应该在应用启动时生成」，并且首页
 * 刷歌卡片要拿这批的第一首封面当底图。生成的时机必须早于用户点击 ——
 * 放在组件里会因为「首页卸载 / 重进 + StrictMode 双跑」反复重拉。
 *
 * 三条硬约束：
 * 1. **不碰 `trackPlayer`**：启动时播放器里是用户上次恢复的队列，
 *    预生成只是把歌取回来放着，绝不能替换队列、更不能出声；
 * 2. **不写 IDB**：这批歌没有「用户已经听过」的语义，落库会污染画像；
 * 3. **失败静默**：启动阶段弹 toast 会盖在首屏上，而它本来只是个锦上添花。
 *
 * @returns 本次调用是否真的生成了一份新的预生成队列
 *   （已有未消费的队列 / 正在生成 / 取不到歌 / 抛错 都返回 `false`）
 */
export async function prepareShuffleQueue(): Promise<boolean> {
    if (preparing || preparedShuffle) {
        return false;
    }
    preparing = true;
    try {
        const songs = await requestFirstSongs(new Set<string>());
        if (songs.length === 0) {
            // 空批次：保持 `preparedShuffle` 原样（可能是另一份还没被消费的），不要写成空
            return false;
        }

        /**
         * 竞态保护：万一用户等不及、抢先进了刷歌页，那边会走 `playShuffleBatch`
         * 拉一份**正式队列**并建会话。这时再写入预生成结果，首页封面就会变成
         * 一份没在播的队列 —— 比不显示更糟（用户会以为「正在播这张封面」）。
         */
        if (hasShuffleSession()) {
            return false;
        }

        preparedShuffle = { songs, generated: songs.length };
        preparedShuffleStore.setValue(songs);
        return true;
    } catch {
        // 启动阶段静默：算画像 / 打平台接口失败都是正常现象（未登录、断网）
        return false;
    } finally {
        preparing = false;
    }
}

/**
 * 是否有一份**未被消费**的预生成队列。
 *
 * 只认 `preparedShuffle`，不看 `preparedShuffleStore` —— 后者消费后仍然保留，
 * 用它判断会导致「同一批被消费两次」。
 *
 * @returns 是否可以直接消费（见 `playPreparedShuffleQueue`）
 */
export function hasPreparedShuffleQueue(): boolean {
    return preparedShuffle !== null;
}

/**
 * 预生成队列里的歌曲（首页取 `[0]?.artwork` 当卡片底图）。
 *
 * 读 store 而不是 `preparedShuffle`：消费后也要能拿到封面（见 `preparedShuffleStore`）。
 *
 * @returns 歌曲列表（没有则空数组，**绝不返回 null**，调用方直接取下标即可）
 */
export function getPreparedShuffleSongs(): readonly IMusic.IMusicItem[] {
    return preparedShuffleStore.getValue();
}

/**
 * 消费预生成队列：替换播放队列并从第一首开始播。
 *
 * 与 `playShuffleBatch` 的差别只有「歌是现成的」—— 所以进刷歌页不再有
 * 「正在为你挑选…」的那几秒空窗。
 *
 * @returns 是否成功开播；`false` 时调用方应回落 `playShuffleBatch()`
 */
export async function playPreparedShuffleQueue(): Promise<boolean> {
    const prepared = preparedShuffle;
    if (!prepared || prepared.songs.length === 0) {
        return false;
    }

    /**
     * 先「取走」再 `await`：`playMusicWithReplaceQueue` 是好几个异步事件，
     * 期间若再进来一次（StrictMode 双跑 / 连点卡片），第二个人必须看到
     * 「已经被消费了」。失败也不还回去 —— 那时调用方会回落 `playShuffleBatch`，
     * 留着它反而会被下一次进入当成「还有一份能播」。
     */
    preparedShuffle = null;

    try {
        // 标记播放来源：回响统计按「推荐」分桶（与 `playShuffleBatch` 一致）
        trackPlayer.setPlayContext({ type: "recommend", recommendId: "shuffle" });
        await trackPlayer.playMusicWithReplaceQueue(
            prepared.songs,
            prepared.songs[0],
            { budgetMs: SHUFFLE_RESOLVE_BUDGET_MS, source: "shuffle" },
        );

        // 指纹按**替换后**的队列读，不要用 `prepared.songs` 拼（原因见 `playShuffleBatch`）
        shuffleSession = {
            signature: queueSignature(trackPlayer.musicQueue),
            generated: prepared.generated,
        };
        // 注意：**不清** `preparedShuffleStore`，首页卡片要继续显示这张封面
        return true;
    } catch {
        return false;
    }
}

/**
 * 作废预生成队列（连首页封面一起清掉）。
 *
 * 留给「换一批 / 切档位后重新预生成」这类场景的口子：档位变了，
 * 手里这批就不再符合用户预期，封面也该跟着换。
 *
 * ⚠️ 只有 `rebuildShuffleIndex()` 会调它：池子被删库重建后，手里这份队列是
 * 用旧池子挑的，留着它会让首页封面和池子内容对不上。其余场景（切档位 /
 * 换一批）**都不调** —— 那会让首页封面凭空消失，是另一个产品决策。
 */
export function invalidatePreparedShuffleQueue(): void {
    preparedShuffle = null;
    preparedShuffleStore.setValue([]);
}

/**
 * 追加批次时排除的「最近若干首」。
 *
 * ⚠️ 这里**只能排除队尾一段**，不能排除整个队列（这是无限队列下最容易写错的一处）。
 *
 * 熟悉池就是用户自己的收藏（几百首量级），而队列会一直变长：整队列排除的话，
 * 队列涨到几百首之后排除集合会把熟悉池整个排空 —— 三个档位全部静默退化成
 * 「探索」，没有任何报错，用户只会觉得「这个功能没用」。
 *
 * 语义上也更对：该防的是「刚放过的别马上重复」，不是「这辈子听过的都别再出现」。
 */
const APPEND_EXCLUDE_RECENT = 60;

/**
 * 拉一小批补歌用的候选（不动队列，只取歌）。
 *
 * 抽成函数是为了让 `appendShuffleBatch` 的「正常一次」和「整批撞车后重试一次」
 * 走同一套口径 —— 两次的差别只有 `offset` 和 `exclude`，复制一遍很容易改漏一处。
 *
 * @param offset 配比的全局起始序号（见 `INextBatchOptions.familiarOffset`）
 * @param exclude 需要排除的歌曲键集合
 * @returns 候选歌曲（可能为空）
 */
async function requestAppendSongs(
    offset: number,
    exclude: ReadonlySet<string>,
): Promise<IMusic.IMusicItem[]> {
    /**
     * 指定了平台 FM 源：续批继续拉该平台的「个人 FM」。
     *
     * 去重对象用**整个当前队列**（不是调用方传的「最近 60 首」）：平台电台常常反复
     * 回同一批歌，只排最近 60 首的话，老歌会以「新歌」身份再进一次候选，最后由
     * `appendMusicQueue` 全量再排掉、白跑一趟。这里直接和全队列比，只留真正的新歌。
     */
    const fmSource = getShuffleFmSource();
    if (fmSource) {
        return await fetchPlatformFmSongs(fmSource, {
            limit: SHUFFLE_APPEND_SIZE,
            exclude: buildExcludeKeys(trackPlayer.musicQueue),
        });
    }

    const familiarPool = await loadFamiliarPool();
    const { familiar } = getShuffleModeMeta();
    /**
     * 补歌同样走池子：不接的话「无限刷歌」越听越像老歌单 ——
     * 首批 30 首来自池子，之后每 5 首却退回平台扩展，两段风格会明显割裂。
     * 池子不够（`undefined`）时这批照旧回落旧路径，不会因为池子小而少补歌。
     */
    const candidateSongs = await pickPoolCandidates(SHUFFLE_APPEND_SIZE, exclude);
    const batch = await nextShuffleBatch(SHUFFLE_APPEND_SIZE, {
        exclude,
        familiarPool,
        familiarRatio: familiar,
        familiarOffset: offset,
        candidateSongs,
    });
    return batch.songs ?? [];
}

/**
 * 往队列**尾部**追加一批（无限刷歌）。
 *
 * 与 `playShuffleBatch` 的区别：不动当前播放、不替换队列，只在后面接上，
 * 所以用户在队列快见底时感知不到「换了一批」，可以一直往下听。
 *
 * @returns 实际追加条数（失败 / 没有新歌时返回 0，不抛）
 */
export async function appendShuffleBatch(): Promise<number> {
    try {
        /**
         * 只排除队尾最近 60 首（见 `APPEND_EXCLUDE_RECENT` 的注释）。
         * 其余交给 `appendMusicQueue` 自己按 `platform+id` 去重 ——
         * 队列里已有的歌它不会重复追加，所以这里不必再排一遍全队列。
         */
        const recent = trackPlayer.musicQueue.slice(-APPEND_EXCLUDE_RECENT);
        const exclude = buildExcludeKeys(recent);

        /**
         * 配比的全局起始序号 = 本会话已经生成过多少首。
         *
         * 退路用队列长度近似：理论上进刷歌页必先有会话（`playShuffleBatch` 建的），
         * 但真走到这里时，用「队列多长」当作「已经生成过多少首」，
         * 比从 0 起算更接近真实节拍（队列只比生成量少掉被去重的那几首）。
         */
        const offset = shuffleSession?.generated ?? trackPlayer.musicQueue.length;

        const songs = await requestAppendSongs(offset, exclude);
        if (songs.length === 0) {
            return 0;
        }

        const added = trackPlayer.appendMusicQueue(songs);
        if (added > 0) {
            if (shuffleSession) {
                /**
                 * 前进的是「生成过多少首」，不是「实际追加进多少首」：
                 * `appendMusicQueue` 会按 platform+id 去重，被去掉的那几首也消耗了配比位置，
                 * 不前进的话下一次补歌会把同一段节拍再走一遍（熟悉档会连掺两倍）。
                 */
                shuffleSession.generated = offset + songs.length;
                shuffleSession.signature = queueSignature(trackPlayer.musicQueue);
            }
            return added;
        }

        /**
         * ── 兜底：整批都被去重掉了 ──
         *
         * 只在 `added === 0` 时允许这一次「排全队列」。
         *
         * 为什么平时不排全队列：熟悉池就是用户自己的收藏（几百首量级），而队列会一直变长，
         * 排全队列会把熟悉池整个排空，三档静默退化成「探索」（见 `APPEND_EXCLUDE_RECENT`）。
         * 但整批 5 首**全都**和队列重复，说明队列已经很长、候选池和队列高度重合：
         * 此时不补救就会卡在「补 0 首 → 播到最后一首 → 取模回绕到第 1 首」，
         * 正是用户最早报的那个 bug。所以这里排一次全队列，代价是这一批熟悉歌会少一些，
         * 换来队列能继续长 —— 这个取舍比「原地打转」划算得多。
         *
         * 重试的 `offset` 要加上上一批的 `songs.length`：那 5 个配比位置已经被消耗掉了。
         */
        const retrySongs = await requestAppendSongs(
            offset + songs.length,
            buildExcludeKeys(trackPlayer.musicQueue),
        );
        if (retrySongs.length === 0) {
            return 0;
        }
        const retryAdded = trackPlayer.appendMusicQueue(retrySongs);
        if (shuffleSession && retryAdded > 0) {
            // 两次拉取的歌曲都消耗了配比位置，所以按两批之和前进
            shuffleSession.generated = offset + songs.length + retrySongs.length;
            shuffleSession.signature = queueSignature(trackPlayer.musicQueue);
        }
        return retryAdded;
    } catch (error) {
        toast.error(describeShuffleFailure(error, "补充刷歌队列"));
        void reportShufflePoolFailure(error, "read");
        return 0;
    }
}

/**
 * 把当前播放队列转成「排除键集合」（`platform|musicId`）。
 *
 * 键格式必须由 `keys.songKey()` 家族生成 —— 手写 `platform:id` 一条都排不掉。
 *
 * @param queue 当前播放队列
 * @returns 排除键集合
 */
export function buildExcludeKeys(
    queue: readonly IMusic.IMusicItem[],
): ReadonlySet<string> {
    return new Set(queue.map((song) => songKeyOf(song)));
}

/**
 * 把「不喜欢」落到推荐引擎：记录 + 立刻让降权生效。
 *
 * 之所以要显式 `invalidateProfileCache()`：画像有 60 秒 TTL，
 * 不主动失效的话用户点完不喜欢、「换一批」里还会再看到同一个歌手。
 *
 * @param song 被不喜欢的歌曲
 */
export async function recordShuffleDislike(song: IMusic.IMusicItem): Promise<void> {
    try {
        await recordDislike(song);
        invalidateProfileCache();
        /**
         * 熟悉池也要失效：池子里那首歌下次还会被掺进来（它本来在收藏里），
         * 用户会看到「刚踩过又被推」。清掉缓存后下一次追加才会重新扫库 ——
         * 不过「不喜欢」本身不进池子，真正的降权仍由 `dislikedSongs` 负责，
         * 这里清缓存是为了让「收藏里被踩掉的那首」在下一轮重新洗牌。
         */
        invalidateFamiliarPoolCache();
        /**
         * 标签降权：把「这首歌的标签」整体往下压，下次少推同一类。
         *
         * 与 `recordDislike` 的分工：那边记的是「这一首 / 这个歌手」，
         * 这边学的是「这一类」。`recordPoolFeedback` 自己吞掉所有异常，
         * 再挂一次 `.catch` 只是为了让它的失败**绝不会**挡住「切下一首」。
         */
        await recordPoolFeedback(song, -1).catch(() => undefined);
    } catch (error) {
        // 记录失败不影响「切下一首」这个用户可见动作
        toast.error(`记录「不喜欢」失败：${(error as Error)?.message ?? "未知错误"}`);
    }
}

/**
 * 喜欢：给「这首歌的标签」加权（推荐池的偏好学习）。
 *
 * 与收藏动作分开：收藏是本地歌单的增删（`MusicSheet.frontend.addMusicToFavorite`），
 * 标签反馈是候选池的偏好学习 —— 用户可能只想收藏，也可能只想表达喜欢，
 * 两个动作互不依赖，所以这里**不**去读 / 改歌单。
 *
 * 取消失败、池子里没有这首歌（同步还没抓到它）都静默：
 * 喜欢按钮点下去就该立即变红，不该等一次 IndexedDB 写。
 *
 * ⚠️ 取消喜欢**不**反向降权：用户只是取消收藏，不代表讨厌这首歌。
 *
 * @param song 被喜欢的歌曲
 */
export async function recordShuffleLike(song: IMusic.IMusicItem): Promise<void> {
    await recordPoolFeedback(song, 1).catch(() => undefined);
}

/* -------------------------------------------------------------- 自我修复 */

/**
 * 一键重建刷歌索引（**UI 唯一入口**）。
 *
 * 池子是纯派生数据，所以「删库重建」是安全且彻底的修复手段 ——
 * 主库 `musicSheetDB`（收藏 / 歌单 / 播放历史）一个字节都不动。
 *
 * 成功后连带做三件事：
 * 1. 作废熟悉池缓存（它缓存了 400 首收藏，与池子无关但同属「刷歌数据」，
 *    重建时一起清掉，避免任何跨代的陈旧引用）；
 * 2. 作废预生成队列（旧队列是按旧池子挑的，封面也该换）；
 * 3. 立刻重新预生成 + 后台补抓一小轮（见 `rebuildShufflePoolIndex`），
 *    让用户在十几秒内就能看到「有歌了」而不是盯着空页面等重启。
 *
 * @returns 是否重建成功（失败时仍是内存降级态）
 */
export async function rebuildShuffleIndex(): Promise<boolean> {
    const rebuilt = await rebuildShufflePoolIndex();
    if (!rebuilt) {
        toast.error(
            "重建失败：本机存储仍然不可用。可以清理一下磁盘空间后重启应用，再试一次。",
        );
        return false;
    }
    invalidateFamiliarPoolCache();
    invalidatePreparedShuffleQueue();
    void prepareShuffleQueue();
    toast.success("刷歌索引已重建，正在重新抓取；稍后重进刷歌页即可生效");
    return true;
}
