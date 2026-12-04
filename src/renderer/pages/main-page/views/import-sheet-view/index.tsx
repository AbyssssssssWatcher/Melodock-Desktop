/**
 * @file import-sheet-view/index.tsx
 * @description
 * 导入在线歌单页（T38，吸收未落地的 T14）。
 *
 * ## 交互
 * 粘贴框 **debounce 400ms 自动解析**（不让用户再点一次按钮），解析失败**内联提示不弹 Toast**；
 * 解析成功后展示预览 + 两个**直接执行**的落点按钮（收藏 / 订阅），点哪个就用哪个落点写库（只写一次）。
 *
 * ## 三条纪律（来自 T36 / T37）
 * 1. 五态前置分流：`IMPORT_ONLY`（咪咕 / 华为 / Apple）与 `UNKNOWN` 在服务层就短路，
 *    **零请求**；汽水已有真实适配器，走正常解析（短链由适配器自己跟一跳）；
 * 2. 错误码分工：`WJ-2001` 换个链接 / `WJ-2005` 稍后重试 / `WJ-2004` 去 App 复制完整链接；
 * 3. 「播放全部」不预取地址，点才解析（`ImportResult` 负责）。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { toast } from "react-toastify";
import { localPluginName } from "@/common/constant";
import Importer from "@renderer/core/music-sheet/importer-singleton";
import UrlInputCard from "./components/UrlInputCard";
import PlatformPicker from "./components/PlatformPicker";
import ImportResult from "./components/ImportResult";
import LandingChooser from "./components/LandingChooser";
import "./index.scss";

/** 解析 debounce（卡片要求 400ms） */
const PARSE_DEBOUNCE_MS = 400;

/** 归一化后的错误 */
interface IImportError {
    /** `WJ-xxxx` */
    code: string;
    /** 原始文案（含诊断细节） */
    message: string;
}

/**
 * 从异常里取错误码与文案。
 *
 * @param error 异常
 * @returns 归一化错误
 */
function normalizeError(error: unknown): IImportError {
    const code = (error as { code?: unknown })?.code;
    const message = error instanceof Error ? error.message : String(error ?? "");
    return {
        code: typeof code === "string" && /^WJ-\d{4}$/.test(code) ? code : "WJ-2002",
        message,
    };
}

/**
 * 按错误码给出**可操作**的提示（错误码分工见 T36/T37）。
 *
 * @param error 归一化错误
 * @returns 面向用户的文案
 */
function describeError(error: IImportError): string {
    switch (error.code) {
        case "WJ-2001":
            return "链接无法识别：请确认复制的是完整的歌单链接，或换一个链接再试";
        case "WJ-2005":
            return "短链展开失败：请稍后重试，或在浏览器里打开后复制完整地址";
        case "WJ-2004":
            return "这个平台不支持这样获取：请去对应 App 内打开歌单后复制完整链接";
        case "WJ-2003":
            return "该歌单需要登录才能查看：请先在设置里登录对应平台";
        default:
            return `解析失败：${error.message || "接口异常，请稍后再试"}`;
    }
}

/**
 * 导入歌单页。
 */
export default function ImportSheetView() {
    const navigate = useNavigate();

    const [text, setText] = useState("");
    const [forcedPlatform, setForcedPlatform] = useState("");
    const [preview, setPreview] = useState<ISheet.IImportPreview | null>(null);
    const [error, setError] = useState<IImportError | null>(null);
    const [loading, setLoading] = useState(false);
    /** 正在提交的落点（收藏 / 订阅）；null = 没在提交 */
    const [pendingLanding, setPendingLanding] = useState<ImportLanding | null>(null);
    const committing = pendingLanding !== null;

    /** 竞态序号：只有最后一次请求的结果能落地 */
    const seqRef = useRef(0);

    useEffect(() => {
        const trimmed = text.trim();
        if (!trimmed) {
            setPreview(null);
            setError(null);
            setLoading(false);
            return;
        }

        const seq = (seqRef.current += 1);
        const timer = setTimeout(async () => {
            setLoading(true);
            setError(null);
            try {
                const result = await Importer.importSheetFromText(
                    trimmed,
                    forcedPlatform ? { forcedPlatform } : {},
                );
                if (seq !== seqRef.current) {
                    return;
                }
                setPreview(result);
            } catch (caught) {
                if (seq !== seqRef.current) {
                    return;
                }
                setPreview(null);
                setError(normalizeError(caught));
            } finally {
                if (seq === seqRef.current) {
                    setLoading(false);
                }
            }
        }, PARSE_DEBOUNCE_MS);

        return () => clearTimeout(timer);
    }, [text, forcedPlatform]);

    /** 输入框下方提示 */
    const hint = useMemo(() => {
        if (!preview) {
            return undefined;
        }
        if (preview.state === "BARE_ID") {
            return `将按 ${preview.platform} 解析 id ${preview.listId ?? ""}`;
        }
        if (preview.state === "SHORT_LINK") {
            return "短链已展开，已识别到歌单";
        }
        return `已识别：${preview.title}（${preview.songs.length} 首）`;
    }, [preview]);

    /**
     * 执行导入（唯一写库动作）。
     *
     * 落点由用户点的那个按钮决定：`snapshot` = 收藏（本地快照），
     * `subscribed` = 订阅（在线同步）。两种落点的 toast 文案必须能让人区分
     * 「这份内容以后还会不会变」。
     *
     * @param landing 落点
     */
    const handleCommit = async (landing: ImportLanding) => {
        if (!preview || committing) {
            return;
        }
        setPendingLanding(landing);
        try {
            const result = await Importer.commitImport(preview, landing);
            if (result.duplicated) {
                toast.info("已订阅过该歌单，已跳转到原歌单");
            } else if (!result.ok) {
                toast.error(result.error?.message ?? "导入失败，请稍后再试");
                return;
            } else if (result.written) {
                if (landing === "snapshot") {
                    toast.success(`已收藏 ${preview.songs.length} 首，可自由增删`);
                } else {
                    toast.success(`已订阅 ${preview.songs.length} 首：启动、打开或点「更新」时同步，同一歌单 1 分钟最多一次`);
                }
            }
            if (result.sheetId) {
                navigate(
                    `/main/musicsheet/${encodeURIComponent(localPluginName)}/${encodeURIComponent(result.sheetId)}`,
                );
            }
        } catch (caught) {
            toast.error(`导入失败：${caught instanceof Error ? caught.message : String(caught)}`);
        } finally {
            setPendingLanding(null);
        }
    };

    const canCommit = Boolean(preview) && !loading && !committing;

    return (
        <div id="page-container" className="page-container import-sheet-container">
            <header className="import-sheet--header">
                <div>
                    <h1>导入歌单</h1>
                    <p className="import-sheet--desc">
                        粘贴网易云 / QQ 音乐 / 酷狗 / 酷我 / 汽水的歌单链接，预览后选择一个落点导入。
                    </p>
                </div>
            </header>

            <UrlInputCard
                value={text}
                onChange={setText}
                hint={hint}
                error={error ? describeError(error) : undefined}
                loading={loading}
            />

            {/* 只导入不解析的平台（咪咕 / 华为 / Apple）：给一个文本补源入口（当前为占位） */}
            {error?.code === "WJ-2004" ? (
                <div className="import-sheet--fallback">
                    <span>也可以用「文本补源」：粘贴歌名列表，我们按名字逐首匹配。</span>
                    <button
                        type="button"
                        className="import-sheet--btn"
                        onClick={() => toast.info("文本补源即将上线")}
                    >
                        改用文本补源
                    </button>
                </div>
            ) : null}

            <PlatformPicker value={forcedPlatform} onChange={setForcedPlatform} />

            {preview ? (
                <>
                    {/*
                     * 落点按钮**放在结果列表之前**。
                     *
                     * 两个理由：① 先决定「怎么存」再看内容，顺序符合决策逻辑；
                     * ② 列表可能上百行，按钮放下面要滚很久才够得到，放上面随时能点。
                     */}
                    <div className="import-sheet--commit">
                        <LandingChooser
                            onPick={handleCommit}
                            disabled={!canCommit}
                            pending={pendingLanding}
                        />
                    </div>
                    <ImportResult preview={preview} />
                </>
            ) : null}
        </div>
    );
}
