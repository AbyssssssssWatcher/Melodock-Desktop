declare namespace IUserPreference {
  interface IType {
    /** 重复模式 */
    repeatMode: string;
    /** 当前进度 */
    currentMusic: IMusic.IMusicItem;
    currentProgress: number;
    currentQuality: IMusic.IQualityKey;
    /**
     * 原生档位偏好（R8）：按 `platform::scriptId` 记住用户选的原生 key。
     * `currentQuality` 仍只存四档，二者并存兼容。
     */
    nativeQualityPreference: Record<string, string>;
    /** 当前音量 */
    volume: number;
    /** 订阅 */
    subscription: Array<{
      title?: string;
      srcUrl: string;
    }>;
    skipVersion: string;
    inlineLyricFontSize: string;
    /** 展示翻译 */
    showTranslation: boolean;
    /** Folia 页面来源：builtin = 随应用打包的页面，remote = 自定义在线地址 */
    foliaPageSource: "builtin" | "remote";
    /** Folia 在线地址（`foliaPageSource === "remote"` 时使用） */
    foliaRemoteUrl: string;
    /** Folia 歌词动画模式 id（`visualizer` URL 参数）；`random` 表示每首歌随机 */
    foliaVisualizer: string;
    /** Folia 背景模式 id（`bg` URL 参数）：common / latent / monet / nomand / sora / url */
    foliaBackground: string;
    /** Folia 透明背景 */
    foliaTransparent: boolean;
    /** Folia 浅色主题 */
    foliaDaylight: boolean;
  }

  interface IDBType {
    /** 当前播放队列 */
    playList: IMusic.IMusicItem[];
    /** 最近播放队列 */
    recentlyPlayList: IMusic.IMusicItem[];
    /** 已下载列表 */
    downloadedList: IMedia.IMediaBase[];
    /** 本地音乐监听列表 */
    localWatchDir: string[];
    /** 本地音乐勾选的监听列表 */
    localWatchDirChecked: string[];
    /** 是否已把下载目录 / 缓存目录自动加入监听（只播种一次，之后尊重用户取消勾选） */
    autoWatchDirsSeeded: boolean;
    /**
     * V2 播种标记。
     *
     * V1 只播种了 `userData/media-cache`，跟随 `cache.dir` 之后必须对老用户
     * 重新播种一次；换 key 而不是复用旧标记（复用等于对老用户永久失效）。
     */
    autoWatchDirsSeededV2: boolean;
    /** 收藏的歌单 */
    starredMusicSheets: IMedia.IMediaBase[];
    /** 搜索历史 */
    searchHistory: string[];
    /** 插件数据 */
    pluginMeta: Record<string, IPlugin.IPluginMeta>;
  }
}
