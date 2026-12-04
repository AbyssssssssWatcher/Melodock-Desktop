import { CurrentTime, ErrorReason } from "@renderer/core/track-player/enum";
import { PlayerState } from "@/common/constant";

export default class ControllerBase {
    public onPlayerStateChanged?: (state: PlayerState) => void;
    // 进度更新
    public onProgressUpdate?: (progress: CurrentTime) => void;
    // 出错
    public onError?: (type: ErrorReason, error?: any) => void;
    // 播放结束
    public onEnded?: () => void;
    // 音量改变
    public onVolumeChange?: (volume: number) => void;
    // 音频源已设置（诊断：url 摘要 / 是否缓存 / 是否转发）
    public onSrcSet?: (info: { url: string; cached: boolean; forwarded: boolean }) => void;
    // 缓冲等待中（诊断：audio waiting）
    public onWaiting?: () => void;
    // 缓冲停滞（诊断：audio stalled）
    public onStalled?: () => void;

}
