// 排查第三轮：确认 ptqrtoken 用的是哪个 hash33 变体
const UA =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const APPID = "716027609";
const CONNECT = "100497308";
const JUMP = "https://graph.qq.com/oauth2.0/login_jump";

/** 现在仓库里那一版：h += (h << 5) + h + c（多了一个 h） */
const hashExtra = (input, seed = 0) => {
    let hash = seed;
    for (let i = 0; i < input.length; i += 1) hash = (hash + ((hash << 5) + hash) + input.charCodeAt(i)) & 0xffffffff;
    return hash & 0x7fffffff;
};
/** QQ 页面里那一版：h += (h << 5) + c */
const hashCanonical = (input, seed = 0) => {
    let hash = seed;
    for (let i = 0; i < input.length; i += 1) hash = (hash + (hash << 5) + input.charCodeAt(i)) & 0xffffffff;
    return hash & 0x7fffffff;
};

const jar = new Map();
const keep = (res) => {
    for (const entry of res.headers.getSetCookie?.() ?? []) {
        const [pair] = entry.split(";");
        const at = pair.indexOf("=");
        if (at > 0) jar.set(pair.slice(0, at), pair.slice(at + 1));
    }
};
const cookieHeader = () => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");

const qrUrl = new URL("https://xui.ptlogin2.qq.com/ssl/ptqrshow");
qrUrl.search = new URLSearchParams({
    appid: APPID, e: "2", l: "M", s: "3", d: "72", v: "4", t: String(Math.random()),
    daid: "383", pt_3rd_aid: CONNECT, u1: JUMP,
}).toString();
const qr = await fetch(qrUrl, {
    headers: { "User-Agent": UA, Referer: "https://xui.ptlogin2.qq.com/", Accept: "image/png,image/*;q=0.8,*/*;q=0.5" },
    redirect: "manual",
});
keep(qr);
const qrsig = jar.get("qrsig") ?? "";
console.log("qrsig len", qrsig.length);
console.log("token extra    ", hashExtra(qrsig, 0));
console.log("token canonical", hashCanonical(qrsig, 0));

for (const [name, token] of [["extra", hashExtra(qrsig, 0)], ["canonical", hashCanonical(qrsig, 0)]]) {
    const pollUrl = new URL("https://xui.ptlogin2.qq.com/ssl/ptqrlogin");
    pollUrl.search = new URLSearchParams({
        u1: JUMP, from_ui: "1", aid: APPID, daid: "383", pt_3rd_aid: CONNECT, ptqrtoken: String(token),
    }).toString();
    const res = await fetch(pollUrl, {
        headers: { "User-Agent": UA, Accept: "*/*", Referer: "https://xui.ptlogin2.qq.com/", Cookie: cookieHeader() },
        redirect: "manual",
    });
    console.log(name, "→", res.status, (await res.text()).slice(0, 120));
}
