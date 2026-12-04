import { useState } from "react";
import { toast } from "react-toastify";
import Base from "../Base";
import { hideModal } from "../..";
import PlatformAdapter from "@shared/platform-adapter/renderer";
import { dialogUtil, fsUtil } from "@shared/utils/renderer";
import MusicSheet from "@/renderer/core/music-sheet";
import { isOnlinePlatform } from "@/common/constant";
import { parseSheetFile } from "@/renderer/utils/parse-sheet-file";
import { bytesToUtf8Text, toUint8Array } from "@/renderer/utils/binary-text";
import "./index.scss";

/**
 * 导入歌单弹窗
 *
 * 交互对齐无界：打开就是 URL 输入框，不需要先选平台——粘贴什么链接，
 * 自动识别来自网易云还是 QQ。导入后的歌单直接以平台上的歌单名命名。
 *
 * 底部三个按钮：从文件导入（json/csv/txt）、导入（URL）、取消。
 */
export default function ImportSheetDialog() {
    const [url, setUrl] = useState("");
    const [busy, setBusy] = useState(false);
    const [hint, setHint] = useState<string | null>(null);

    /**
     * 把歌曲写进一个新建的歌单。
     *
     * @param sheetName 歌单名
     * @param songs 歌曲列表
     * @returns 写入的歌曲数
     */
    const createSheetWithSongs = async (
        sheetName: string,
        songs: IMusic.IMusicItem[],
    ): Promise<number> => {
        const sheet = await MusicSheet.frontend.addSheet(sheetName);
        if (!sheet?.id) {
            throw new Error("创建歌单失败");
        }
        await MusicSheet.frontend.addMusicToSheet(songs, sheet.id);
        return songs.length;
    };

    /** 从 URL 导入 */
    const handleImportUrl = async () => {
        const input = url.trim();
        if (!input) {
            setHint("请先粘贴歌单链接");
            return;
        }
        setBusy(true);
        setHint(null);
        try {
            const parsed = await PlatformAdapter.parseSheet(input);
            if (parsed.kind === "song") {
                // 单曲链接：建一个只有一首歌的本地歌单（不是订阅，单曲没有「同步」概念）
                const name = `${parsed.song.title} - ${parsed.song.artist}`.slice(0, 50);
                await createSheetWithSongs(name, [parsed.song]);
                toast.success(`已导入单曲《${parsed.song.title}》`);
            } else {
                const sheet = parsed.sheet;
                const songs = (sheet.songs ?? []).filter(Boolean);
                if (songs.length === 0) {
                    throw new Error("这个歌单里没有歌曲（可能是私密歌单，需要登录）");
                }
                const name = (sheet.title ?? "").trim() || "未命名歌单";

                // `SheetPlatform` 自 W4 起包含搜索型平台 `mg`（只搜索、不做链接解析），
                // 而订阅链路只接受 `OnlinePlatform`。这里先做运行时校验再收窄：
                // mg 永远进不到这个分支（`parseSheet` 抛 WJ-2004），万一将来进得来，
                // 也应该明确拒绝，而不是被裸 `as` 静默当成某个在线平台。
                const sourcePlatform = sheet.platform;
                if (!isOnlinePlatform(sourcePlatform)) {
                    throw new Error("该平台暂不支持订阅歌单");
                }

                // 歌单链接导入 → **订阅歌单**：记下源链接，之后每次打开都按链接重新同步，
                // 不允许手动增删歌曲（内容以远端为准）。
                await MusicSheet.frontend.upsertSubscribedSheet({
                    sourceUrl: input,
                    sourcePlatform,
                    sourceListId: sheet.id,
                    title: name,
                    cover: sheet.artwork,
                    description: sheet.description,
                    songCount: sheet.songCount || songs.length,
                    musicList: songs,
                    syncedAt: Date.now(),
                });
                toast.success(`已订阅《${name}》共 ${songs.length} 首`);
            }
            hideModal();
        } catch (e) {
            const message = (e as Error)?.message ?? "导入失败";
            setHint(message);
        } finally {
            setBusy(false);
        }
    };

    /** 从本地文件导入（json / csv / txt） */
    const handleImportFile = async () => {
        if (busy) {
            return;
        }
        try {
            const result = await dialogUtil.showOpenDialog({
                title: "选择歌单文件",
                buttonLabel: "导入",
                filters: [{ extensions: ["json", "csv", "txt"], name: "歌单文件" }],
            });
            if (result.canceled || !result.filePaths?.[0]) {
                return;
            }
            const filePath = result.filePaths[0];
            const fileName = filePath.split(/[\\/]/).pop() ?? "导入的歌单";

            setBusy(true);
            setHint(null);

            const buffer = await fsUtil.readFile(filePath);
            /*
             * 跨 contextBridge 回来的是 `Uint8Array`（也可能是裸 `ArrayBuffer`），
             * 渲染进程**没有 `Buffer`** —— 用 `TextDecoder` 解码，
             * 否则会抛 `Buffer is not defined`，导入按钮直接不可用。
             */
            const text = bytesToUtf8Text(toUint8Array(buffer));
            const parsed = parseSheetFile(fileName, text);

            // 歌单名优先用文件内部的 name（无界导出会写真实歌单名），
            // 没有才退回文件名（去掉扩展名）
            const name =
                (parsed.name ?? "").trim() ||
                fileName.replace(/\.(json|csv|txt)$/i, "") ||
                "导入的歌单";

            const count = await createSheetWithSongs(name, parsed.songs);
            toast.success(`已导入《${name}》共 ${count} 首`);
            hideModal();
        } catch (e) {
            setHint((e as Error)?.message ?? "文件解析失败");
        } finally {
            setBusy(false);
        }
    };

    return (
        <Base withBlur={false}>
            <div className="modal--import-sheet shadow backdrop-color">
                <Base.Header>导入歌单</Base.Header>

                <div className="import-sheet--body">
                    <input
                        className="import-sheet--input"
                        placeholder="粘贴歌单链接，支持网易云 / QQ音乐，自动识别平台"
                        value={url}
                        maxLength={2000}
                        disabled={busy}
                        onChange={(event) => {
                            setUrl(event.target.value);
                            setHint(null);
                        }}
                        onKeyDown={(event) => {
                            if (event.key === "Enter") {
                                handleImportUrl();
                            }
                        }}
                    />

                    <p className="import-sheet--tip">
                        导入后歌单名称取自平台上的歌单名。也可以在下方从本地文件导入
                        （支持 .json / .csv / .txt）。
                    </p>

                    {hint ? <p className="import-sheet--hint">{hint}</p> : null}
                </div>

                <div className="import-sheet--actions">
                    <button
                        className="import-sheet--btn"
                        onClick={handleImportFile}
                        disabled={busy}
                    >
                        从文件导入
                    </button>
                    <div className="import-sheet--actions-right">
                        <button
                            className="import-sheet--btn"
                            onClick={() => hideModal()}
                            disabled={busy}
                        >
                            取消
                        </button>
                        <button
                            className="import-sheet--btn primary"
                            onClick={handleImportUrl}
                            disabled={busy}
                        >
                            {busy ? "导入中…" : "导入"}
                        </button>
                    </div>
                </div>
            </div>
        </Base>
    );
}
