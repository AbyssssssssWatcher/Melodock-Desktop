/**
 * @file renderer/utils/default-cover.ts
 * @description 运行时生成「默认封面」的 data URL。
 *
 * 应用内的缺省封面由 `DefaultCover` 组件用 CSS 变量实时绘制；但系统媒体会话
 * （Windows 媒体浮层 / 通知栏）只接受图片地址，没法吃 CSS 变量。这里在
 * **切歌那一刻**按当前主题色用 canvas 画一张同款唱片图，再以 data URL 交给
 * `MediaMetadata` —— 依然是代码实时计算，而不是打包一张固定死色的图片。
 *
 * 结果按「主题色三元组」缓存：同一套主题下切一百首歌也只画一次。
 */

/** 缓存键（主题色变化即失效） */
let cachedKey = "";
/** 缓存的 data URL */
let cachedUrl = "";

/**
 * 读取主题变量。
 *
 * @param name CSS 变量名
 * @param fallback 变量缺失时的兜底（独立窗口可能没有主题系统）
 * @returns 颜色字符串
 */
function readVar(name: string, fallback: string): string {
    if (typeof document === "undefined") {
        return fallback;
    }
    const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    return value.length > 0 ? value : fallback;
}

/**
 * 生成缺省封面（512×512 唱片图）。
 *
 * @returns data URL；canvas 不可用时返回空串（调用方回退到不传 artwork）
 */
export function getDefaultCoverDataUrl(): string {
    if (typeof document === "undefined") {
        return "";
    }

    const accent = readVar("--primaryColor", "#2f9bff");
    const surface = readVar("--surfaceBg", "#ffffff");
    const soft = readVar("--cardHover", "#f2f3f5");
    const key = `${accent}|${surface}|${soft}`;
    if (key === cachedKey && cachedUrl) {
        return cachedUrl;
    }

    const size = 512;
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
        return "";
    }

    // 底板：surface → cardHover，左上再叠一层淡主色
    const base = ctx.createLinearGradient(0, 0, size, size);
    base.addColorStop(0, surface);
    base.addColorStop(1, soft);
    ctx.fillStyle = base;
    ctx.fillRect(0, 0, size, size);

    const glow = ctx.createRadialGradient(size * 0.16, size * 0.1, 0, size * 0.16, size * 0.1, size * 0.9);
    glow.addColorStop(0, accent);
    glow.addColorStop(1, "transparent");
    ctx.globalAlpha = 0.14;
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, size, size);
    ctx.globalAlpha = 1;

    const cx = size / 2;
    const cy = size / 2;
    const unit = size / 100;

    // 唱片盘面（主色 16% 叠在底板上）
    ctx.globalAlpha = 0.16;
    ctx.fillStyle = accent;
    ctx.beginPath();
    ctx.arc(cx, cy, 31 * unit, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalAlpha = 1;

    // 同心纹路
    ctx.strokeStyle = accent;
    ctx.globalAlpha = 0.26;
    ctx.lineWidth = Math.max(1, 0.6 * unit);
    [26.5, 22.5, 18.5].forEach((radius) => {
        ctx.beginPath();
        ctx.arc(cx, cy, radius * unit, 0, Math.PI * 2);
        ctx.stroke();
    });
    ctx.globalAlpha = 1;

    // 左上高光弧
    ctx.strokeStyle = "#ffffff";
    ctx.globalAlpha = 0.36;
    ctx.lineWidth = Math.max(1, 1.1 * unit);
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.arc(cx, cy, 31 * unit, -Math.PI * 0.7, -Math.PI * 0.26);
    ctx.stroke();
    ctx.globalAlpha = 1;

    // 中心标签
    ctx.fillStyle = accent;
    ctx.beginPath();
    ctx.arc(cx, cy, 10.5 * unit, 0, Math.PI * 2);
    ctx.fill();

    // 标签上的音符（符头 + 符杆 + 符尾）
    ctx.fillStyle = surface;
    ctx.strokeStyle = surface;
    ctx.lineWidth = 0.9 * unit;
    ctx.beginPath();
    ctx.ellipse(cx - 3 * unit, cy + 4.6 * unit, 3.4 * unit, 2.6 * unit, -0.18, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(cx - 0.6 * unit, cy + 4.4 * unit);
    ctx.lineTo(cx - 0.6 * unit, cy - 6.6 * unit);
    ctx.stroke();

    cachedKey = key;
    cachedUrl = canvas.toDataURL("image/png");
    return cachedUrl;
}
