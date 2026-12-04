/**
 * @file 用 AST 从 `media-source/index.ts` 里抽出「①.5 无音源守卫」的**判定条件**
 * @description
 * 这是 `[WIRING] ①.5 必须同时引用两个注册表` 那条静态用例的支撑工具。
 *
 * ## 为什么不用正则（这里是本项目踩过的坑）
 * 上一版规则是全文正则 `/listMusicSourcePlugins\(\s*\)\s*\.\s*length/`，
 * 目的是「不许拿 legacy 插件列表当唯一判据」。它在 R1 之后变得两头不讨好：
 * - **可以绕过**：把列表先取到局部变量（`const list = deps.plugins.listMusicSourcePlugins(); list.length > 0`）
 *   就再也匹配不上 —— 而这恰好就是修复后的正确写法；也就是说，
 *   只要把逻辑改写成同样形状的**错误**代码，规则一样抓不到；
 * - **可以误报**：正则读的是原始文本，注释里出现这段字符也会命中（AST 不会把注释当语法）。
 * 结论：那条规则已经从「守卫」退化成「文风检查」，奖励的是改写形状而不是正确语义。
 *
 * 所以这里换成语法树 + **一层局部变量展开**：
 * `if (!hasAnyRegistrySource)` 这种间接写法会被展开成它真正引用的两个注册表查询。
 * 于是下面两种回归都会被抓住，而正常重构（提取局部变量、抽成常量、调换 `&&` / `||`
 * 的写法只要等价）不会误伤：
 * - 判据只剩落雪运行时（`hasUsableMusicSource`）→ adbf257 的回归；
 * - 判据只剩 legacy 插件列表（`listMusicSourcePlugins`）→ R1 的反向回归。
 *
 * 语义（「两个都空才算没源」）本身仍由 `[NOSRC][R1]` 的行为用例钉住 —— 行为比文本可靠，
 * 静态断言只负责一件行为用例覆盖不到的事：**别把其中一个注册表整个删掉**。
 */
import ts from "typescript";

/** 局部变量展开的最大层数（当前实现 2 层够用：`hasAnyRegistrySource` → `legacyMusicSourcePlugins`） */
const MAX_INLINE_DEPTH = 4;

/** 守卫条件里实际引用到的名字（属性链取末段，局部变量已展开） */
export interface INoSourceGuard {
    /** 拦截条件的源码文本（原样，报错时给人看） */
    readonly conditionText: string;
    /** 展开局部变量之后，条件里引用到的名字集合 */
    readonly names: ReadonlySet<string>;
}

/**
 * 判断一个结点子树里是否包含 `throw new MediaSourceNoSourceError(...)`。
 *
 * @param node 子树根
 * @returns 是否包含
 */
function containsNoSourceThrow(node: ts.Node): boolean {
    let hit = false;
    const visit = (current: ts.Node): void => {
        if (hit) {
            return;
        }
        if (
            ts.isThrowStatement(current) &&
            current.expression !== undefined &&
            ts.isNewExpression(current.expression) &&
            ts.isIdentifier(current.expression.expression) &&
            current.expression.expression.text === "MediaSourceNoSourceError"
        ) {
            hit = true;
            return;
        }
        ts.forEachChild(current, visit);
    };
    visit(node);
    return hit;
}

/**
 * 找某个标识符在同一文件里的变量声明初始值（用于展开局部变量）。
 *
 * 只做「按名字找第一个带初始值的声明」这一件事：本文件作用域很浅，
 * 不需要真正的符号解析；找不到就当普通标识符处理（宁可漏展开，也不误判）。
 *
 * @param sourceFile 源文件
 * @param name 标识符
 * @returns 初始值表达式（没有则 `undefined`）
 */
function findInitializer(sourceFile: ts.SourceFile, name: string): ts.Expression | undefined {
    let found: ts.Expression | undefined;
    const visit = (node: ts.Node): void => {
        if (found) {
            return;
        }
        if (
            ts.isVariableDeclaration(node) &&
            ts.isIdentifier(node.name) &&
            node.name.text === name &&
            node.initializer !== undefined
        ) {
            found = node.initializer;
            return;
        }
        ts.forEachChild(node, visit);
    };
    visit(sourceFile);
    return found;
}

/**
 * 收集表达式引用到的名字。
 *
 * - 属性链（`deps.plugins.listMusicSourcePlugins`）取**末段**：注入点叫什么才是语义所在；
 *   同时继续往接收者方向走，这样 `legacyPls.length` 里的 `legacyPls` 也能被展开
 *   （只取末段会得到无意义的 `length`，把真正的数据来源吃掉）；
 * - 普通标识符：若同一文件里有它的变量声明，展开声明初始值（受 `depth` 限制）；
 * - 其余结点递归。
 *
 * 收集结果里会混进 `deps` / `plugins` / `length` 这类中间名 —— 无害：调用方只
 * `has()` 两个具体的查询名，多收几个名字不会造成误报。
 *
 * @param node 表达式结点
 * @param sourceFile 源文件
 * @param depth 还能展开几层
 * @param out 收集结果
 */
function collectNames(node: ts.Node, sourceFile: ts.SourceFile, depth: number, out: Set<string>): void {
    if (ts.isPropertyAccessExpression(node)) {
        out.add(node.name.text);
        collectNames(node.expression, sourceFile, depth, out);
        return;
    }
    if (ts.isIdentifier(node)) {
        const initializer = depth > 0 ? findInitializer(sourceFile, node.text) : undefined;
        if (initializer) {
            collectNames(initializer, sourceFile, depth - 1, out);
            return;
        }
        out.add(node.text);
        return;
    }
    ts.forEachChild(node, (child) => collectNames(child, sourceFile, depth, out));
}

/**
 * 抽出「①.5 无音源守卫」的判定条件。
 *
 * 定位方式是「包住 `throw new MediaSourceNoSourceError(...)` 的那个 `if`」——
 * 全文件只有这一处，位置变了也不影响（守卫挪到缓存之后照样能抽到）。
 *
 * @param sourceText `index.ts` 的源码
 * @param fileName 仅用于报错信息
 * @returns 条件文本 + 展开后的名字集合
 */
export function extractNoSourceGuard(sourceText: string, fileName = "media-source-index.ts"): INoSourceGuard {
    const sourceFile = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.ES2021, true);

    let located: ts.IfStatement | undefined;
    const visit = (node: ts.Node): void => {
        if (located) {
            return;
        }
        if (ts.isIfStatement(node) && containsNoSourceThrow(node.thenStatement)) {
            located = node;
            return;
        }
        ts.forEachChild(node, visit);
    };
    visit(sourceFile);

    const ifStatement = located;
    if (!ifStatement) {
        throw new Error(
            `${fileName} 里找不到「包住 throw new MediaSourceNoSourceError(...) 的 if」` +
                " —— 守卫被删掉或改了错误类型，先确认这是有意的",
        );
    }

    const names = new Set<string>();
    collectNames(ifStatement.expression, sourceFile, MAX_INLINE_DEPTH, names);
    return { conditionText: ifStatement.expression.getText(sourceFile), names };
}
