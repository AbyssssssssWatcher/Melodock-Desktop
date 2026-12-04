import SvgAsset from "@/renderer/components/SvgAsset";
import "./index.scss";
import { useEffect, useState } from "react";
import {
    clearSearchHistory,
    getSearchHistory,
    removeSearchHistory,
} from "@/renderer/utils/search-history";
import Condition from "@/renderer/components/Condition";
import Empty from "@/renderer/components/Empty";
import { useTranslation } from "react-i18next";

interface ISearchHistoryProps {
    /** 点了某条历史记录 */
    onHistoryClick: (item: string) => void;
    /** 点了右上角的关闭按钮 */
    onClose: () => void;
}

/**
 * 搜索弹窗：只放搜索历史。
 *
 * ## 平台筛选搬走了（2026-11-18）
 *
 * 改造前右栏是 4 个平台勾选框 —— 但那是「自绘平台筛选」，和首页/排行榜的
 * 原生图标条长得完全不一样，而且只有点开搜索框才看得见。
 * 现在统一到搜索结果页顶部的 `PlatformFilterBar`（多选，与首页同款），
 * 这里删掉右栏，弹窗宽度不变（历史条目还是一行一条）。
 *
 * 弹窗自己带关闭按钮、也有清晰的「点外部 / ESC 关闭」（由 Header 统一处理），
 * 这里只负责内容与 `onClose`。
 */
export default function SearchHistory(props: ISearchHistoryProps) {
    const { onHistoryClick, onClose } = props;
    const [historyList, removeHistory] = useSearchHistory();
    const { t } = useTranslation();

    return (
        <div className="search-history--container backdrop-color shadow">
            <div className="search-history--header">
                <span className="search-history--title">
                    {t("app_header.search_history")}
                </span>
                <div className="search-history--header-actions">
                    <div
                        className="search-history--header-action"
                        role="button"
                        title="清空搜索历史"
                        onClick={() => {
                            removeHistory();
                        }}
                    >
                        <SvgAsset iconName="trash"></SvgAsset>
                    </div>
                    {/* 明确的关闭入口：用户不用去猜"点哪里弹窗会消失" */}
                    <div
                        className="search-history--header-action"
                        role="button"
                        title="关闭"
                        onClick={onClose}
                    >
                        <SvgAsset iconName="x-mark"></SvgAsset>
                    </div>
                </div>
            </div>

            <div className="search-history--panels">
                {/* 左栏：搜索历史，一行一条 */}
                <div className="search-history--history">
                    <Condition
                        condition={historyList?.length}
                        falsy={
                            <Empty
                                style={{
                                    minHeight: "100px",
                                }}
                                // ⚠️ 这里刻意写死中文：i18n 词条在 res/lang/*.json，
                                // 不在本次改动范围内，等统一加词条时再换 t()
                                hint="暂无搜索历史"
                            ></Empty>
                        }
                    >
                        {historyList.map((historyItem) => (
                            <div
                                className="search-history--item"
                                key={historyItem}
                                role="button"
                                onClick={() => {
                                    onHistoryClick?.(historyItem);
                                }}
                            >
                                <span
                                    className="search-history--item-text"
                                    title={historyItem}
                                >
                                    {historyItem}
                                </span>
                                <div
                                    className="search-history--item-remove"
                                    title="删除这条记录"
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        removeHistory(historyItem);
                                    }}
                                >
                                    <SvgAsset iconName="x-mark"></SvgAsset>
                                </div>
                            </div>
                        ))}
                    </Condition>
                </div>
            </div>
        </div>
    );
}

function useSearchHistory() {
    const [historyList, setHistoryList] = useState<string[]>([]);

    function refreshHistoryList() {
        getSearchHistory().then((res) => {
            setHistoryList(res);
        });
    }

    useEffect(() => {
        refreshHistoryList();
    }, []);

    async function removeHistory(item?: string) {
        if (!item) {
            await clearSearchHistory();
        } else {
            await removeSearchHistory(item);
        }
        refreshHistoryList();
    }

    return [historyList, removeHistory] as const;
}
