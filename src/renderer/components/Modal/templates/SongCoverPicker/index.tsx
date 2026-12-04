import { useMemo, useState } from "react";
import SvgAsset from "@/renderer/components/SvgAsset";
import { hideModal } from "../..";
import Base from "../Base";
import "./index.scss";

interface IProps {
    /** 歌单内歌曲（已水合；只有带封面的会显示） */
    musicList: IMusic.IMusicItem[];
    /** 选择本地图片（交给调用方弹文件框 + 裁剪器） */
    onPickLocal?: () => void;
    /** 确认使用某张歌曲封面 */
    onDone: (cover: string) => void;
}

/** 网格最多展示多少首（歌单可能有上千首，全部渲染会卡） */
const MAX_COVERS = 60;

/**
 * 歌单封面来源选择。
 *
 * 两个来源：
 * 1. 本地图片 → 交给调用方走原来的「选文件 + 裁剪」流程；
 * 2. 歌单内歌曲封面 → 直接取歌曲的 `artwork`（远程 URL / 本地 dataURL 都能用）。
 *
 * 用户明确要的就是第二种，所以网格放在主位置，本地图片只是顶部一个次按钮。
 *
 * @param props 属性
 */
export default function SongCoverPicker(props: IProps) {
    const { musicList, onPickLocal, onDone } = props;
    const [selected, setSelected] = useState("");

    const covers = useMemo(
        () =>
            (musicList ?? [])
                .filter((item) => Boolean(item?.artwork))
                .slice(0, MAX_COVERS),
        [musicList],
    );

    return (
        <Base defaultClose>
            <div className="song-cover-picker">
                <div className="song-cover-picker--header">
                    <span>更换歌单封面</span>
                    <button type="button" onClick={hideModal} title="关闭">
                        <SvgAsset iconName="x-mark" size={16}></SvgAsset>
                    </button>
                </div>

                <div className="song-cover-picker--toolbar">
                    <button
                        type="button"
                        className="song-cover-picker--local"
                        onClick={() => {
                            hideModal();
                            onPickLocal?.();
                        }}
                    >
                        <SvgAsset iconName="folder-open" size={14}></SvgAsset>
                        <span>选择本地图片</span>
                    </button>
                    <span className="song-cover-picker--hint">
                        或从歌单内的歌曲封面里选一张
                    </span>
                </div>

                {covers.length === 0 ? (
                    <div className="song-cover-picker--empty">
                        这个歌单里的歌曲还没有封面。
                    </div>
                ) : (
                    <div className="song-cover-picker--grid">
                        {covers.map((item) => {
                            const artwork = item.artwork as string;
                            const active = selected === artwork;
                            return (
                                <button
                                    type="button"
                                    key={`${item.platform}-${item.id}`}
                                    className="song-cover-picker--cell"
                                    data-active={active ? "true" : "false"}
                                    title={`${item.title}${item.artist ? ` - ${item.artist}` : ""}`}
                                    onClick={() => setSelected(artwork)}
                                >
                                    <img src={artwork} alt="" loading="lazy" />
                                    <span>{item.title}</span>
                                </button>
                            );
                        })}
                    </div>
                )}

                <div className="song-cover-picker--footer">
                    <button type="button" onClick={hideModal}>
                        取消
                    </button>
                    <button
                        type="button"
                        className="song-cover-picker--primary"
                        disabled={!selected}
                        onClick={() => {
                            if (!selected) {
                                return;
                            }
                            onDone(selected);
                            hideModal();
                        }}
                    >
                        使用这张封面
                    </button>
                </div>
            </div>
        </Base>
    );
}
