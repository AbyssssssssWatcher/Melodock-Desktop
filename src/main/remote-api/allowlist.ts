/**
 * @file src/main/remote-api/allowlist.ts
 * @description
 * 每个平台放行的 operations **白名单**（唯一真源）。
 *
 * ## 为什么必须是「冻结的精确数组 + `includes`」
 *
 * 白名单是这条链路上**唯一**的越权防线：桥一旦放行，包就会按平台协议发请求。
 * 所以：
 * 1. **禁止正则 / 前缀匹配** —— `like_song` 与 `like_song_xxx` 的语义天差地别，
 *    前缀匹配等于把未来新增的写操作自动放行；
 * 2. **禁止从包导出的 `*_OPERATIONS` 直接取全集** —— 那是「包会不会」，
 *    不是「我们放不放」。酷狗有 150+ 个 module，全放行等于把整个客户端协议面
 *    暴露给上层；
 * 3. `Object.freeze` + `as const` —— 运行期改不动，编译期能拿到字面量类型。
 *
 * ## 刻意不放行的操作（及其原因）
 *
 * | 操作 | 为什么不放行 |
 * | --- | --- |
 * | `audio` / `lyrics`（汽水 / 波点） | A1 取数链路已经覆盖播放与歌词，桥不该开第二条取址路径（会绕过缓存与降档策略） |
 * | `recent_played` / `check_tracks` / `dislike_song` | 本轮没有产品需求；写类操作尤其不能顺手放行 |
 * | 汽水 `search_playlists` | 搜索 UI 不做汽水（产品裁决）；放行它只会开一条没有调用方的搜索路径 |
 * | 汽水 `playlist_add_tracks` / `playlist_remove_tracks` | 本轮不做汽水歌单编辑（写操作受开关保护，且汽水侧尚无 UI 入口） |
 * | 波点 `search` 之外的搜索类操作 | 波点没有歌单 / 专辑搜索接口，搜索 UI 也不做波点（它只进「导入源」与账号面） |
 * | 酷狗 140+ 个 module | 只放行「登录态确认 + 歌单读取 + 收藏夹增删 + 搜索」这 8 个 |
 *
 * ## 1.2.0 新增的两类「推荐 / 专辑」只读操作（风险已知，产品已裁决要接）
 *
 * | 操作 | 为什么现在放行 | 风险 |
 * | --- | --- | --- |
 * | 汽水 `feed_modes` / `feed` | F / MD 的「推荐」「探索」「电台」需要真实数据（`feed_modes` = 场景目录，`feed` = 歌曲流，`queue: 'fm' \| 'explore'`） | 只读且免登录；服务端有频控，因此调用方必须按 `limit` 收口、不得循环刷 |
 * | 波点 `recommendations` / `personal_fm` | 「猜你喜欢」与「电台」的真实数据源 | 只读；`personal_fm` 免登录可调，`recommendations` 失败时调用方回空页而不是重试 |
 * | 波点 `home_module` / `ai_playlist_detail` | 波点「为你推荐」的专属歌单只能靠这两步拼出来（`moduleId=1` → 逐张 `index`） | **两次关联请求**：`ai_playlist_detail` 依赖 `home_module` 给的序号，单独调用没有意义；调用方必须限制卡片数（本仓最多 20 张） |
 * | 波点 `user_albums` / `album_detail` / `album_tracks` / `artist_albums` | F 的「专辑」页与歌手页需要收藏专辑、专辑曲目与歌手专辑 | `user_albums` 需要登录（已进 `REMOTE_AUTH_REQUIRED_OPERATIONS`）；其余三个只读 |
 */

import type { RemotePlatform } from "./types";

/**
 * 汽水放行的 operations。
 *
 * 租户维度：登录（自有扫码，替代 `qishui` provider 的空实现）、目录读取、
 * 账号「我喜欢」读写、推荐流（场景目录 + 歌曲流）。
 *
 * ⚠️ **没有** `search_playlists`：搜索 UI 不做汽水（产品裁决），放行它只会
 * 开一条没有调用方的搜索路径。
 */
export const QISHUI_ALLOWED_OPERATIONS = Object.freeze([
    "login_status",
    "logout",
    "login_qr_key",
    "login_qr_create",
    "login_qr_check",
    "login_qr_cancel",
    "search",
    "song_detail",
    "user_playlists",
    "playlist_detail",
    "playlist_tracks",
    "artist_detail",
    "artist_songs",
    "liked_songs",
    "like_song",
    // 1.2.0：推荐流（只读、免登录）。`feed_modes` 是场景目录，`feed` 是歌曲流
    // （`queue: 'fm'` 电台 / `queue: 'explore'` 探索）。见文件头风险表。
    "feed_modes",
    "feed",
] as const);

/**
 * 波点放行的 operations。
 *
 * 比汽水多 `playlist_tracks_add` / `playlist_tracks_del`：波点的「红心」写入
 * 依赖它对系统红心歌单的读写，两个操作是 `like_song` 的补充路径
 * （波点的 `like_song` 只对系统歌单生效，自建歌单要靠这两个）。
 *
 * 1.2.0 追加的推荐 / 专辑操作（只读）：`recommendations` + `home_module` +
 * `ai_playlist_detail` + `personal_fm` 是「猜你喜欢 / 电台」的真实数据源，
 * `user_albums` + `album_detail` + `album_tracks` + `artist_albums` 是
 * 「专辑 / 歌手专辑」的真实数据源。风险见文件头表格。
 */
export const BODIAN_ALLOWED_OPERATIONS = Object.freeze([
    "login_status",
    "logout",
    "login_qr_key",
    "login_qr_create",
    "login_qr_check",
    "login_qr_cancel",
    "search",
    "song_detail",
    "user_playlists",
    "liked_songs",
    "playlist_detail",
    "playlist_tracks",
    "artist_detail",
    "artist_songs",
    "like_song",
    "playlist_tracks_add",
    "playlist_tracks_del",
    // 1.2.0：推荐流（只读）。`ai_playlist_detail` 必须配合 `home_module` 使用。
    "recommendations",
    "home_module",
    "ai_playlist_detail",
    "personal_fm",
    // 1.2.0：专辑（`user_albums` 需要登录；其余只读）
    "user_albums",
    "album_detail",
    "album_tracks",
    "artist_albums",
] as const);

/**
 * 酷狗放行的 operations。
 *
 * ⚠️ **不要逐个放行 `module/` 下的 150 个文件**。酷狗这一侧只服务三件事：
 * 1. 设备注册（`register_dev`：拿 `dfid`，是所有请求的前置条件）；
 * 2. 登录态确认与歌单读取（`user_detail` / `user_playlist` / `playlist_detail` /
 *    `playlist_track_all`）；
 * 3. 收藏夹增删与搜索。
 *
 * 其余（`audio` / `song_url` / `krm_audio` / `lyric` / `user_cloud*` / `everyday_*` /
 * `top_card_*` …）一律不放行：取址与歌词走 A1 链路，私人 FM 走 `recommend`。
 */
export const KUGOU_ALLOWED_OPERATIONS = Object.freeze([
    "register_dev",
    "user_detail",
    "user_playlist",
    "playlist_detail",
    "playlist_track_all",
    "playlist_tracks_add",
    "playlist_tracks_del",
    "search",
    // 1.2.0：私人 FM（`personal_fm` → `/v2/personal_recommend`，只读无限流）。
    // 首页「电台」的酷狗私人 FM 卡需要它；无场景参数，纯按账号口味连续推歌。
    "personal_fm",
    // 场景音乐（只读、免登录）：`scene_music` → `/genesisapi/v1/scene_music/rec_music`。
    // ⚠️ 2026-12-01：酷狗场景内容与分类不符，刷歌页已移除全部场景（`kg.ts` 的 `SCENE`
    // 分支已删）。此条目**保留作防御性白名单**（旧配置残留时不至于被拦到报错），
    // 但适配器不再主动调用；`shuffle-fm/platform-modes.ts` 也不再提供任何场景选项。
    "scene_music",
] as const);

/** 平台 → 白名单（唯一查表入口） */
export const REMOTE_ALLOWED_OPERATIONS: Readonly<
    Record<RemotePlatform, readonly string[]>
> = Object.freeze({
    qishui: QISHUI_ALLOWED_OPERATIONS,
    bodian: BODIAN_ALLOWED_OPERATIONS,
    kugou: KUGOU_ALLOWED_OPERATIONS,
});

/**
 * 需要登录态的操作（**未登录时必须在发请求之前就拒绝**）。
 *
 * 为什么单独一张表、而不是让包去回 `auth-required`：包在未登录时**仍然会发请求**
 * （汽水的令牌刷新、波点的登录态查询），未登录状态下这一发毫无意义，还会
 * 给账号风控记一笔。所以桥自己先拦。
 *
 * 注意 `login_status` / `logout` / `login_qr_*` **不在**这张表里：
 * 它们本来就是「未登录时也要能调用」的。
 */
export const REMOTE_AUTH_REQUIRED_OPERATIONS: Readonly<
    Record<RemotePlatform, readonly string[]>
> = Object.freeze({
    qishui: Object.freeze(["user_playlists", "liked_songs", "like_song"] as const),
    bodian: Object.freeze([
        "user_playlists",
        "liked_songs",
        "like_song",
        "playlist_tracks_add",
        "playlist_tracks_del",
        // 1.2.0：账号「收藏的专辑」需要登录；其余专辑接口（album_detail / album_tracks /
        // artist_albums）免登录可取，**不要**塞进来，否则未登录时会被误拦成 auth-required。
        "user_albums",
    ] as const),
    kugou: Object.freeze(["user_detail", "user_playlist"] as const),
});

/**
 * 该操作是否在白名单里。
 *
 * @param platform 平台
 * @param operation 操作名
 * @returns 放行返回 true
 */
export function isOperationAllowed(platform: RemotePlatform, operation: string): boolean {
    if (typeof operation !== "string" || operation === "") {
        return false;
    }
    const allowed = REMOTE_ALLOWED_OPERATIONS[platform];
    // 必须是精确成员：不做大小写归一、不做前缀匹配
    return Array.isArray(allowed) && allowed.includes(operation);
}

/**
 * 该操作是否要求登录态。
 *
 * @param platform 平台
 * @param operation 操作名
 * @returns 需要登录返回 true
 */
export function isAuthRequiredOperation(platform: RemotePlatform, operation: string): boolean {
    const list = REMOTE_AUTH_REQUIRED_OPERATIONS[platform];
    return Array.isArray(list) && list.includes(operation);
}
