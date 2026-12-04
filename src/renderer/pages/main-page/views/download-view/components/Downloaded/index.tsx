import MusicList from "@/renderer/components/MusicList";
import { createFileInfoColumns } from "@/renderer/components/MusicList/columns/file-info";
import Downloader from "@/renderer/core/downloader";
import { useMemo, useRef } from "react";

/**
 * 「已下载」列表。
 *
 * 在共享列表的基础上追加三列文件信息：本地路径 / 大小·格式 / 音质。
 * 列定义必须 `useMemo`：`MusicList` 的列模型以数组身份为依赖，
 * 每次渲染新建数组会让整张表每帧重建列。
 */
export default function Downloaded() {
    const downloadedList = Downloader.useDownloadedMusicList();
    const musicListContainerRef = useRef<HTMLDivElement>();

    const extraColumns = useMemo(() => createFileInfoColumns(), []);

    return (
        <div ref={musicListContainerRef}>
            <MusicList
                musicList={downloadedList}
                extraColumns={extraColumns}
                virtualProps={{
                    getScrollElement() {
                        return document.querySelector("#page-container");
                    },
                    offsetHeight: () => musicListContainerRef.current.offsetTop,
                }}
            ></MusicList>
        </div>
    );
}
