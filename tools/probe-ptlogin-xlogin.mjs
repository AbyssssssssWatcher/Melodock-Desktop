// 排查第二轮：先走 xlogin 拿 pt_login_sig，再出码、再轮询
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

const jar = new Map();
const keep = (res) => {
    for (const entry of res.headers.getSetCookie?.() ?? []) {
        const [pair] = entry.split(";");
        const at = pair.indexOf("=");
        if (at > 0) jar.set(pair.slice(0, at), pair.slice(at + 1));
    }
};
const cookieHeader = () => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");

const xlogin = new URL("https://xui.ptlogin2.qq.com/cgi-bin/xlogin");
xlogin.search = new URLSearchParams({
    appid: APPID, daid: "383", style: "33", login_text: "登录",
    hide_title_bar: "1", hide_border: "1", target: "self", s_url: JUMP, pt_3rd_aid: CONNECT,
}).toString();
const xres = await fetch(xlogin, { headers: { "User-Agent": UA, Referer: "https://y.qq.com/" } });
keep(xres);
console.log("xlogin", xres.status, "cookies", [...jar.keys()]);

const qrUrl = new URL("https://xui.ptlogin2.qq.com/ssl/ptqrshow");
qrUrl.search = new URLSearchParams({
    appid: APPID, e: "2", l: "M", s: "3", d: "72", v: "4", t: String(Math.random()),
    daid: "383", pt_3rd_aid: CONNECT, u1: JUMP,
}).toString();
const qr = await fetch(qrUrl, {
    headers: { "User-Agent": UA, Referer: xlogin.toString(), Accept: "image/png,image/*;q=0.8,*/*;q=0.5", Cookie: cookieHeader() },
    redirect: "manual",
});
keep(qr);
const png = await qr.arrayBuffer();
const qrsig = jar.get("qrsig") ?? "";
console.log("ptqrshow", qr.status, png.byteLength, "bytes, qrsig len", qrsig.length, "cookies", [...jar.keys()]);

const pollUrl = new URL("https://xui.ptlogin2.qq.com/ssl/ptqrlogin");
pollUrl.search = new URLSearchParams({
    u1: JUMP, from_ui: "1", aid: APPID, daid: "383", pt_3rd_aid: CONNECT, ptqrtoken: String(hash33(qrsig, 0)),
}).toString();
const poll = await fetch(pollUrl, {
    headers: { "User-Agent": UA, Accept: "*/*", Referer: xlogin.toString(), Cookie: cookieHeader() },
    redirect: "manual",
});
console.log("ptqrlogin", poll.status, (await poll.text()).slice(0, 200));
