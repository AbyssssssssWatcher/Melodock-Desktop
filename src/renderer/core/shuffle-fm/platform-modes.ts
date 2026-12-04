/**
 * @file renderer/core/shuffle-fm/platform-modes.ts
 * @description
 * 刷歌页「平台模式 / 场景」目录 —— 只列**平台真实支持**的选项，拿不到就空着。
 *
 * ## 为什么需要它
 *
 * 刷歌页原来只有三档「熟悉 / 均衡 / 探索」，那是**本地推荐引擎**的配比参数。
 * 一旦从账号卡片「电台」进来（`setShuffleFmSource` 已设置平台），取歌完全由平台
 * 私人 FM 决定，三档按钮对结果毫无影响 —— 用户会以为切了没生效。
 * 本模块把「当前平台**真能切**什么」如实列出来，UI 只负责渲染：
 *
 * | 平台 | 模式 | 场景 |
 * | --- | --- | --- |
 * | `qishui` | 默认 / 熟悉 / 探索（`feed preference`） | `feed_modes` 场景目录（真实接口） |
 * | `tx` | 默认 + `TopConfigList`（服务端下发，实测为熟悉 / 探索一类） | `ConfigList`（服务端下发） |
 * | `kg` | 发现 / 小众 / 30 秒（包内文档 `mode`） | **无**（场景内容与分类不符，已整组移除，见下） |
 * | `wy` | **仅默认**（4 模式 + 42 场景内容与分类不符，已整组移除，见下） | **无** |
 * | `bodian` | 无（`personal_fm` 没有模式参数） | 无（UI 注明「获取不到服务端分类」） |
 *
 * ## 酷狗场景为什么被整组移除（2026-12-01 真网络实测）
 *
 * 酷狗的场景走 `/genesisapi/v1/scene_music/rec_music`（适配器里 `mode === "SCENE"`
 * 的分支），与私人 FM（`normal/small/peak`）互斥。实测场景内容与分类名**对不上**：
 * `3 运动专区` 返回《说散就散》《苏联国歌》，`17 车载专区` 混入夜店慢摇
 * （《灵魂魅音 EA7》）—— 这是「有歌但根本不是该分类」，属假分类。
 * 按用户要求**剔除所有场景与分类**，只保留三个真实私人 FM 模式
 * （发现 / 小众 / 30 秒，实测三者返回内容互不相同）。`scene_music` 适配器分支随之移除。
 *
 * ## 网易云场景 / 模式为什么被整组移除（2026-12-01 真网络实测）
 *
 * `SCENE_RCMD` 的 42 个语种 / 风格场景与 FAMILIAR / EXPLORE / PUZZLE 模式，
 * **参数确实生效**（`code:200`、每次内容不同），但**内容与场景语义完全不符**：
 * 「日语」返回英文歌（`DREAM FUNK` / `Stranger`）、「华语」返回英文 + 越南语
 * （`Touch` / `Xin Đừng Nhấc Máy`）、「粤语」返回日文 + 英文（`蜘蛛糸モノポリー`）。
 * 本质是「一批随机电台流」，与场景标签无关 —— 这就是真机反馈「切日语 / 国风却播英文歌」的根因。
 * 按用户要求「对不上就移除、不得假数据」，只保留无分类语义承诺的**默认电台**。
 */

import { loadAccountFeed } from "@renderer/core/account-feed";
import { extractSceneCards } from "@renderer/core/radio-list/scene-catalog";
import logger from "@shared/logger/renderer";
import { getShuffleFmSource, type ShuffleFmPlatform } from "./source";
import {
    getFmCatalogUnavailableReason,
    isFmCatalogUnavailable,
    isFmSelectionUnavailable,
} from "./mode-availability";

/** 平台选择项（写入 `IShuffleFmSource` 的 `mode` / `scene`） */
export interface IShuffleFmSelection {
    mode: string | null;
    scene: string | null;
}

/** 一个模式选项 */
export interface IShuffleFmModeOption {
    /** 稳定 id（仅用于单选高亮，与 MD 三档 id 无关） */
    id: string;
    label: string;
    hint?: string;
    /** 应用后写入源的 `mode`（缺省 = 删掉该字段） */
    mode?: string;
    /** 应用后写入源的 `scene`（缺省 = 删掉该字段） */
    scene?: string | null;
}

/** 一个场景选项 */
export interface IShuffleFmSceneOption {
    id: string;
    label: string;
    hint?: string;
    /** 应用后写入源的 `mode` */
    mode: string;
    /** 应用后写入源的 `scene` */
    scene: string;
}

/** 某平台可用的模式 / 场景目录 */
export interface IShuffleFmCatalog {
    platform: ShuffleFmPlatform;
    modes: IShuffleFmModeOption[];
    scenes: IShuffleFmSceneOption[];
    /** 场景来源说明（静态清单 / 服务端目录），UI 如实展示 */
    sceneSource?: string;
    /** 没有可切模式时的说明（诚实：不拿别家顶替） */
    notice?: string;
}

/** 平台展示名 */
export const SHUFFLE_FM_PLATFORM_LABELS: Readonly<Record<ShuffleFmPlatform, string>> = {
    wy: "网易云音乐",
    tx: "QQ 音乐",
    kg: "酷狗音乐",
    qishui: "汽水音乐",
    bodian: "波点音乐",
};

/** 默认模式的稳定 id（所有平台共用：无 mode / 无 scene） */
export const SHUFFLE_FM_DEFAULT_MODE_ID = "default";

/**
 * QQ 模式 / 场景不可用时的**中性**说明。
 *
 * 真机（2026-12-01）里「QQ 无限播放模式全部读取失败」的真实原因可能是
 * 会话注入 / IPC 未就绪 / 目录读取失败中的任意一个 —— 用户可见层只该说
 * 「暂不可用，走默认」，具体原因写进日志（`logger.logInfo`），
 * 绝不写成「未登录」（那就成了拿猜测冒充结论）。
 */
const QQ_MODE_UNAVAILABLE_NOTICE = "QQ 模式切换暂不可用，已只走默认猜你喜欢";

/* ------------------------------------------------------------------ 静态目录 */

/** 汽水模式（`getPersonalFm` 的 `mode`，见适配器） */
const QISHUI_MODES: readonly IShuffleFmModeOption[] = [
    { id: "qishui-default", label: "默认", hint: "平台默认电台频道", mode: undefined },
    { id: "qishui-familiar", label: "熟悉", hint: "feed preference=familiar", mode: "FAMILIAR" },
    { id: "qishui-explore", label: "探索", hint: "feed preference=fresh", mode: "EXPLORE" },
];

/** 酷狗模式（包内文档：normal 发现 / small 小众 / peak 30 秒） */
const KG_MODES: readonly IShuffleFmModeOption[] = [
    { id: "kg-normal", label: "发现", hint: "mode=normal（默认）", mode: "normal" },
    { id: "kg-small", label: "小众", hint: "mode=small", mode: "small" },
    { id: "kg-peak", label: "30 秒", hint: "mode=peak（30 秒试听）", mode: "peak" },
];

/* ------------------------------------------------------------------ 纯函数 */

/**
 * 从当前刷歌源读出「已选的 mode / scene」。
 *
 * @param source 源（缺省读当前生效源）
 * @returns 选择（没有源 / 没有字段时都是 `null`）
 */
export function readShuffleFmSelection(
    source: { mode?: string; scene?: string | null } | null = getShuffleFmSource(),
): IShuffleFmSelection {
    return {
        mode: typeof source?.mode === "string" && source.mode ? source.mode : null,
        scene: typeof source?.scene === "string" && source.scene ? source.scene : null,
    };
}

/**
 * 判断某个模式 / 场景选项是不是当前选中的那个（纯函数，UI 打勾用）。
 *
 * @param option 模式或场景选项
 * @param selection 当前选择
 * @returns 是否选中
 */
export function isShuffleFmOptionSelected(
    option: IShuffleFmModeOption | IShuffleFmSceneOption,
    selection: IShuffleFmSelection,
): boolean {
    const mode = typeof option.mode === "string" && option.mode ? option.mode : null;
    const scene =
        typeof option.scene === "string" && option.scene ? option.scene : null;
    return mode === selection.mode && scene === selection.scene;
}

/**
 * 把 QQ 模式目录（`primaryModes` / `scenes`）映射成刷歌选项。
 *
 * **只保留带 `poolId` 的条目**：没有 pool 的条目取不到歌（包内 `tracks?pool=`
 * 是唯一按模式取歌的入口），列出来只会让用户点了没反应。
 *
 * @param catalog QQ 模式目录（可能缺失 / 为空）
 * @returns 模式 + 场景（不含"默认"）
 */
export function mapQqCatalog(
    catalog:
        | {
              primaryModes?: Array<{ id: string; name: string; poolId?: string }>;
              scenes?: Array<{ id: string; name: string; poolId?: string }>;
          }
        | null
        | undefined,
): { modes: IShuffleFmModeOption[]; scenes: IShuffleFmSceneOption[] } {
    const modes: IShuffleFmModeOption[] = [];
    for (const entry of catalog?.primaryModes ?? []) {
        if (!entry?.id || !entry?.name || !entry?.poolId) {
            continue;
        }
        modes.push({
            id: `tx-mode-${entry.id}`,
            label: entry.name,
            hint: "服务端下发的猜你喜欢模式",
            scene: entry.poolId,
        });
    }
    const scenes: IShuffleFmSceneOption[] = [];
    for (const entry of catalog?.scenes ?? []) {
        if (!entry?.id || !entry?.name || !entry?.poolId) {
            continue;
        }
        scenes.push({
            id: `tx-scene-${entry.id}`,
            label: entry.name,
            hint: "服务端下发的猜你喜欢场景",
            mode: "guessYouLike",
            scene: entry.poolId,
        });
    }
    return { modes, scenes };
}

/** 默认模式选项（所有平台通用） */
export function defaultModeOption(): IShuffleFmModeOption {
    return { id: SHUFFLE_FM_DEFAULT_MODE_ID, label: "默认", hint: "平台默认推荐流" };
}

/* ------------------------------------------------------------------ 目录加载 */

/** 目录加载依赖（单测注入假实现，避免碰 IPC） */
export interface IShuffleFmCatalogDeps {
    /** QQ 模式目录 */
    getGuessYouLikeModes?: () => Promise<{
        primaryModes: Array<{ id: string; name: string; poolId?: string }>;
        scenes: Array<{ id: string; name: string; poolId?: string }>;
        needLogin?: boolean;
        error?: string;
    } | null | undefined>;
    /** 汽水场景目录（`featured` 分类） */
    loadQishuiScenes?: () => Promise<Array<{ scene: string; name: string; group?: string }>>;
}

/** 从 preload 桥读 QQ 模式目录（不存在时 undefined） */
function readQqModesBridge(): IShuffleFmCatalogDeps["getGuessYouLikeModes"] {
    if (typeof window === "undefined") {
        return undefined;
    }
    const bridge = window["@main/qq-api"];
    const fn = bridge?.getGuessYouLikeModes;
    return typeof fn === "function" ? fn : undefined;
}

/**
 * 取汽水场景目录（`loadAccountFeed('qishui','featured')` → 场景卡）。
 *
 * 失败回空数组：场景是锦上添花，取不到就不显示，绝不影响刷歌取数。
 *
 * @returns 场景（`{ scene, name, group }`）
 */
async function loadQishuiScenesFromFeed(): Promise<
    Array<{ scene: string; name: string; group: string }>
> {
    try {
        const page = await loadAccountFeed({ platform: "qishui", kind: "featured", limit: 100 });
        return extractSceneCards(page?.items).map((card) => ({
            scene: card.scene,
            name: card.name,
            group: card.group,
        }));
    } catch {
        return [];
    }
}

/**
 * 加载某平台的模式 / 场景目录（**永不抛异常**）。
 *
 * - 拿不到目录（未登录 / 桥缺失 / 接口失败）时，模式只保留「默认」并带 `notice`；
 * - 平台本身没有模式能力（波点）时 `modes` 为空 + `notice`。
 *
 * @param platform 平台
 * @param deps 单测注入
 * @returns 目录
 */
export async function loadShuffleFmCatalog(
    platform: ShuffleFmPlatform,
    deps: IShuffleFmCatalogDeps = {},
): Promise<IShuffleFmCatalog> {
    switch (platform) {
        case "qishui": {
            const loadScenes = deps.loadQishuiScenes ?? loadQishuiScenesFromFeed;
            let scenes: IShuffleFmSceneOption[] = [];
            try {
                scenes = (await loadScenes()).map((item) => ({
                    id: `qishui-scene-${item.scene}`,
                    label: item.name,
                    hint: item.group ? `场景 · ${item.group}` : "场景",
                    mode: "SCENE_RCMD",
                    scene: item.scene,
                }));
            } catch {
                scenes = [];
            }
            return {
                platform,
                modes: [...QISHUI_MODES],
                scenes,
                ...(scenes.length ? { sceneSource: "汽水 feed_modes 场景目录（服务端下发）" } : {}),
            };
        }
        case "kg": {
            /**
             * 酷狗：**只保留三个私人 FM 模式**（发现 normal / 小众 small / 30 秒 peak），
             * **已剔除全部「场景 / 分类」**。
             *
             * 真网络实测（2026-12-01，登录账号）：`scene_music` 的场景内容与分类名对不上 ——
             * `3 运动专区` 返回《说散就散》《苏联国歌》，`17 车载专区` 混入夜店慢摇
             * （《灵魂魅音 EA7》）。这不是「取不到歌」，而是「有歌但根本不是该分类」，
             * 属于假分类，按用户要求整组移除。
             *
             * 三个模式实测各自返回的歌曲完全不同（不是雷同流），且都是平台真实 `mode` 参数，
             * 故保留。取数层确认某模式取不到歌时仍会从菜单隐藏（`markFmSelectionUnavailable`）。
             */
            const visibleKgModes = KG_MODES.filter(
                (option) => !isFmSelectionUnavailable("kg", option.mode, null),
            );
            return {
                platform,
                modes: visibleKgModes.length ? visibleKgModes : [defaultModeOption()],
                scenes: [],
                notice: "酷狗场景内容与分类不符，已移除，仅保留私人 FM 模式",
            };
        }
        case "wy": {
            /**
             * 网易云：**场景 / 模式整组已移除，只保留「默认电台」**。
             *
             * 真网络实测（2026-12-01，登录账号，`weapi/v1/radio/get`）——
             * `SCENE_RCMD` 的 42 个语种 / 风格场景与 FAMILIAR / EXPLORE / PUZZLE 模式，
             * **参数确实生效**（`code:200`、每次内容不同），但**内容与场景语义完全不符**：
             *
             * | 场景 | 期望 | 实测返回（歌名） |
             * | --- | --- | --- |
             * | 日语 JAPANESE | 日文歌 | `DREAM FUNK` / `Stranger (Original Mix)`（英文） |
             * | 国风 GUOFENG | 国风 | `空山•野马` / `ヤラララ (feat. 重音テト)`（混入日文 Vocaloid） |
             * | 华语 CHINESE | 华语 | `Touch` / `Xin Đừng Nhấc Máy`（英文 + 越南语） |
             * | 粤语 YUEYU | 粤语 | `蜘蛛糸モノポリー` / `Feel Right Now`（日文 + 英文） |
             *
             * 本质是「一批随机电台流」，与场景标签无关 —— 这就是真机反馈
             * 「切日语 / 国风却播英文歌」的根因。按用户要求「对不上就移除、不得假数据」，
             * 整组移除，只保留默认电台（默认流无分类语义承诺，保留）。
             */
            if (isFmCatalogUnavailable("wy")) {
                logger.logInfo("[shuffle-fm] 网易云模式组已隐藏", {
                    reason: getFmCatalogUnavailableReason("wy"),
                });
                return {
                    platform,
                    modes: [defaultModeOption()],
                    scenes: [],
                    notice: "网易云当前只提供默认电台，模式 / 场景暂不可用",
                };
            }
            return {
                platform,
                modes: [defaultModeOption()],
                scenes: [],
                notice: "网易云场景 / 模式实测与分类不符，已移除，仅保留默认电台",
            };
        }
        case "tx": {
            /**
             * 本次会话已判定整组不可用（取数层在某个池 / 模式取不到歌时写入）。
             * 与网易云同一口径：只保留「默认」，不再让用户逐个踩。
             */
            if (isFmCatalogUnavailable("tx")) {
                logger.logInfo("[shuffle-fm] QQ 模式组已隐藏", {
                    reason: getFmCatalogUnavailableReason("tx"),
                });
                return {
                    platform,
                    modes: [defaultModeOption()],
                    scenes: [],
                    notice: QQ_MODE_UNAVAILABLE_NOTICE,
                };
            }
            const loadModes = deps.getGuessYouLikeModes ?? readQqModesBridge();
            /**
             * **桥缺失**（preload 没注入 / 子进程通道没注册）与「拿到空目录」是两件事：
             * 前者是功能不可用，后者是这个账号没有可选模式。分开处理，文案都不写「未登录」
             * —— 未登录只在服务端真的回 `needLogin` 时才说（而且只写进日志，不冒充结论）。
             */
            if (!loadModes) {
                logger.logInfo("[shuffle-fm] QQ 模式目录桥缺失", { platform: "tx" });
                return {
                    platform,
                    modes: [defaultModeOption()],
                    scenes: [],
                    notice: QQ_MODE_UNAVAILABLE_NOTICE,
                };
            }
            /**
             * 读一次 + **重试一次**：首次请求会顺带拉起 qq-api 子进程并注入会话，
             * 冷启动可能超时；一次失败就宣布「拿不到」会让用户刚打开应用时看不到模式。
             */
            const readCatalog = async () => {
                try {
                    return await loadModes();
                } catch (error) {
                    logger.logInfo("[shuffle-fm] QQ 模式目录桥调用抛错", {
                        platform: "tx",
                        error: error instanceof Error ? error.message : String(error),
                    });
                    return null;
                }
            };
            let catalog = await readCatalog();
            if (
                !catalog ||
                (!catalog.needLogin &&
                    !catalog.error &&
                    !catalog.primaryModes?.length &&
                    !catalog.scenes?.length)
            ) {
                // 800ms：足够覆盖「qq-api 子进程刚被拉起 + 会话注入」的冷启动抖动。
                // 已经明确 needLogin / error 时不重试（重试只会白白多等 800ms）。
                await new Promise((resolve) => setTimeout(resolve, 800));
                const retried = await readCatalog();
                if (retried) {
                    catalog = retried;
                }
            }
            if (!catalog) {
                logger.logInfo("[shuffle-fm] QQ 模式目录不可用（桥调用失败）", {
                    platform: "tx",
                });
                return {
                    platform,
                    modes: [defaultModeOption()],
                    scenes: [],
                    notice: QQ_MODE_UNAVAILABLE_NOTICE,
                };
            }
            const mapped = mapQqCatalog(catalog);
            /** 已确认取不到歌的池（取数层标记）同样藏起来 */
            const visibleModes = mapped.modes.filter(
                (option) => !isFmSelectionUnavailable("tx", option.mode, option.scene),
            );
            const visibleScenes = mapped.scenes.filter(
                (option) => !isFmSelectionUnavailable("tx", option.mode, option.scene),
            );
            /**
             * needLogin / error / 空目录 / 全部被标记，统一走「只保留默认 + 中性说明」。
             *
             * ⚠️ 不写「未登录」：真机上前端看到的「未登录」很可能只是**会话没注入好**
             * （MD 明明登录了），把它写成结论就是误报。真实原因（needLogin / error）
             * 只进日志，日志里能直接看到。
             */
            if (catalog.needLogin) {
                logger.logInfo("[shuffle-fm] QQ 模式目录 needLogin", { platform: "tx" });
                return {
                    platform,
                    modes: [defaultModeOption()],
                    scenes: [],
                    notice: QQ_MODE_UNAVAILABLE_NOTICE,
                };
            }
            if (!visibleModes.length && !visibleScenes.length) {
                logger.logInfo("[shuffle-fm] QQ 模式目录无可用条目", {
                    platform: "tx",
                    error: catalog.error ?? null,
                    primary: catalog.primaryModes?.length ?? 0,
                    scenes: catalog.scenes?.length ?? 0,
                });
                return {
                    platform,
                    modes: [defaultModeOption()],
                    scenes: [],
                    notice: QQ_MODE_UNAVAILABLE_NOTICE,
                };
            }
            return {
                platform,
                modes: [defaultModeOption(), ...visibleModes],
                scenes: visibleScenes,
                ...(visibleScenes.length
                    ? { sceneSource: "QQ 猜你喜欢 ConfigList（服务端下发）" }
                    : {}),
                ...(catalog.error
                    ? { notice: "QQ 模式目录部分读取失败，其余档位仍可用" }
                    : {}),
            };
        }
        case "bodian":
        default:
            return {
                platform,
                modes: [],
                scenes: [],
                notice: "获取不到服务端分类：波点私人 FM 没有模式 / 场景参数，刷歌只走平台默认流",
            };
    }
}