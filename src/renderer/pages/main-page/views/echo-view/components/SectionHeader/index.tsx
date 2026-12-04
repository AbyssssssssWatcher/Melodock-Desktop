/**
 * @file echo-view/components/SectionHeader/index.tsx
 * @description 回响页的分节头（T45）：章节序号 + 标题 + 一句说明。
 *
 * 视觉上刻意做得克制：序号用等宽、次要色，标题用无界的 `t_title3` 阶梯，
 * 让「数据」本身成为主角。
 */
interface ISectionHeaderProps {
    /** 章节标题 */
    title: string;
    /** 章节序号（"01" / "02"…），不传则不渲染 */
    index?: string;
    /** 标题右侧的一句说明 */
    subtitle?: string;
}

/**
 * 分节头。
 *
 * @param props 属性
 */
export default function SectionHeader(props: ISectionHeaderProps) {
    const { title, index, subtitle } = props;

    return (
        <div className="echo-section-header">
            {index ? <span className="echo-section-header__index">{index}</span> : null}
            <div className="echo-section-header__text">
                <h2 className="echo-section-header__title">{title}</h2>
                {subtitle ? <p className="echo-section-header__subtitle">{subtitle}</p> : null}
            </div>
        </div>
    );
}
