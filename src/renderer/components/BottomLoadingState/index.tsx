import { useEffect, useRef } from "react";
import { RequestStateCode } from "@/common/constant";
import "./index.scss";
import { useTranslation } from "react-i18next";
import BrandLoading from "@/renderer/components/BrandLoading";

interface IProps {
    state: RequestStateCode;
    onLoadMore?: () => void;
    /**
     * 进入视口时是否自动加载下一页。
     *
     * 以前这里的闸门是配置项 `normal.autoLoadMore`，但默认配置里**没有这一项**
     * （读到的是 `undefined`），于是全项目的「滚到底自动加载」实际上一次都没触发过。
     * 配置项没有默认值也没人维护，直接把开关交给调用方：默认开，需要关的传 `false`。
     */
    auto?: boolean;
    /**
     * 配色。
     *
     * - `theme`（默认）：跟随应用主题（`var(--textColor)`），面板里用
     * - `dark`：深色底上用浅色（刷歌页的评论弹层，底色是固定深色）
     */
    tone?: "theme" | "dark";
}

export default function BottomLoadingState(props: IProps) {
    const { state, onLoadMore, auto = true, tone = "theme" } = props;

    /**
     * 用 ref 存 `onLoadMore` 的最新值。
     *
     * `useComment` 返回的 `loadMore` 没有 `useCallback`（每次渲染都是新函数），
     * 如果把它放进 effect 依赖，父组件每渲染一次就要重建一次 observer ——
     * 重建会立即回调一次，等于给自动加载加了一个「无关重渲染也可能触发」的暗门。
     * 这里只依赖 `state`：真正需要重新观察的时机是「还有下一页」这一状态的翻转。
     */
    const onLoadMoreRef = useRef(onLoadMore);
    onLoadMoreRef.current = onLoadMore;

    const containerRef = useRef<HTMLDivElement | null>(null);

    const { t } = useTranslation();

    useEffect(() => {
        if (auto === false) {
            return;
        }
        const node = containerRef.current;
        // 老内核 / 测试环境没有 IntersectionObserver：保留下面的「加载更多」按钮兜底
        if (!node || typeof IntersectionObserver === "undefined") {
            return;
        }

        const intersectionObserver = new IntersectionObserver((entries) => {
            /**
             * `entries[0].intersectionRatio > 0` 是「加载器露出来了」。
             *
             * 状态判断用 props `state`（而不是 ref）：effect 依赖它，所以每次
             * `PARTLY_DONE`（还有下一页）到来时会**重新观察**一次 —— 浏览器会
             * 立刻用当前可见性回调一次，于是「首屏 20 条还不满一屏」也能继续拉，
             * 不会像以前那样卡在「第一页看完就再也不动」。
             */
            if (state === RequestStateCode.PARTLY_DONE && entries[0]?.intersectionRatio > 0) {
                onLoadMoreRef.current?.();
            }
        });

        intersectionObserver.observe(node);

        return () => {
            // `disconnect` 一次解绑所有目标，比 unobserve 单个节点更稳
            intersectionObserver.disconnect();
        };
    }, [auto, state]);

    let component = null;

    if (state === RequestStateCode.FINISHED) {
        component = <span className="bottom-loading-state--reach-end">{t("bottom_loading_state.reached_end")}</span>;
    } else if (state === RequestStateCode.PENDING_REST_PAGE) {
        /*
         * 翻页等待：品牌动画（三音符跳动）+ 文案。
         *
         * 容器 `.bottom-loading-state--loading` 是 `inline-flex` + 固定行高，
         * 音符上跳不会把这行撑高（列表滚到底时页面不会上下抖）。
         */
        component = <span className="bottom-loading-state--loading">
            <BrandLoading size={18} label={t("bottom_loading_state.loading")} />
            <span>{t("bottom_loading_state.loading")}</span>
        </span>;
    } else if (state === RequestStateCode.PARTLY_DONE) {
        component = <span className="bottom-loading-state--loadmore" role="button" onClick={onLoadMore}>
            {t("bottom_loading_state.load_more")}
        </span>;
    }

    return <div className="bottom-loading-state" ref={containerRef} data-tone={tone}>
        {component}
    </div>;
}
