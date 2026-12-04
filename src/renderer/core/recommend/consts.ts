/**
 * @file renderer/core/recommend/consts.ts
 * @description
 * 刷歌推荐引擎的口径常量。
 *
 * 落位纪律：**不放 `common/constant.ts`**（那是 T04 独占文件）；与 `echo/consts.ts` 同样的做法。
 *
 * ## 每一条都是「改了就变口味」的旋钮
 *
 * 这些值不是随便拍的，注释里写了各自的依据，改动前先读一遍：
 * - 权重**开方压缩**而不是 softmax：行为可解释（0.5 → 0.71，0.1 → 0.32），
 *   用户问「为什么推这个」时能一句话说清；
 * - dislike **乘法惩罚**而不是归零：合唱曲目会误伤歌手，归零会把候选池打塌
 *   （连出 3 首同歌手的池子直接清空，刷歌页变成空白）；
 * - 「最近」默认 30 天：`computeEchoStats` 只有 MONTH / YEAR / ALL 三档，
 *   30 天是**滚动窗口**，由本层自己算 `fromMs`，不依赖审计口径的 MONTH（自然月）。
 */
export const REC = {
    /** 画像窗口（天）：滚动 30 天 */
    PROFILE_DAYS: 30,
    /** 窗口内播放次数低于该值时放宽到全部历史（否则新用户画像太空） */
    PROFILE_MIN_PLAYS: 20,
    /** 画像里保留多少个歌手（排序后截断，防极端用户画像爆内存） */
    PROFILE_ARTIST_LIMIT: 50,

    /** dislike 乘法惩罚的步长：1 次 → ×0.67，2 次 → ×0.5，3 次 → ×0.4 */
    DISLIKE_PENALTY_STEP: 0.5,

    /**
     * 权重下限。
     *
     * 没在画像里出现过的歌手（新歌手 / 冷门歌手）权重是 0，
     * 加权抽样时会被**永久排除**，候选池会越来越窄（越推越像）。
     * 给一个地板值让它们仍有 8% 的出场机会。
     */
    WEIGHT_FLOOR: 0.08,

    /** 一批默认条数 */
    DEFAULT_BATCH_SIZE: 30,
    /** 候选过采样倍数：出队要过滤 + 排序，多备几倍才凑得满 */
    CANDIDATE_OVERSCAN: 3,

    /** 歌手扩展：最多用画像里前几个歌手 */
    ARTIST_EXPAND_LIMIT: 12,
    /** 每个歌手取多少首热门（`getArtistDetail` 的 limit） */
    ARTIST_SONGS_PER_ARTIST: 20,

    /** 专辑扩展：最多用画像里前几张专辑 */
    ALBUM_EXPAND_LIMIT: 5,
    /** 按名字搜专辑时取几条候选（够找同名即可） */
    ALBUM_SEARCH_LIMIT: 5,
    /** 每张专辑最多取几首 */
    ALBUM_SONGS_PER_ALBUM: 12,

    /** 同一歌手最多连出几首（防止刷成单曲循环） */
    MAX_CONSECUTIVE_ARTIST: 2,
    /** 同一平台最多连出几首（防止前 10 首全是网易云） */
    MAX_CONSECUTIVE_PLATFORM: 2,

    /** 网络并发上限：一次打 12 个歌手接口会触发平台风控，也会卡住 UI */
    NETWORK_CONCURRENCY: 3,

    /** 画像缓存时长（毫秒）：一个会话内每次取 30 首不必重扫事件表 */
    PROFILE_CACHE_TTL_MS: 60_000,
} as const;
