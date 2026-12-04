/**
 * @file Panel/templates/MusicComment/index.tsx
 * @description
 * 歌曲评论面板（**只读**：不发表、不点赞、不回复）。
 *
 * 列表、四态与分页已经抽到公共组件 `components/CommentList`（刷歌页的评论
 * 弹层要一模一样的一份），这里只剩「面板外壳 + 标题」：
 * `Base` 负责宽度与封面头，标题带着评论总数，正文交给 `CommentList`。
 *
 * 标题里的总数用公共的 `formatCount`（`12000 → 1.2万`）：面板和刷歌页
 * 显示同一首歌的评论数必须是同一个写法。
 */
import Base from "@renderer/components/Panel/templates/Base";
import "./index.scss";
import { useTranslation } from "react-i18next";
import useComment from "@renderer/components/Panel/templates/MusicComment/useComment";
import CommentList from "@renderer/components/CommentList";
import { formatCount } from "@renderer/utils/format-count";

interface IProps {
    coverHeader?: boolean;
    musicItem?: IMusic.IMusicItem;
}

export default function MusicComment(props: IProps) {
    const { coverHeader, musicItem } = props;
    const { t } = useTranslation();

    const { comments, state, total, requestStateCode, pageFailed, sort, setSort, loadMore, retry } =
        useComment(musicItem);

    return <Base
        coverHeader={coverHeader}
        width={540}
    >
        <div className="music-comment-panel--title-container">
            <span>{t("media.media_type_comment")}</span>
            {typeof total === "number" && total > 0
                ? <span className="music-comment-panel--total" title={`共 ${total} 条评论`}>
                    {formatCount(total)}
                </span>
                : null}
        </div>

        {/* 标题由面板负责，列表不再重复渲染标题行 */}
        <CommentList
            comments={comments}
            state={state}
            total={total}
            requestStateCode={requestStateCode}
            pageFailed={pageFailed}
            loadMore={loadMore}
            retry={retry}
            showHeader={false}
            sort={sort}
            onSortChange={setSort}
        ></CommentList>
    </Base>;
}
