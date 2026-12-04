import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "react-toastify";
import AppConfig from "@shared/app-config/renderer";
import useAppConfig from "@/hooks/useAppConfig";
import type { IAppConfig } from "@/types/app-config";
import { accentOf, luminanceOf } from "@renderer/core/theme";
import {
    GLASS_DEFAULTS,
    GLASS_LIMITS,
    resolveChromeEffect,
    type ChromeEffect,
} from "@renderer/components/glass/chrome-effect";
import "./index.scss";

/**
 * 预设主题色。
 *
 * 六个浅色主题（颜色偏浅，会用于背景填充，强调色自动加深一档）。
 *
 * ⚠️ 深色**不再**用预设色块：原来的「墨黑」会让强调色被混成近黑
 * （`accentOf` 从背景色派生），和用户要的「黑主红辅」不符。
 * 深色默认改成下面的「深色默认」按钮：清空 bgColor + `theme.mode = "dark"`，
 * 直接走 `DARK_TOKENS`（`--primaryColor: #ff4d4f` 红色描点）。
 */
const PRESET_COLORS: Array<{ name: string; value: string }> = [
    { name: "雾青", value: "#CFE7E1" },
    { name: "暖白", value: "#F9F8F7" },
    { name: "藕粉", value: "#F8C8C8" },
    { name: "米黄", value: "#EEEEAE" },
    { name: "黄绿", value: "#CDDC84" },
    { name: "草绿", value: "#A4BF58" },
];

/** 默认值（「恢复默认」用），与 default-app-config.ts 保持一致 */
const DEFAULTS = {
    bgColor: "",
    bgImage: "",
    bgImageBlur: 0,
    contentOpacity: 50,
    headerHeight: 56,
    headerBlur: 18,
    headerFeather: 28,
    barHeight: 123,
    barBlur: 18,
    barFeather: 26,
    queueOpacity: 88,
    queueBlur: 18,
    /** 顶栏 / 播放条效果：原模糊（默认） */
    chromeEffect: "blur" as ChromeEffect,
    glassBlur: GLASS_DEFAULTS.blur,
    glassSaturate: GLASS_DEFAULTS.saturate,
    glassRefraction: GLASS_DEFAULTS.refraction,
    glassPaper: GLASS_DEFAULTS.paper,
};

/**
 * 面板字段：本地状态为准，写入配置时同步更新。
 *
 * 为什么不能只用 useAppConfig：配置变更的广播只发给主窗口，
 * 皮肤窗口自己写进去的值收不回来 —— 表现就是"导入背景图之后，
 * 依赖它的滑杆一直停在禁用态，必须关掉重开"。自己记住就没这个问题。
 */
function useSkinField<K extends keyof IAppConfig>(key: K) {
    const [value, setValue] = useState(() => AppConfig.getConfig(key));
    const update = useCallback(
        (next: IAppConfig[K]) => {
            setValue(next);
            AppConfig.setConfig({ [key]: next } as IAppConfig);
        },
        [key],
    );
    return [value, update] as const;
}

/** 皮肤窗口的桥（打开/关闭），由 preload 注入 */
const skinWindow = (window as any)["@shared/skin-window"] as
    | { open: () => void; close: () => void }
    | undefined;

/**
 * 滑杆：拖动时只改本地状态，停下来才写配置。
 *
 * 直接每次 onChange 都写配置会让主进程不停写 config.json，
 * 拖一次滑杆几百次磁盘写入，明显卡顿。
 */
function useDebouncedValue(value: number, commit: (next: number) => void, delay = 140) {
    const [local, setLocal] = useState(value);
    const timer = useRef<ReturnType<typeof setTimeout>>();
    /** 外部值变化（比如点了「恢复默认」）时同步回来 */
    const lastCommitted = useRef(value);

    useEffect(() => {
        if (value !== lastCommitted.current) {
            lastCommitted.current = value;
            setLocal(value);
        }
    }, [value]);

    const onChange = (next: number) => {
        setLocal(next);
        clearTimeout(timer.current);
        timer.current = setTimeout(() => {
            lastCommitted.current = next;
            commit(next);
        }, delay);
    };

    useEffect(() => () => clearTimeout(timer.current), []);

    return [local, onChange] as const;
}

interface ISliderRowProps {
    label: string;
    hint?: string;
    value: number;
    min: number;
    max: number;
    step?: number;
    unit?: string;
    disabled?: boolean;
    onChange: (next: number) => void;
}

function SliderRow(props: ISliderRowProps) {
    const { label, hint, value, min, max, step = 1, unit = "", disabled, onChange } = props;
    return (
        <div className="skin-row" data-disabled={disabled}>
            <div className="skin-row--head">
                <span className="skin-row--label">{label}</span>
                <span className="skin-row--value">
                    {value}
                    {unit}
                </span>
            </div>
            <input
                className="skin-slider"
                type="range"
                min={min}
                max={max}
                step={step}
                value={value}
                disabled={disabled}
                onChange={(e) => onChange(Number(e.target.value))}
            />
            {hint ? <span className="skin-row--hint">{hint}</span> : null}
        </div>
    );
}

function Section(props: { title: string; children: React.ReactNode }) {
    return (
        <section className="skin-section">
            <h2 className="skin-section--title">{props.title}</h2>
            <div className="skin-section--body">{props.children}</div>
        </section>
    );
}

/** 单选组的一项 */
interface IOptionChipProps {
    label: string;
    hint?: string;
    active: boolean;
    onSelect: () => void;
}

/**
 * 单选胶囊（顶栏 / 播放条效果二选一）。
 *
 * 用 `<button>` 而不是原生 radio：面板里已经有一堆滑杆，
 * 两个大胶囊更好点，也便于把「原模糊 = 默认」直接写在副标题里。
 * `aria-pressed` 保留可访问性 —— 读屏会念出「已按下 / 未按下」。
 */
function OptionChip(props: IOptionChipProps) {
    const { label, hint, active, onSelect } = props;
    return (
        <button
            type="button"
            className="skin-option"
            aria-pressed={active}
            data-active={active}
            onClick={onSelect}
        >
            <span className="skin-option--label">{label}</span>
            {hint ? <span className="skin-option--hint">{hint}</span> : null}
        </button>
    );
}

/**
 * 皮肤设置窗口
 *
 * 独立于主窗口的 BrowserWindow：主窗口那边根本放不下这些控件，
 * 之前做成侧栏弹出层还会被内容区盖住。
 *
 * 所有改动实时写进配置，主窗口订阅配置变化后立刻重写 CSS 变量，所见即所得。
 */
export default function SkinSettingsPage() {
    /**
     * `?? ""` 不是多余：皮肤窗口读的是主进程 `syncConfig()` 的返回值，
     * 老版本的 config.json 可能压根没有这些 key。值一旦是 `undefined`，
     * 下面的 `bgColor.toLowerCase()` 会在首屏直接抛 TypeError ——
     * 整个面板白屏，什么都看不见。
     */
    const [rawBgColor, setBgColor] = useSkinField("theme.bgColor");
    const bgColor = rawBgColor ?? "";
    const [themeMode, setThemeMode] = useSkinField("theme.mode");
    const [bgImage, setBgImage] = useSkinField("theme.bgImage");
    const [sidebarAlpha, setSidebarAlpha] = useSkinField("theme.sidebarAlpha");
    /** 侧栏背景的模糊半径（px）；此前只有透明度，用户要能单独调毛玻璃强度 */
    const [sidebarBlur, setSidebarBlur] = useSkinField("theme.sidebarBlur");
    const bgImageBlur = Number(useAppConfig("theme.bgImageBlur") ?? 0);
    /** 内容卡片透明度：默认 50%（0 = 全透，100 = 不透） */
    const contentOpacity = Number(useAppConfig("theme.contentOpacity") ?? 50);

    const headerHeight = Number(useAppConfig("theme.headerHeight") ?? 56);
    const headerBlur = Number(useAppConfig("theme.headerBlur") ?? 18);
    const headerFeather = Number(useAppConfig("theme.headerFeather") ?? 28);

    const barHeight = Number(useAppConfig("theme.barHeight") ?? 123);
    const barBlur = Number(useAppConfig("theme.barBlur") ?? 18);
    const barFeather = Number(useAppConfig("theme.barFeather") ?? 26);

    const queueOpacity = Number(useAppConfig("theme.queueOpacity") ?? 88);
    const queueBlur = Number(useAppConfig("theme.queueBlur") ?? 18);

    /** 顶栏 / 播放条效果选择（默认「原模糊」） */
    const [chromeEffectRaw, setChromeEffect] = useSkinField("theme.chromeEffect");
    const chromeEffect = resolveChromeEffect(chromeEffectRaw);

    /**
     * 玻璃四参数也走 `useSkinField`，**不能**用 `useAppConfig`。
     *
     * 原因同上面 `useSkinField` 的注释：配置变更的广播只发给主窗口，
     * 皮肤窗口自己写进去的值收不回来。用 `useAppConfig` 读会出一个很迷惑的现象 ——
     * 点了「恢复默认」，主窗口的 `--md-glass-blur` 已经回到 8px，
     * 但滑杆还停在用户拖到的 20（UI 与真实值不一致，用户以为没生效）。
     */
    const [glassBlurRaw, setGlassBlur] = useSkinField("theme.glassBlur");
    const [glassSaturateRaw, setGlassSaturate] = useSkinField("theme.glassSaturate");
    const [glassRefractionRaw, setGlassRefraction] = useSkinField("theme.glassRefraction");
    const [glassPaperRaw, setGlassPaper] = useSkinField("theme.glassPaper");

    const glassBlur = Number(glassBlurRaw ?? GLASS_DEFAULTS.blur);
    const glassSaturate = Number(glassSaturateRaw ?? GLASS_DEFAULTS.saturate);
    const glassRefraction = Number(glassRefractionRaw ?? GLASS_DEFAULTS.refraction);
    const glassPaper = Number(glassPaperRaw ?? GLASS_DEFAULTS.paper);

    const [blurLocal, setBlurLocal] = useDebouncedValue(headerBlur, (v) =>
        AppConfig.setConfig({ "theme.headerBlur": v }),
    );
    const [headerFeatherLocal, setHeaderFeatherLocal] = useDebouncedValue(headerFeather, (v) =>
        AppConfig.setConfig({ "theme.headerFeather": v }),
    );
    const [headerHeightLocal, setHeaderHeightLocal] = useDebouncedValue(headerHeight, (v) =>
        AppConfig.setConfig({ "theme.headerHeight": v }),
    );
    const [barBlurLocal, setBarBlurLocal] = useDebouncedValue(barBlur, (v) =>
        AppConfig.setConfig({ "theme.barBlur": v }),
    );
    const [barFeatherLocal, setBarFeatherLocal] = useDebouncedValue(barFeather, (v) =>
        AppConfig.setConfig({ "theme.barFeather": v }),
    );
    const [barHeightLocal, setBarHeightLocal] = useDebouncedValue(barHeight, (v) =>
        AppConfig.setConfig({ "theme.barHeight": v }),
    );
    const [queueOpacityLocal, setQueueOpacityLocal] = useDebouncedValue(queueOpacity, (v) =>
        AppConfig.setConfig({ "theme.queueOpacity": v }),
    );
    const [queueBlurLocal, setQueueBlurLocal] = useDebouncedValue(queueBlur, (v) =>
        AppConfig.setConfig({ "theme.queueBlur": v }),
    );
    const [bgBlurLocal, setBgBlurLocal] = useDebouncedValue(bgImageBlur, (v) =>
        AppConfig.setConfig({ "theme.bgImageBlur": v }),
    );
    const [contentOpacityLocal, setContentOpacityLocal] = useDebouncedValue(contentOpacity, (v) =>
        AppConfig.setConfig({ "theme.contentOpacity": v }),
    );
    const [sidebarAlphaLocal, setSidebarAlphaLocal] = useDebouncedValue(
        Number(sidebarAlpha ?? 34),
        setSidebarAlpha,
    );
    const [sidebarBlurLocal, setSidebarBlurLocal] = useDebouncedValue(
        Number(sidebarBlur ?? 26),
        setSidebarBlur,
    );

    /**
     * 玻璃四个参数。滑杆与其它项同一套「先改本地、停下来再写配置」的节奏：
     * 每次 onChange 直接写配置会让主进程疯狂写 config.json（拖一次几百次磁盘写），
     * 而 140ms 的去抖在主窗口那边看起来仍然是「拖到哪儿就变到哪儿」。
     *
     * ⚠️ 折射强度也走配置（不直接改 DOM）：它喂的是 SVG 的 `scale` 属性，
     * 只有主窗口的 `LiquidGlassDefs` 拿到新配置才会重渲染 `<filter>`。
     */
    const [glassBlurLocal, setGlassBlurLocal] = useDebouncedValue(glassBlur, setGlassBlur);
    const [glassSaturateLocal, setGlassSaturateLocal] = useDebouncedValue(
        glassSaturate,
        setGlassSaturate,
    );
    const [glassRefractionLocal, setGlassRefractionLocal] = useDebouncedValue(
        glassRefraction,
        setGlassRefraction,
    );
    const [glassPaperLocal, setGlassPaperLocal] = useDebouncedValue(glassPaper, setGlassPaper);

    /**
     * 面板自己的强调色也跟着主题走。
     *
     * 皮肤窗口是个独立 BrowserWindow，跟主窗口的 CSS 变量不共享，
     * 这里单独算一次：选了主题色就用派生出来的强调色，没选就用默认绿。
     */
    useEffect(() => {
        const isDark = bgColor ? luminanceOf(bgColor) < 0.42 : false;
        const accent = bgColor ? accentOf(bgColor, isDark) : "#1ed760";
        document.documentElement.style.setProperty("--skinAccent", accent);
    }, [bgColor]);

    /** 当前底色是否等于某个预设 */
    const presetActive = useMemo(
        () => PRESET_COLORS.find((item) => item.value.toLowerCase() === bgColor.toLowerCase()),
        [bgColor],
    );

    const pickBackgroundImage = async () => {
        try {
            /**
             * 这里**必须**动态 import，不能放在文件顶部。
             *
             * `@shared/utils/renderer` 在模块顶层就 `window["@shared/utils"]` 解构一次
             * （见该文件 `export const { fs: fsUtil, … } = utils`）。万一 preload 没注入
             * （构建产物缺 `preload.js` / 桥被禁用），那句解构会抛
             * `TypeError: Cannot read properties of undefined (reading 'fs')`，
             * 而它又是**模块初始化**阶段抛的 —— 整个面板 bundle 直接崩掉，一片白。
             *
             * 动态 import 把这一步推迟到「用户真的点了导入」，
             * 失败也只退化成一条 toast，不会连累整个面板。
             */
            const { dialogUtil } = await import("@shared/utils/renderer");
            const result = await dialogUtil.showOpenDialog({
                title: "选择背景图",
                buttonLabel: "使用",
                filters: [{ extensions: ["jpg", "jpeg", "png", "webp", "gif"], name: "图片" }],
            });
            if (result.canceled || !result.filePaths?.[0]) {
                return;
            }
            const filePath = result.filePaths[0].replace(/\\/g, "/");
            setBgImage(`file:///${filePath}`);
            toast.success("背景图已更新");
        } catch (e) {
            toast.error(`选择失败：${(e as Error)?.message ?? "未知错误"}`);
        }
    };

    const resetAll = () => {
        setBgColor("");
        setThemeMode("light");
        setBgImage("");
        setChromeEffect(DEFAULTS.chromeEffect);
        /**
         * 玻璃四参数必须逐个走 setter：只写 `AppConfig.setConfig` 的话，
         * 皮肤窗口读不回新值，滑杆会停在用户拖到的位置（见上面 `useSkinField` 的注释）。
         */
        setGlassBlur(DEFAULTS.glassBlur);
        setGlassSaturate(DEFAULTS.glassSaturate);
        setGlassRefraction(DEFAULTS.glassRefraction);
        setGlassPaper(DEFAULTS.glassPaper);
        AppConfig.setConfig({
            "theme.bgColor": DEFAULTS.bgColor,
            "theme.bgImage": DEFAULTS.bgImage,
            "theme.bgImageBlur": DEFAULTS.bgImageBlur,
            "theme.contentOpacity": DEFAULTS.contentOpacity,
            "theme.headerHeight": DEFAULTS.headerHeight,
            "theme.headerBlur": DEFAULTS.headerBlur,
            "theme.headerFeather": DEFAULTS.headerFeather,
            "theme.barHeight": DEFAULTS.barHeight,
            "theme.barBlur": DEFAULTS.barBlur,
            "theme.barFeather": DEFAULTS.barFeather,
            "theme.queueOpacity": DEFAULTS.queueOpacity,
            "theme.queueBlur": DEFAULTS.queueBlur,
            // 「恢复默认」也要把效果切回原模糊，否则用户会以为默认值变了
            "theme.chromeEffect": DEFAULTS.chromeEffect,
            "theme.glassBlur": DEFAULTS.glassBlur,
            "theme.glassSaturate": DEFAULTS.glassSaturate,
            "theme.glassRefraction": DEFAULTS.glassRefraction,
            "theme.glassPaper": DEFAULTS.glassPaper,
        });
        toast.success("已恢复默认外观");
    };

    return (
        <div className="skin-page">
            {/* 标题栏：整条可拖动窗口，按钮单独排除 */}
            <header className="skin-titlebar">
                <span className="skin-titlebar--title">皮肤设置</span>
                <button
                    type="button"
                    className="skin-titlebar--close"
                    title="关闭"
                    onClick={() => skinWindow?.close()}
                >
                    ✕
                </button>
            </header>

            <div className="skin-content">
                <p className="skin-tip">改动会立即生效，主窗口实时更新。</p>

                <Section title="主题">
                    <div className="skin-swatches">
                        {PRESET_COLORS.map((item) => (
                            <button
                                key={item.value}
                                type="button"
                                className="skin-swatch"
                                title={item.name}
                                data-active={presetActive?.value === item.value}
                                style={{ backgroundColor: item.value }}
                                onClick={() => setBgColor(item.value)}
                            >
                                {presetActive?.value === item.value ? "✓" : ""}
                            </button>
                        ))}
                        <label className="skin-swatch skin-swatch--custom" title="自定义颜色">
                            <input
                                type="color"
                                value={bgColor || "#EEF2F8"}
                                onChange={(e) => setBgColor(e.target.value)}
                            />
                            <span>＋</span>
                        </label>
                    </div>
                    <div className="skin-default-row">
                        <button
                            type="button"
                            className="skin-link"
                            data-active={!bgColor && themeMode !== "dark"}
                            onClick={() => {
                                setBgColor("");
                                setThemeMode("light");
                            }}
                        >
                            默认主题（白底蓝）
                        </button>
                        <button
                            type="button"
                            className="skin-link"
                            data-active={!bgColor && themeMode === "dark"}
                            onClick={() => {
                                setBgColor("");
                                setThemeMode("dark");
                            }}
                        >
                            深色默认（黑底红）
                        </button>
                    </div>
                    <p className="skin-row--hint">
                        主题色同时决定按钮、选中项、复选框的强调色；选深色会自动切成暗色模式（文字转白、卡片转灰黑）。
                    </p>
                </Section>

                <Section title="背景图">
                    <div className="skin-inline">
                        <button type="button" className="skin-btn" onClick={pickBackgroundImage}>
                            导入图片
                        </button>
                        <button
                            type="button"
                            className="skin-btn skin-btn--ghost"
                            disabled={!bgImage}
                            onClick={() => {
                                setBgImage("");
                                toast.success("已移除背景图");
                            }}
                        >
                            移除
                        </button>
                    </div>
                    <p className="skin-hint">
                        {bgImage ? `当前：${bgImage.split("/").pop()}` : "未设置背景图"}
                    </p>
                    <SliderRow
                        label="背景图模糊"
                        value={bgBlurLocal}
                        min={0}
                        max={40}
                        unit="px"
                        disabled={!bgImage}
                        onChange={setBgBlurLocal}
                        hint="背景图会铺满整个窗口，比例不一致时裁掉边缘而不是拉伸"
                    />
                    <SliderRow
                        label="内容卡片透明度"
                        value={contentOpacityLocal}
                        min={0}
                        max={100}
                        unit="%"
                        onChange={setContentOpacityLocal}
                        hint="数值越低越透（默认 50%）；没有背景图时调它也能看到主题底色/渐变透上来"
                    />
                    <SliderRow
                        label="侧栏透明度"
                        value={sidebarAlphaLocal}
                        min={0}
                        max={100}
                        unit="%"
                        onChange={setSidebarAlphaLocal}
                        hint="想看清背景图就往下调；调到 0 只剩一层毛玻璃"
                    />
                    <SliderRow
                        label="侧栏模糊"
                        value={sidebarBlurLocal}
                        min={0}
                        max={40}
                        unit="px"
                        onChange={setSidebarBlurLocal}
                        hint="左侧栏背景的毛玻璃强度：调到 0 是清晰半透明，调高更糊"
                    />
                    <SliderRow
                        label="播放队列透明度"
                        value={queueOpacityLocal}
                        min={0}
                        max={100}
                        unit="%"
                        onChange={setQueueOpacityLocal}
                        hint="播放队列面板（右下角播放列表）的不透明度；浅色主题下是白透、深色下是黑透"
                    />
                    <SliderRow
                        label="播放队列模糊"
                        value={queueBlurLocal}
                        min={0}
                        max={40}
                        unit="px"
                        onChange={setQueueBlurLocal}
                        hint="调到 0 就是一块纯色半透明，调高才有磨砂质感"
                    />
                </Section>

                <Section title="顶栏与播放条效果">
                    <div className="skin-options">
                        <OptionChip
                            label="原模糊效果"
                            hint="默认，与改动前完全一致"
                            active={chromeEffect === "blur"}
                            onSelect={() => setChromeEffect("blur" as ChromeEffect)}
                        />
                        <OptionChip
                            label="玻璃折射效果"
                            hint="纸色 + 折射，参数可调"
                            active={chromeEffect === "glass"}
                            onSelect={() => setChromeEffect("glass" as ChromeEffect)}
                        />
                    </div>
                    <p className="skin-row--hint">
                        顶栏和播放条共用这一个开关。选「原模糊」时不铺纸色、不做折射，
                        只有原来那两层磨砂；选「玻璃折射」后才由下面四个参数控制。
                    </p>

                    {/* 玻璃参数只在玻璃模式下有意义，切回原模糊时置灰（值仍保留） */}
                    <SliderRow
                        label="模糊强度"
                        value={glassBlurLocal}
                        min={GLASS_LIMITS.blur.min}
                        max={GLASS_LIMITS.blur.max}
                        unit="px"
                        disabled={chromeEffect !== "glass"}
                        onChange={setGlassBlurLocal}
                        hint="整条外壳的磨砂强度；0 = 完全清晰，数值越大越像厚玻璃"
                    />
                    <SliderRow
                        label="饱和度"
                        value={glassSaturateLocal}
                        min={GLASS_LIMITS.saturate.min}
                        max={GLASS_LIMITS.saturate.max}
                        step={0.1}
                        disabled={chromeEffect !== "glass"}
                        onChange={setGlassSaturateLocal}
                        hint="1.0 = 不改色彩；调高会让玻璃后的封面更艳，更像「透过玻璃看」"
                    />
                    <SliderRow
                        label="折射强度"
                        value={glassRefractionLocal}
                        min={GLASS_LIMITS.refraction.min}
                        max={GLASS_LIMITS.refraction.max}
                        unit="px"
                        disabled={chromeEffect !== "glass"}
                        onChange={setGlassRefractionLocal}
                        hint="SVG 噪声位移场的 scale；0 = 没有起伏，14 是调好的档位，24 会明显扭曲"
                    />
                    <SliderRow
                        label="纸色不透明度"
                        value={glassPaperLocal}
                        min={GLASS_LIMITS.paper.min}
                        max={GLASS_LIMITS.paper.max}
                        unit="%"
                        disabled={chromeEffect !== "glass"}
                        onChange={setGlassPaperLocal}
                        hint="顶栏用该值，播放条更实一档（按钮和进度要压得住背景）；100% 就是一块实面"
                    />
                </Section>

                <Section title="顶栏">
                    <SliderRow
                        label="高度"
                        value={headerHeightLocal}
                        min={40}
                        max={80}
                        unit="px"
                        onChange={setHeaderHeightLocal}
                    />
                    <SliderRow
                        label="模糊程度"
                        value={blurLocal}
                        min={0}
                        max={40}
                        unit="px"
                        onChange={setBlurLocal}
                        hint="实际会再叠一层 5 倍强度的加重层，所以 18 已经很明显"
                    />
                    <SliderRow
                        label="边缘羽化"
                        value={headerFeatherLocal}
                        min={0}
                        max={100}
                        unit="%"
                        onChange={setHeaderFeatherLocal}
                        hint="占顶栏高度的百分比，越大过渡越宽"
                    />
                </Section>

                <Section title="播放栏">
                    <SliderRow
                        label="高度"
                        value={barHeightLocal}
                        min={96}
                        max={200}
                        unit="px"
                        onChange={setBarHeightLocal}
                        hint="低于 96px 会把进度条挤出去"
                    />
                    <SliderRow
                        label="模糊程度"
                        value={barBlurLocal}
                        min={0}
                        max={40}
                        unit="px"
                        onChange={setBarBlurLocal}
                    />
                    <SliderRow
                        label="边缘羽化"
                        value={barFeatherLocal}
                        min={0}
                        max={100}
                        unit="%"
                        onChange={setBarFeatherLocal}
                    />
                </Section>

                <div className="skin-footer">
                    <button type="button" className="skin-btn skin-btn--ghost" onClick={resetAll}>
                        恢复默认
                    </button>
                </div>
            </div>
        </div>
    );
}
