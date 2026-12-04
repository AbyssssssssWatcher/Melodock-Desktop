/**
 * 歌单 / 平台 key 类型（全局类型）
 *
 * ⚠️ 两个「平台」概念**不能混用**（TASKS.md 全局约定「类型纪律」）：
 * - `OnlinePlatform`：能登录、能解析在线歌单的平台（wy / tx / qishui / kw），
 *   与账号、推荐、平台解析层绑定；
 * - `PlatformKey`：任意音源源 key（落雪脚本里声明的 `kg`/`mg`/`wy`/`tx`…），
 *   **开放字符串**，由用户自带脚本决定，不受上面那个列表约束；
 * - `SheetType`：统一歌单表的四种类型，决定「我的」页分组与进入歌单时的拉取路径。
 */

/**
 * 音源源 key（开放字符串）
 * @example "wy" | "tx" | "kg" | "mg" | "本地"
 */
declare type PlatformKey = string;

/**
 * 在线平台（所有「在线」的平台 key；`qishui` 也在，但永不支持解析）。
 *
 * ⚠️ 三张表别混（D6）：
 * - `OnlinePlatform`（本类型）：所有在线平台，含 `qishui`（仅链接识别，永不实现）；
 * - `SheetPlatform`（`platform-adapter/main/types.ts`）：能做歌单解析的 wy / tx / kg / kw；
 * - `PlatformKey`：音源脚本里的开放 key（运行时决定，不受上面两个约束）。
 *
 * **UI 选择器顺序请用 `ONLINE_PLATFORM_ORDER`**（`src/common/constant.ts`，= wy / tx / kg / kw，
 * 不含 `qishui`），不要手写数组或用 `Object.keys`；
 * **「能不能登录」只认 `ACCOUNT_PLATFORMS`（= wy / tx）**，不要用本类型去判断。
 *
 * 关于 `bodian`（波点音乐）：1.2.0 第一批接入，已有适配器（`adapters/bodian.ts`）
 * 与 provider，因此**已并入 `RESOLVABLE_PLATFORMS`**（六家）。但它仍然不进
 * `ACCOUNT_PLATFORMS`（那张表是「wy/tx 的账号特性」，如日推/FM lane）与
 * `ONLINE_PLATFORM_ORDER`（UI 序列，等真机验证后再排）。
 * 注意：波点的**链接解析**还没实现（`parseSheet` 抛 `WJ-2004`），
 * 所以「可解析」目前只体现在适配器注册表，不体现在 URL 规则表。
 */
declare type OnlinePlatform = "wy" | "tx" | "qishui" | "kg" | "kw" | "bodian";

/**
 * 统一歌单类型
 * - `local`      本地歌单（用户手动新建/导入的曲目列表），缺省值
 * - `favorite`   「我喜欢」，id 固定为 `favorite`，不可删除
 * - `subscribed` 订阅的在线歌单（wy/tx），按 `playMusic.sheetAutoSync` 定时同步
 * - `aggregate`  聚合歌单，由多个订阅歌单合成，自身不存远程 id
 */
declare type SheetType = "local" | "favorite" | "subscribed" | "aggregate";

/** 订阅同步状态（展示态，供列表页画角标；与 HTTP 诊断用的 verdict 粒度不同） */
declare type SheetSyncStatus = "idle" | "ok" | "failed" | "shrinkSkipped";

/**
 * 聚合歌单的形态（仅 `type === "aggregate"` 时有意义）。
 *
 * 语义边界（用户新定义）：
 * - `"snapshot"`（缺省）：**聚合为收藏**——本地快照，可手动增删歌曲；
 * - `"subscribe"`：**聚合为订阅**——跟随源歌单持续同步，只读（不能增删歌曲）。
 *
 * 取值**派生自** `IMusic.IMusicSheetItem["aggregateMode"]`，避免两处各写一份字面量
 * 将来改一处漏一处。缺省 = snapshot，**老数据无需迁移**。
 *
 * ⚠️ 不要为此在 `SheetType` 里新增 `"aggregateSubscribed"` 之类的值：
 * 类型仍然是 `aggregate`，只读语义由 `(type, aggregateMode)` 共同决定。
 */
declare type AggregateMode = NonNullable<IMusic.IMusicSheetItem["aggregateMode"]>;

/**
 * 同步失败类型（**诊断信息**，不要与 `SheetSyncStatus` 混用）
 *
 * 前 4 个与 T03 的 `RequestVerdict` 对齐（HTTP 层判定），后 2 个是解析层的业务态：
 * - `parseFailed`  拿到响应但解析/映射失败（字段缺失、JSONP 异常等）
 * - `emptyResult`  解析成功但结果是空列表（**独立一态**，不能与 `authFailed` 混：
 *                  要能区分「这个歌单真的一首歌都没有」与「接口挂了」）
 */
declare type SheetSyncErrorKind =
    | "headerOrParam"
    | "rateLimited"
    | "authFailed"
    | "unknown"
    | "parseFailed"
    | "emptyResult";

declare namespace ISheet {
    /** 聚合歌单里的单个来源（写库时扁平存放，便于 Dexie 直接序列化） */
    interface IAggregateSourceMeta {
        /** 来源平台（wy / tx） */
        source: OnlinePlatform;
        /** 来源歌单 id */
        sourceListId: string;
        /** 来源歌单名（快照，避免每次刷新都要请求） */
        name?: string;
        /** 来源歌单封面（快照） */
        cover?: string;
        /** 最近一次成功拉取时间 */
        lastFetchedAt?: number;
    }

    /** 聚合歌单里失败的来源 */
    interface IAggregateFailedSource {
        /** 来源平台 */
        source: OnlinePlatform;
        /** 来源歌单 id */
        sourceListId: string;
        /** 失败原因（面向用户的中文） */
        reason?: string;
        /** 失败时间 */
        failedAt?: number;
    }

    /** 歌单统计信息（UI 计算后回填，可选） */
    interface ISheetStats {
        /** 歌曲数 */
        songCount: number;
        /** 总时长（秒） */
        totalDurationSec: number;
    }

    /**
     * 导入边界（T37）：解释「为什么导入的比页面显示的多/少」。
     *
     * 三个数字必须能对上：`declaredTotal = songCount + truncated`。
     * 对不上就是取错了字段（kg 的 `special/info.songcount`=191 vs `special/song.total`=187）。
     */
    interface IImportBoundary {
        /** 平台声明的总数（**权威字段**：kg 用 `special/song.data.total`，不是 `info.songcount`） */
        declaredTotal: number;
        /** 实际拿到的歌曲数 */
        songCount: number;
        /** 超出平台上限/分页未取到的数量 = max(0, declaredTotal - songCount) */
        truncated: number;
        /** 跳过项（视频 / 非歌曲，来自适配器 `$raw.skipped`，缺省 0） */
        skippedNonTrack: {
            /** 视频条数 */
            video: number;
            /** 非歌曲条目数（电台、伴奏等） */
            nonTrack: number;
        };
        /** 边界文案（`truncated > 0` 时才有；UI 直接展示） */
        truncatedText?: string;
        /** 跳过文案（有跳过项时才有） */
        skippedText?: string;
    }

    /**
     * 导入预览（T37，**纯数据、未落库**）。
     *
     * `importSheetFromText` 只产出它；落库发生在 `commitImport`。
     * 这样 UI 可以反复预览、反复切换落点，而不会产生十条重复歌单。
     */
    interface IImportPreview {
        /** 五态（与 `ParsedLinkState` 一致） */
        state: "OK" | "SHORT_LINK" | "BARE_ID" | "UNKNOWN" | "IMPORT_ONLY";
        /** 平台 key（wy / tx / kg / kw） */
        platform: string;
        /** 远端歌单 id */
        listId: string | null;
        /** 用于订阅的源链接（展开后的完整地址） */
        sourceUrl: string | null;
        /** 歌单名 */
        title: string;
        /** 封面 */
        cover?: string;
        /** 描述 */
        description?: string;
        /** 歌曲（已映射成 `IMusic.IMusicItem`） */
        songs: IMusic.IMusicItem[];
        /** 边界信息 */
        boundary: IImportBoundary;
        /** 是否已存在同一 `(platform, listId)` 的订阅歌单 */
        duplicated: boolean;
        /** 已存在时的落点歌单 id */
        sheetId?: string;
    }
}

/**
 * 导入落点（T37 三选一）。
 *
 * - `subscribed`：落成订阅歌单（`type: "subscribed"`，带 `sourcePlatform/sourceListId`，可后续同步）
 * - `snapshot`：落成普通本地歌单（深拷贝歌曲，**无** `sourceListId`，不再同步）
 * - `readonly`：不落库，只保留预览
 */
declare type ImportLanding = "subscribed" | "snapshot" | "readonly";

