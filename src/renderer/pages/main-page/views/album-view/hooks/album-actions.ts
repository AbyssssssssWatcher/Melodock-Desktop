/**
 * @file album-actions.ts
 * @description
 * 专辑页「批量管理」的**纯逻辑层**：选中集合的口径与全选/取消全选的判定。
 *
 * ## 为什么单独抽一层
 *
 * 批量管理里真正会出错、又最难端到端验证的就是**选中集合**这一件事：
 * `MusicList` 的复选框回传的是 `Set<"platform:id">`，而「收藏选中 / 下载选中」
 * 要的是**歌曲对象**，且顺序必须是专辑里的原始顺序（用户按曲序理解这批歌）；
 * 「全选」的判定又必须能容忍集合里残留的、已经不在列表里的 key。
 *
 * 这些都是「输入 → 输出」，不依赖 React / Dexie / window，所以放在
 * `__tests__/album-actions.test.ts` 里离线跑（`npm test`），比启动 Electron 点页面可靠。
 * 本文件的 import 只有类型 —— 一旦引入运行时依赖，单测就得跟着把整个 renderer 拖进来。
 *
 * ## 这里**不该**再出现的东西
 *
 * 「收藏」的落库口径已经全部交给 `components/Modal/templates/AddMusicToSheet`
 * 弹层（新建歌单、选已有歌单、数量展示、关弹层都在模板里）。所以页面侧
 * **不需要**建歌单/加歌的封装，也**不需要**「歌单重名加平台后缀」「收藏确认文案」
 * 这类纯函数 —— 曾经有过（`generateAlbumSheetTitle` 与三条文案函数），
 * 在收藏改为复用弹层后一并删除，避免留一套没人调用、还会误导后来人的实现。
 */

/**
 * 生成一首歌在选中集合里的 key。
 *
 * ⚠️ **格式必须与 `components/MusicList` 的 `getMusicSelectionKey` 完全一致**
 * （`${platform}:${id}`）。`MusicList` 内部用它的那份产 key，页面这边必须用同一口径
 * 去反查，否则「全选」会全选不上、收藏选中会一首都不认。
 *
 * 为什么这里不直接 import 它：`MusicList/index.tsx` 里有 `import "./index.scss"`，
 * 引进来会让本模块的单测（node + tsx）在加载样式文件时直接崩掉。
 * 与其为了一个 30 字符的字符串函数把组件依赖拖进纯逻辑层，不如在这里固定约定，
 * 并用单测锁住字面量（见 `album-actions.test.ts` 的「key 口径」用例）。
 *
 * @param item 歌曲（只用到 platform 与 id）
 * @returns `platform:id`
 */
export function getSongSelectionKey(
    item: Pick<IMusic.IMusicItem, "platform" | "id">,
): string {
    return `${item.platform}:${item.id}`;
}

/**
 * 把整个曲目列表转成选中集合（「全选」用）。
 *
 * @param songs 专辑曲目
 * @returns 全部 key 组成的新集合
 */
export function buildSelectionKeys(
    songs: readonly IMusic.IMusicItem[],
): Set<string> {
    const keys = new Set<string>();
    for (const song of songs) {
        if (!song?.platform || !song?.id) {
            // 残缺行（本地音乐 / 早期导入 / 插件源）没有稳定身份，无法被选中
            continue;
        }
        keys.add(getSongSelectionKey(song));
    }
    return keys;
}

/**
 * 按选中集合过滤出**歌曲对象**，并保持专辑原始曲序。
 *
 * 为什么不用 `Set` 直接当结果：建歌单 / 下载要的是歌曲本体；
 * 为什么不用 `selectedKeys` 的遍历顺序：`Set` 的插入顺序取决于用户点击顺序，
 * 收藏出来的歌单顺序会变成「乱点顺序」，用户按曲序找歌就会找不到。
 *
 * @param songs 专辑曲目（原始顺序）
 * @param selectedKeys 已选中的 key
 * @returns 选中的歌曲（专辑顺序）
 */
export function resolveSelectedSongs(
    songs: readonly IMusic.IMusicItem[],
    selectedKeys: ReadonlySet<string>,
): IMusic.IMusicItem[] {
    if (!selectedKeys?.size) {
        return [];
    }
    return songs.filter((song) => {
        if (!song?.platform || !song?.id) {
            return false;
        }
        return selectedKeys.has(getSongSelectionKey(song));
    });
}

/**
 * 是否已经全选。
 *
 * 判据用 `every` 而不是 `selectedKeys.size === songs.length`：选中集合里可能残留
 * 已经不存在的 key（列表刷新 / 换专辑时的竞态），比长度会让「全选」按钮明明
 * 已经全选却还显示「全选」。
 *
 * @param songs 专辑曲目
 * @param selectedKeys 已选中的 key
 * @returns 是否全部选中（空列表恒为 `false`）
 */
export function isAllSelected(
    songs: readonly IMusic.IMusicItem[],
    selectedKeys: ReadonlySet<string>,
): boolean {
    if (!songs.length) {
        return false;
    }
    return songs.every(
        (song) =>
            Boolean(song?.platform && song?.id) &&
            selectedKeys.has(getSongSelectionKey(song)),
    );
}

/**
 * 全选 / 取消全选（按钮文案与行为共用这一个判定）。
 *
 * @param songs 专辑曲目
 * @param selectedKeys 已选中的 key
 * @returns 切换后的新集合（已经全选时返回空集合）
 */
export function toggleSelectAll(
    songs: readonly IMusic.IMusicItem[],
    selectedKeys: ReadonlySet<string>,
): Set<string> {
    if (isAllSelected(songs, selectedKeys)) {
        return new Set<string>();
    }
    return buildSelectionKeys(songs);
}
