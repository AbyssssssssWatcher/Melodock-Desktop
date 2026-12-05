import { defaultFont } from "@/common/constant";
import { IAppConfig } from "@/types/app-config";

const _defaultAppConfig: IAppConfig =  {
    /**
     * 配置 schema 版本
     * 1 = 老版扁平配置；3 = v2 数据模型（T04）。加载时会自动补齐缺失项并写回。
     */
    "$schema-version": 3,
    "playMusic.whenQualityMissing": "lower",
    // 默认请求最高档（母带）；拿不到时取址链路会自动降档到 high/standard
    "playMusic.defaultQuality": "super",
    "playMusic.clickMusicList": "replace",
    "playMusic.caseSensitiveInSearch": false,
    "playMusic.playError": "skip",
    "playMusic.crossSourceQuality": false,
    "cache.enableMediaCache": true,
    "cache.maxSizeMB": 2048,
    "cache.dir": "",
    "playMusic.whenDeviceRemoved": "play",
    "normal.taskbarThumb": "window",
    "normal.closeBehavior": "minimize",
    /**
     * 在页面空白处右键 = 返回上一页（默认开启）。
     * 输入框 / 自带右键菜单的元素 / 滚动条上不生效，见
     * `renderer/core/navigation/right-click-back.ts` 的排除规则。
     */
    "normal.rightClickBack": true,
    "normal.checkUpdate": false,
    "normal.maxHistoryLength": 30,
    // 下载音质默认「自动」：与播放完全一致（最高档优先，取不到由取源服务自动降档）
    "download.defaultQuality": "auto",
    // 已废弃：降档策略统一由 playMusic.whenQualityMissing 决定，保留键位只为兼容旧配置
    "download.whenQualityMissing": "lower",
    "lyric.enableDesktopLyric": false,
    "lyric.alwaysOnTop": false,
    "lyric.lockLyric": false,
    "lyric.fontData": defaultFont,
    "lyric.fontColor": "#fff",
    "lyric.strokeColor": "#b48f1d",
    "lyric.fontSize": 54,
    "shortCut.enableLocal": true,
    "shortCut.enableGlobal": false,
    "download.concurrency": 5,
    "normal.musicListColumnsShown": [],
    /** 用户拖拽后的列宽（只存拖过的列；空对象 = 全部用默认宽度） */
    "normal.musicListColumnWidths": {},
    "backup.resumeBehavior": "append",
    "normal.language": "zh-CN",

    // —— v2 / 数据模型 v3（T04）新增项 ——
    "playMusic.rememberPosition": true,
    "playMusic.sheetAutoSync": true,
    /**
     * 同一歌单两次自动同步之间的最小间隔（分钟）。
     *
     * ⚠️ 语义已变更：这不再是「定时轮询周期」（每分钟轮询已删除，同步改为事件驱动：
     * 启动一次 + 打开歌单一次 + 页头「更新」一次），而是「同一歌单多久之内不再重复请求」。
     */
    "playMusic.sheetSyncMinIntervalMin": 1,
    /**
     * 同步减少保护阈值（W5）。
     *
     * 订阅歌单全量替换前，如果平台返回的歌曲比本地少、且「会被删掉的条目数」
     * 达到该阈值，就**不直接删**，而是弹窗让用户选「本地保留 / 按平台删除」。
     *
     * - 默认 `5`；
     * - `<= 0` = 关闭保护（平台为准）；
     * - 缺失 / 非法 → 按默认 5 处理。
     */
    "playMusic.syncShrinkThreshold": 5,
    "playMusic.strictDedup": false,
    /**
     * 点♥️时把这首歌同步到**它自己平台**账号的「我喜欢」（默认开启）。
     *
     * `false` = **一个写请求都不发**（连 cookie 都不读，见 `renderer/core/like-sync`）；
     * 本地收藏不受影响 —— 这个开关只管「要不要同时写到平台账号」。
     */
    "playMusic.syncFavoriteToPlatform": true,

    /**
     * 点♥️时，这首歌所属平台不可播时是否去**其它平台**找同名歌曲兜底（默认开启）。
     *
     * 与上面那个开关并列、互不影响：
     * - `syncFavoriteToPlatform` 决定「写不写平台账号」；
     * - 本开关决定「读不读其它平台的『我喜欢』做跨平台兜底」。
     * 关掉 = 兜底链路整体停用，播放失败仍按 `playMusic.playError` 处理。
     */
    "playMusic.likeFallbackToOtherPlatforms": true,

    // 首页「电台」无限播放卡点击后的默认行为：shuffle = 进刷歌（默认）/ fixed = 固定队列播放
    "playMusic.defaultPlayMode": "shuffle",

    /**
     * 跨平台同歌去重（R6，默认开启）。
     *
     * 搜索页四个平台返回同一首歌时，「播放全部 / 整表入队」按
     * 「归一歌名 + 歌手集合 + 版本词 + 时长弱证据」合并成 1 条；只改「进队列的这一份」，
     * 不写歌单库、不删平台数据。关掉 = 恢复旧行为（按平台分条）。
     */
    "playback.dedupeAcrossPlatforms": true,

    /**
     * 播放失败提示聚合（R6，默认开启）。
     *
     * 开启：单首失败静默，连续失败达阈值（普通队列 3 首 / 刷歌 2 首）只弹 1 次概览
     * （带「查看失败明细」），同一轮不重复弹。
     * 关闭：恢复旧的「每首失败逐条 Toast」行为。
     */
    "playback.failureAggregation": true,

    /**
     * 播放诊断日志（逐事件落盘 `userData/logs/playback-YYYY-MM-DD.jsonl`，保留 7 天）。
     *
     * 三态：
     * - `true` / `false`：用户在设置页显式开关；
     * - `null`（默认）：**开发版默认开、打包版默认关**。
     *
     * 启动时由 `main/playback-diag` 把 `null` 物化成显式布尔值。
     * 该日志与 `main.log` 相互独立；写盘失败绝不影响播放。
     */
    "playback.diagnosticLog": null,

    "recommend.enabled": true,
    "recommend.wy.homeFeed": true,
    "recommend.wy.brushFeed": true,
    "recommend.tx.homeFeed": true,
    "recommend.tx.brushFeed": true,
    "recommend.queueLowWaterMark": 3,
    "recommend.queueRefillSize": 30,

    /**
     * 每日推荐来源：有账号日推能力的四家平台 + MD 自有推荐，默认全开。
     *
     * 运行时平台与「已登录」取交集；未勾选 / 未登录 / 无日推能力者不发请求。
     * 汽水（qishui）没有日推端点，故不在默认列表里。
     * `md` = 本地候选池，不需要登录；数组顺序即用户在「来源」窗口拖出来的顺序。
     */
    "recommend.dailySources": ["wy", "tx", "kg", "bodian", "md"],
    /** 「热歌速递」来源（只有 wy / tx / kg 有热歌接口），默认全开 */
    "recommend.hotSources": ["wy", "tx", "kg"],
    /** 「新歌推荐」来源（只有 wy / tx / kg 有新歌接口），默认全开 */
    "recommend.newSources": ["wy", "tx", "kg"],
    /** 每日推荐里 MD 自有（本地/听歌历史）日推条数（默认 30） */
    "recommend.dailyLocalCount": 30,

    "normal.ambientColor": true,
    "normal.audioVisualizer": false,

    /**
     * 左上角品牌区展示的身份：空串 = 没选过（按 MeloDock 展示）、
     * `"__melo__"` = 用户主动选了内置的 MeloDock、其它值 = 平台 key（`wy` / `tx` …）。
     *
     * 默认必须是 `""` —— 用户没主动选过账号时左上角不能被任何账号顶掉。
     */
    "normal.brandAccountPlatform": "",
    /**
     * MeloDock（内置身份）的自定义头像，`dataURL`，空串 = 用默认渐变 logo。
     *
     * 存 dataURL 而不是文件路径：用户把原图挪走 / 删掉之后头像不能变空白。
     * 写入前由 `renderer/utils/avatar-image.ts` 压到 256×256 以内，别撑大配置文件。
     */
    "normal.brandCustomAvatar": "",

    // 外观：默认浅色，无自定义背景，侧栏/内容区都是实底
    "theme.mode": "light",
    "theme.bgImage": "",
    "theme.sidebarOpacity": 100,
    "theme.sidebarBlur": 26,
    "theme.sidebarAlpha": 34,
    "theme.contentOpacity": 50,
    "theme.contentBlur": 0,
    /** 空串 = 默认浅色色斑底；皮肤面板选预设色后写入十六进制 */
    "theme.bgColor": "",
    "theme.bgImageBlur": 0,

    // 顶栏 / 播放条：默认值即当前调好的观感
    "theme.headerHeight": 56,
    "theme.headerBlur": 18,
    "theme.headerFeather": 28,
    "theme.barHeight": 123,
    "theme.barBlur": 18,
    "theme.barFeather": 26,

    /**
     * 顶栏 / 播放条效果：默认「原模糊」，与引入玻璃前完全一致。
     * 切到 "glass" 后由下面四条 `theme.glass*` 控制玻璃形态。
     */
    "theme.chromeEffect": "blur",
    "theme.glassBlur": 8,
    "theme.glassSaturate": 1.4,
    "theme.glassRefraction": 14,
    "theme.glassPaper": 28,

    // 播放队列面板：88 / 18 是「看得出是磨砂但文字依然清楚」的档位
    "theme.queueOpacity": 88,
    "theme.queueBlur": 18,

    // 歌词外观：默认偏大、系统字体、左对齐（对齐 QQ音乐）
    "theme.lyricFontSize": 1.15,
    "theme.lyricFontFamily": "system",
    "theme.lyricAlign": "left",
    "theme.lyricLineHeight": 1.55,

    "private.scriptMeta": {},
    "private.sourceMeta": {},
    /**
     * P3+P4：平台路由默认值。
     * - `platformRoute`：全平台默认启用，顺序 = 旧 UNIVERSAL_POOL 基线；
     * - `platformSource`：留空，由 source-registry 在读取/推送时按「各平台现有源 order」
     *   归一化补齐（`manualOrder` = 该平台现有源的基线顺序）。
     *
     * 旧配置没有这个键时会由 `_setConfig` 的默认合并自动补上，**不覆盖旧字段**。
     */
    "private.sourceRouting": {
        version: 1,
        platformRoute: {
            mode: "auto_success",
            manualOrder: ["wy", "tx", "kg", "kw", "qishui", "bodian"],
            enabled: {},
        },
        platformSource: {},
    },
};


export default _defaultAppConfig;
