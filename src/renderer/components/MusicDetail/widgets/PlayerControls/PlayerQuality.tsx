import { useState } from "react";
import { useQualityMenu } from "@renderer/core/media-source/useQualityMenu";
import type { IQualityTier } from "@/common/quality-meta";
import QualityBadge from "@renderer/components/QualityBadge";
import "./index.scss";

/**
 * 音质标识 + 切换
 *
 * ## 显示的是「实测」不是「请求」
 * 胶囊上的档位由**容器头实测参数**判定（见 `common/quality-meta`），
 * 因为 `nativeQuality` 只说明「请求的那一档脚本答应了」，服务端真给了什么
 * 只有文件头能证明。读不出参数就写「未知」，不猜。
 *
 * ## 弹窗只列这首歌真的能拿到的档位
 * 打开时会对该曲做一次可用性探测（`tier-probe`）：拿不到的档位不出现，
 * 探测中的档位显示转圈。列表长度因此随歌变化，而不是固定 6 行。
 */
export default function PlayerQuality() {
    const [open, setOpen] = useState(false);
    const { tier, detail, rows, pick, measured, probing } = useQualityMenu(open);

    const triggerTitle = measured ? `实测：${detail}` : "还没读到编码参数（播放一首歌后再看）";

    /** 选中某一档：交给 hook 统一处理（含失败提示） */
    const handlePick = async (item: IQualityTier) => {
        setOpen(false);
        await pick(item);
    };

    return (
        <div className="player-quality">
            {/*
             * 徽标本体走公共的 `QualityBadge`（与播放条、歌曲列表音质列同一套胶囊），
             * `pc-quality` 类名保持不变：这个页面里 `.player-controls button`
             * 有 `border: none` 的重置，胶囊的边框仍由 `.player-controls .pc-quality`
             * 这条更高权重的规则负责，换组件不该动那条。
             */}
            <QualityBadge
                as="button"
                className="pc-quality"
                label={tier.label}
                color={tier.color}
                title={triggerTitle}
                onClick={() => setOpen((prev) => !prev)}
            />

            {open ? (
                <>
                    <div
                        className="player-quality--mask"
                        onClick={() => setOpen(false)}
                    />
                    <div className="player-quality--menu">
                        {/* 顶部一行：当前实际拿到什么，避免用户拿列表当「已获取」 */}
                        <div className="player-quality--head">
                            <span className="player-quality--head-label">当前</span>
                            <span className="player-quality--head-value">
                                {measured ? detail : "未验证"}
                            </span>
                        </div>

                        {rows.map(({ tier: item, status, disabled }) => (
                            <button
                                key={item.key}
                                className="player-quality--item"
                                data-active={tier.key === item.key}
                                data-probing={status === "pending"}
                                data-disabled={disabled}
                                title={disabled ? "当前音源取不到这一档" : item.params}
                                onClick={() => {
                                    if (!disabled) {
                                        void handlePick(item);
                                    }
                                }}
                            >
                                <span
                                    className="player-quality--label"
                                    style={{ color: item.color }}
                                >
                                    {item.label}
                                </span>
                                <span className="player-quality--params">
                                    {status === "pending" ? (
                                        <>
                                            <i className="quality-spinner" />
                                            检测中
                                        </>
                                    ) : disabled ? (
                                        "不可用"
                                    ) : (
                                        item.params
                                    )}
                                </span>
                            </button>
                        ))}

                        <div className="player-quality--foot">
                            {probing
                                ? "正在向各音源确认这首歌的可用档位…"
                                : "已按这首歌实际可取的档位裁剪"}
                        </div>
                    </div>
                </>
            ) : null}
        </div>
    );
}
