import MusicList from "@/renderer/components/MusicList";
import { createFileInfoColumns } from "@/renderer/components/MusicList/columns/file-info";
import { useMemo } from "react";

interface IProps {
    localMusicList: IMusic.IMusicItem[];
}

/**
 * 本地音乐 - 歌曲列表视图。
 *
 * 与「已下载」页同样追加三列文件信息。这里混合着两类条目：
 * - 用户导入 / 扫描到的本地音频文件（`$$localPath`）；
 * - 播放缓存文件（`.mdc`，带 `$$cacheFile` 标记）—— 大小·格式列会在格式后
 *   标注「（缓存）」，告诉用户这个文件不是他导入的、清缓存就会消失。
 */
export default function ListView(props: IProps) {
    const { localMusicList } = props;

    /** 列定义必须稳定：`MusicList` 的列模型以数组身份为依赖 */
    const extraColumns = useMemo(() => createFileInfoColumns(), []);

    return (
        <MusicList
            containerStyle={{
                marginTop: "12px",
            }}
            musicList={localMusicList}
            extraColumns={extraColumns}
            virtualProps={{
                fallbackRenderCount: 40,
                getScrollElement() {
                    return document.querySelector("#page-container");
                },
                offsetHeight: 102,
            }}
        ></MusicList>
    );
}
