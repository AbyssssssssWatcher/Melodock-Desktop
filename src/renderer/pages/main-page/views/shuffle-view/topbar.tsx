/**
 * @file pages/main-page/views/shuffle-view/topbar.tsx
 * @description
 * 刷歌页的**右上角顶栏**：页面一与页面二共用一个组件，只有第一颗按钮不同。
 *
 * ```
 * 页面一：[菜单]      [返回主页] [最小化]
 * 页面二：[收起歌词]  [返回主页] [最小化]
 * ```
 *
 * ## 为什么两个页面合成一个组件
 *
 * 用户的需求是「页面二右上角也要有返回主页和最小化」，页面一只多一颗「菜单」、
 * 页面二只多一颗「收起」。三个按钮的位置、间距、底色、命中区完全一致 ——
 * 拆成两份的话，将来改按钮尺寸要改两处，两边必然会漂（这个页面之前就漂过）。
 * 所以差异只留一个 `page` 属性，由它决定第一颗按钮渲染什么。
 *
 * ## 为什么按钮必须有灰色透明底框
 *
 * 用户原话：「这三个按钮要加灰色透明底框，不然封面纯白时看不见」。
 * 顶栏压在封面最上沿（封面从画布 y=0 就开始羽化），纯白封面 + 白图标 = 什么都看不见。
 * 底色 `rgba(0, 0, 0, .32)` 配 `backdrop-filter: blur()`：既保证白图标在任何封面上
 * 都有对比度，又不会像不透明黑块那样在深色封面上糊一片死板。
 *
 * ## 拖窗
 *
 * 无边框窗口必须留一块 `-webkit-app-region: drag` 的拖窗热区。页面二原来那条
 * 「拖拽条」（`.shuffle-view--page2bar`）由这个顶栏接管，所以**容器整体是 drag**，
 * 每颗按钮再显式 `no-drag` —— app-region 不受 `pointer-events` 约束，
 * 漏写一颗按钮就是「点不动、双击最大化」（这个坑 `index.scss` 里记过一次）。
 *
 * 尺寸全部走 `topbar.scss` 的 `u()`（640 画布 → `cqw`），TSX 里**不传** `size`：
 * `SvgAsset` 把 size 写成内联 `style.width/height`，内联样式优先级高于样式表，
 * 传了就压不住它，图标会成为整页唯一不跟画布缩放的东西（见 `index.tsx` 文件头）。
 */

import SvgAsset from "@renderer/components/SvgAsset";
import { HomeIcon, MenuIcon } from "./icons";
import "./topbar.scss";

export interface IShuffleTopbarProps {
    /** 1 = 封面三行歌词，2 = 全屏歌词 */
    page: 1 | 2;
    /** 页面一：打开右上角「刷歌模式」菜单 */
    onMenu: () => void;
    /** 返回首页（退出刷歌） */
    onHome: () => void;
    /** 页面二：收起歌词回页面一 */
    onCollapse: () => void;
    /** 最小化（调用方已处理 IPC，这里只负责触发） */
    onMinimize: () => void;
}

/**
 * 刷歌页顶栏。
 *
 * 纯展示组件：三颗按钮的点击全部由 props 回调交给调用方，
 * 组件自己不碰路由、不碰 IPC、不碰刷歌状态 —— 这样它才能同时服务两个页面。
 *
 * @param props 页面号 + 三个回调
 */
export default function ShuffleTopbar(
    props: IShuffleTopbarProps,
): JSX.Element {
    const { page, onMenu, onHome, onCollapse, onMinimize } = props;

    return (
        <header className="shuffle-topbar" data-page={page}>
            {/*
             * 第一格：页面一是「菜单」，页面二是「收起歌词」。
             *
             * 用三元而不是渲染两颗再 `display: none` 藏一颗：两颗按钮的位置都在
             * 最左边，藏一颗不会让后面的按钮跳动（都是 `justify-content: flex-end`
             * 从右边排过去的），但多挂一个 SVG 没有意义。
             */}
            {page === 1 ? (
                <button
                    type="button"
                    className="shuffle-topbar--btn"
                    onClick={onMenu}
                    title="菜单"
                >
                    <MenuIcon />
                </button>
            ) : (
                <button
                    type="button"
                    className="shuffle-topbar--btn"
                    onClick={onCollapse}
                    title="收起歌词"
                >
                    {/* 图标尺寸交给 topbar.scss 的 `svg { width/height }`，不传 size */}
                    <SvgAsset iconName="chevron-down" />
                </button>
            )}

            <button
                type="button"
                className="shuffle-topbar--btn"
                onClick={onHome}
                title="返回首页"
            >
                <HomeIcon />
            </button>

            <button
                type="button"
                className="shuffle-topbar--btn"
                onClick={onMinimize}
                title="最小化"
            >
                <SvgAsset iconName="minus" />
            </button>
        </header>
    );
}
