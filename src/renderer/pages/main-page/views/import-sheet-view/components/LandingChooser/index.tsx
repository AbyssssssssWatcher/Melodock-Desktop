/**
 * @file import-sheet-view/components/LandingChooser/index.tsx
 * @description
 * 导入落点选择——**两个直接执行的按钮**（吸收 T38 的「先选卡片再点导入」）。
 *
 * ## 为什么改成两个按钮
 * 用户视角只有两件事要做：「收藏」或「订阅」，不需要「先选一个落点，再点一次导入」。
 * 两次点击多出来的那一步（选中态高亮 → 点导入）没有任何信息增益，
 * 反而让人不确定到底点了哪个落点。现在点哪个按钮就用哪个落点提交，一次完成。
 *
 * ## 文案口径（与产品定义逐字对齐）
 * - **收藏** = 本地快照：可自由增删歌曲，之后不再跟随源歌单变化；
 * - **订阅** = 在线歌单：启动 / 打开 / 点「更新」时同步源歌单的增删（1 分钟节流），不能手动改内容。
 *
 * `readonly` 是服务层给"纯预览"留的能力，**不进 UI**。
 */

import SvgAsset, { type SvgAssetIconNames } from "@/renderer/components/SvgAsset";

/** 两个落点按钮的定义 */
const LANDING_OPTIONS: Array<{
    value: Exclude<ImportLanding, "readonly">;
    title: string;
    desc: string;
    /** 提交中的按钮文案 */
    pendingText: string;
    /** 图标 */
    icon: SvgAssetIconNames;
}> = [
    {
        value: "snapshot",
        title: "收藏",
        desc: "存为本地收藏歌单 · 可自由增删歌曲 · 之后不再跟随源歌单变化",
        pendingText: "正在收藏…",
        icon: "heart-outline",
    },
    {
        value: "subscribed",
        title: "订阅",
        desc: "保存在线订阅歌单 · 启动 / 打开 / 点「更新」时同步源歌单的增删 · 不能手动改歌单内容",
        pendingText: "正在订阅…",
        icon: "repeat-song",
    },
];

interface ILandingChooserProps {
    /** 点了某一个落点：直接用这个落点提交 */
    onPick: (landing: ImportLanding) => void;
    /** 是否禁用（还没解析出歌单 / 正在提交） */
    disabled?: boolean;
    /** 正在提交的落点；有值时两个按钮都不可点，对应的那个显示「正在收藏…」/「正在订阅…」 */
    pending?: ImportLanding | null;
}

/**
 * 落点按钮组。
 *
 * 只有两个按钮，**不再在下面叠一行说明**：每个按钮自己的 `desc` 已经把
 * 「收藏=本地快照 / 订阅=每分钟同步」讲清楚了，再补一行等于同一件事说两遍，
 * 用户实测反馈「这两个按钮下边又多了一行注释」。
 *
 * @param props 属性
 * @returns 两个按钮
 */
export default function LandingChooser(props: ILandingChooserProps) {
    const { onPick, disabled = false, pending = null } = props;
    const busy = pending !== null && pending !== undefined;

    return (
        <div className="import-sheet--landing">
            {LANDING_OPTIONS.map((option) => {
                const isPending = pending === option.value;
                return (
                    <button
                        key={option.value}
                        type="button"
                        className="import-sheet--landing-item"
                        data-busy={isPending}
                        disabled={disabled || busy}
                        onClick={() => onPick(option.value)}
                    >
                        <span className="import-sheet--landing-title">
                            <SvgAsset iconName={option.icon} size={16}></SvgAsset>
                            <span>{isPending ? option.pendingText : option.title}</span>
                        </span>
                        <span className="import-sheet--landing-desc">{option.desc}</span>
                    </button>
                );
            })}
        </div>
    );
}
