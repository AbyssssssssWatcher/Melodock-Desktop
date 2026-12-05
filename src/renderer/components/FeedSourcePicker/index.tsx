/**
 * @file renderer/components/FeedSourcePicker/index.tsx
 * @description
 * 「来源」小窗里的来源列表（**纯 UI**：拖动手柄 + 勾选框 + 平台原生图标 + 名称）。
 *
 * ## 只画，不取数、不写盘
 * 勾选 / 拖动都只回调给调用方（`onToggle` / `onMove`），由
 * {@link ./FeedSourceWindow} 决定怎么落盘。纯逻辑（哪些来源可选、至少留一个、
 * 顺序怎么存）在 `@renderer/core/home-feed/feed-sources`，有独立单测。
 *
 * ## 图标只能用原生资源
 * 统一走 `components/PlatformIcon`（PNG → SVG → 文字兜底，`md` 用品牌 logo），
 * **禁止自绘** —— 全站同一个平台必须永远是同一个图标。
 *
 * ## 拖拽复用既有实现
 * 手柄 + `startDrag(event, index, TAG)` + `dataTransfer` 的 `itemIndex` / `itemTag`
 * 与「平台路由」源面板完全同构（见 `platform-routing-view/platform-source-panel.tsx`），
 * 另外用 `draggedRef` 挡住「外部程序伪造同名 tag」的拖拽。
 */

import { useRef, type DragEvent } from "react";

import PlatformIcon from "@renderer/components/PlatformIcon";
import SvgAsset from "@renderer/components/SvgAsset";
import { startDrag } from "@renderer/components/DragReceiver";
import type { IFeedSourceItem } from "@renderer/core/home-feed";

import "./index.scss";

/** 拖拽标记：只有本列表发起的拖拽才被接受 */
export const FEED_SOURCE_DRAG_TAG = "feed-source";

export interface IFeedSourcePickerProps {
    /** 行列表（顺序 = 用户拖出来的顺序） */
    items: readonly IFeedSourceItem[];
    /** 来源 key → 展示名 */
    labelOf: (key: string) => string;
    /** 需要标「未登录」的 key（仅每日推荐的平台来源会传） */
    unavailableKeys?: readonly string[];
    /** 「未登录」标记文案（已本地化） */
    unavailableLabel?: string;
    /** 勾选 / 取消某一行 */
    onToggle: (key: string) => void;
    /** 拖动结束：`fromIndex` 移到 `toIndex` */
    onMove: (fromIndex: number, toIndex: number) => void;
}

export default function FeedSourcePicker(props: IFeedSourcePickerProps) {
    const { items, labelOf, unavailableKeys, unavailableLabel, onToggle, onMove } = props;

    /** 本次拖拽是否真的从本列表开始（挡住外部伪造 tag 的拖拽） */
    const draggedRef = useRef(false);
    const unavailable = new Set(unavailableKeys ?? []);

    const handleDrop = (event: DragEvent, targetIndex: number) => {
        event.preventDefault();
        event.stopPropagation();
        const fromIndex = Number(event.dataTransfer.getData("itemIndex"));
        const tag = event.dataTransfer.getData("itemTag");
        const internal = draggedRef.current;
        draggedRef.current = false;
        if (!internal || tag !== FEED_SOURCE_DRAG_TAG || !Number.isInteger(fromIndex)) {
            return;
        }
        if (fromIndex === targetIndex) {
            return;
        }
        onMove(fromIndex, targetIndex);
    };

    return (
        <div className="feed-source-picker">
            {items.map((item, index) => (
                <div
                    className="feed-source-picker--row"
                    key={item.key}
                    data-key={item.key}
                    data-checked={item.checked}
                    onDragOver={(event) => {
                        event.preventDefault();
                        event.dataTransfer.dropEffect = "move";
                    }}
                    onDrop={(event) => handleDrop(event, index)}
                >
                    <span className="feed-source-picker--handle" aria-hidden="true">
                        <span
                            className="feed-source-picker--handle-inner"
                            draggable
                            role="button"
                            tabIndex={-1}
                            onDragStart={(event) => {
                                draggedRef.current = true;
                                startDrag(event, index, FEED_SOURCE_DRAG_TAG);
                            }}
                            onDragEnd={() => {
                                // 让 drop 先看到「本次是内部拖拽」，随后自动复位
                                window.setTimeout(() => {
                                    draggedRef.current = false;
                                }, 0);
                            }}
                        >
                            <SvgAsset iconName="list-bullet" size={16}></SvgAsset>
                        </span>
                    </span>

                    <label className="feed-source-picker--item">
                        <input
                            type="checkbox"
                            className="feed-source-picker--checkbox"
                            checked={item.checked}
                            onChange={() => onToggle(item.key)}
                        />
                        <PlatformIcon platform={item.key} size={18} />
                        <span className="feed-source-picker--label">{labelOf(item.key)}</span>
                    </label>

                    {unavailable.has(item.key) ? (
                        <span className="feed-source-picker--badge">{unavailableLabel}</span>
                    ) : null}
                </div>
            ))}
        </div>
    );
}
