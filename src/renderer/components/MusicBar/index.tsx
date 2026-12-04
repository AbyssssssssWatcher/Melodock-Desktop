import Slider from "./widgets/Slider";
import MusicInfo from "./widgets/MusicInfo";
import Controller from "./widgets/Controller";
import Extra from "./widgets/Extra";

import { musicDetailShownStore } from "@renderer/components/MusicDetail/store";

import "./index.scss";

/**
 * 底部播放条
 *
 * 结构（对齐参考稿）：
 *   [封面 / 歌名 / 歌手 / 评论]   [循环·上一首·播放·下一首·音量 + 进度条]   [音质·平台·队列·源·词·速]
 *
 * 进度条从「贴在播放条顶部、铺满整窗」改成「控件下方、两端带时间」，
 * 因为它现在只占内容列宽度，再用整窗坐标算点击位置就会错位。
 */
export default function MusicBar() {
    return (
        <div className="music-bar-container">
            <MusicInfo></MusicInfo>
            <div className="music-bar--center">
                <Controller></Controller>
                <Slider></Slider>
            </div>
            <Extra></Extra>
        </div>
    );
}
