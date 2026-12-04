// 一次性排查：ptlogin 出码 + 轮询，逐项试「哪个请求头导致 403」
const UA =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const APPID = "716027609";
const CONNECT = "100497308";
const JUMP = "https://graph.qq.com/oauth2.0/login_jump";

const hash33 = (input, seed = 0) => {
    let hash = seed;
    for (let i = 0; i < input.length; i += 1) hash = (hash + ((hash << 5) + hash) + input.charCodeAt(i)) & 0xffffffff;
    return hash & 0x7fffffff;
};

const qrUrl = new URL("https://xui.ptlogin2.qq.com/ssl/ptqrshow");
qrUrl.search = new URLSearchParams({
    appid: APPID, e: "2", l: "M", s: "3", d: "72", v: "4", t: String(Math.random()),
    daid: "383", pt_3rd_aid: CONNECT, u1: JUMP,
}).toString();

const qr = await fetch(qrUrl, {
    headers: { "User-Agent": UA, Referer: "https://y.qq.com/", Accept: "image/png,image/*;q=0.8,*/*;q=0.5" },
    redirect: "manual",
});
const setCookie = qr.headers.getSetCookie?.() ?? [];
const qrsig = (setCookie.find((c) => c.startsWith("qrsig=")) ?? "").split(";")[0].slice(6);
console.log("qr status", qr.status, "bytes", (await qr.arrayBuffer()).byteLength, "qrsig?", Boolean(qrsig), "setCookie", setCookie);

const pollUrl = new URL("https://xui.ptlogin2.qq.com/ssl/ptqrlogin");
pollUrl.search = new URLSearchParams({
    u1: JUMP, from_ui: "1", aid: APPID, daid: "383", pt_3rd_aid: CONNECT,
    ptqrtoken: String(hash33(qrsig, 0)),
}).toString();

const variants = [
    { name: "只有 qrsig + Referer xui", headers: { Cookie: `qrsig=${qrsig}`, Referer: "https://xui.ptlogin2.qq.com/" } },
    { name: "+ Origin y.qq.com（疑点）", headers: { Cookie: `qrsig=${qrsig}`, Referer: "https://xui.ptlogin2.qq.com/", Origin: "https://y.qq.com" } },
    { name: "Referer 也是 y.qq.com", headers: { Cookie: `qrsig=${qrsig}`, Referer: "https://y.qq.com/", Origin: "https://y.qq.com" } },
    { name: "不带 Referer", headers: { Cookie: `qrsig=${qrsig}` } },
];

for (const v of variants) {
    const res = await fetch(pollUrl, {
        headers: { "User-Agent": UA, Accept: "*/*", ...v.headers },
        redirect: "manual",
    });
    console.log(v.name, "→", res.status, (await res.text()).slice(0, 160).replace(/\n/g, " "));
}
