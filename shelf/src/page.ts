// The shelf page (TASTE.md): one card per app as a layered paper-cut stack, current build on
// top, the builds it replaced offset beneath. Server-rendered; the inline script only keeps it
// live (SSE) and turns timestamps into local relative times. No framework, no *.js files.

export type CardState = "install" | "installing" | "installed" | "opened" | "behind";

export type Card = {
  id: number;
  bundle: string;
  name: string;
  version: string;
  build: string;
  notes: string | null;
  createdAt: string;
  branch: string | null;
  commit: string | null;
  hasIcon: boolean;
  state: CardState;
  /** Bytes of the IPA served to the phone so far, and its size. */
  bytes: number;
  size: number;
  /** Builds of this app beneath the current one. */
  older: number;
  /** The newest build the phone has reported, when it is behind. */
  installed: string | null;
  behindMain: number | null;
  installUrl: string;
};

const esc = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** Typographic touches for notes (TASTE craft marks): …, ×, en dash, curly quotes. */
const typeset = (s: string): string =>
  s
    .replace(/\.\.\./g, "…")
    .replace(/(\d)\s?x\s?(\d)/g, "$1×$2")
    .replace(/(\d)-(\d)/g, "$1–$2")
    .replace(/(^|[\s(\[])"/g, "$1“")
    .replace(/"/g, "”")
    .replace(/(^|[\s(\[])'/g, "$1‘")
    .replace(/'/g, "’");

const MB = (n: number): string => (n / 1_000_000).toFixed(n < 10_000_000 ? 1 : 0);

export const relTime = (iso: string, nowMs = Date.now()): string => {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  const s = Math.max(0, Math.round((nowMs - t) / 1000));
  if (s < 45) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  return d === 1 ? "yesterday" : `${d} days ago`;
};

const exactTime = (iso: string): string => {
  const t = new Date(iso);
  return Number.isFinite(t.getTime()) ? `${t.toISOString().slice(0, 16).replace("T", " ")} UTC` : "";
};

const notesHtml = (notes: string | null): string => {
  if (!notes || !notes.trim()) return "";
  const lines = notes.split("\n").map((l) => l.trim()).filter(Boolean).slice(0, 40);
  const items = lines.map((l) => {
    const bullet = /^[-*•]\s+/.test(l);
    return { bullet, text: esc(typeset(l.replace(/^[-*•]\s+/, ""))) };
  });
  const render = (list: typeof items) =>
    list.map((i) => (i.bullet ? `<li>${i.text}</li>` : `<li class="p">${i.text}</li>`)).join("");
  const shown = items.slice(0, 5);
  const rest = items.slice(5);
  return `<ul class="notes">${render(shown)}</ul>${
    rest.length ? `<details><summary>${rest.length} more</summary><ul class="notes">${render(rest)}</ul></details>` : ""
  }`;
};

const action = (c: Card): string => {
  const install = (label: string, cls: string) =>
    `<a class="${cls}" href="${esc(c.installUrl)}">${label}</a>`;
  switch (c.state) {
    case "installing": {
      const pct = c.size > 0 ? Math.min(100, Math.round((c.bytes / c.size) * 100)) : 0;
      return `<div class="state"><span class="word">Installing…</span><span class="bytes">${MB(c.bytes)} of ${MB(c.size)} MB</span><span class="bar"><i style="width:${pct}%"></i></span></div>`;
    }
    case "installed":
    case "opened":
      return `<div class="state"><span class="word">${c.state === "opened" ? "Opened" : "Installed"}</span>${install("Install again", "again")}</div>`;
    case "behind":
      return `<div class="state"><span class="word signal">Behind</span>${install("Install", "btn")}</div>`;
    default:
      return `<div class="state"><span class="word signal dot">New</span>${install("Install", "btn")}</div>`;
  }
};

const card = (c: Card, nowMs: number): string => {
  const icon = c.hasIcon
    ? `<img class="icon" src="/b/${c.id}/icon.png" width="60" height="60" alt="">`
    : `<span class="icon ph" aria-hidden="true">${esc([...c.name][0] ?? "?")}</span>`;
  const meta = [
    `<time datetime="${esc(c.createdAt)}" title="${esc(exactTime(c.createdAt))}">${esc(relTime(c.createdAt, nowMs))}</time>`,
    c.branch ? `<span>${esc(c.branch)}</span>` : "",
    c.commit ? `<code>${esc(c.commit.slice(0, 7))}</code>` : "",
  ]
    .filter(Boolean)
    .join(`<span class="sep">·</span>`);
  const tells = [
    c.state === "behind" && c.installed ? `Phone has build ${esc(c.installed)}` : "",
    c.behindMain && c.behindMain > 0
      ? `main has ${c.behindMain} newer commit${c.behindMain === 1 ? "" : "s"}`
      : "",
  ].filter(Boolean);
  const under = Math.min(c.older, 2);
  return `<article class="app s-${c.state}" id="${esc(c.bundle)}" data-id="${c.id}" style="--under:${under}">
${under >= 2 ? '<div class="under u2"></div>' : ""}${under >= 1 ? '<div class="under u1"></div>' : ""}<div class="plane">
<div class="head">${icon}<div class="title"><h2>${esc(c.name)}</h2><p class="ver">${esc(c.version)} <span>(${esc(c.build)})</span></p><p class="meta">${meta}</p></div></div>
${action(c)}${tells.map((t) => `<p class="tell">${t}</p>`).join("")}${notesHtml(c.notes)}
</div></article>`;
};

export const renderCards = (cards: Card[], nowMs = Date.now()): string =>
  cards.length === 0
    ? `<section class="empty"><div class="under u1"></div><div class="plane"><h2>Nothing on the shelf yet</h2><p>An agent puts a finished build here with <code>airship drop App.ipa</code>. It shows up on this page, and your phone gets one notification for it.</p></div></section>`
    : cards.map((c) => card(c, nowMs)).join("\n");

/** Superellipse (n = 5) mask for a 60×60 icon: iOS's continuous corner, not a rounded rect. */
const squircle = (() => {
  const pts: string[] = [];
  for (let i = 0; i < 64; i++) {
    const t = (i / 64) * Math.PI * 2;
    const c = Math.cos(t);
    const s = Math.sin(t);
    const x = 30 + 30 * Math.sign(c) * Math.abs(c) ** (2 / 5);
    const y = 30 + 30 * Math.sign(s) * Math.abs(s) ** (2 / 5);
    pts.push(`${x.toFixed(1)} ${y.toFixed(1)}`);
  }
  const svg = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60'><path d='M${pts.join("L")}Z'/></svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
})();

const CSS = `
:root{--page:#16302b;--plane:#24453f;--edge:#2f5a50;--deep1:#1f3d37;--deep2:#1a3530;--sage:#8fae9a;--ink:#e6efe9;--signal:#f2b84b;--r:18px;color-scheme:dark}
*{box-sizing:border-box}
html{background:var(--page);-webkit-text-size-adjust:100%}
body{margin:0;background:var(--page);color:var(--ink);font:16px/1.4 -apple-system,BlinkMacSystemFont,"SF Pro Text",system-ui,sans-serif;-webkit-font-smoothing:antialiased;padding:max(20px,env(safe-area-inset-top)) max(16px,env(safe-area-inset-right)) max(40px,env(safe-area-inset-bottom)) max(16px,env(safe-area-inset-left))}
.wrap{max-width:560px;margin:0 auto}
header{display:flex;align-items:baseline;justify-content:space-between;margin:4px 2px 18px}
header h1{font-size:22px;font-weight:600;letter-spacing:-.01em;margin:0}
header .live{font-size:13px;color:var(--sage)}
header .live.off{color:var(--signal)}
.hint{font-size:14px;color:var(--sage);border:1px solid var(--edge);border-radius:12px;padding:10px 12px;margin:0 0 18px}
main{display:grid;gap:calc(22px + var(--gap-extra,0px))}
.app,.empty{position:relative;padding:0 calc(var(--under,1) * 6px) calc(var(--under,1) * 6px) 0;scroll-margin-top:16px}
.under{position:absolute;inset:0;border-radius:var(--r);background:var(--deep1);box-shadow:0 1px 0 rgba(0,0,0,.25)}
.under.u1{transform:translate(6px,6px);inset:0 calc(var(--under,1) * 6px) calc(var(--under,1) * 6px) 0}
.under.u2{transform:translate(12px,12px);inset:0 calc(var(--under,1) * 6px) calc(var(--under,1) * 6px) 0;background:var(--deep2)}
.plane{position:relative;background:var(--plane);border-radius:var(--r);padding:14px;box-shadow:inset 0 0 0 .5px var(--edge),0 10px 24px -12px rgba(0,0,0,.6),0 2px 4px rgba(0,0,0,.18);transition:transform .6s cubic-bezier(.2,.7,.2,1),box-shadow .6s}
.app:target .plane{box-shadow:inset 0 0 0 1px var(--sage),0 14px 30px -12px rgba(0,0,0,.7)}
.app.rise .plane{transform:translateY(-3px)}
.head{display:flex;gap:12px;align-items:center;min-width:0}
.icon{flex:none;width:60px;height:60px;display:block;background:var(--deep1);-webkit-mask:${squircle} center/100% 100%;mask:${squircle} center/100% 100%}
.icon.ph{display:grid;place-items:center;font-size:26px;font-weight:600;color:var(--sage);background:var(--edge)}
.title{min-width:0;flex:1}
h2{font-size:17px;font-weight:600;margin:0;line-height:1.25;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ver{margin:1px 0 0;font-size:15px;font-variant-numeric:tabular-nums;color:var(--ink)}
.ver span{color:var(--sage)}
.meta{margin:2px 0 0;font-size:13px;color:var(--sage);display:flex;flex-wrap:wrap;column-gap:6px;font-variant-numeric:tabular-nums;min-width:0}
.meta>*{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:100%}
.meta code,.empty code{font:12.5px ui-monospace,"SF Mono",Menlo,monospace}
.sep{opacity:.6}
.state{display:flex;align-items:center;gap:12px;margin:14px 0 0;min-height:44px;flex-wrap:wrap}
.word{font-size:15px;font-weight:600;color:var(--ink);margin-right:auto}
.word.signal{color:var(--signal)}
.word.dot::before{content:"";display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--signal);margin:0 7px 1px 0;vertical-align:middle}
.btn{display:inline-flex;align-items:center;justify-content:center;min-height:44px;min-width:112px;padding:0 22px;border-radius:12px;background:var(--ink);color:var(--page);font-weight:600;font-size:16px;text-decoration:none;-webkit-tap-highlight-color:transparent}
.btn:active{background:var(--sage)}
.again{display:inline-flex;align-items:center;min-height:44px;padding:0 4px;color:var(--sage);font-size:15px;text-decoration:none}
.bytes{font-size:13px;color:var(--sage);font-variant-numeric:tabular-nums}
.bar{flex-basis:100%;height:4px;border-radius:2px;background:var(--deep2);overflow:hidden}
.bar i{display:block;height:100%;background:var(--sage);transition:width .4s}
.tell{margin:10px 0 0;font-size:14px;color:var(--signal);font-variant-numeric:tabular-nums}
.notes{margin:12px 0 0;padding:12px 0 0;border-top:.5px solid var(--edge);list-style:none;font-size:14px;color:var(--ink)}
.notes li{position:relative;padding-left:14px;margin:0 0 4px;overflow-wrap:anywhere}
.notes li::before{content:"–";position:absolute;left:0;color:var(--sage)}
.notes li.p{padding-left:0}.notes li.p::before{content:none}
details{font-size:14px;color:var(--sage)}
details .notes{border:0;padding-top:4px;margin-top:0}
summary{cursor:pointer;min-height:32px;display:flex;align-items:center}
.empty h2{white-space:normal}
.empty p{margin:8px 0 0;color:var(--sage);font-size:15px}
@media (min-width:900px){body{padding-top:48px}}
@media (prefers-reduced-motion:reduce){.plane,.bar i{transition:none}.app.rise .plane{transform:none}}
`;

const SCRIPT = `
(()=>{const live=document.getElementById('live');
const rel=t=>{const s=Math.max(0,Math.round((Date.now()-t)/1e3));if(s<45)return'just now';const m=Math.round(s/60);if(m<60)return m+' min ago';const h=Math.round(m/60);if(h<24)return h+' h ago';const d=Math.round(h/24);return d===1?'yesterday':d+' days ago'};
const stamp=()=>{for(const el of document.querySelectorAll('time[datetime]')){const t=Date.parse(el.getAttribute('datetime'));if(!Number.isFinite(t))continue;el.textContent=rel(t);el.title=new Date(t).toLocaleString()}};
let busy=false,again=false;
const refresh=async()=>{if(busy){again=true;return}busy=true;try{const r=await fetch('/?fragment=1',{cache:'no-store'});if(r.ok){const before=new Map([...document.querySelectorAll('.app')].map(a=>[a.id,a.className]));document.querySelector('main').innerHTML=await r.text();for(const a of document.querySelectorAll('.app')){if(before.has(a.id)&&before.get(a.id)!==a.className){a.classList.add('rise');setTimeout(()=>a.classList.remove('rise'),900)}}stamp()}}catch{}busy=false;if(again){again=false;refresh()}};
const mb=n=>(n/1e6).toFixed(n<1e7?1:0);
if('EventSource'in window){const es=new EventSource('/events');
es.onopen=()=>{live.textContent='Live';live.classList.remove('off')};
es.onerror=()=>{live.textContent='Reconnecting…';live.classList.add('off')};
es.addEventListener('change',refresh);
es.addEventListener('progress',e=>{let d;try{d=JSON.parse(e.data)}catch{return}const a=document.querySelector('.app[data-id="'+d.id+'"]');if(!a||!a.classList.contains('s-installing')){refresh();return}const b=a.querySelector('.bytes');if(b)b.textContent=mb(d.bytes)+' of '+mb(d.size)+' MB';const i=a.querySelector('.bar i');if(i&&d.size>0)i.style.width=Math.min(100,Math.round(d.bytes/d.size*100))+'%'})}
stamp();setInterval(stamp,6e4);
document.addEventListener('visibilitychange',()=>{if(!document.hidden)refresh()})})();
`;

export const renderPage = (cards: Card[], opts: { safariHint: boolean; nowMs?: number }): string => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Shelf</title>
<meta name="color-scheme" content="dark">
<meta name="theme-color" content="#16302b">
<meta name="apple-mobile-web-app-title" content="Shelf">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<link rel="icon" href="/apple-touch-icon.png" type="image/png">
<style>${CSS}</style>
</head>
<body>
<div class="wrap">
<header><h1>Shelf</h1><span id="live" class="live">${cards.length} app${cards.length === 1 ? "" : "s"}</span></header>
${opts.safariHint ? '<p class="hint">Install links open only in Safari on the iPhone. Open this page there, or add it to the Home Screen from Safari.</p>' : ""}
<main>
${renderCards(cards, opts.nowMs)}
</main>
</div>
<script>${SCRIPT}</script>
</body>
</html>`;

/** Mobile Safari on an iPhone or iPad (not Chrome, Firefox or an in-app browser). */
export const isMobileSafari = (ua: string): boolean =>
  /iPhone|iPad|iPod/.test(ua) &&
  /Version\/[\d.]+.*Safari\//.test(ua) &&
  !/CriOS|FxiOS|EdgiOS|OPiOS|GSA\/|FBAN|Instagram/.test(ua);
