/**
 * @file import-sheet-view/components/UrlInputCard/index.tsx
 * @description
 * 导入歌单页的粘贴框（T38）。
 *
 * 只负责「输入 + 内联提示」，不做解析 —— 解析在页面里 debounce 400ms 触发。
 * **失败提示走内联，不弹 Toast**：边打字边弹 Toast 会疯掉。
 */
import SvgAsset from "@/renderer/components/SvgAsset";

interface IUrlInputCardProps {
    /** 当前输入 */
    value: string;
    /** 输入变化 */
    onChange: (value: string) => void;
    /** 五态提示（成功路径） */
    hint?: string;
    /** 错误文案（失败路径） */
    error?: string;
    /** 正在解析 */
    loading?: boolean;
}

/**
 * 粘贴框卡片。
 *
 * @param props 属性
 */
export default function UrlInputCard(props: IUrlInputCardProps) {
    const { value, onChange, hint, error, loading } = props;

    return (
        <div className="import-sheet--card">
            <div className="import-sheet--card-head">
                <SvgAsset iconName="document-plus" size={16} />
                <span>粘贴歌单链接</span>
                {loading ? <span className="import-sheet--loading">解析中…</span> : null}
            </div>
            <textarea
                className="import-sheet--input"
                data-error={Boolean(error)}
                spellCheck={false}
                placeholder="粘贴网易云 / QQ 音乐 / 酷狗 / 酷我的歌单链接，或直接粘贴分享文本"
                value={value}
                onChange={(event) => onChange(event.target.value)}
            />
            {error ? (
                <div className="import-sheet--hint" data-type="error">
                    {error}
                </div>
            ) : hint ? (
                <div className="import-sheet--hint" data-type="ok">
                    {hint}
                </div>
            ) : (
                <div className="import-sheet--hint" data-type="muted">
                    支持网易云、QQ 音乐、酷狗、酷我、汽水音乐的歌单 / 分享链接（汽水短链也认）
                </div>
            )}
        </div>
    );
}
