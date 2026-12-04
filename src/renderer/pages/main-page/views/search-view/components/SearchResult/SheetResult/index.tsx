import { RequestStateCode } from "@/common/constant";
import { memo } from "react";
import "./index.scss";
import useSearch from "../../../hooks/useSearch";
import { useNavigate } from "react-router-dom";
import MusicSheetlikeList from "@/renderer/components/MusicSheetlikeList";

interface IMediaResultProps {
    data: IMusic.IMusicSheetItem[];
    state: RequestStateCode;
    pluginHash: string;
}

function SheetResult(props: IMediaResultProps) {
    const { data, state, pluginHash } = props;

    const search = useSearch();
    const navigate = useNavigate();

    return (
        <MusicSheetlikeList
            data={data}
            state={state}
            // 同一歌单可能被多个平台收录，不标来源会被误认为重复项
            showPlatform
            onLoadMore={() => {
                search(undefined, undefined, "sheet", pluginHash);
            }}
            onClick={(sheetItem) => {
                navigate(`/main/musicsheet/${encodeURIComponent(sheetItem.platform)}/${encodeURIComponent(sheetItem.id)}`, {
                    state: {
                        sheetItem,
                    },
                });
            }}
        ></MusicSheetlikeList>
    );
}

export default memo(
    SheetResult,
    (prev, curr) =>
        prev.data === curr.data &&
    prev.state === curr.state &&
    prev.pluginHash === curr.pluginHash,
);
