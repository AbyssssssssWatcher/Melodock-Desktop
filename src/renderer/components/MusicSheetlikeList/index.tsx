import { RequestStateCode } from "@/common/constant";
import { memo } from "react";
import "./index.scss";
import BottomLoadingState from "@/renderer/components/BottomLoadingState";
import MusicSheetlikeItem from "@/renderer/components/MusicSheetlikeItem";
import Condition from "../Condition";
import Empty from "../Empty";

interface IMusicSheetlikeListProps {
    data: IMusic.IMusicSheetItem[];
    state: RequestStateCode;
    onLoadMore?: () => void;
    onClick?: (mediaItem: IMusic.IMusicSheetItem) => void;
    /** 是否在每一项上标注来源平台角标（搜索页用） */
    showPlatform?: boolean;
}

function MusicSheetlikeList(props: IMusicSheetlikeListProps) {
    const { data = [], state, onLoadMore, onClick, showPlatform } = props;

    return (
        <div className="music-sheet-like-list--container">
            <Condition condition={data.length !== 0} falsy={<Empty></Empty>}>
                <div className="music-sheet-like-list--body">
                    {data.map((mediaItem, index) => {
                        return (
                            <MusicSheetlikeItem
                                onClick={() => {
                                    onClick?.(mediaItem);
                                }}
                                mediaItem={mediaItem}
                                showPlatform={showPlatform}
                                key={index}
                            ></MusicSheetlikeItem>
                        );
                    })}
                </div>
            </Condition>
            <Condition condition={data.length !== 0}>
                <BottomLoadingState
                    state={state}
                    onLoadMore={onLoadMore}
                ></BottomLoadingState>
            </Condition>
        </div>
    );
}

export default memo(
    MusicSheetlikeList,
    (prev, curr) =>
        prev.data === curr.data &&
        prev.state === curr.state &&
        // 不比较它的话，搜索页打开角标后整列表不重渲染，角标永远不出现
        prev.showPlatform === curr.showPlatform,
);
