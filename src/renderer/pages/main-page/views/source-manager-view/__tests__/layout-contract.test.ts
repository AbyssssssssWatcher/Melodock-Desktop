/**
 * @file renderer/pages/main-page/views/source-manager-view/__tests__/layout-contract.test.ts
 * @description
 * 音源管理一级页（P5 改版）的**静态契约**测试。
 *
 * 仓库的测试跑在 `node:test` 里（没有 jsdom），样式与 JSX 无法真正渲染，
 * 因此这里按 `page-levels.test.ts` 的既有做法读生产源码断言结构：
 * 任何一条被改回去（页面整页滚动 / 单列 / 卡片重新露出平台档位 / 出现 ↑↓ /
 * 按钮少了 / 路由没注册），都会立刻变红。
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

/** 按仓库根相对路径读生产源码（与 `npm test` 的 cwd 约定一致） */
function readSource(relativePath: string): string {
    return readFileSync(join(process.cwd(), relativePath), "utf8");
}

/**
 * 从 SCSS 源码里取出某个选择器**规则块**的内容。
 *
 * 简单的 `includes` 会被同名前缀的其它规则骗过（例如 `.source-manager--cards`
 * 与 `.source-manager--cards.page-container`），这里按花括号配对精确截取。
 */
function blockOf(source: string, selector: string): string {
    const start = source.indexOf(`${selector} {`);
    assert.notEqual(start, -1, `未找到选择器 ${selector} 的样式规则`);
    const open = source.indexOf("{", start);
    let depth = 0;
    for (let index = open; index < source.length; index += 1) {
        const char = source[index];
        if (char === "{") {
            depth += 1;
        } else if (char === "}") {
            depth -= 1;
            if (depth === 0) {
                return source.slice(open + 1, index);
            }
        }
    }
    throw new Error(`选择器 ${selector} 的规则块没有闭合`);
}

const SCSS_PATH = "src/renderer/pages/main-page/views/source-manager-view/index.scss";
const VIEW_PATH = "src/renderer/pages/main-page/views/source-manager-view/index.tsx";
const ROUTES_PATH = "src/renderer/pages/main-page/index.tsx";
const SIDEBAR_PATH = "src/renderer/pages/main-page/components/SideBar/index.tsx";

describe("音源管理页布局契约（P5）", () => {
    it("页面根不滚动（overflow: hidden），只有卡片容器内部滚动", () => {
        const css = readSource(SCSS_PATH);
        const page = blockOf(css, ".source-manager-container");
        assert.match(page, /overflow:\s*hidden/, "页面根必须 overflow: hidden");
        assert.equal(/overflow-y:\s*auto/.test(page), false, "页面根不允许纵向滚动");

        const cards = blockOf(css, ".source-manager--cards");
        assert.match(cards, /overflow-y:\s*auto/, "卡片容器必须 overflow-y: auto");
        assert.match(cards, /overflow-x:\s*hidden/, "卡片容器不允许横向滚动");
    });

    it("卡片两列网格（每张≈容器一半），容器与卡片都有圆角", () => {
        const css = readSource(SCSS_PATH);
        const cards = blockOf(css, ".source-manager--cards");
        assert.match(
            cards,
            /grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/,
            "卡片容器必须是两列等宽网格",
        );
        assert.match(cards, /border-radius:\s*\d+px/, "卡片容器必须有圆角");
        assert.match(blockOf(css, ".source-card"), /border-radius:\s*\d+px/, "卡片必须有圆角");
    });
});

describe("音源卡片内容契约（P5）", () => {
    it("卡片不再出现平台 / 音质档位区块", () => {
        const view = readSource(VIEW_PATH);
        assert.equal(view.includes("source-card--platforms"), false);
        assert.equal(view.includes("source-card--platform"), false);
        assert.equal(view.includes("groupByPlatform"), false);
        assert.equal(view.includes("NATIVE_LABEL"), false);
        assert.equal(view.includes("NATIVE_ORDER"), false);
        assert.equal(view.includes("source-card--meta"), false);
        assert.equal(view.includes("script.description"), false);
    });

    it("卡片不再提供 ↑↓ 排序，也没有 moveScript", () => {
        const view = readSource(VIEW_PATH);
        assert.equal(view.includes("moveScript"), false);
        assert.equal(view.includes("setScriptOrder"), false);
        // 只禁止可点击的按钮文案；注释里说明「不再提供 ↑↓」是允许的
        assert.equal(view.includes("\"↑\""), false, "UI 里不应再出现 ↑ 按钮");
        assert.equal(view.includes("\"↓\""), false, "UI 里不应再出现 ↓ 按钮");
    });

    it("卡片保留名称 + 版本，并整块可点进二级页", () => {
        const view = readSource(VIEW_PATH);
        assert.ok(view.includes("source-card--name"), "卡片需要展示脚本名称");
        assert.ok(view.includes("source-card--badge"), "卡片需要展示版本徽章");
        assert.ok(view.includes("{script.version}"), "版本取 script.version");
        assert.ok(
            view.includes("navigate(`/main/source-manager/${encodeURIComponent(script.scriptId)}`)"),
            "点击卡片必须跳转 /main/source-manager/:scriptId",
        );
    });
});

describe("管理按钮卡片契约（W3：5 个按钮）", () => {
    it("按钮区只有 5 个按钮，「粘贴代码」入口已移除", () => {
        const view = readSource(VIEW_PATH);
        // handleImportCode 与其 i18n 文案都必须从页面消失（plan W3-1）
        assert.equal(view.includes("handleImportCode"), false, "handleImportCode 必须删除");
        assert.equal(
            view.includes("actions_import_code"),
            false,
            "「粘贴代码」按钮文案不应再出现在页面",
        );
        assert.equal(
            view.match(/className="source-manager--btn/g)?.length,
            5,
            "管理按钮区必须正好 5 个按钮",
        );
    });

    it("按钮顺序：导入文件 → 平台路由 → 导入文件夹 → 导入链接 → 检查全部更新", () => {
        const view = readSource(VIEW_PATH);
        const tokens = [
            "onClick={handleImportFile}",
            "onClick={openPlatformRouting}",
            "onClick={handleImportFolder}",
            "onClick={handleImportUrl}",
            "onClick={checkAllUpdates}",
        ];
        const positions = tokens.map((token) => {
            const index = view.indexOf(token);
            assert.notEqual(index, -1, `缺少按钮处理器 ${token}`);
            return index;
        });
        for (let i = 1; i < positions.length; i += 1) {
            assert.ok(
                positions[i] > positions[i - 1],
                `按钮顺序错误：${tokens[i]} 必须在 ${tokens[i - 1]} 之后`,
            );
        }
    });

    it("平台路由按钮在第二位且带 is-highlight 底色", () => {
        const view = readSource(VIEW_PATH);
        assert.match(
            view,
            /className="source-manager--btn is-highlight"[\s\S]{0,200}onClick=\{openPlatformRouting\}/,
            "平台路由按钮必须使用 .source-manager--btn.is-highlight 且绑定 openPlatformRouting",
        );
        assert.ok(
            view.includes("t(\"source_manager.actions_platform_routing\")"),
            "「平台路由」按钮文案必须走 i18n",
        );
    });

    it("平台路由按钮跳转 /main/platform-routing", () => {
        const view = readSource(VIEW_PATH);
        assert.ok(view.includes("navigate(\"/main/platform-routing\")"));
    });

    it("旧导入 / 更新 / 删除 / 启用功能未被删除", () => {
        const view = readSource(VIEW_PATH);
        for (const api of [
            "installFromFiles",
            "installFromZip",
            "installFromFolder",
            "installFromUrl",
            "updateFromGitHub",
            "uninstallScript",
            "setSourceEnabled",
        ]) {
            assert.ok(view.includes(api), `旧功能调用的 ${api} 不应被删除`);
        }
    });
});

describe("音源卡片整卡点击契约（W3）", () => {
    it("卡片根节点整卡可点", () => {
        const view = readSource(VIEW_PATH);
        assert.ok(
            view.includes("onClick={() => openScriptDetail(script)}"),
            "卡片根节点必须保持 onClick 打开详情",
        );
    });

    it("foot 容器不再拦截点击，卸载按钮自身阻止冒泡", () => {
        const view = readSource(VIEW_PATH);
        const footStart = view.indexOf("source-card--foot");
        assert.notEqual(footStart, -1, "卡片必须保留 foot 容器");
        const footTagEnd = view.indexOf(">", footStart);
        const footTag = view.slice(footStart, footTagEnd + 1);
        assert.equal(
            footTag.includes("stopCardClick"),
            false,
            "foot 容器不能再带 stopCardClick，否则下半区无法进详情",
        );

        const removeStart = view.indexOf("source-card--remove");
        assert.notEqual(removeStart, -1, "卡片必须保留卸载按钮");
        const removeBlock = view.slice(removeStart, view.indexOf("</button>", removeStart));
        assert.ok(
            removeBlock.includes("stopPropagation"),
            "卸载按钮必须在自身 onClick 里 stopPropagation",
        );
    });

    it("「检查更新」按钮与开关各自阻止冒泡，操作区容器不再整块拦截", () => {
        const view = readSource(VIEW_PATH);
        assert.equal(
            /className="source-card--actions"\s+onClick=/.test(view),
            false,
            "source-card--actions 容器不应再带容器级 onClick",
        );
        const checkStart = view.indexOf("source-act--check");
        const checkBlock = view.slice(checkStart, view.indexOf("</button>", checkStart));
        assert.ok(
            checkBlock.includes("stopPropagation"),
            "「检查更新」按钮必须 stopPropagation",
        );
        const labelStart = view.indexOf("<label");
        const labelBlock = view.slice(labelStart, view.indexOf("</label>", labelStart));
        assert.ok(
            labelBlock.includes("stopCardClick"),
            "开关 label 必须阻止冒泡",
        );
    });
});

describe("新路由注册契约（P5）", () => {
    it("注册了音源详情 / 平台路由 / 平台详情三条新路由", () => {
        const routes = readSource(ROUTES_PATH);
        for (const path of [
            "path=\"source-manager\"",
            "path=\"source-manager/:scriptId\"",
            "path=\"platform-routing\"",
            "path=\"platform-routing/:platform\"",
        ]) {
            assert.ok(routes.includes(path), `缺少路由 ${path}`);
        }
    });

    it("侧栏「音源管理」在子路由下仍保持高亮（不断链）", () => {
        const sidebar = readSource(SIDEBAR_PATH);
        assert.ok(sidebar.includes("useMatch(\"/main/source-manager/*\")"));
        assert.ok(sidebar.includes("useMatch(\"/main/platform-routing/*\")"));
        assert.ok(sidebar.includes("sourceManagerMatch"));
        assert.ok(sidebar.includes("platformRoutingMatch"));
    });
});