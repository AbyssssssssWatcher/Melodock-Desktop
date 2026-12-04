declare namespace IMedia {
  export type SupportMediaItem = {
    music: IMusic.IMusicItem;
    album: IAlbum.IAlbumItem;
    artist: IArtist.IArtistItem;
    sheet: IMusic.IMusicSheetItem;
    lyric: ILyric.ILyricItem;
  };

  export type SupportMediaType = keyof SupportMediaItem;

  interface IUnique {
    /** 唯一id */
    id: string;
    $?: any;
    [k: string | number | symbol]: any;
  }

  /** 基础媒体类型 */
  interface IMediaBase extends IUnique {
    /** 媒体来源平台，如本地等 */
    platform: string;
    [k: string | number | symbol]: any;
  }
}

declare namespace IMusic {
  interface IMusicSource {
    /** 播放的http请求头 */
    headers?: Record<string, string>;
    /** 兜底播放 */
    url?: string;
    /** UA */
    userAgent?: string;
  }

  interface IMusicItem extends IMedia.IMediaBase {
    /** 作者 */
    artist: string;
    /** 歌曲标题 */
    title: string;
    /** 时长(s) */
    duration?: number;
    /** 专辑名 */
    album?: string;
    /** 专辑封面图 */
    artwork?: string;
    /** 默认音源 */
    url?: string;
    // todo: 格式化
    /** 歌词URL */
    lrc?: string;
    /** 歌词文本 */
    rawLrc?: string;
    // 其他
    [k: string | number | symbol]: any;
  }

  // 音乐的内部数据
  interface IMusicItemInternalData {
    downloadData?: {
      path: string;
      quality: IQualityKey;
    };
  }

  interface IMusicSheetItem extends IMedia.IMediaBase {
    /** 封面图（可能来自平台，同步时会被覆盖） */
    artwork?: string;
    /**
     * 用户自定义封面（本地覆盖）。
     *
     * 单独存一个字段而不是直接改 artwork：订阅/聚合歌单每次同步都会用
     * 平台的 artwork 覆盖回来，直接改等于白改。展示时优先生效。
     * 值是裁剪后的 dataURL。
     */
    customCover?: string;
    /** 标题 */
    title: string;
    /** 描述 */
    description?: string;
    /** 作品总数 */
    worksNum?: number;
    /** 播放次数 */
    playCount?: number;
    /** 播放列表 */
    musicList?: IMusicItem[];
    /** 歌单创建日期 */
    createAt?: number;
    // 歌单作者
    artist?: string;

    /*************** v2 新增（T04 数据模型 v3，全部可选，老数据无值可正常工作） ***************/

    /**
     * 歌单类型，缺省视为 `local`
     * - `local` 本地歌单 / `favorite` 我喜欢 / `subscribed` 订阅 / `aggregate` 聚合
     */
    type?: SheetType;
    /** 最近更新时间（排序、同步判断用；老数据升级时用 createAt 补齐） */
    updateAt?: number;

    /** 订阅源链接原文（用户粘贴的那串分享文本/链接，`type=subscribed` 时有效） */
    sourceUrl?: string;
    /** 订阅源平台（wy / tx，`type=subscribed` 时有效） */
    sourcePlatform?: OnlinePlatform;
    /** 订阅源的远程歌单 id（`type=subscribed` 时有效） */
    sourceListId?: string;
    /** 最近一次同步成功时间 */
    lastSyncedAt?: number;
    /** 同步状态：`idle` 从未同步 / `ok` 最近一次成功 / `failed` 最近一次失败 */
    syncStatus?: SheetSyncStatus;
    /** 最近一次同步失败原因（面向用户的中文） */
    syncError?: string;
    /** 最近一次同步失败类型（诊断用，见 `SheetSyncErrorKind`） */
    syncErrorKind?: SheetSyncErrorKind;

    /** 聚合来源（`type=aggregate` 时有效） */
    aggregateSources?: ISheet.IAggregateSourceMeta[];
    /** 聚合中失败的来源（部分失败仍可展示，用 `WJ-3001` 提示） */
    aggregateFailedSources?: ISheet.IAggregateFailedSource[];

    /**
     * 聚合歌单的形态（仅 `type === "aggregate"` 时有意义）：
     * - `"snapshot"`（缺省）：聚合为收藏——本地快照，可手动增删歌曲；
     * - `"subscribe"`：聚合为订阅——跟随源歌单持续同步，只读。
     *
     * 缺省 = snapshot，**老数据无需迁移**。
     */
    aggregateMode?: "snapshot" | "subscribe";
  }

  /** 数据库中存储的歌单列表，其中音乐列表只存id */
  interface IDBMusicSheetItem extends IMusicSheetItem {
    musicList?: IMedia.IMediaBase[];
  }

  interface ILocalMusicList {
    folder: string;
    musicList: IMusic.IMusicItem[];
  }

  /** 歌单集合 */
  export interface IMusicSheetGroupItem {
    title?: string;
    data: Array<IMusicSheetItem>;
  }

  // 音质
  export type IQualityKey = "low" | "standard" | "high" | "super";

  type IMusicItemPartial = Partial<IMusicItem>;
}

declare namespace IAlbum {
  interface IAlbumItem extends IMusic.IMusicSheetItem {
    artwork?: string;
    title: string;
    date?: string;
    artist?: string;
    description: string;
    /** 专辑内有多少作品 */
    worksNum?: number;
    musicList?: IMusic.IMusicItem[];
  }
}

declare namespace IArtist {
  interface IArtistItem {
    name: string;
    id: string;
    fans?: number;
    description?: string;
    platform: string;
    avatar: string;
    musicList?: IMusic.IMusicItem[];
    albumList?: IAlbum.IAlbumItem[];
  }

  type ArtistMediaType = "music" | "album";
}

declare namespace ILyric {
  interface ILyricItem extends IMusic.IMusicItem {
    /** 歌词（无时间戳） */
    rawLrcTxt?: string;
  }

  interface ILyricSource {
    lrc?: string;
    rawLrc?: string;
    translation?: string;
    /**
     * 逐字时间轴（仅 QQ 音乐 QRC 可得）。
     *
     * `timeMs` 是行起始毫秒，与 `rawLrc` 中该行的时间戳一致；
     * `starts` 是该行每个字符相对行首的起始毫秒。
     */
    charStarts?: Array<{ timeMs: number; starts: number[] }>;
  }
}

declare namespace IComment {
  interface ICommentItem {
    id?: string;
    // 用户名
    nickName: string;
    // 头像
    avatar?: string;
    // 评论内容
    comment: string;
    // 点赞数
    like?: number;
    // 评论时间
    createAt?: number;
    // 地址
    location?: string;
  }

  interface IComment extends ICommentItem {
    // 回复
    replies?: IComment[];
  }
}

/**
 * 播放失败记录（T08 / ARCHITECTURE §3.15 / §6.7）
 *
 * 只在「所有平台 × 所有档位 × 所有源」都取不到**可播**地址时写一条。
 * 主键 `id = ${platform}:${musicId}`（幂等 upsert），上限 200 条，**不进备份**。
 */
declare namespace IPlayFailure {
  /**
   * 取址失败的九态归因。
   *
   * ⚠️ **单一真源在 `@shared/lx-runtime/main/script-types`**，这里只做类型转发（不复制定义）。
   * 两处各写一份的话，T10 的 `satisfies Record<ResolveVerdict, IVerdictCopy>` 会绑到复制品上，
   * 新增 verdict 时不会编译失败 —— 护栏就失效了。
   */
  export type ResolveVerdict = import("@shared/lx-runtime/main/script-types").ResolveVerdict;

  /** 一次取址尝试（T07 的 `IResolveAttempt`，结构逐字一致） */
  export type IResolveAttempt = import("@shared/lx-runtime/main/script-types").IResolveAttempt;

  /** 一条播放失败记录 */
  interface IPlayFailure {
    /** `${platform}:${musicId}`（幂等 upsert 的主键） */
    id: string;
    /** 歌曲自身平台 */
    platform: string;
    /** 歌曲 id */
    musicId: string;
    /** 歌名 */
    title: string;
    /** 歌手 */
    artist: string;
    /** 封面 */
    cover?: string;
    /** 全部尝试（全量存，不裁剪 —— 诊断价值就在这里） */
    attempts: IResolveAttempt[];
    /** 最近一次失败时间 */
    failedAt: number;
    /**
     * 用户**手动**重试次数。
     *
     * 自动播放失败**不自增**，仅在用户点击重试时 +1。
     * （否则一首歌被自动播 3 次就显示"重试 3 次"，用户会以为自己在反复点。）
     */
    retryCount: number;
    /** 重试成功后写入；再次失败要复位为 undefined（否则行永远是灰色"已恢复"） */
    resolvedAt?: number;
  }
}
