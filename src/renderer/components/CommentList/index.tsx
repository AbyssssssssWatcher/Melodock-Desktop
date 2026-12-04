/**
 * @file renderer/components/CommentList/index.tsx
 * @description
 * 歌曲评论列表（**只读**：不发表、不点赞、不回复）。
 *
 * ## 为什么抽成公共组件
 *
 * 这段 UI 原本写死在 `Panel/templates/MusicComment/index.tsx` 里，而刷歌页的
 * 底部评论弹层需要**一模一样**的四态与分页。复制一份意味着「无法获取评论」
 * 和「暂无评论」的文案、翻页失败的兜底、头像的 onError 兜底全都有两个版本，
 * 下次改文案必然漏一处。所以搬到这里，面板和弹层都渲染它。
 *
 * ## 四个界面状态（由 `useComment` 给出）
 * - `loading`     → 转圈
 * - `unavailable` → 「无法获取评论」（平台不支持 / 请求失败）
 * - `empty`       → 「暂无评论」（平台明确说没有）
 * - `error`       → 「无法获取评论」+ 点击重试（桥本身抛错）
 * - `ok`          → 列表 + 底部加载器；翻页失败时底部单独提示重试
 *
 * ⚠️「无法获取评论」和「暂无评论」是**用户明确要求的文案**，不要改成
 * 「加载失败」「暂无数据」之类 —— 这两句的区别就是这份列表的全部意义：
 * 前一句是「我们的问题」，后一句是「平台的答复」。
 */
import { useTranslation } from "react-i18next";
import SvgAsset from "@renderer/components/SvgAsset";
import dayjs from "dayjs";
import Loading from "@renderer/components/Loading";
import BottomLoadingState from "@renderer/components/BottomLoadingState";
import { setFallbackAlbum } from "@renderer/utils/img-on-error";
import { formatCount } from "@renderer/utils/format-count";
import type { CommentSort, IRemoteComment } from "@shared/platform-adapter/main/types";
import type { CommentState } from "@renderer/components/Panel/templates/MusicComment/useComment";
import type { RequestStateCode } from "@/common/constant";
import "./index.scss";

export interface ICommentListProps {
    comments: IRemoteComment[];
    state: CommentState;
    total?: number;
    requestStateCode: RequestStateCode;
    pageFailed: boolean;
    loadMore: () => void;
    retry: () => void;
    /**
     * 是否显示标题栏（「评论 + 总数」）。
     *
     * 面板和评论弹层都**有自己的标题行**（弹层那行还要放关闭按钮），
     * 所以两处传 `false`；默认 `true` 是给未来「一个裸列表」的场景兜底。
     */
    showHeader?: boolean;
    /**
     * 配色。
     *
     * - `theme`（默认）：跟随应用主题（`var(--textColor)` 系列）
     * - `dark`：固定浅色文字，给深色底用（不跟随主题）
     */
    tone?: "theme" | "dark";
    /** 是否自动加载下一页。默认 true（见 `BottomLoadingState` 的 `auto`） */
    autoLoadMore?: boolean;
    /**
     * 当前排序口径。
     *
     * 只有同时传 `onSortChange` 时才渲染「最热 / 最新」切换条 ——
     * 排序状态在 `useComment` 里（切换会重置分页），列表自己不持有状态。
     */
    sort?: CommentSort;
    /** 切换排序（由 `useComment` 的 `setSort` 提供） */
    onSortChange?: (sort: CommentSort) => void;
}

export default function CommentList(props: ICommentListProps) {
    const {
        comments,
        state,
        total,
        requestStateCode,
        pageFailed,
        loadMore,
        retry,
        showHeader = true,
        tone = "theme",
        autoLoadMore = true,
        sort,
        onSortChange,
    } = props;
    const { t } = useTranslation();

    return (
        <div className="comment-list" data-tone={tone}>
            {showHeader ? (
                <div className="comment-list--header">
                    <span className="comment-list--header-title">{t("media.media_type_comment")}</span>
                    {typeof total === "number" && total > 0 ? (
                        /*
                         * 总数走公共的 `formatCount`（`12000 → 1.2万`）。
                         * 这里以前有一份私有实现，和刷歌页的规则不一致
                         * （同一首歌一处 `19.7万`、一处 `20万`），已经并掉了。
                         */
                        <span className="comment-list--header-total" title={`共 ${total} 条评论`}>
                            {formatCount(total)}
                        </span>
                    ) : null}
                </div>
            ) : null}

            {/*
             * 排序切换条：只有调用方给了 `onSortChange` 才渲染。
             * 「最热」是默认（点赞降序），「最新」按时间降序 —— 语义与
             * `CommentSort` 一致；实际排序由 `useComment` + `sortComments` 做。
             */}
            {onSortChange ? (
                <div className="comment-list--sort">
                    <button
                        type="button"
                        className="comment-list--sort-item"
                        data-active={sort !== "time" ? "true" : "false"}
                        onClick={() => onSortChange("hot")}
                    >
                        最热
                    </button>
                    <button
                        type="button"
                        className="comment-list--sort-item"
                        data-active={sort === "time" ? "true" : "false"}
                        onClick={() => onSortChange("time")}
                    >
                        最新
                    </button>
                </div>
            ) : null}

            <div className="comment-list--body">
                {state === "loading" ? <Loading></Loading> : null}

                {state === "unavailable" ? <CommentPlaceholder text="无法获取评论"></CommentPlaceholder> : null}

                {state === "error"
                    ? <CommentPlaceholder text="无法获取评论" onRetry={retry}></CommentPlaceholder>
                    : null}

                {state === "empty" ? <CommentPlaceholder text="暂无评论"></CommentPlaceholder> : null}

                {state === "ok" ? <>
                    {comments.map((comment, index) =>
                        <CommentItem
                            // 平台自己的评论 id 可能重复，不能当唯一 key；用「id + 下标」兜住
                            key={`${comment.id ?? comment.nickName ?? "comment"}-${index}`}
                            comment={comment}
                        ></CommentItem>)}
                    {pageFailed
                        ? <div
                            className="comment-list--page-error"
                            role="button"
                            onClick={loadMore}
                        >
                            加载失败，点击重试
                        </div>
                        : <BottomLoadingState
                            state={requestStateCode}
                            onLoadMore={loadMore}
                            auto={autoLoadMore}
                            tone={tone}
                        ></BottomLoadingState>}
                </> : null}
            </div>
        </div>
    );
}

/** 空态 / 错误态的居中提示 */
function CommentPlaceholder(props: { text: string; onRetry?: () => void }) {
    const { text, onRetry } = props;
    return <div className="comment-list--placeholder">
        <span>{text}</span>
        {onRetry
            ? <span className="comment-list--placeholder-retry" role="button" onClick={onRetry}>
                点击重试
            </span>
            : null}
    </div>;
}


interface ICommentItemProps {
    comment: IRemoteComment;
}

function CommentItem(props: ICommentItemProps) {
    const { comment } = props;

    return <div className="comment-list--item-container">
        <div className="comment-title-container">
            <img className="avatar"
                src={comment.avatar}
                onError={setFallbackAlbum}
                alt=""></img>
            <span>{comment.nickName}</span>
        </div>
        <div className="comment-body-container">
            <span>{comment.comment}</span>
        </div>
        <div className="comment-operations-container">
            <span>
                {/* createAt 是**秒级**（适配器已归一），dayjs 要毫秒 */}
                {comment.createAt ? dayjs(comment.createAt * 1000).format("YYYY-MM-DD") : ""}
                {/* IP 归属地只有网易云稳定给，没有就不显示 */}
                {comment.location ? ` · ${comment.location}` : ""}
            </span>
            <div className="thumb-up">
                <SvgAsset iconName="hand-thumb-up"></SvgAsset>
                <span>{comment.like ?? "-"}</span>
            </div>
        </div>
    </div>;
}
