/**
 * @file main/squirrel-startup.ts
 * @description
 * Squirrel.Windows 安装器的**安装/卸载事件处理**。
 *
 * ## 为什么必须自己处理
 *
 * Squirrel 的 `Setup.exe` 并不是把文件铺好就完事：装完后它会用
 * `--squirrel-install` 再拉起一次应用，由**应用自己**调
 * `Update.exe --createShortcut` 去建桌面/开始菜单快捷方式（卸载时同理调
 * `--removeShortcut`）。不处理这几个事件，安装过程照样"成功"，
 * 但用户装完在桌面和开始菜单里找不到图标 —— 看起来就像装坏了。
 *
 * ## 为什么不用 `electron-squirrel-startup`
 *
 * 那个包只做这一件事（约 50 行），引进来等于给安装包多捆一个依赖；
 * 而且它的行为是 `app.quit()`，会与本文件后面的初始化代码赛跑。
 * 这里改成**同步判定 + 立刻退出**：一旦命中安装事件，主进程根本不会走到
 * `app.whenReady()`，也就不会闪出一个窗口。
 *
 * ## 为什么 `spawn` 要 `detached`
 *
 * 本进程马上要退出（`Setup.exe` 在等它），`Update.exe` 必须活下来独立干活。
 * `detached: true` + `unref()` 之后子进程不再挂在父进程的生命周期上。
 *
 * ## 覆盖安装为什么不会丢用户数据
 *
 * 安装目录是 `%LOCALAPPDATA%\MeloDock\app-<version>`（每个版本一个文件夹），
 * 而用户数据在 `%APPDATA%\MeloDock`（`app.getPath("userData")`）——
 * 两者是**完全不同的目录**。覆盖安装只替换前者，收藏 / 歌单 / 播放记录 /
 * 音源脚本 / 账号登录态都在后者，一个都不会动。
 */

import { app } from "electron";
import { spawn } from "child_process";
import fs from "fs";
import path from "path";

/** Squirrel 会传进来的事件名（Windows 安装器专用） */
const SQUIRREL_EVENTS = [
    "--squirrel-install",
    "--squirrel-updated",
    "--squirrel-uninstall",
    "--squirrel-obsolete",
] as const;

/**
 * 处理 Squirrel 的安装/卸载事件。
 *
 * @returns `true` = 本次进程是安装器拉起来的，**调用方必须立刻结束启动流程**
 *          （本函数内部已经让进程退出）；`false` = 正常启动，继续往下走
 */
export function handleSquirrelStartup(): boolean {
    if (process.platform !== "win32") {
        return false;
    }

    // `process.argv[1]`：开发/打包启动时 Squirrel 把事件名放在第一个附加参数
    const event = process.argv[1];
    if (!event || !(SQUIRREL_EVENTS as readonly string[]).includes(event)) {
        /**
         * `--squirrel-firstrun` 也走这里：那是安装完第一次**正常启动**应用
         * （Squirrel 会自动拉起一次），必须当普通启动处理，不能退出。
         */
        return false;
    }

    /** 安装根目录：`...\MeloDock\Update.exe`，app 目录是它的 `app-<version>` 子目录 */
    const appFolder = path.resolve(process.execPath, "..");
    const rootFolder = path.resolve(appFolder, "..");
    const updateExe = path.resolve(rootFolder, "Update.exe");
    const exeName = path.basename(process.execPath);

    /** 起一个独立的 Update.exe，不等它（本进程马上退出） */
    const runUpdate = (args: string[]): void => {
        try {
            const child = spawn(updateExe, args, { detached: true, stdio: "ignore" });
            child.unref();
        } catch {
            // 拿不到 Update.exe 也不能把安装流程卡住：快捷方式没了，应用本身还能用
        }
    };

    switch (event) {
        case "--squirrel-install":
        case "--squirrel-updated":
            runUpdate([`--createShortcut=${exeName}`]);
            break;
        case "--squirrel-uninstall":
            runUpdate([`--removeShortcut=${exeName}`]);
            break;
        case "--squirrel-obsolete":
            // 旧版本目录要被删了，什么都不用做
            break;
    }

    app.exit(0);
    return true;
}

/** 「快捷方式已建过」的标记文件名（放 userData，重装/升级后依然存在） */
const SHORTCUT_MARKER = ".shortcut-created";

/**
 * 首次正常启动时补建快捷方式（**只在 Squirrel 安装版里生效**）。
 *
 * ## 为什么需要自己补
 *
 * 实测 `electron-winstaller@5.3.1` 打出来的 `Setup.exe`（Squirrel 2.0.1）
 * **不会**调 `MeloDock.exe --squirrel-install`：安装日志里只有
 * `Rigging execution stub`，既没有 `Starting process`，也没有任何 shortcut 相关行，
 * 装完桌面和开始菜单里都找不到图标。而手工执行
 * `Update.exe --createShortcut=MeloDock.exe` 是能正常建出来的
 * （开始菜单 `Programs\<公司名>\MeloDock.lnk` + 桌面 `MeloDock.lnk`）。
 *
 * 所以这里在首次启动时补一刀：只做一次，成功才写标记。
 *
 * ## 为什么"成功才写标记"
 *
 * `Update.exe` 有可能被杀毒软件拦下或磁盘只读。写标记代表"已经成功建好了"，
 * 失败就不写 —— 下次启动再试一次，而不是让用户永远没有图标。
 *
 * ## 便携版 / 开发版直接跳过
 *
 * 只有 Squirrel 安装目录里才存在与应用同级的 `Update.exe`；
 * 便携解压版和 `npm start` 都没有，自然什么都不做。
 */
export function ensureSquirrelShortcuts(): void {
    if (process.platform !== "win32" || !app.isPackaged) {
        return;
    }

    let markerPath: string;
    try {
        markerPath = path.join(app.getPath("userData"), SHORTCUT_MARKER);
        if (fs.existsSync(markerPath)) {
            return;
        }
    } catch {
        return;
    }

    // 安装根目录的 Update.exe（在 `app-<version>` 的**上一层**）；没有就是便携版，不折腾
    const updateExe = path.resolve(
        path.dirname(process.execPath),
        "..",
        "Update.exe",
    );
    if (!fs.existsSync(updateExe)) {
        return;
    }

    const exeName = path.basename(process.execPath);
    try {
        const child = spawn(updateExe, [`--createShortcut=${exeName}`], {
            detached: true,
            stdio: "ignore",
        });
        child.on("close", (code) => {
            if (code !== 0) {
                return;
            }
            try {
                fs.writeFileSync(markerPath, new Date().toISOString(), "utf8");
            } catch {
                // 标记写不进去只是下次会再建一次快捷方式，不影响使用
            }
        });
        child.unref();
    } catch {
        // 起不来就算了，不阻塞启动
    }
}
