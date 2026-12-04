import { IAppConfig } from "@/types/app-config";
import { ICommand } from "@shared/message-bus/type";

export const internalDataKey = "$";
export const internalDataSymbol = Symbol.for("internal");
// 加入播放列表/歌单的时间
export const timeStampSymbol = Symbol.for("time-stamp");
// 加入播放列表的辅助顺序
export const sortIndexSymbol = Symbol.for("sort-index");
/**
 * 歌曲引用次数
 * TODO: 没必要算引用 如果真有需要直接取异或就可以了
 */
export const musicRefSymbol = "$$ref";

/** 本地存储路径 */
export const localFilePathSymbol = Symbol.for("local-file-path");
export const localPluginName = "本地";
export const localPluginHash = "本地";

export const supportedMediaType = [
    "music",
    "album",
    "artist",
    "sheet",
] as const;

/**
 * ## 平台「三张表」必须分开看（D6，**唯一真源**）
 *
 * | 表 | 类型 / 常量 | 集合 | 用途 |
 * | --- | --- | --- | --- |
 * | 在线解析平台 | `SheetPlatform` / `RESOLVABLE_PLATFORMS` | wy / tx / kg / kw / qishui / bodian | 只做歌单解析与聚合 |
 * | 账号平台 | `AccountPlatform` / `ACCOUNT_PLATFORMS` | **wy / tx** | 扫码登录、每日推荐、FM lane（本轮不加 kg/kw/qishui） |
 * | 音源脚本源 | `PlatformKey`（开放字符串） | 运行时决定 | 取址、歌词、封面 |
 *
 * `RESOLVABLE_PLATFORMS` 是 `SheetPlatform` 的**链接解析子集**：`SheetPlatform` 还包含
 * 只做搜索、不做链接解析的平台（当前是 `mg` 咪咕，见 `adapters/migu.ts` 的
 * `importSource: false`）。所以 `SheetPlatform ⊇ RESOLVABLE_PLATFORMS`，
 * 但 `RESOLVABLE_PLATFORMS` **不含 mg**（mg 不能链接解析）。
 *
 * ⚠️ **能不能登录只认 `ACCOUNT_PLATFORMS`**，不许用 `switch (OnlinePlatform)` /
 * `switch (SheetPlatform)` 去推：`OnlinePlatform` 里还有 `qishui`（**能解析歌单但没有
 * 账号体系，本轮也不进推荐**）与 `kg`/`kw`（同样没有账号体系），
 * 用枚举判断会把「能解析歌单」错当成「能登录」。
 *
 * ⚠️ `qishui` 的定位变过一次：旧结论是「只做链接识别，永不解析」，实测推翻后
 * 它已经是**能解析歌单 / 单曲元信息的真实平台**（`tier` = 1）。但它**不提供播放取址**，
 * 也**不进 `ONLINE_PLATFORM_ORDER`**（那个序列服务于账号 / 推荐相关的 UI）。
 */

/**
 * 在线解析平台（歌单解析 / 聚合的唯一集合，顺序固定）。
 *
 * ⚠️ 与 `SheetPlatform`（`shared/platform-adapter/main/types.ts`）的关系是
 * **`SheetPlatform ⊇ RESOLVABLE_PLATFORMS`**：本常量是「能链接解析」的六家，
 * 不含搜索型平台 `mg`（咪咕只搜索、不解析链接，见 `adapters/migu.ts`）。
 * 把 mg 加进这里会与适配器实现相矛盾，`platform-enums.test.ts` 会当场失败。
 */
export const RESOLVABLE_PLATFORMS = ["wy", "tx", "kg", "kw", "qishui", "bodian"] as const;

/**
 * 判断一个字符串是否是 `OnlinePlatform`（能登录 / 能解析歌单的六家）。
 *
 * 为什么需要这个守卫：`SheetPlatform`（W4 起）比 `OnlinePlatform` 多一个搜索型平台
 * `mg`（只搜索、不做链接解析、没有账号）。而 `upsertSubscribedSheet.sourcePlatform`、
 * `onlinePlatformLabel` 等接口只接受 `OnlinePlatform` —— 直接把 `SheetPlatform`
 * 赋过去是类型错误。用本守卫先做**运行时校验**再收窄，比裸 `as` 强：
 * mg 走到「订阅歌单」分支时会被明确拒绝，而不是被静默当成某个在线平台。
 *
 * 集合口径：`RESOLVABLE_PLATFORMS` 与 `OnlinePlatform` 必须同集合
 * （`platform-enums.test.ts` 守着）；所以「在 RESOLVABLE 里」等价于「是 OnlinePlatform」。
 *
 * @param value 平台 key（可来自 `SheetPlatform` / 路由参数）
 * @returns 是否属于 `OnlinePlatform`
 */
export function isOnlinePlatform(value: string): value is OnlinePlatform {
    return (RESOLVABLE_PLATFORMS as readonly string[]).includes(value);
}

/**
 * 账号平台（能扫码登录 / 有每日推荐 / 进 FM lane）。
 *
 * **严格只有 wy / tx**：酷我（kw）没有账号体系（逆向证明），酷狗（kg）本轮不加账号，
 * 汽水（qishui）虽能解析歌单但同样没有接入账号 / 推荐。
 * 这是 D6 的硬边界 —— 不要因为 `RESOLVABLE_PLATFORMS` 里有 kg/kw/qishui 就往这里加。
 */
export const ACCOUNT_PLATFORMS = ["wy", "tx"] as const;

/** 账号平台类型（由 `ACCOUNT_PLATFORMS` 派生，避免两处定义漂移） */
export type AccountPlatform = (typeof ACCOUNT_PLATFORMS)[number];

/**
 * 在线平台 UI 顺序（账号 / 推荐相关选择器用；`qishui` 不入序列）。
 *
 * ⚠️ 注意区分：**导入歌单页的平台下拉**走的是 `listAdapters()`（`tier >= 1`），
 * 汽水已经是 `tier 1`，所以它会出现在**导入页**；本序列服务于账号 / 推荐侧，
 * 汽水没有账号与推荐能力，因此不在这里。
 */
export const ONLINE_PLATFORM_ORDER: readonly OnlinePlatform[] = ["wy", "tx", "kg", "kw"];

/** 在线平台中文名（UI 展示用；`qishui` 也要有，否则只能回落到 key） */
export const onlinePlatformLabel: Record<OnlinePlatform, string> = {
    wy: "网易云",
    tx: "QQ音乐",
    qishui: "汽水音乐",
    kg: "酷狗音乐",
    kw: "酷我音乐",
    bodian: "波点音乐",
};

export const rem = 13;

export enum RequestStateCode {
    /** 空闲 */
    IDLE = 0b00000000,
    PENDING_FIRST_PAGE = 0b00000010,
    // eslint-disable-next-line @typescript-eslint/no-duplicate-enum-values
    LOADING = 0b00000010,
    /** 检索中 */
    PENDING_REST_PAGE = 0b00000011,
    /** 部分结束 */
    PARTLY_DONE = 0b00000100,
    /** 全部结束 */
    FINISHED = 0b0001000,
    /** 出错了 */
    ERROR = 0b10000000,
}

/** 音质列表 */
export const qualityKeys: IMusic.IQualityKey[] = [
    "low",
    "standard",
    "high",
    "super",
];

/**
 * 原生音质档位（顺序 = 降档顺序，ARCHITECTURE §3.7）
 *
 * 落雪脚本返回的是原生档位（128k / 320k / flac …），MF 只认四档
 * （low / standard / high / super），两者之间的映射与降档由 `quality-map` 负责。
 * ⚠️ `IQualityKey` 不改，只给 `IMediaSourceResult` 加 `nativeQuality`。
 */
export const NATIVE_QUALITY_TIERS: ILx.NativeQuality[] = [
    "128k",
    "192k",
    "320k",
    "flac",
    "flac24bit",
    "hires",
    "atmos",
    "master",
    "jymaster",
];

/**
 * MF 四档 → 原生档位锚点（ARCHITECTURE §3.7）
 * `super` 额外优先序列：flac24bit → hires → master → jymaster → atmos → flac
 */
export const MF_QUALITY_ANCHOR: Record<IMusic.IQualityKey, ILx.NativeQuality> = {
    low: "128k",
    standard: "320k",
    high: "flac",
    super: "flac24bit",
};

/** `super` 档的扩展优先序列（锚点不可用时按此顺序尝试） */
export const SUPER_QUALITY_PRIORITY: ILx.NativeQuality[] = [
    "flac24bit",
    "hires",
    "master",
    "jymaster",
    "atmos",
    "flac",
];

/** 原生档位展示名（UI 上「实际音质」标签） */
export const qualityNativeLabel: Record<ILx.NativeQuality, string> = {
    "128k": "标准",
    "192k": "较高",
    "320k": "高品质",
    "flac": "无损",
    // 24bit 与 Hi-Res 是不同档位，不能都叫 Hi-Res，否则用户看不出降档
    "flac24bit": "24bit",
    "hires": "Hi-Res",
    "atmos": "杜比全景声",
    // 母带与臻品母带是不同档位（后者是网易云自有体系），必须可区分
    "master": "母带",
    "jymaster": "臻品母带",
};

/** 失败归因的文案结构（T10 渲染用） */
interface IVerdictCopy {
    /** 列表行主文案 */
    label: string;
    /** 展开后的详细说明 */
    detail: string;
    /** 是否计入熔断（必须与 `COUNTED_VERDICTS` 逐项一致） */
    counted: boolean;
    /** 给用户的建议动作 */
    hint: string;
}

/**
 * 九态归因的中文文案（ARCHITECTURE §3.15.4，T10 消费）。
 *
 * `satisfies Record<ResolveVerdict, IVerdictCopy>` 在这里的作用：**漏一个 verdict 就编译失败**。
 * 类型直接来自 `@shared/lx-runtime/main/script-types`（单一真源），
 * 若哪天那边新增一态而这里没补，`tsc` 会当场报错 —— 这就是护栏。
 *
 * `counted` 必须与 `COUNTED_VERDICTS` 一致：`noCrossMatch`（没这首歌）/`breakerOpen`（没请求）/
 * `noSource`（没源）都不计熔断，因为它们都不是"源坏了"。
 */
export const PLAY_FAILURE_VERDICT_LABEL = {
    noUrl: {
        label: "源未返回地址",
        detail: "音源调用成功，但没有给出播放地址",
        counted: true,
        hint: "换个音源再试",
    },
    blockedExt: {
        label: "加密格式不支持",
        detail: "音源只提供加密格式文件（.mgg / .mflac），本产品不做解密",
        counted: true,
        hint: "换个音源",
    },
    probeFailed: {
        label: "地址打不开",
        detail: "播放地址探测失败：链接失效或返回内容为空",
        counted: true,
        hint: "重试或换个音源",
    },
    probeTimeout: {
        label: "地址响应超时",
        detail: "播放地址 3 秒内没有响应",
        counted: true,
        hint: "检查网络后重试",
    },
    timeout: {
        label: "音源响应超时",
        detail: "音源 15 秒内没有返回结果",
        counted: true,
        hint: "稍后重试或换个音源",
    },
    error: {
        label: "音源报错",
        detail: "音源执行失败，或明确返回了失败状态",
        counted: true,
        hint: "看错误码，或换个音源",
    },
    noCrossMatch: {
        label: "其他平台没有这首歌",
        detail: "按歌名与歌手在其他平台搜不到同一首歌（不做模糊匹配）",
        counted: false,
        hint: "",
    },
    breakerOpen: {
        label: "已暂停该音源",
        detail: "该音源连续失败后临时停用，60 秒后自动恢复",
        counted: false,
        hint: "等待自动恢复",
    },
    noSource: {
        label: "没有可用音源",
        detail: "该平台下没有启用中的音源",
        counted: false,
        hint: "去启用或导入音源",
    },
} satisfies Record<IPlayFailure.ResolveVerdict, IVerdictCopy>;

/**
 * 播放失败记录上限（T08 / ARCHITECTURE §3.15.2）。
 *
 * 超限删 `failedAt` 最旧的：这张表是诊断数据，用户用三个月后不能无限膨胀。
 */
export const PLAY_FAILURE_LIMIT = 200;

/** 统一歌单类型常量（与 `SheetType` 保持一致，供业务代码引用避免魔法字符串） */
export const sheetType = {
    LOCAL: "local",
    FAVORITE: "favorite",
    SUBSCRIBED: "subscribed",
    AGGREGATE: "aggregate",
} as const;

/** 默认歌单（「我喜欢」）的固定 id */
export const FAVORITE_SHEET_ID = "favorite";

/** 推荐/刷歌相关常量 */
export const recommendConst = {
    /** 刷歌队列固定单行主键 */
    QUEUE_ID: "default",
    /** 队列所属自然日格式：yyyy-MM-dd */
    DATE_FORMAT: "yyyy-MM-dd",
    /** 本地时区凌晨刷新时刻（小时） */
    REFRESH_HOUR: 6,
    /** 单平台单次推荐的期望条数上限 */
    SNAPSHOT_MAX_SIZE: 100,
    /** 失败源熔断窗口（毫秒） */
    CIRCUIT_WINDOW_MS: 60_000,
    /** 失败源熔断阈值（次数） */
    CIRCUIT_FAILURE_THRESHOLD: 3,
} as const;

export const supportLocalMediaType = [
    ".mp3",
    ".mp4",
    ".m4s",
    ".flac",
    ".wma",
    ".wav",
    ".m4a",
    ".ogg",
    ".acc",
    ".aac",
    // ".ape",
    ".opus",
];

export const toastDuration = {
    short: 1000,
    long: 2500,
};

export const defaultFont = {
    fullName: "默认",
    family: "",
    postscriptName: "",
    style: "",
};

type IShortCutKeys = keyof IAppConfig["shortCut.shortcuts"];
export const shortCutKeys: IShortCutKeys[] = [
    "play/pause",
    "skip-next",
    "skip-previous",
    "volume-up",
    "volume-down",
    "toggle-desktop-lyric",
    "like/dislike",
    "toggle-main-window-visible",
];

// 快捷键列表对应的指令
export const shortCutKeysCommands: Record<IShortCutKeys, keyof ICommand> =
{
    "play/pause": "TogglePlayerState",
    "skip-next": "SkipToNext",
    "skip-previous": "SkipToPrevious",
    "volume-down": "VolumeDown",
    "volume-up": "VolumeUp",
    "toggle-desktop-lyric": "ToggleDesktopLyric",
    "like/dislike": "ToggleFavorite",
    "toggle-main-window-visible": "ToggleMainWindowVisible",
};

// 主进程的Resource
export enum ResourceName {
    SKIP_LEFT_ICON = "skip-left.png",
    SKIP_RIGHT_ICON = "skip-right.png",
    PAUSE_ICON = "pause.png",
    PLAY_ICON = "play.png",
    DEFAULT_ALBUM_COVER_IMAGE = "album-cover.jpeg",
    LOGO_IMAGE = "logo.png",
    /**
     * 多尺寸 ICO（16~256 共 9 档）。
     *
     * Windows 的**任务栏 / Alt+Tab / 窗口标题栏**会按 DPI 挑最合适的一档，
     * 只给 PNG 时部分场景会退回 exe 图标（表现为「换了 logo 但任务栏还是旧的」），
     * 所以 Windows 上窗口图标优先用这份 ICO，PNG 只作兜底。
     */
    LOGO_ICON = "logo.ico",

}

/** 下载状态 */
export enum DownloadState {
    /** 空闲状态 */
    NONE = "NONE",
    /** 排队等待中 */
    WAITING = "WAITING",
    /** 下载中 */
    DOWNLOADING = "DOWNLOADING",
    /** 失败 */
    ERROR = "ERROR",
    /** 下载完成 */
    DONE = "DONE",
    /**
     * 已暂停（用户主动）。
     *
     * 与 `ERROR` 的区别：暂停是**用户意图**，任务还在列表里，点「继续」能从零重下；
     * 失败是意外，要用户自己决定是继续还是删掉。
     */
    PAUSED = "PAUSED",
    /**
     * 已取消（用户主动中止，但行保留）。
     *
     * 与 `PAUSED` 的区别只在语义与文案：取消是「这次不要了」，行留着是为了
     * 用户改主意时还能一键继续，而不是被迫重新去歌单里找歌。
     * 真正要从列表里消失请用下载页的「删除」（`removeTask`）。
     */
    CANCELLED = "CANCELLED",
}

// 主题更新链接
// MeloDock：原版指向 MusicFree 作者的仓库，已清空。
// 留空数组时主题远程列表为空，不影响本地主题与自定义主题。
export const themePackStoreBaseUrl: string[] = [];

// 应用更新检查地址
// MeloDock：原版指向 MusicFree 的版本文件，会误报「有新版本」，已清空。
// 现在由环境变量 MELODOCK_UPDATE_MANIFEST_URL 注入自有托管清单 URL（逗号分隔可配多个）；
// 未配置时为空数组，checkUpdate 直接返回无更新，设置页降级为「提示手动重装」。
// typeof 保护：本文件也会被渲染层 webpack 打包，那里没有 process。
const updateManifestEnv: string =
    typeof process !== "undefined" && process.env
        ? process.env.MELODOCK_UPDATE_MANIFEST_URL ?? ""
        : "";
export const appUpdateSources: string[] = updateManifestEnv
    .split(",")
    .map((url) => url.trim())
    .filter(Boolean);

export enum TrackPlayerSyncType {
    SyncPlayerState = "SyncPlayerState",
    MusicChanged = "MusicChanged",
    PlayerStateChanged = "PlayerStateChanged",
    RepeatModeChanged = "RepeatModeChanged",
    LyricChanged = "LyricChanged",
    CurrentLyricChanged = "CurrentLyricChanged",
    ProgressChanged = "ProgressChanged",
}

/** 播放器状态 */
export enum PlayerState {
    /** 无音频 */
    None,
    /** 播放中 */
    Playing,
    /** 暂停 */
    Paused,
    /** 缓冲中 */
    Buffering,
}

/** 播放模式 */
export enum RepeatMode {
    /** 随机 */
    Shuffle = "shuffle",
    /** 播放队列 */
    Queue = "queue-repeat",
    /** 单曲循环 */
    Loop = "loop",
}


/** 窗口类型 */
export enum WindowType {
    MAIN = "MAIN",
    LYRIC = "LYRIC",
    MINIMODE = "MINIMODE",
}

export enum WindowRole {
    MAIN = "MAIN",
    SLAVE = "SLAVE",
}

export const CommonConst = {
    /** 新建歌单名称长度限制 */
    NEW_SHEET_NAME_LENGTH_LIMIT: 120,
};
