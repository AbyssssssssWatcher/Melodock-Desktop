/**
 * @file shuffle-view/comment-sheet.tsx
 * @description
 * 刷歌页底部弹出的评论区（半屏）。
 *
 * ## 为什么不是 Panel
 *
 * 刷歌页是「固定画布 640×960 + cqw 等比缩放」的独立窗口，`Panel` 是主窗口那套
 * 居中的浮层，尺寸/坐标系都对不上。这里只用 `CommentList`（同一份四态与分页），
 * 外壳自己画。
 *
 * ## 配色跟随应用主题（和其他刷歌页元素不同）
 *
 * 刷歌页本身固定深色（`--shuffle-*`），但用户明确要求「评论弹层根据主题深浅
 * 自动切换黑白两色」，所以这里用通用 token：`--surfaceBg` / `--textColor` /
 * `--dividerColor`。浅色主题 → 白底黑字，深色主题 → 黑底白字。
 *
 * ## 不 portal 到 body
 *
 * 必须渲染在 `.shuffle-view` 内：`u()` 换算成 `cqw`，依赖根节点的
 * `container-type: size`；portal 出去之后 `cqw` 会去参考视口，尺寸全乱。
 *
 * ## 只在打开时才挂 `useComment`
 *
 * 关着的时候不渲染 `SheetBody`（数据 hook 在它里面）。否则每切一首歌都会
 * 偷偷拉一次评论 —— 用户没打开评论区，不该产生网络请求。关闭再打开重新拉
 * 首页是可以接受的代价（也保证数据不会停在一小时前）。
 */
import { useCallback, useEffect } from "react";
import useComment from "@renderer/components/Panel/templates/MusicComment/useComment";
import CommentList from "@renderer/components/CommentList";
import { formatCount } from "@renderer/utils/format-count";
import "./comment-sheet.scss";

export interface ICommentSheetProps {
    open: boolean;
    /** 当前歌曲；`null` 时即使 `open` 也不渲染内容（空页没有评论可看） */
    music: IMusic.IMusicItem | null;
    onClose: () => void;
}

export default function CommentSheet(props: ICommentSheetProps): JSX.Element | null {
    const { open, music, onClose } = props;

    /* Esc 关闭：只在打开时挂监听，避免每张刷歌页常驻一个 keydown */
    useEffect(() => {
        if (!open) {
            return;
        }
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === "Escape") {
                onClose();
            }
        };
        window.addEventListener("keydown", onKeyDown);
        return () => {
            window.removeEventListener("keydown", onKeyDown);
        };
    }, [open, onClose]);

    /**
     * 滚轮 / 触摸滚动**不要传到根节点**。
     *
     * `.shuffle-view` 根上挂着「滚轮切歌」，不拦住的话在评论里往下滚一屏
     * 就会跳到下一首歌。这里和 `ShuffleVolume` 是同一个思路，只是作用域
     * 换成整个弹层（整层都是可滚动内容）。
     */
    const stopPropagation = useCallback((event: React.SyntheticEvent) => {
        event.stopPropagation();
    }, []);

    return <>
        {/* 遮罩：极淡黑，点击关闭；关闭时完全让出点击 */}
        <div
            className="shuffle-comment-sheet--mask"
            data-open={open ? "true" : "false"}
            onClick={onClose}
            aria-hidden="true"
        ></div>

        <section
            className="shuffle-comment-sheet"
            data-open={open ? "true" : "false"}
            role="dialog"
            aria-label="评论"
            aria-hidden={open ? "false" : "true"}
            onWheel={stopPropagation}
            onTouchMove={stopPropagation}
        >
            {open && music ? <SheetBody music={music} onClose={onClose}></SheetBody> : null}
        </section>
    </>;
}

/**
 * 弹层的内部内容。
 *
 * 拆出来的唯一目的是把 `useComment` 关在「打开 + 有歌」的闸门里 ——
 * hook 的挂载本身就是发请求的时机。
 */
function SheetBody(props: { music: IMusic.IMusicItem; onClose: () => void }) {
    const { music, onClose } = props;
    const { comments, state, total, requestStateCode, pageFailed, sort, setSort, loadMore, retry } =
        useComment(music);

    return <>
        <header className="shuffle-comment-sheet--header">
            <span className="shuffle-comment-sheet--title">评论</span>
            {typeof total === "number" && total > 0
                ? <span className="shuffle-comment-sheet--total" title={`共 ${total} 条评论`}>
                    {formatCount(total)}
                </span>
                : null}
            <button
                type="button"
                className="shuffle-comment-sheet--close"
                onClick={onClose}
                title="关闭"
                aria-label="关闭"
            >
                ×
            </button>
        </header>

        <div className="shuffle-comment-sheet--scroll">
            {/* 标题在上面的 header 里，列表不再重复渲染一行 */}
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
        </div>
    </>;
}
