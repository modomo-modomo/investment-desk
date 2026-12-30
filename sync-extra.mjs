#!/usr/bin/env node
/**
 * Yahoo Finance + Nasdaq 辅助数据 → live-extra.js
 *  1) 与 Wind 逐票交叉校验（14 只）
 *  2) 补 Wind 缺口（BTC / 11 个板块 ETF / 标普量能）
 *  3) 当日真实财报日历（Nasdaq 单一日历口径，避免跨源错配）
 *     - 盘前表：今日盘前披露；盘后表：昨日盘后披露
 *     - 预测与实际 EPS 取自同一行，保证 surprise 自洽
 *     - 盘前/盘后股价反应取 Yahoo quote
 *  4) 覆盖标的的"下次财报日"（Yahoo calendarEvents）→ 强制跟踪业绩发布日
 * 用法：node sync-extra.mjs
 */
import { writeFileSync, readFileSync, existsSync } from "node:fs";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";
/* 2026-12-18: Nasdaq API 开始拒绝带 "Chrome/120.0 Safari/537.36" 的长 UA（fetch failed），
   短 UA 实测 200。只在两个 Nasdaq 端点覆盖 UA，Yahoo/Eastmoney 仍用默认 UA。 */
const UA_NASDAQ = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36";
/* 日期按美东时区自动推算，云端定时运行不需要人工传入。
 * 北京 20:30 → 美东当天 07:30：pre=今天、post=昨天（完整）
 * 北京 07:30 → 美东当天 18:30：pre=今天（可回填收盘）、post=昨天 */
const etDate = (off = 0) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date(Date.now() + off * 86400e3));
/* 周末回退：周六/周日运行时 Nasdaq 日历是空的（周六盘前=无、周日凌晨=无），
   自动回退到最近交易日，保证周六盘前→周五盘前、周日→周五盘前/周四盘后；
   工作日行为不变（etDate 本身就是工作日） */
const lastWD = (iso) => {
  const d = new Date(iso + "T12:00:00Z");
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6) d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
};
const TODAY = process.env.RPT_PRE || lastWD(etDate(0));    // 今日（盘前披露）
const YEST = process.env.RPT_POST || (() => {
  const p = lastWD(etDate(-1));
  return p >= TODAY ? lastWD(new Date(Date.parse(TODAY) - 864e5).toISOString().slice(0, 10)) : p;
})(); // 昨日（盘后披露），周末兜底再退一天
/* 当前美东小时（0-23）：判断「今天这根日线到底收没收盘」，避免把盘中半根 bar 当作收盘价 */
const ET_HOUR = +new Intl.DateTimeFormat("en-GB", { timeZone: "America/New_York", hour: "2-digit", hour12: false }).format(new Date());
const ET_TODAY = etDate(0);

/* ---------------- 公司中文资料（行业 + 一句话简介） ----------------
   Nasdaq company-profile 是英文 → 谷歌翻译转中文，落盘 company-zh.json 永久缓存；
   每轮最多新取 120 家，避免拖慢整体同步；取不到的回落英文原文。 */
const SEC_ZH = {
  "Semiconductors":"半导体","Semiconductor Equipment & Materials":"半导体设备","EDP Services":"软件与数据服务",
  "Computer Manufacturing":"计算机硬件","Computer Software: Prepackaged Software":"基础软件","Computer Software: Programming, Data Processing":"数据与算力服务",
  "Industrial Machinery/Components":"工业机械","Electrical Products":"电气设备","Building Products":"建材","Engineering & Construction":"工程建筑",
  "Biotechnology: Biological Products (No Diagnostic Substances)":"生物制品","Biotechnology: Pharmaceutical Preparations":"创新药","Medical/Dental Instruments":"医疗器械","Medical Specialities":"医疗服务",
  "Broadcasting":"传媒/广播","Telecommunications Equipment":"通信设备","Telecommunications":"电信运营",
  "Major Banks":"大型银行","Commercial Banks":"商业银行","Finance: Consumer Services":"消费金融","Investment Managers":"资产管理","Property-Casualty Insurers":"财产险",
  "Oil & Gas Production":"油气开采","Oilfield Services/Equipment":"油服设备","Electric Utilities: Central":"电力公用","Natural Gas Distribution":"燃气公用",
  "Retail: Specialty":"专业零售","Retail: Food Chains":"食品零售","Restaurants":"餐饮","Apparel":"服装","Package Goods/Cosmetics":"日化",
  "Aerospace":"航空航天","Military/Government/Technical":"国防军工","Auto Manufacturing":"汽车整车","Metal Fabrications":"金属加工",
  "Real Estate":"房地产","Transportation":"交通运输","Air Freight/Delivery Services":"航空货运","Advertising":"广告营销",
};
let ZH = {};
try { ZH = JSON.parse(readFileSync("company-zh.json", "utf8")); } catch {}
if (!ZH || typeof ZH !== "object" || Array.isArray(ZH)) ZH = {};
const zhSave = () => writeFileSync("company-zh.json", JSON.stringify(ZH, null, 1));

async function translateEn(text) {
  try {
    const q = encodeURIComponent(String(text).slice(0, 600));
    const r = await fetch("https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=zh-CN&dt=t&q=" + q,
      { headers: { "User-Agent": UA, Referer: "https://translate.google.com/" } });
    if (!r.ok) return null;
    const j = await r.json();
    const t = j && j[0] && j[0].map((x) => x[0]).join("");
    return t ? t.trim() : null;
  } catch { return null; }
}

async function companyZh(sym) { return ZH[sym] || null; }

/* 抓单家公司资料：主源 Yahoo assetProfile（industry + longBusinessSummary），备源 Nasdaq company-profile */
async function fetchZh(sym) {
  let ind = "", raw = "";
  try {
    const u = `https://query1.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(sym)}?modules=assetProfile&crumb=${encodeURIComponent(CRUMB)}`;
    const j = await jget(u, { cookie: COOKIE });
    const p = j?.quoteSummary?.result?.[0]?.assetProfile || {};
    ind = p.industry || p.sector || "";
    raw = String(p.longBusinessSummary || "").replace(/\s+/g, " ").trim().slice(0, 300);
  } catch {}
  if (!ind && !raw) {
    try {
      const r = await fetch("https://api.nasdaq.com/api/company/" + encodeURIComponent(sym) + "/company-profile",
        { headers: { "User-Agent": UA, Accept: "application/json" } });
      const d = (await r.json())?.data;
      const g = (k) => (d && d[k] && d[k].value) || "";
      ind = g("Industry") || g("Sector") || "";
      raw = String(g("CompanyDescription") || "").replace(/\s+/g, " ").trim().slice(0, 300);
    } catch {}
  }
  if (ind) ind = SEC_ZH[ind] || (await translateEn(ind)) || ind;
  let desc = raw ? (await translateEn(raw)) || raw : "";
  desc = desc.replace(/\s{2,}/g, " ").slice(0, 110);
  if (!ind && !desc) return null;          /* 两个源都拿不到，不写缓存，下轮再试 */
  return { ind: ind || "—", desc: desc || "—", en: raw.slice(0, 160), at: new Date().toISOString() };
}

/* 预热：趁 cookie 新鲜（未做全市场扫描、未触发 Yahoo 限速）把需要的公司资料抓完。
   覆盖：既有存档 + 最近三场异动留档 + 今/昨两日财报日历披露公司。每轮最多 120 家新取。 */
async function warmZh() {
  const syms = new Set();
  try { JSON.parse(readFileSync("earn-beat-log.json", "utf8")).forEach((x) => syms.add(x.sym)); } catch {}
  try { JSON.parse(readFileSync("movers-log.json", "utf8")).slice(0, 3).forEach((r) => (r.rows || []).forEach((x) => syms.add(x.sym))); } catch {}
  for (const [d, ses] of [[TODAY, "time-pre-market"], [YEST, "time-after-hours"]]) {
    try { (await cal(d, ses)).rows.forEach((r) => syms.add(r.symbol)); } catch {}
  }
  const hasCJK = (t) => /[\u4e00-\u9fff]/.test(t || "");
  /* 简介仍是英文的（首轮翻译失败被缓存）也要重试，直到成功翻成中文 */
  const need = [...syms].filter((s) => s && (!ZH[s] || (!hasCJK(ZH[s].desc) && ZH[s].desc !== "—")));
  let n = 0;
  for (const s of need) {
    if (n >= 120) { console.log("  中文资料：本轮配额用完，剩 " + (need.length - n) + " 家下轮补"); break; }
    const rec = await fetchZh(s);
    if (rec) { ZH[s] = rec; n++; }
  }
  zhSave();
  console.log("中文资料缓存：" + Object.keys(ZH).length + " 家（本轮新取 " + n + "）");
}

/* ---------------- 业绩指引（东财 7×24 快讯轻量版，随存档落盘供复盘） ----------------
   与 sync-news 同源同口径：公司名/代码命中 + 披露日 ±1.5 天窗口，只挑含数字的指引句。 */
const RE_GUIDE = /指引|预计|预期|资本支出|资本开支|capex|订单|积压|backlog|电话会|管理层|展望|上调|下调|全年|毛利率/i;
async function emPage(sortEnd) {
  const u = `https://np-weblist.eastmoney.com/comm/web/getFastNewsList?client=web&biz=web_724&fastColumn=102&sortEnd=${sortEnd || ""}&pageSize=100&req_trace=${Date.now()}`;
  const j = await jget(u, { Referer: "https://kuaixun.eastmoney.com/" });
  return j?.data?.fastNewsList || [];
}
async function buildKx(days = 3, maxPages = 12) {
  const all = [];
  let end = "";
  const oldest = new Date(Date.now() - days * 864e5).toISOString().slice(0, 10) + " 00:00:00";
  for (let p = 0; p < maxPages; p++) {
    let rows;
    try { rows = await emPage(end); } catch { break; }
    if (!rows.length) break;
    all.push(...rows);
    const last = rows[rows.length - 1].showTime || "";
    if (last && last < oldest) break;
    end = rows[rows.length - 1].realSort || "";
    if (!end) break;
  }
  return all;
}
async function earnGuide(kx, sym, name, annD) {
  const als = new Set([sym]);
  const n = String(name || "").replace(/\(.*$/, "").trim();
  if (n && n.length >= 3) als.add(n);
  const hits = kx.filter((x) => [...als].some((a) => (x.summary || x.title || "").includes(a)));
  const kept = hits.filter((x) => {
    const t = (x.showTime || "").replace(/-/g, "/");
    const d = Date.parse(t);
    return Number.isFinite(d) && Math.abs(d - Date.parse(annD)) <= 1.5 * 864e5;
  });
  if (!kept.length) return null;
  const sents = kept.map((x) => x.summary || x.title || "").join("。").replace(/\s+/g, " ")
    .split(/。|；|;/).map((s) => s.trim()).filter((s) => s.length >= 8 && s.length <= 200);
  const guide = [];
  for (const s of sents) {
    if (guide.length >= 2) break;
    if (RE_GUIDE.test(s) && /\d/.test(s) && !guide.includes(s)) guide.push(s);
  }
  return guide.length ? guide : null;
}

/* 带退避重试：云端出口 IP 属数据中心段，Yahoo 偶发 429/5xx */
async function jget(url, headers = {}, tries = 3) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    const r = await fetch(url, { headers: { "User-Agent": UA, Accept: "application/json", ...headers } });
    if (r.ok) return r.json();
    lastErr = new Error(`HTTP ${r.status} ${url.slice(0, 90)}`);
    if ((r.status === 429 || r.status >= 500) && i < tries - 1) {
      await new Promise((s) => setTimeout(s, 1200 * (i + 1)));
      continue;
    }
    throw lastErr;
  }
  throw lastErr;
}

/* ---------------- Yahoo 鉴权 ---------------- */
let COOKIE = "", CRUMB = "";
async function yahooAuth() {
  try {
    const r = await fetch("https://fc.yahoo.com", { headers: { "User-Agent": UA } });
    const sc = r.headers.getSetCookie ? r.headers.getSetCookie() : [];
    COOKIE = sc.map((c) => c.split(";")[0]).join("; ");
    CRUMB = (await (await fetch("https://query1.finance.yahoo.com/v1/test/getcrumb", {
      headers: { "User-Agent": UA, cookie: COOKIE },
    })).text()).trim();
  } catch (e) { console.warn("Yahoo 鉴权失败:", e.message); }
}

/* ---------------- 行情 ---------------- */
async function chart(symbol, range = "3mo", interval = "1d") {
  const j = await jget(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=${range}&interval=${interval}&includePrePost=true`);
  const r = j?.chart?.result?.[0];
  if (!r) throw new Error(`chart 无结果 ${symbol}`);
  const q = r.indicators.quote[0];
  const rows = r.timestamp.map((t, i) => ({
    date: new Date(t * 1000).toISOString().slice(0, 10),
    close: q.close?.[i] ?? null,
    high: q.high?.[i] ?? null,
    volume: q.volume?.[i] ?? null,
    ts: t,
  })).filter((x) => x.close != null);
  return { meta: r.meta, rows };
}

async function quotes(symbols) {
  if (!symbols.length) return {};
  const url = `https://query1.finance.yahoo.com/v7/finance/quote?symbols=${symbols.map(encodeURIComponent).join(",")}&crumb=${encodeURIComponent(CRUMB)}`;
  try {
    const j = await jget(url, { cookie: COOKIE });
    const out = {};
    for (const q of j?.quoteResponse?.result || []) out[q.symbol] = q;
    return out;
  } catch { return {}; }
}

/* Yahoo 口径的实际 EPS，用于与实际披露做双源确认 */
async function yahooActual(symbol) {
  try {
    const url = `https://query1.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(symbol)}?modules=earningsHistory,incomeStatementHistoryQuarterly&crumb=${encodeURIComponent(CRUMB)}`;
    const j = await jget(url, { cookie: COOKIE });
    const res = j?.quoteSummary?.result?.[0];
    const hist = res?.earningsHistory?.history || [];
    const h = hist[hist.length - 1];

    /* 季度利润表：取最新一期 + 去年同季，算营收/净利同比 */
    const qs = res?.incomeStatementHistoryQuarterly?.incomeStatementHistory || [];
    const pick = (x, k) => (x && x[k] ? x[k].raw : null);
    const latest = qs[0], yearAgo = qs[4];
    const fund = latest ? {
      period: latest.endDate?.fmt || null,
      rev: pick(latest, "totalRevenue"),
      revPrev: pick(yearAgo, "totalRevenue"),
      net: pick(latest, "netIncome"),
      netPrev: pick(yearAgo, "netIncome"),
      gross: pick(latest, "grossProfit"),
    } : null;

    if (!h && !fund) return null;
    return {
      quarter: h?.quarter?.fmt || null,
      actual: h?.epsActual?.raw ?? null,
      estimate: h?.epsEstimate?.raw ?? null,
      fund,
    };
  } catch { return null; }
}

/* 覆盖标的的下一财报日（强制跟踪业绩发布日） */
async function nextEarnings(symbol) {
  try {
    const url = `https://query1.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(symbol)}?modules=calendarEvents,defaultKeyStatistics&crumb=${encodeURIComponent(CRUMB)}`;
    const j = await jget(url, { cookie: COOKIE });
    const c = j?.quoteSummary?.result?.[0]?.calendarEvents;
    const arr = c?.earnings?.earningsDate || [];
    const dates = arr.map((x) => x.fmt).filter(Boolean);
    return dates.length ? dates : null;
  } catch { return null; }
}

/* ---------------- 1. 交叉校验 ---------------- */
const CHECK = {
  TSLA: "TSLA", META: "META", IREN: "IREN", NBIS: "NBIS", CRWV: "CRWV", BE: "BE",
  AMD: "AMD", TSM: "TSM", TER: "TER", ONTO: "ONTO", NET: "NET", RBRK: "RBRK", OKTA: "OKTA", CHKP: "CHKP", SPCX: "SPCX",
  /* 20261115(10)：美股生物医药（港股/A 股不纳入 nextEarn——日期口径与公告常有出入，以手写 earn 档案为准；
     20261115(16) 更正：Yahoo 给腾讯返回的 11/18 是对的（Q3 确于 11/18 披露），此前"实际 11/13 已披露"的注释才是错的） */
  CMPS: "CMPS", LLY: "LLY",
  /* 20261115(11)：美股新增 7 只（AMD 已在列；财年错位与港股/A 股不纳入的理由同 (10)） */
  HOOD: "HOOD", SOFI: "SOFI", ABCL: "ABCL", TWST: "TWST", MRNA: "MRNA", LITE: "LITE", AEHR: "AEHR",
  FROG: "FROG",
};
const quotesOut = {};
for (const [t, sym] of Object.entries(CHECK)) {
  try {
    const c = await chart(sym, "3mo");
    const last = c.rows[c.rows.length - 1], prev = c.rows[c.rows.length - 2];
    quotesOut[t] = {
      symbol: sym,
      price: c.meta.regularMarketPrice ?? last.close,
      prevClose: prev?.close ?? null,
      chg: prev?.close ? (last.close / prev.close - 1) * 100 : null,
      w52h: c.meta.fiftyTwoWeekHigh ?? null,
      w52l: c.meta.fiftyTwoWeekLow ?? null,
      date: last.date,
    };
  } catch (e) { console.warn(`行情失败 ${t}:`, e.message); }
}

/* ---------------- 2. 补缺 ---------------- */
const SECTORS = { XLK: "信息技术", XLC: "通信服务", XLY: "可选消费", XLF: "金融", XLV: "医疗", XLI: "工业", XLB: "原材料", XLE: "能源", XLP: "必需消费", XLU: "公用事业", XLRE: "房地产" };
const sectors = {};
for (const [sym, cn] of Object.entries(SECTORS)) {
  try {
    const c = await chart(sym, "3mo");
    const last = c.rows[c.rows.length - 1], prev = c.rows[c.rows.length - 2];
    const base = c.rows.length >= 21 ? c.rows[c.rows.length - 21] : null;
    const base5 = c.rows.length >= 6 ? c.rows[c.rows.length - 6] : null;
    sectors[sym] = { cn, chg: prev ? (last.close / prev.close - 1) * 100 : null,
      d5: base5 ? (last.close / base5.close - 1) * 100 : null,
      d20: base ? (last.close / base.close - 1) * 100 : null };
  } catch {}
}

/* 加密 24×7：日线最后一根可能"进行中"或 close=null（Yahoo 结算延迟），
   不能当收盘。口径统一为"昨日 UTC 收盘"：
   - 价格：1h 线里今日 UTC 0 点前最后一根已收线的收盘（即昨日 23:00–24:00 UTC 的收）
   - 20 日基准 / 前收：日线序列中已完成的K线 */
const utcToday = new Date().toISOString().slice(0, 10);
const prevUTC = new Date(Date.parse(utcToday + "T00:00:00Z") - 86400000).toISOString().slice(0, 10);

async function cryptoClose(sym) {
  const daily = await chart(sym, "3mo");
  const done = daily.rows.filter((r) => r.date < utcToday);
  const base = done.length >= 21 ? done[done.length - 21] : done[0];
  const prevDay = done[done.length - 1];
  let price = prevDay.close;
  try {
    const h = await chart(sym, "5d", "60m");
    const cutoff = Date.parse(utcToday + "T00:00:00Z") / 1000 - 1;
    let lastH = null;
    for (const r of h.rows) if (r.ts <= cutoff) lastH = r;
    if (lastH) price = lastH.close;
  } catch (e) { console.warn(sym + " 小时线取值失败，回退日线:", e.message); }
  return {
    price,
    chg: prevDay ? (price / prevDay.close - 1) * 100 : null,
    d5: done.length >= 6 ? (price / done[done.length - 6].close - 1) * 100 : null,
    d20: base ? (price / base.close - 1) * 100 : null,
    date: prevUTC,
  };
}

let btc = null, eth = null;
try { btc = await cryptoClose("BTC-USD"); } catch (e) { console.warn("BTC 失败:", e.message); }
try { eth = await cryptoClose("ETH-USD"); } catch (e) { console.warn("ETH 失败:", e.message); }

/* 等权 vs 市值加权：个股分化的可计算代理（RSP / SPY） */
let breadth = null;
try {
  const [rsp, spy] = await Promise.all([chart("RSP", "3mo"), chart("SPY", "3mo")]);
  const rd = rsp.rows, sd = spy.rows;
  const r20 = rd.length >= 21 ? (rd[rd.length - 1].close / rd[rd.length - 21].close - 1) * 100 : null;
  const s20 = sd.length >= 21 ? (sd[sd.length - 1].close / sd[sd.length - 21].close - 1) * 100 : null;
  const r5 = rd.length >= 6 ? (rd[rd.length - 1].close / rd[rd.length - 6].close - 1) * 100 : null;
  const s5 = sd.length >= 6 ? (sd[sd.length - 1].close / sd[sd.length - 6].close - 1) * 100 : null;
  breadth = { rsp20: r20, spy20: s20, rel20: (r20 != null && s20 != null) ? r20 - s20 : null,
    rsp5: r5, spy5: s5, rel5: (r5 != null && s5 != null) ? r5 - s5 : null };
} catch (e) { console.warn("等权/市值权重失败:", e.message); }

let spxVol = null;
try {
  const c = await chart("^GSPC", "6mo");
  const vols = c.rows.map((r) => r.volume).filter(Boolean);
  const avg20 = vols.slice(-21, -1).reduce((a, b) => a + b, 0) / 20;
  spxVol = { today: vols[vols.length - 1], avg20, ratio: vols[vols.length - 1] / avg20 };
} catch (e) { console.warn("SPX 量能失败:", e.message); }

/* ---------------- 3. 财报日历 ---------------- */
const capNum = (s) => { try { return Number(String(s).replace(/[$,]/g, "")); } catch { return 0; } };
const numOf = (s) => {
  if (s == null) return null;
  const t = String(s).trim();
  if (!t || t === "N/A") return null;
  const neg = /^\(.*\)$/.test(t);
  const v = Number(t.replace(/[()$,]/g, ""));
  return Number.isFinite(v) ? (neg ? -v : v) : null;
};
/* 日历快照缓存：Nasdaq 在披露完成后会把 time 置为 time-not-supplied，
   导致"昨日盘后"名单在次日之后无法复原——所以首次看到的名单要落盘。 */
let CALCACHE = {};
try { CALCACHE = JSON.parse(readFileSync("cal-cache.json", "utf8")); } catch {}

async function cal(date, session) {
  const fresh = (await jget(`https://api.nasdaq.com/api/calendar/earnings?date=${date}`, { "User-Agent": UA_NASDAQ }))?.data?.rows || [];
  const tagged = fresh.filter((r) => r.time === session).map((r) => r.symbol);
  const key = `${date}|${session}`;
  const c = CALCACHE[key];
  if (!c || tagged.length > c.symbols.length) {
    CALCACHE[key] = { at: new Date().toISOString(), symbols: tagged };
  }
  const keep = new Set(CALCACHE[key].symbols);
  /* 披露完成后 Nasdaq 会把历史日期的 time 清成 time-not-supplied，
     只按 time 匹配会把命中率从 121 掉到个位数——缓存存在时退回「全量行 ∩ 缓存符号」。
     注意 pool 必须是 fresh（行对象数组）：tagged 只是字符串数组，取 .symbol 恒为 undefined。
     （151fceb 引入的 ternary 在 tagged.length >= keep.size 时选了字符串数组，hit 恒 0） */
  const pool = fresh;
  const hit = pool.filter((r) => keep.has(r.symbol));
  if (process.env.DBG) console.log(`  [dbg] ${key} fresh=${fresh.length} tagged=${tagged.length} keep=${keep.size} hit=${hit.length}`);
  return { rows: hit, total: keep.size, fromCache: tagged.length < keep.size };
}


function tier(mcap) {
  if (mcap >= 10e9) return "大市值";
  if (mcap >= 2e9) return "中市值";
  return "中小市值";
}
/* 市值分档与异动/达标门槛（美股全市场常规口径）：
   大市值 ≥100 亿美元 → 3%；中市值 20–100 亿 → 5%；小市值 <20 亿 → 8% */
function threshold(t) { return t === "大市值" ? 3 : t === "中市值" ? 5 : 8; }

/* 盘前跳空回查：20:30 那场把「盘前跳空」留档在 movers-log，次日 07:30 回填收盘时用它补 */
let MVGAP = null;
function gapFromLog(sym, date) {
  if (!MVGAP) { try { MVGAP = JSON.parse(readFileSync("movers-log.json", "utf8")); } catch { MVGAP = []; } }
  const e = (MVGAP || []).find((x) => x.session === "pre" && x.date === date);
  const r = e && (e.rows || []).find((x) => x.sym === sym);
  return r ? r.mv : null;
}

async function build(date, session, limit) {
  let snap = { rows: [], total: 0, fromCache: false };
  try { snap = await cal(date, session); } catch (e) { console.warn("日历失败", date, e.message); }

  const rows = snap.rows;
  /* 用缓存名单时（历史日期 time/marketCap 可能被 Nasdaq 清空），
     市值未知一律按「中市值」兜底：门槛 5%，既不塌表也不放大阈值 */
  const mc = (r) => { const v = capNum(r.marketCap); return v > 0 ? v : (snap.fromCache ? 5e9 : 0); };
  const pool = rows.filter((r) => mc(r) > 0);
  const seenSym = new Set(), seenName = new Set();
  const picked = pool
    .sort((a, b) => mc(b) - mc(a))
    // 去掉同一公司的第二类别股（PBR.A / BRK.B 之类），避免重复
    .filter((r) => {
      if (r.symbol.includes(".") && rows.some((x) => x.symbol === r.symbol.split(".")[0])) return false;
      if (seenName.has(r.name) || seenSym.has(r.symbol)) return false;
      seenName.add(r.name); seenSym.add(r.symbol);
      return true;
    })
    .slice(0, limit);

  const q = await quotes(picked.map((r) => r.symbol));
  const MON = { Jan: "01", Feb: "02", Mar: "03", Apr: "04", May: "05", Jun: "06", Jul: "07", Aug: "08", Sep: "09", Oct: "10", Nov: "11", Dec: "12" };

  /* 第一遍：只算涨跌，先按「公布后股价涨幅 ≥ 市值门槛」把名单筛出来；
     达不到门槛的公司不进表（全市场披露名单可能上百条，全部铺开没有意义）。 */
  const cands = [];
  for (const r of picked) {
    const m = q[r.symbol] || {};
    const mcap = mc(r);
    const prevClose = m.regularMarketPreviousClose ?? null;
    const reg = m.regularMarketPrice ?? null;
    const preChg = m.preMarketPrice && prevClose ? (m.preMarketPrice / prevClose - 1) * 100 : null;
    const postChg = m.postMarketPrice && reg ? (m.postMarketPrice / reg - 1) * 100 : null;
    const dayChg = m.regularMarketChangePercent ?? null;
    /* 公布后涨幅：收盘后跑的场次用当日收盘涨跌（精确）；盘前/盘中场次用盘前价接力 */
    const mv = ET_HOUR >= 16 ? (dayChg ?? preChg) : (preChg ?? postChg ?? dayChg);
    /* build() 传入的 session 是 Nasdaq 的 time-pre-market / time-after-hours，
       不能用 "=== pre" 判（那就永远取不到 20:30 场次留档的盘前跳空） */
    const gap = preChg ?? (/pre/i.test(session) ? gapFromLog(r.symbol, date) : null);
    cands.push({ r, m, mcap, tr: tier(mcap), prevClose, reg, preChg, postChg, dayChg, mv, gap });
  }
  const qualified = cands.filter((c) => c.mv != null && Math.abs(c.mv) >= threshold(c.tr))
    .sort((a, b) => Math.abs(b.mv) - Math.abs(a.mv));

  const out = [];
  for (const c of qualified) {
    const { r, m, mcap, tr, prevClose, reg, preChg, postChg, dayChg, mv, gap } = c;
    const qEnd = r.fiscalQuarterEnding || "";
    const want = qEnd.replace(/([A-Za-z]{3})\/(\d{4})/, (_, mo, yr) => `${yr}-${MON[mo] || "01"}`);

    /* 实际值：优先 Yahoo earningsHistory（同财季才算数），Nasdaq 的 eps 字段仅作备查。
       理由：Nasdaq eps 与 Yahoo 大面积不一致（PBR 0.82 vs 1.45、VIV 0.22 vs 1.54），
       而 Yahoo 的 actual/estimate 在同一行内自洽，且与盘前盘后股价反应的方向吻合。 */
    const y = await yahooActual(r.symbol);
    const yMatch = !!(y && y.actual != null && y.quarter && y.quarter.slice(0, 7) === want);
    const nasAct = numOf(r.eps);

    const actual = yMatch ? y.actual : nasAct;
    const est = yMatch && y.estimate != null ? y.estimate : numOf(r.epsForecast);
    const src = yMatch ? "Yahoo earningsHistory" : (nasAct != null ? "Nasdaq 日历" : null);
    // 同源分子分母，分母取 |est|，负 EPS 时表达为"减亏/扩亏幅度"
    const surprise = actual != null && est != null && est !== 0 ? ((actual - est) / Math.abs(est)) * 100 : null;

    let cross = null;
    if (yMatch && nasAct != null) {
      const diff = Math.abs(nasAct - y.actual) / Math.max(Math.abs(nasAct), Math.abs(y.actual), 0.01);
      cross = { yahoo: y.actual, nasdaq: nasAct, diffPct: diff * 100, conflict: diff > 0.2 };
    }

    /* 中文行业 + 一句话简介（company-zh.json 永久缓存，展示用） */
    const zpro = await companyZh(r.symbol);

    out.push({
      symbol: r.symbol, name: r.name, mcap, tier: tr, threshold: threshold(tr),
      quarter: qEnd || null,
      est, estRaw: r.epsForecast || null, nEst: r.noOfEsts || null,
      last: numOf(r.lastYearEPS), lastRaw: r.lastYearEPS || null,
      actual, reported: actual != null, surprise, src, cross,
      fund: (y && y.fund) || null,
      price: reg, prevClose,
      preChg, postChg, dayChg,
      prePx: (m.preMarketPrice != null && Number.isFinite(+m.preMarketPrice)) ? +Number(m.preMarketPrice).toFixed(2) : null,
      postPx: (m.postMarketPrice != null && Number.isFinite(+m.postMarketPrice)) ? +Number(m.postMarketPrice).toFixed(2) : null,
      mv, gap,
      closeChg: ET_HOUR >= 16 ? dayChg : null,   /* 收盘涨幅只有收盘后的场次才有 */
      marketState: m.marketState || null,
      ind: zpro ? zpro.ind : "", zh: zpro ? zpro.desc : "",
    });
  }
  return { rows: out, total: snap.total || pool.length, fromCache: snap.fromCache,
           /* 该场次「全部」披露标的（含被门槛筛掉的），用于把异动分成“财报驱动 / 非财报驱动” */
           allSyms: [...new Set(rows.map((r) => String(r.symbol || "").replace(/\./g, "-")))],
           hit: out.length };
}

await yahooAuth();
await warmZh();
const pre = await build(TODAY, "time-pre-market", 300);
const post = await build(YEST, "time-after-hours", 300);

/* 覆盖标的下一财报日 */
const nextEarn = {};
for (const sym of Object.values(CHECK)) {
  const d = await nextEarnings(sym);
  if (d) nextEarn[sym] = d;
}

/* 交叉校验：Wind 与 Yahoo 收盘价差 */
let crosscheck = null;
/* 双端点校验：live-data.js 的收盘价来自 chart v8，live-extra.js 的现价来自 quote v7。
 * 两者是 Yahoo 的两个独立接口，一致即说明抓取链路没出错。
 * 只在「市场已收盘」的窗口跑（美东 ≥16:00 或 <9:00，对应 07:30 / 20:30 两场定时）；
 * 盘中昨收基准没换挡，跑出来全是假阳性，直接跳过。 */
try {
  if (existsSync("live-data.js") && (ET_HOUR >= 16 || ET_HOUR < 9)) {
    const src = readFileSync("live-data.js", "utf8").replace(/^window\.WIND_LIVE\s*=\s*/, "").replace(/;\s*$/, "");
    const W = JSON.parse(src);
    const CODE = { TSLA: "TSLA.O", META: "META.O", IREN: "IREN.O", NBIS: "NBIS.O", CRWV: "CRWV.O", BE: "BE.N", AMD: "AMD.O", TSM: "TSM.N", TER: "TER.O", ONTO: "ONTO.N", NET: "NET.N", RBRK: "RBRK.N", OKTA: "OKTA.O", CHKP: "CHKP.O" };
    const rows = [];
    /* 真正的双端点：chart v8 的"昨收" vs quote v7 的 regularMarketPreviousClose。
     * 比昨收而不是现价——现价盘中一直在动，两端抓取时刻不同必然有差；
     * 昨收是静态值，两端一致才说明两条链路都没出错。 */
    /* CODE 的 key 是 Yahoo 裸代码（TSLA），value 是 Wind 口径代码（TSLA.O）；
     * quote 接口只认裸代码，live-data 只认带后缀的 key。 */
    const q7 = await quotes(Object.keys(CODE));
    for (const t of Object.keys(CODE)) {
      const w = W.stocks?.[CODE[t]], y = q7[t];
      const ref = y?.regularMarketPreviousClose;
      if (!w || w.prev == null || ref == null) continue;
      const diff = Math.abs(w.prev - ref) / ref * 100;
      rows.push({ t, chart: w.prev, quote: ref, diffPct: diff, ok: diff <= 0.05 });
    }
    crosscheck = { rows, okCount: rows.filter((r) => r.ok).length, total: rows.length };
  }
} catch (e) { console.warn("双端点校验失败:", e.message); }

/* ---------------- 赛道代表标的池：股价 / 涨幅 / 20日 / YTD ----------------
   排序按用户口径：AI应用 → AI基础设施/数据中心 → 先进封测 → CPU → 物理AI/机器人
   → 端侧AI → 网安 → 金融科技 → 生物医药 */
const TRACKS = [
  { id: "app",   syms: [["MSFT","MSFT"],["CRM","CRM"],["NOW","NOW"],["PLTR","PLTR"],["RBRK","RBRK"],["OKTA","OKTA"],["NET","NET"],["ADBE","ADBE"]] },
  { id: "infra", syms: [["NVDA","NVDA"],["AVGO","AVGO"],["CRWV","CRWV"],["IREN","IREN"],["NBIS","NBIS"],["BE","BE"],["VRT","VRT"],["ANET","ANET"],["GEV","GEV"]] },
  { id: "pkg",   syms: [["TSM","TSM"],["AMKR","AMKR"],["ASX","ASX"],["ONTO","ONTO"],["TER","TER"],["长电科技","600584.SS"],["通富微电","002156.SZ"]] },
  { id: "cpu",   syms: [["ARM","ARM"],["AMD","AMD"],["INTC","INTC"],["QCOM","QCOM"],["NVDA","NVDA"],["MRVL","MRVL"]] },
  { id: "phy",   syms: [["TSLA","TSLA"],["NVDA","NVDA"],["三花智控","002050.SZ"],["拓普集团","601689.SS"],["绿的谐波","688017.SS"],["优必选","9880.HK"]] },
  { id: "edge",  syms: [["QCOM","QCOM"],["AAPL","AAPL"],["联发科","2454.TW"],["恒玄科技","688608.SS"],["乐鑫科技","688018.SS"],["瑞芯微","603893.SS"]] },
  { id: "sec",   syms: [["CRWD","CRWD"],["PANW","PANW"],["ZS","ZS"],["S","S"],["RBRK","RBRK"],["OKTA","OKTA"],["CHKP","CHKP"],["奇安信","688561.SS"],["深信服","300454.SZ"]] },
  { id: "fin",   syms: [["V","V"],["MA","MA"],["PYPL","PYPL"],["XYZ","XYZ"],["COIN","COIN"],["HOOD","HOOD"],["SOFI","SOFI"],["NU","NU"],["INTU","INTU"],["ADYEY","ADYEY"],["PAGS","PAGS"]] },
  { id: "bio",   syms: [["LLY","LLY"],["PFE","PFE"],["MRK","MRK"],["JNJ","JNJ"],["UNH","UNH"],["ABBV","ABBV"],["TMO","TMO"],["AMGN","AMGN"],["ISRG","ISRG"],["VRTX","VRTX"],["REGN","REGN"]] },
];
const uniqSyms = [...new Set(TRACKS.flatMap((t) => t.syms.map((s) => s[1])))];
const trkQuotes = await quotes(uniqSyms);
const trkCharts = {};
for (let i = 0; i < uniqSyms.length; i += 4) {
  const part = uniqSyms.slice(i, i + 4);
  await Promise.all(part.map(async (sym) => {
    try { trkCharts[sym] = (await chart(sym, "1y")).rows; }
    catch (e) { console.warn("赛道标的 chart 失败 " + sym + ": " + e.message); }
  }));
  if (i + 4 < uniqSyms.length) await new Promise((r) => setTimeout(r, 260));
}
const YTD0 = new Date().getFullYear() + "-01-01";
const ccyOf = (sym) => /\.(SS|SZ)$/.test(sym) ? "¥" : (/\.HK$/.test(sym) ? "HK$" : (/\.TW$/.test(sym) ? "NT$" : "$"));
const trackRow = (name, sym) => {
  const q = trkQuotes[sym] || {}, rows = trkCharts[sym] || [];
  const ccy = ccyOf(sym);
  if (q.regularMarketPrice == null && !rows.length) return { name, sym, price: null, chg: null, d20: null, ytd: null, ccy };
  const price = q.regularMarketPrice ?? rows[rows.length - 1].close;
  const chg = q.regularMarketChangePercent != null ? +q.regularMarketChangePercent.toFixed(2)
    : (rows.length > 1 ? +((price / rows[rows.length - 2].close - 1) * 100).toFixed(2) : null);
  const d20 = rows.length >= 22 ? +((price / rows[rows.length - 22].close - 1) * 100).toFixed(2) : null;
  const y0 = rows.find((r) => r.date >= YTD0);
  const ytd = y0 ? +((price / y0.close - 1) * 100).toFixed(2) : null;
  return { name, sym, price: price != null ? +price.toFixed(price >= 1000 ? 0 : (price >= 100 ? 1 : 2)) : null, chg, d20, ytd, ccy, mcap: q.marketCap ?? null };
};
const trackData = {};
for (const t of TRACKS) trackData[t.id] = t.syms.map(([n, s]) => trackRow(n, s));

/* ---------------- GPU 租金（Ornn OCPI 口径，$/GPU·h，成交价日结算） ----------------
   没有公开免费接口，序列由 Agent 每日更新维护在 gpu-rent.json；
   这里只读取并透传，页面在 AI 基础设施赛道内画趋势图。 */
let gpuRent = null;
try {
  gpuRent = JSON.parse(readFileSync("gpu-rent.json", "utf8"));
  console.log("GPU 租金：最新 " + (gpuRent.latest?.date || "—") + " · 序列 " + ((gpuRent.series?.h100 || []).length) + " 点");
} catch (e) { console.warn("gpu-rent.json 读取失败:", e.message); }

/* -------- 创新高检测 + 滚动日志（52周新高 / 历史新高 / 三大市场指数） -------- */
const etToday = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());
/* 新高记录必须记在「交易日」上，不是「运行日」上：
   11-13 07:30 那次跑的是 11-12 的收盘，记成 11-13 会让日志整体错位一天。 */
let usCloseDate = etToday;
try {
  const g = (await chart("^GSPC", "5d")).rows;
  const last = g[g.length - 1];
  if (last && last.date) usCloseDate = last.date;
} catch (e) { console.warn("交易日探测失败，回退运行日:", e.message); }
console.log("美股最近已结算交易日：" + usCloseDate + "（运行日 ET " + etToday + "）");
const POOL = [
  ["TSLA","特斯拉","电动车/机器人"],["META","脸书","社交媒体"],["IREN","IREN","AI基础设施"],["NBIS","NEBIUS","AI基础设施"],
  ["CRWV","COREWEAVE","AI基础设施"],["BE","BLOOM ENERGY","电力设备"],["AMD","超威半导体","半导体"],["TSM","台积电","半导体"],
  ["TER","泰瑞达","半导体设备"],["ONTO","ONTO INNOVATION","半导体设备"],["NET","CLOUDFLARE","网络/网安"],["RBRK","RUBRIK","网安"],
  ["OKTA","OKTA","网安"],["CHKP","CHECK POINT","网安"],["SPCX","SpaceX","商业航天"],
];
const SYM2WIND = { TSLA:"TSLA.O", META:"META.O", IREN:"IREN.O", NBIS:"NBIS.O", CRWV:"CRWV.O", BE:"BE.N", AMD:"AMD.O", TSM:"TSM.N", TER:"TER.O", ONTO:"ONTO.N", NET:"NET.N", RBRK:"RBRK.N", OKTA:"OKTA.O", CHKP:"CHKP.O", SPCX:"SPCX.O" };
const MKT_IDX = [["^GSPC","标普500","US"],["^HSI","恒生指数","HK"],["000001.SS","上证指数","CN"]];
const highsToday = [];
const poolQuotes = await quotes(POOL.map((p) => p[0]));

/* ---------- 创新高判定（统一口径，2026-11-13 修正） ----------
   旧口径的两个错误：
   ① 用「历史最高收盘价」当基准 → AMD 11-12 收盘 585.30 越过旧收盘高点 552.90 被记成“历史新高”，
      但它的历史最高盘中价是 658.52（2026-09-01），根本没破 —— 用户指出的就是这个。
   ② quote 接口的 fiftyTwoWeekHigh 与 chart meta 不一致，做阈值会漏/误判。
   新口径：一律用日线「最高价」做基准，且要求严格大于（持平不算）：
     · 52 周新高 = 当日最高价 > 过去 52 周（不含当日）最高价
     · 历史新高 = 当日最高价 > 上市以来（不含当日）最高价
   同时在同一份日线里顺手算出 当日 / 20 日 / YTD，避免再发一轮请求。 */
const highMeta = (rows) => {
  if (!rows || rows.length < 2) return null;
  const cur = rows[rows.length - 1];
  const prior = rows.slice(0, -1);
  const hv = (r) => (r.high != null ? r.high : r.close);
  const cut52 = new Date(Date.parse(cur.date) - 365 * 86400000).toISOString().slice(0, 10);
  const in52 = prior.filter((r) => r.date >= cut52);
  const hi52 = in52.length ? Math.max(...in52.map(hv)) : null;
  const hiAll = prior.length ? Math.max(...prior.map(hv)) : null;
  const hiMax = cur.high != null ? cur.high : cur.close;
  const c = cur.close;
  let d20 = null, ytd = null;
  if (rows.length > 21 && rows[rows.length - 22].close != null)
    d20 = +((c / rows[rows.length - 22].close - 1) * 100).toFixed(2);
  const py = prior.filter((r) => r.date.slice(0, 4) !== cur.date.slice(0, 4));
  if (py.length && py[py.length - 1].close != null)
    ytd = +((c / py[py.length - 1].close - 1) * 100).toFixed(2);
  return {
    date: cur.date, close: c, hiMax,
    hi52: hi52 != null ? +hi52.toFixed(2) : null,
    hiAll: hiAll != null ? +hiAll.toFixed(2) : null,
    w52: hi52 != null && hiMax > hi52,
    ath: hiAll != null && hiMax > hiAll,
    d20, ytd,
  };
};
const chgOf = (q) => (q && q.regularMarketChangePercent != null ? +Number(q.regularMarketChangePercent).toFixed(2) : null);

for (const [sym, name, sec] of POOL) {
  try {
    const q = poolQuotes[sym];
    if (!q || q.regularMarketPrice == null) continue;
    const m = highMeta((await chart(sym, "10y")).rows);
    if (!m || (!m.w52 && !m.ath)) continue;
    const base = { d: usCloseDate, sym, name, market: "US", sec,
      px: +m.close.toFixed(2), chg: chgOf(q), mcap: q.marketCap || 0, d20: m.d20, ytd: m.ytd,
      hi52: m.hi52, hiDay: +m.hiMax.toFixed(2) };
    if (m.w52) highsToday.push({ ...base, type: "52w" });
    if (m.ath) highsToday.push({ ...base, type: "ath" });
  } catch (e) { console.warn("新高检测失败 " + sym + ": " + e.message); }
}
for (const [sym, name, mkt] of MKT_IDX) {
  try {
    const rows = (await chart(sym, "1y")).rows;
    if (rows.length < 2) continue;
    const cur = rows[rows.length - 1];
    const prevMax = Math.max(...rows.slice(0, -1).map((r) => (r.high != null ? r.high : r.close)));
    if ((cur.high != null ? cur.high : cur.close) > prevMax)
      highsToday.push({ d: usCloseDate, sym, name, type: "mkt", market: mkt, sec: "指数", px: +cur.close.toFixed(2) });
  } catch (e) { console.warn("市场新高检测失败 " + sym + ": " + e.message); }
}

let highsLog = [];
try { highsLog = JSON.parse(readFileSync("highs-log.json", "utf8")); } catch {}
/* 同一标的同一天只留一条：本轮扫描结果优先（重跑同一天时以最新一次为准）。
   旧版按「日期|标的|类型」去重，同一只票类型一旦在两轮扫描间翻转就会留下两条重复记录。 */
const mergeHi = (base, add) => {
  const m = new Map();
  for (const x of add.concat(base)) {
    if (!x || !x.sym) continue;
    const k = x.d + "|" + x.sym;
    if (!m.has(k)) m.set(k, x);
  }
  return [...m.values()];
};
highsLog = mergeHi(highsLog, highsToday);
const highsCutoff = new Date(Date.parse(etToday) - 180 * 86400000).toISOString().slice(0, 10);
highsLog = highsLog.filter((x) => x.d >= highsCutoff).sort((a, b) => b.d.localeCompare(a.d) || a.sym.localeCompare(b.sym));
writeFileSync("highs-log.json", JSON.stringify(highsLog, null, 1));
const analyzeHighs = (days) => {
  const from = new Date(Date.parse(etToday) - days * 86400000).toISOString().slice(0, 10);
  const rows = highsLog.filter((x) => x.d >= from);
  const byMkt = {}, bySec = {}, byTrack = {}, byType = {};
  rows.forEach((x) => {
    byMkt[x.market] = (byMkt[x.market] || 0) + 1;
    bySec[x.sec] = (bySec[x.sec] || 0) + 1;
    const tk = x.track || "其它";
    byTrack[tk] = (byTrack[tk] || 0) + 1;
    byType[x.type] = (byType[x.type] || 0) + 1;
  });
  const daySet = new Set(rows.map((x) => x.d));
  return { total: rows.length, byMkt, bySec, byTrack, byType, days: daySet.size };
};
/* 按交易日的聚合（供页面画"新高数量走势"）：整段 180 天都保留，体积极小 */
const aggHighsDaily = (arr) => {
  const m = new Map();
  for (const x of arr) {
    const a = m.get(x.d) || { d: x.d, n: 0, w: 0, a: 0, sec: {}, trk: {} };
    a.n++;
    if (x.type === "ath") a.a++; else if (x.type === "52w") a.w++;
    const sk = x.sec || "其它";
    a.sec[sk] = (a.sec[sk] || 0) + 1;
    if (x.track && x.track !== "其它") a.trk[x.track] = (a.trk[x.track] || 0) + 1;
    m.set(x.d, a);
  }
  return [...m.values()].sort((x, y) => y.d.localeCompare(x.d)).map((a) => {
    const top = (o) => { const e = Object.entries(o).sort((p, q) => q[1] - p[1]); return e.length ? { k: e[0][0], v: e[0][1] } : null; };
    return { d: a.d, n: a.n, w: a.w, a: a.a, sec: top(a.sec), trk: top(a.trk) };
  });
};
/* 逐条日志只下发最近 20 个交易日（约 1000 条）；更早的按日聚合保留在 highsDaily */
const recentLog = (arr, days) => {
  const keep = new Set([...new Set(arr.map((x) => x.d))].sort((a, b) => b.localeCompare(a)).slice(0, days));
  return arr.filter((x) => keep.has(x.d));
};
const highsDaily = aggHighsDaily(highsLog);
const highs = {
  date: usCloseDate, today: highsToday,
  log: recentLog(highsLog, 20),
  daily: highsDaily, logDays: highsDaily.length, logTotal: highsLog.length,
  weekly: analyzeHighs(7), monthly: analyzeHighs(30),
};
console.log("创新高检测：当日 " + highsToday.length + " 条 · 累计日志 " + highsLog.length + " 条 / " + highsDaily.length + " 个交易日");

/* ---------------- 盘前 / 盘后异动：全市场扫描 ----------------
   口径 = 全市场美股，不局限于研究标的。
   流程：Nasdaq screener 取全市场清单（约 7000 只）→ 按市值截断到 ≥1 亿美元（约 4000 只，
   覆盖美股市值与成交额 98%+）→ Yahoo 批量 quote 取盘前 / 盘后涨跌。
   nano-cap（<1 亿美元）不扫：仙股/壳股成交稀薄易被操纵，会污染新高榜与异动榜。
   SEED 三合一：给东财快讯匹配中文别名、提供更贴业务的板块名、清单接口挂掉时兜底。 */
const SEED = [
  /* 半导体 / 硬件 */
  { s: "NVDA", cn: "英伟达", en: "NVIDIA", sec: "半导体" },
  { s: "AVGO", cn: "博通", en: "BROADCOM", sec: "半导体" },
  { s: "AMD", cn: "超威半导体", en: "AMD", sec: "半导体" },
  { s: "TSM", cn: "台积电", en: "TAIWAN SEMICONDUCTOR", sec: "半导体" },
  { s: "MU", cn: "美光", en: "MICRON", sec: "半导体" },
  { s: "MRVL", cn: "迈威尔", en: "MARVELL", sec: "半导体" },
  { s: "ARM", cn: "安谋", en: "Arm Holdings", sec: "半导体" },
  { s: "ASML", cn: "阿斯麦", en: "ASML", sec: "半导体" },
  { s: "LRCX", cn: "泛林", en: "LAM RESEARCH", sec: "半导体" },
  { s: "AMAT", cn: "应用材料", en: "APPLIED MATERIALS", sec: "半导体" },
  { s: "KLAC", cn: "科磊", en: "KLA", sec: "半导体" },
  { s: "QCOM", cn: "高通", en: "QUALCOMM", sec: "半导体" },
  { s: "INTC", cn: "英特尔", en: "INTEL", sec: "半导体" },
  { s: "ONTO", cn: "", en: "ONTO INNOVATION", sec: "半导体" },
  { s: "TER", cn: "泰瑞达", en: "TERADYNE", sec: "半导体" },
  { s: "SMCI", cn: "超微电脑", en: "SUPER MICRO", sec: "硬件" },
  { s: "DELL", cn: "戴尔", en: "DELL", sec: "硬件" },
  { s: "ANET", cn: "", en: "ARISTA", sec: "硬件" },
  /* 软件 / 云 / 安全 */
  { s: "MSFT", cn: "微软", en: "MICROSOFT", sec: "软件" },
  { s: "ORCL", cn: "甲骨文", en: "ORACLE", sec: "软件" },
  { s: "PLTR", cn: "", en: "Palantir", sec: "软件" },
  { s: "SNOW", cn: "", en: "Snowflake", sec: "软件" },
  { s: "DDOG", cn: "", en: "Datadog", sec: "软件" },
  { s: "MDB", cn: "", en: "MongoDB", sec: "软件" },
  { s: "CRM", cn: "", en: "Salesforce", sec: "软件" },
  { s: "NOW", cn: "", en: "ServiceNow", sec: "软件" },
  { s: "NET", cn: "", en: "CLOUDFLARE", sec: "网安" },
  { s: "RBRK", cn: "", en: "RUBRIK", sec: "网安" },
  { s: "OKTA", cn: "", en: "OKTA", sec: "网安" },
  { s: "CHKP", cn: "", en: "CHECK POINT", sec: "网安" },
  { s: "CRWD", cn: "", en: "CrowdStrike", sec: "网安" },
  { s: "PANW", cn: "", en: "Palo Alto", sec: "网安" },
  /* 平台 / 互联网 */
  { s: "AAPL", cn: "苹果", en: "APPLE", sec: "平台" },
  { s: "GOOGL", cn: "谷歌", en: "ALPHABET", sec: "平台" },
  { s: "AMZN", cn: "亚马逊", en: "AMAZON", sec: "平台" },
  { s: "META", cn: "脸书", en: "META", sec: "平台" },
  { s: "NFLX", cn: "奈飞", en: "NETFLIX", sec: "平台" },
  { s: "SHOP", cn: "", en: "Shopify", sec: "平台" },
  { s: "UBER", cn: "优步", en: "UBER", sec: "平台" },
  { s: "APP", cn: "", en: "AppLovin", sec: "平台" },
  /* AI 基础设施 / 电力 */
  { s: "VRT", cn: "", en: "Vertiv", sec: "AI基建" },
  { s: "CEG", cn: "", en: "Constellation Energy", sec: "AI电力" },
  { s: "GEV", cn: "", en: "GE Vernova", sec: "AI电力" },
  { s: "OKLO", cn: "", en: "Oklo", sec: "AI电力" },
  { s: "SMR", cn: "", en: "NuScale", sec: "AI电力" },
  { s: "BE", cn: "", en: "BLOOM ENERGY", sec: "AI电力" },
  { s: "NBIS", cn: "", en: "NEBIUS", sec: "AI基建" },
  { s: "IREN", cn: "", en: "IREN", sec: "AI基建" },
  { s: "CRWV", cn: "", en: "CoreWeave", sec: "AI基建" },
  { s: "APLD", cn: "", en: "Applied Digital", sec: "AI基建" },
  /* 加密相关 */
  { s: "COIN", cn: "", en: "Coinbase", sec: "加密" },
  { s: "MSTR", cn: "", en: "Strategy", sec: "加密" },
  { s: "HOOD", cn: "", en: "Robinhood", sec: "加密" },
  /* 新势力 / 车 */
  { s: "TSLA", cn: "特斯拉", en: "TESLA", sec: "汽车" },
  { s: "RIVN", cn: "", en: "Rivian", sec: "汽车" },
  { s: "LCID", cn: "", en: "Lucid", sec: "汽车" },
  { s: "NIO", cn: "蔚来", en: "NIO", sec: "汽车" },
  { s: "XPEV", cn: "小鹏", en: "XPENG", sec: "汽车" },
  { s: "LI", cn: "理想", en: "LI AUTO", sec: "汽车" },
];

const SEED_BY = Object.fromEntries(SEED.map((x) => [x.s, x]));
const SECTOR_CN = {
  Technology: "科技", "Electronic Technology": "电子", "Health Care": "医疗", "Health Technology": "医疗科技",
  Finance: "金融", "Consumer Discretionary": "可选消费", "Consumer Staples": "必需消费",
  "Consumer Non-Durables": "必需消费", "Consumer Durables": "耐用消费", "Retail Trade": "零售",
  Energy: "能源", "Non-Energy Minerals": "矿产", Industries: "工业", Industrials: "工业",
  "Producer Manufacturing": "制造", "Process Industries": "流程工业", "Capital Goods": "资本品",
  Materials: "原材料", "Basic Materials": "原材料", "Real Estate": "房地产", Utilities: "公用事业",
  Telecommunications: "通信服务", "Commercial Services": "商业服务", "Distribution Services": "分销",
};
/* 非普通股剔除：权证/优先股/债券/单位/权利/ETF 不是“公司”，
   把它们的 52 周新高混进榜里会污染板块与赛道统计（2026-11-13 曾出现 CORZZ/RUMBW/OXLCZ 等）。 */
const JUNK_RE = /warrant|preferred|notes? due|\bdepositary\b|\bunits?\b|\brights?\b|\betf\b|\betn\b|\bfund\b|%|\btranche\b|acquisition corp|blank check/i;
const isJunk = (sym, name) => JUNK_RE.test(String(name || "")) || /^[A-Z]{4,6}[WRU]$/.test(String(sym || ""));
const cleanName = (s) => String(s || "")
  .replace(/\b(Inc|Incorporated|Corp|Corporation|Ltd|Limited|plc|Co|Company|Holdings?|Group|Class [A-Z]|Common Stock|Ordinary Shares|American Depositary Shares|Sponsored ADR|ADR|N\.V\.|S\.A\.|AG|SE|LP|LLC)\b\.?/gi, "")
  .replace(/\s{2,}/g, " ")
  .replace(/[\s,&\-–]+$/g, "")
  .replace(/^[\s,]+/g, "")
  .trim();

let universe = [];
try {
  const s = await jget("https://api.nasdaq.com/api/screener/stocks?tableonly=true&limit=25&offset=0&download=true", {
    "User-Agent": UA_NASDAQ, Origin: "https://www.nasdaq.com", Referer: "https://www.nasdaq.com/",
  });
  universe = (s?.data?.rows || [])
    .map((x) => ({
      sym: String(x.symbol || "").replace(/\./g, "-"),
      name: String(x.name || ""),
      sector: String(x.sector || "Technology"),
      mcap: capNum(x.marketCap),
    }))
    /* 新高扫描与异动共用这份清单。下限 1 亿美元：覆盖到“全部普通股里有流动性的部分”，
       再往下的仙股/壳股成交稀薄、易被操纵，会把新高榜污染成噪音。 */
    .filter((x) => x.sym && x.mcap >= 1e8 && !isJunk(x.sym, x.name));
} catch (e) { console.warn("全市场清单获取失败:", e.message); }
if (universe.length < 200) {
  console.warn("全市场清单异常（" + universe.length + " 只），回退 SEED 兜底池");
  universe = SEED.map((x) => ({ sym: x.s, name: x.en, sector: x.sec, mcap: 0 }));
}
console.log("全市场清单：" + universe.length + " 只（市值 ≥1 亿美元的普通股），开始批量取报价…");

const mvQuote = {};
for (let i = 0; i < universe.length; i += 30) {
  Object.assign(mvQuote, await quotes(universe.slice(i, i + 30).map((x) => x.sym)));
  await new Promise((r) => setTimeout(r, 110));
}

const numOf2 = (v) => (v == null ? null : +Number(v).toFixed(2));
const etDayOf = (ms) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date(ms));
const moverRows = universe.map((m) => {
  const q = mvQuote[m.sym];
  if (!q) return null;
  const seed = SEED_BY[m.sym];
  const cn = seed ? seed.cn : "";
  const en = cleanName(seed ? seed.en : m.name) || m.sym;
  return {
    sym: m.sym, cn: cn, en: en,
    name: cn ? cn + "(" + en + ")" : en,
    sec: (seed && seed.sec) ? seed.sec : (SECTOR_CN[m.sector] || m.sector || ""),
    mcap: m.mcap,
    px: numOf2(q.regularMarketPrice),
    chg: numOf2(q.regularMarketChangePercent),
    pre: numOf2(q.preMarketChangePercent),
    post: numOf2(q.postMarketChangePercent),
    prePx: numOf2(q.preMarketPrice),
    postPx: numOf2(q.postMarketPrice),
    state: q.marketState || "",
    date: q.regularMarketTime ? etDayOf(q.regularMarketTime * 1000).replace(/-/g, "") : etToday.replace(/-/g, ""),
  };
}).filter(Boolean);

/* 财报驱动的归 ①，其余归 ② —— 这里先按当日该场次“全部披露标的”打标 */
const preEarnSet = new Set(pre.allSyms || []);
const postEarnSet = new Set(post.allSyms || []);
const markEarn = (x, set) => ({ ...x, earn: set.has(x.sym) });
const MV_EMIT = Number(process.env.MV_EMIT || 3); /* 抓取侧放宽到 3%，页面按 4% 展示 */
/* 赛道归类函数 trackOfClass 定义在本段之后（TDZ），这里先留空，留档写盘前再补 */
const TRACK_CLASS = {
  "AI应用": ["MSFT","CRM","NOW","PLTR","RBRK","OKTA","NET","ADBE","SNOW","DDOG","MDB","APP","SHOP","UBER","PINS","SPOT","ROKU","DUOL","FRSH","TWLO","GEN","SAP","ORCL","DOCU","ZM","CSD"],
  "AI基础设施/数据中心": ["NVDA","AVGO","CRWV","IREN","NBIS","BE","VRT","ANET","GEV","CEG","OKLO","SMR","APLD","DELL","SMCI","MU","MRVL","WDC","STX","ETN","PWR","DLR","EQIX","ALAB","CLS","NVT","TSM","AMAT","LRCX","KLAC","ASML","AMKR","ASX","ONTO","TER","COHR","AAOI","FN","CIEN","APH","GLW","TDY","MCHP","ADI","NXPI","SWKS","QRVO","MPWR","ON","TLN","VST","NRG","XEL","SRE","PEG","ED","AEE","EXC","EIX","WEC","CNP","D","DUK","SO","NEE","AES","FLNC","PLUG"],
  "先进封测": ["AMKR","ASX","ONTO","TER","BESI","UCTT","IEX"],
  "CPU": ["AMD","INTC","ARM","QCOM"],
  "物理AI/机器人": ["TSLA","HNST","RR","ROK","SERV"],
  "端侧AI": ["AAPL"],
  "网安": ["CRWD","PANW","ZS","S","OKTA","CHKP","QLYS","TENB","RPD","CYBR","FORTY"],
  "金融科技": ["V","MA","PYPL","XYZ","COIN","HOOD","SOFI","NU","INTU","ADYEY","PAGS","MELI","AFRM","UPST","LC","GPN","FIS","FI"],
  "生物医药": ["PFE","MRK","JNJ","LLY","UNH","ABBV","TMO","AMGN","ISRG","VRTX","REGN","GILD","BIIB","ZTS","NVO","NVS","AZN","BMY","CI","HUM","BSX","SYK","MDT","EW","DXCM","ALNY","MRNA","BNTX","SRPT","RARE","TEVA"],
};
const SEED_TRACK = { TSM: "先进封测", AMKR: "先进封测", ASX: "先进封测", ONTO: "先进封测", TER: "先进封测",
  AMD: "CPU", INTC: "CPU", ARM: "CPU", QCOM: "CPU",
  NVDA: "AI基础设施/数据中心", AVGO: "AI基础设施/数据中心", CRWV: "AI基础设施/数据中心", IREN: "AI基础设施/数据中心",
  NBIS: "AI基础设施/数据中心", BE: "AI基础设施/数据中心", VRT: "AI基础设施/数据中心", ANET: "AI基础设施/数据中心", GEV: "AI基础设施/数据中心",
  MSFT: "AI应用", CRM: "AI应用", NOW: "AI应用", PLTR: "AI应用", RBRK: "AI应用", OKTA: "AI应用", NET: "AI应用", ADBE: "AI应用",
  CRWD: "网安", PANW: "网安", ZS: "网安", S: "网安", CHKP: "网安",
  V: "金融科技", MA: "金融科技", PYPL: "金融科技", XYZ: "金融科技", COIN: "金融科技", HOOD: "金融科技", SOFI: "金融科技", NU: "金融科技", INTU: "金融科技", ADYEY: "金融科技", PAGS: "金融科技",
  TSLA: "物理AI/机器人", AAPL: "端侧AI" };
const TRACKS_ORDER = ["AI应用","AI基础设施/数据中心","先进封测","CPU","物理AI/机器人","端侧AI","网安","金融科技","生物医药"];
const trackOfClass = (sym, sector) => {
  if (SEED_TRACK[sym]) return SEED_TRACK[sym];
  for (const tk of TRACKS_ORDER) if ((TRACK_CLASS[tk] || []).includes(sym)) return tk;
  if (/bio|health|pharma/i.test(sector || "")) return "生物医药";
  return "其它";
};

const slim = (x) => ({ sym: x.sym, name: x.name, sec: x.sec, ind: x.ind || "", zh: x.zh || "", track: x.track || "",
  mcap: x.mcap || null, mv: x.mv != null ? x.mv : (x.post != null ? x.post : x.pre),
  px: x.px, prePx: x.prePx || null, postPx: x.postPx || null,
  closeChg: x.closeChg != null ? x.closeChg : null, closePx: x.closePx != null ? x.closePx : null,
  earn: !!x.earn });

const movers = {
  date: etToday.replace(/-/g, ""),
  closeDate: usCloseDate,
  ts: new Date().toISOString(),
  pool: moverRows.length,
  universe: universe.length,
  preTotal: preEarnSet.size,
  postTotal: postEarnSet.size,
  state: (moverRows[0] && moverRows[0].state) || "",
  pre: moverRows.filter((x) => x.pre != null && Math.abs(x.pre) >= MV_EMIT)
    .map((x) => markEarn({ ...x, mv: x.pre }, preEarnSet)).sort((a, b) => Math.abs(b.pre) - Math.abs(a.pre)),
  post: moverRows.filter((x) => x.post != null && Math.abs(x.post) >= MV_EMIT)
    .map((x) => markEarn({ ...x, mv: x.post }, postEarnSet)).sort((a, b) => Math.abs(b.post) - Math.abs(a.post)),
};

/* ---------- 盘前/盘后异动滚动留档 ----------
   问题：Yahoo 只在「当前场次」给 preMarket/postMarket 涨跌，窗口一过就没了。
   20:30 那次抓的是当日盘前、次日 07:30 那次抓的是前一日盘后，任何一次补跑都可能错过一整个场次。
   做法：每个场次抓到时非空就写一条 movers-log.json，页面从这个档案里取「最近一次有效场次」。 */
let mvLog = [];
try { mvLog = JSON.parse(readFileSync("movers-log.json", "utf8")); } catch {}
const mvState = movers.state;
const sessionNow = /PRE/i.test(mvState) ? "pre" : (/POST/i.test(mvState) ? "post" : "");

/* 回填：20:30 留档的盘前场次只有跳空；当日 16:00 收盘后（次日 07:30 场）把收盘涨幅/收盘价补进留档，
   页面「开盘跳空→收盘」列才有第二个数字。 */
try {
  const preEntry = (mvLog || []).find((x) => x.session === "pre" && x.date === etToday && (x.rows || []).some((r) => r.closeChg == null));
  if (preEntry && ET_HOUR >= 16) {
    const syms = preEntry.rows.filter((r) => r.closeChg == null).map((r) => r.sym);
    for (let i = 0; i < syms.length; i += 30) {
      const qq = await quotes(syms.slice(i, i + 30));
      preEntry.rows.forEach((r) => {
        const q = qq[r.sym];
        if (!q || r.closeChg != null) return;
        r.closeChg = q.regularMarketChangePercent != null ? +Number(q.regularMarketChangePercent).toFixed(2) : null;
        r.closePx = q.regularMarketPrice != null ? +Number(q.regularMarketPrice).toFixed(2) : null;
        if (!r.mcap && q.marketCap) r.mcap = q.marketCap;
        /* 留档时的 px = 当时最近收盘价 = 跳空基准，盘前价可由 mv 反推 */
        if (!r.prePx && r.mv != null && r.px) r.prePx = +Number(r.px * (1 + r.mv / 100)).toFixed(2);
      });
      await new Promise((s) => setTimeout(s, 120));
    }
    console.log("盘前留档收盘回填：" + preEntry.rows.filter((r) => r.closeChg != null).length + "/" + preEntry.rows.length);
  }
} catch (e) { console.warn("盘前留档收盘回填失败:", e.message); }
const upsert = (session, rows, dateTag) => {
  if (!rows.length) return;
  const rec = { date: dateTag, session, ts: movers.ts, state: mvState, rows: rows.map(slim) };
  const i = mvLog.findIndex((x) => x.date === rec.date && x.session === session);
  if (i >= 0) mvLog[i] = rec; else mvLog.push(rec);
};
if (sessionNow === "pre") upsert("pre", movers.pre, etToday);
if (sessionNow === "post") upsert("post", movers.post, usCloseDate);
mvLog = mvLog.filter((x) => x.date >= new Date(Date.parse(usCloseDate) - 45 * 86400000).toISOString().slice(0, 10))
  .sort((a, b) => b.date.localeCompare(a.date) || String(a.session).localeCompare(String(b.session)));
writeFileSync("movers-log.json", JSON.stringify(mvLog, null, 1));

const lastOf = (s) => mvLog.find((x) => x.session === s) || null;
const lastPost = lastOf("post"), lastPre = lastOf("pre");
/* 当前场次为空时，用档案里最近一次有效记录顶上，并标明是哪一场 */
if (!movers.post.length && lastPost) {
  movers.post = lastPost.rows.map((r) => ({ ...r, earn: postEarnSet.has(r.sym) }));
  movers.postDate = lastPost.date; movers.postFromLog = true;
} else movers.postDate = usCloseDate;
if (!movers.pre.length && lastPre) {
  movers.pre = lastPre.rows.map((r) => ({ ...r, earn: preEarnSet.has(r.sym) }));
  movers.preDate = lastPre.date; movers.preFromLog = true;
} else movers.preDate = (sessionNow === "pre") ? etToday : usCloseDate;
movers.history = mvLog.slice(0, 10).map((x) => ({ date: x.date, session: x.session, n: x.rows.length }));
/* 异动行补中文行业 + 一句话简介（company-zh.json 缓存；当前场次与留档回灌行都要补） */
for (const arr of [movers.pre, movers.post].concat(mvLog.map((x) => x.rows))) {
  for (const x of arr) {
    if (x.zh) continue;
    const z = ZH[x.sym];
    if (z) { x.ind = z.ind; x.zh = z.desc; }
  }
}
/* 赛道归类补写（此时 trackOfClass 已定义） */
mvLog.forEach((r) => r.rows.forEach((x) => { if (!x.track) x.track = trackOfClass(x.sym, ""); }));
writeFileSync("movers-log.json", JSON.stringify(mvLog, null, 1));

/* ② 非财报异动的「滚动积累」：最近 6 个场次，按市值门槛过滤后交给页面
   （页面按 日期倒序 → 市值倒序 排，表内滚动只显示 10 行） */
const tierThr = (r) => (r.mcap != null && r.mcap >= 10e9) ? 3 : (r.mcap != null && r.mcap >= 2e9) ? 5 : 8;
movers.rolling = mvLog.slice(0, 6).map((x) => ({
  date: x.date,
  session: x.session,
  rows: (x.rows || [])
    .filter((r) => Math.abs(r.mv || 0) >= tierThr(r))
    .sort((a, b) => (b.mcap || 0) - (a.mcap || 0))
    .slice(0, 80)
    .map((r) => ({ sym: r.sym, name: r.name, sec: r.sec, ind: r.ind || "", zh: r.zh || "",
      mcap: r.mcap || null, mv: r.mv, px: r.px, prePx: r.prePx || null, postPx: r.postPx || null,
      closeChg: r.closeChg != null ? r.closeChg : null, earn: !!r.earn })),
}));
console.log("全市场异动：" + moverRows.length + " 只取到报价 · 盘前 ≥" + MV_EMIT + "% " + movers.pre.length +
  " 条（财报 " + movers.pre.filter((x) => x.earn).length + " / 非财报 " + movers.pre.filter((x) => !x.earn).length + "）" +
  " · 盘后 ≥" + MV_EMIT + "% " + movers.post.length +
  " 条（财报 " + movers.post.filter((x) => x.earn).length + " / 非财报 " + movers.post.filter((x) => !x.earn).length + "）");

/* ---------------- 全市场 52 周新高扫描 + 赛道归类 ----------------
   与异动共用同一份批量报价。判定口径：收盘价站上 52 周高点（容差 0.1%）。
   价格用 previousClose × (1+chg) 反推，避免 POSTPOST 时 quote 滞后返回前收
   （2026-11-13 早晨 AMD 被记成 552.9 即此原因，真实收盘 585.3）。 */
const seedSec = (sym) => (SEED_BY[sym] ? SEED_BY[sym].sec : "");
/* 公司名兜底：小盘银行/保险在 Nasdaq 的行业字段里常缺失或被标错（ASBH 被标成科技），按名称纠一次 */
const NAME_SEC = [
  [/\b(bancorp|bancshares|bank|savings|financial|insurance|insurer|reinsur)\b/i, "金融"],
  [/\b(therapeutics|pharmaceuticals|pharma|biotech|biosciences|biopharma)\b/i, "医疗"],
  [/\b(energy|petroleum|oil|gas|resources|drilling)\b/i, "能源"],
];
const secOf = (sym, name, uSector) =>
  seedSec(sym) || (NAME_SEC.find(([re]) => re.test(String(name || ""))) || [])[1] || SECTOR_CN[uSector] || uSector || "其它";
const uniBySym = Object.fromEntries(universe.map((u) => [u.sym, u]));
/* 第一步：宽筛。收盘价进入 52 周高点 ±3% 带内的才值得发历史请求 */
const usHighs = [];
let junkSkipped = 0;
const candidates = [];
for (const [sym, q] of Object.entries(mvQuote)) {
  if (q.regularMarketPrice == null || q.fiftyTwoWeekHigh == null) continue;
  const u = uniBySym[sym] || {};
  const nm = moverRows.find((x) => x.sym === sym)?.name || cleanName(u.name) || sym;
  if (isJunk(sym, nm) || isJunk(sym, u.name)) { junkSkipped++; continue; }
  /* 已结算收盘：前收 × (1+当日%)，规避 quote 在盘后返回前收 */
  const px = q.regularMarketPreviousClose != null && q.regularMarketChangePercent != null
    ? +(q.regularMarketPreviousClose * (1 + q.regularMarketChangePercent / 100)).toFixed(2)
    : +Number(q.regularMarketPrice).toFixed(2);
  if (!(px >= q.fiftyTwoWeekHigh * 0.97)) continue;
  candidates.push({ sym, q, nm, u, px });
}
console.log("新高候选（收盘价进入 52 周高点 3% 带内）：" + candidates.length + " 只，逐只取日线复核…");

/* 第二步：逐只取 10 年日线，按统一口径判定；命中的再回查全历史月线确认“历史新高” */
for (const { sym, q, nm, u, px } of candidates) {
  try {
    const rows = (await chart(sym, "10y")).rows;
    if (!rows.length) continue;
    /* 2026-12-18: Yahoo 10y 日线结算延迟——指数(^GSPC)已落 usCloseDate，但多数个股末根仍是前一交易日，
       导致严格 > 基准恒不成立（假阴性坑，+3% 大涨日却只扫到 1 只）。quote v7 的 regularMarketDayHigh/
       regularMarketPrice 已结算到 usCloseDate（regularMarketTime=16:00ET）。当 chart 末根落后时，
       用已结算的 quote 当日盘中最高价+收盘价合成当日 bar 追加到历史尾部，再走同一套 highMeta 口径
       （当日盘中最高价严格大于过去52周/上市以来最高盘中价，基准不含当日）——口径不变，仅补结算延迟。 */
    const synthBar = rows[rows.length - 1].date < usCloseDate;
    if (synthBar) {
      const dh = q.regularMarketDayHigh, cp = q.regularMarketPrice;
      if (dh == null || cp == null) continue; /* quote 也无当日数据才真正放弃 */
      rows.push({ date: usCloseDate, high: +dh, close: +cp });
    }
    const m = highMeta(rows);
    /* quote 的 dayHigh 只有分币精度；若合成为当日 bar 后与旧高四舍五入同价，
       不能证明“严格大于”，保守剔除（BMBL 2026-12-29：6.04 == 旧高 6.04）。 */
    if (synthBar && m && m.hi52 != null && +m.hiMax.toFixed(2) <= +m.hi52.toFixed(2)) {
      m.w52 = false; m.ath = false;
    }
    if (!m || m.date !== usCloseDate || (!m.w52 && !m.ath)) continue;
    let type = m.w52 ? "52w" : null;
    if (m.ath) {
      /* 10 年窗口装不下全部历史时（如 2000 年泡沫高点），用全历史月线确认。
         坑：Yahoo range=max&interval=1mo 的尾部会把「当前月」再返回一根（日期=最新交易日、
         高点/收盘与当日相同，甚至重排到上个月），拿它当“前高”会把当天价格当成历史高点，
         严格大于必然判否 —— KO/FWONA/LH/NWE/IBN 就是这样在两次运行间来回翻。
         所以只取「10 年以前」的月线做前高：近 10 年已由日线 hiAll 覆盖，无需月线参与。 */
      try {
        const mx = await (async () => {
          try { return (await chart(sym, "max")).rows; }
          catch { return (await chart(sym, "max")).rows; } /* 抖动重试一次，否则失败会直接放行 ATH */
        })();
        const cut10 = new Date(Date.parse(usCloseDate) - 365 * 10 * 86400000).toISOString().slice(0, 10);
        const old = mx.filter((r) => r.date < cut10);
        const oldHi = old.length ? Math.max(...old.map((r) => (r.high != null ? r.high : r.close))) : null;
        if (oldHi != null && !(m.hiMax > oldHi)) m.ath = false;
      } catch { /* 两次都失败时保守处理：仍按 10 年窗口结论 */ }
      if (m.ath) type = "ath";
    }
    if (!type) continue;
    usHighs.push({
      d: usCloseDate, sym, name: nm, type, market: "US",
      sec: secOf(sym, nm, u.sector),
      track: trackOfClass(sym, u.sector),
      px: +m.close.toFixed(2), chg: chgOf(q), d20: m.d20, ytd: m.ytd,
      hi52: m.hi52, hiDay: +m.hiMax.toFixed(2),
      mcap: q.marketCap || u.mcap || 0,
    });
  } catch (e) { console.warn("新高复核失败 " + sym + ": " + e.message); }
}
usHighs.sort((a, b) => (b.mcap || 0) - (a.mcap || 0));
console.log("全市场创新高：" + usHighs.length + " 只（52w " + usHighs.filter(x=>x.type==="52w").length +
  " / ath " + usHighs.filter(x=>x.type==="ath").length + "；宽筛剔除权证/优先股等 " + junkSkipped + " 只）");

/* 并入滚动日志（与 SEED 池检测的 52w/ATH 去重合并） */
try {
  let hl = JSON.parse(readFileSync("highs-log.json", "utf8"));
  hl = mergeHi(hl, usHighs);
  const cut2 = new Date(Date.parse(etToday) - 180 * 86400000).toISOString().slice(0, 10);
  hl = hl.filter((x) => x.d >= cut2).sort((a, b) => b.d.localeCompare(a.d) || a.sym.localeCompare(b.sym));
  writeFileSync("highs-log.json", JSON.stringify(hl, null, 1));
  /* 全市场扫描结果优先于池内检测（含 track/mcap，字段更全） */
  highs.today = mergeHi(highsToday, usHighs);
  /* 赛道归类统一补齐（POOL 检测发生在本段之前，那里还没有 trackOfClass） */
  const backfill = (rows) => rows.forEach((x) => { if (!x.track) x.track = trackOfClass(x.sym, x.sec || ""); });
  backfill(highs.today); backfill(hl);
  /* 新高跟踪：sym → 首次创新高日/价。用于「自首次新高以来」的累计涨跌幅，
     衡量新高之后是延续还是回落；同日重跑不重复计数（lastD 相同则 n 不变） */
  let hiTrack = {};
  try { hiTrack = JSON.parse(readFileSync("highs-track.json", "utf8")); } catch {}
  for (const x of highs.today) {
    if (x.type === "mkt") continue; /* 指数新高不进个股跟踪表 */
    const t = hiTrack[x.sym];
    if (!t) {
      hiTrack[x.sym] = { sym: x.sym, name: x.name, sec: x.sec, track: x.track,
        firstD: x.d, firstPx: x.px, lastD: x.d, lastPx: x.px, n: 1, everAth: x.type === "ath" };
    } else {
      if (t.lastD !== x.d) { t.n = (t.n || 1) + 1; t.lastD = x.d; }
      t.lastPx = x.px;
      t.everAth = !!t.everAth || x.type === "ath";
      if (x.sec) t.sec = x.sec;
      if (x.track) t.track = x.track;
      if (x.name) t.name = x.name;
    }
  }
  writeFileSync("highs-track.json", JSON.stringify(hiTrack, null, 1));
  /* follow 增补字段（供合并表筛选/排序）：类型（everAth→历史新高，否则 52 周新高）/
     市场 / 5 日 / 20 日 / YTD——每只标的取 1y 日线现算（并发 4 + 限速，约 74 只），
     现价用日线最后收盘兜底（比 quote 场次口径更接近「已结算」） */
  const fSyms = Object.values(hiTrack).map((t) => t.sym);
  const fCharts = {};
  for (let i = 0; i < fSyms.length; i += 4) {
    await Promise.all(fSyms.slice(i, i + 4).map(async (sym) => {
      try { fCharts[sym] = (await chart(sym, "1y")).rows; }
      catch (e) { console.warn("follow chart 失败 " + sym + ": " + e.message); }
    }));
    if (i + 4 < fSyms.length) await new Promise((r) => setTimeout(r, 260));
  }
  const fY0 = new Date().getFullYear() + "-01-01";
  highs.follow = Object.values(hiTrack)
    .map((t) => {
      const rows = fCharts[t.sym] || [];
      const lastC = rows.length && rows[rows.length - 1].close != null ? rows[rows.length - 1].close : null;
      const price = lastC != null ? lastC : t.lastPx;
      const chg = t.firstPx && price != null ? +((price / t.firstPx - 1) * 100).toFixed(2) : null;
      const d5 = price != null && rows.length >= 6 && rows[rows.length - 6].close != null
        ? +((price / rows[rows.length - 6].close - 1) * 100).toFixed(2) : null;
      const d20 = price != null && rows.length >= 22 && rows[rows.length - 22].close != null
        ? +((price / rows[rows.length - 22].close - 1) * 100).toFixed(2) : null;
      const y0 = rows.find((r) => r.date >= fY0);
      const ytd = price != null && y0 && y0.close != null ? +((price / y0.close - 1) * 100).toFixed(2) : null;
      return { ...t,
        lastPx: price != null ? +Number(price).toFixed(2) : t.lastPx,
        chg, market: "US", type: t.everAth ? "ath" : "52w", d5, d20, ytd };
    })
    .sort((a, b) => String(b.lastD || "").localeCompare(String(a.lastD || "")))
    .slice(0, 300);
  highs.log = recentLog(hl, 20);
  highs.daily = aggHighsDaily(hl);
  highs.logDays = highs.daily.length;
  highs.logTotal = hl.length;
  const withTrack = (rows) => {
    const byMkt = {}, bySec = {}, byTrack = {}, byType = {};
    rows.forEach((x) => {
      byMkt[x.market] = (byMkt[x.market] || 0) + 1;
      bySec[x.sec || "其它"] = (bySec[x.sec || "其它"] || 0) + 1;
      const tk = x.track || SEED_TRACK[x.sym] || "其它";
      byTrack[tk] = (byTrack[tk] || 0) + 1;
      byType[x.type] = (byType[x.type] || 0) + 1;
    });
    return { byMkt, bySec, byTrack, byType, total: rows.length, days: new Set(rows.map((x) => x.d)).size };
  };
  const wk = withTrack(hl.filter((x) => x.d >= new Date(Date.parse(etToday) - 7 * 86400000).toISOString().slice(0, 10)));
  const mo = withTrack(hl.filter((x) => x.d >= new Date(Date.parse(etToday) - 30 * 86400000).toISOString().slice(0, 10)));
  highs.weekly = { ...wk, window: 7 };
  highs.monthly = { ...mo, window: 30 };
} catch (e) { console.warn("全市场新高日志合并失败:", e.message); }

/* ---------------- 业绩超预期股票存档（按自然季度长期滚动） ----------------
   纳入标准：财报公布后「对应场次收盘」涨幅——大市值 >3% / 中型 >5% / 小型 >8%
   · 盘前公布：公布当日收盘涨幅（相对前一交易日收盘）
   · 盘后公布：次日收盘涨幅（相对公布日收盘）
   涨幅统一用日线收盘自己算（不依赖 quote 的当日涨跌，避免 07:30 / 20:30 场次错位）；
   次日还没收盘的先记 pending，下一轮补齐。 */
const BEAT_CUT = (mcap) => (mcap >= 10e9 ? 3 : mcap >= 2e9 ? 5 : 8);
const BEAT_SIZE = (mcap) => (mcap >= 10e9 ? "大市值" : mcap >= 2e9 ? "中型" : "小型");
const quarterOf = (d) => (d && d.length >= 7 ? d.slice(0, 4) + "Q" + (Math.floor((+d.slice(5, 7) - 1) / 3) + 1) : "—");

let beatLog = [];
try { beatLog = JSON.parse(readFileSync("earn-beat-log.json", "utf8")); } catch {}
if (!Array.isArray(beatLog)) beatLog = [];
beatLog.forEach((x) => { x.isNew = false; });
const beatByKey = new Map(beatLog.map((x) => [x.sym + "|" + x.d, x]));

async function reactionChg(sym, announceD, sess) {
  try {
    const rows = (await chart(sym, "1mo")).rows;
    if (!rows.length) return null;
    const i = rows.findIndex((r) => r.date === announceD);
    if (i < 0) return null;
    /* 当日这根 bar 在美东 16:00 之前是「未收盘的半根」，不能当收盘价用 */
    const closed = (dt) => !(dt === ET_TODAY && ET_HOUR < 16);
    if (sess === "pre") {
      /* 盘前公布：公布日收盘 vs 前一交易日收盘 */
      if (i === 0) return null;
      if (!closed(rows[i].date)) return null;
      return { chg: +((rows[i].close / rows[i - 1].close - 1) * 100).toFixed(2), px: rows[i].close, at: rows[i].date };
    }
    /* 盘后公布：次日收盘 vs 公布日收盘 */
    if (i + 1 >= rows.length) return null; /* 次日还没收盘 */
    if (!closed(rows[i + 1].date)) return null;
    return { chg: +((rows[i + 1].close / rows[i].close - 1) * 100).toFixed(2), px: rows[i + 1].close, at: rows[i + 1].date };
  } catch { return null; }
}

/* 候选池：当日/前一交易日「全部」已披露公司（市值 ≥5 亿美元，按市值取前 40），
   不走展示用的前 8 家 —— 否则中型/小型永远进不了档，规模门槛就形同虚设。
   归档准则只有一条：业绩公布后「对应场次收盘」涨幅达到阈值（大 3% / 中 5% / 小 8%）。
   盘前公布的（当日收盘达标）与盘后公布的（次日收盘达标）一视同仁。 */
async function beatCandidates(date, sess) {
  let rows = [];
  try { rows = (await cal(date, sess === "pre" ? "time-pre-market" : "time-after-hours")).rows; } catch { return []; }
  const seen = new Set();
  return rows
    .filter((r) => r.symbol && capNum(r.marketCap) >= 5e8)
    .sort((a, b) => capNum(b.marketCap) - capNum(a.marketCap))
    .filter((r) => (seen.has(r.symbol) ? false : (seen.add(r.symbol), true)))
    .slice(0, 40)
    .map((r) => { const mcap = capNum(r.marketCap); return { sess, annD: date, r, mcap, cut: BEAT_CUT(mcap), size: BEAT_SIZE(mcap) }; });
}

const beatCand = [...(await beatCandidates(TODAY, "pre")), ...(await beatCandidates(YEST, "post"))];

/* 第一遍：能算出「公布后收盘涨幅」的先算；算不出来（该场次还没收盘）的收一批报价做粗筛 */
const rcMap = new Map(), needHint = [];
for (const c of beatCand) {
  const key = c.r.symbol + "|" + c.annD;
  const old = beatByKey.get(key);
  if (old && old.chg != null) continue;              /* 已定稿，不再重复请求 */
  /* 老记录补算必须用它自己登记的场次：盘前公布的人不会出现在次日 post 名单里 */
  const rc = await reactionChg(c.r.symbol, c.annD, old ? old.sess : c.sess);
  if (rc) rcMap.set(key, rc); else needHint.push(c);
}
const hintMap = new Map();
if (needHint.length) {
  const qm = await quotes([...new Set(needHint.map((c) => c.r.symbol))]);
  for (const c of needHint) {
    const q = qm[c.r.symbol] || {};
    const prev = q.regularMarketPreviousClose, reg = q.regularMarketPrice;
    const pre = q.preMarketPrice && prev ? (q.preMarketPrice / prev - 1) * 100 : null;
    const post = q.postMarketPrice && reg ? (q.postMarketPrice / reg - 1) * 100 : null;
    const day = q.regularMarketChangePercent ?? null;
    /* 盘前公布 → 看当日盘中涨跌；盘后公布 → 看次日盘前（基准同为公布日收盘），再退回盘后价 */
    hintMap.set(c.r.symbol + "|" + c.annD, c.sess === "pre" ? (day ?? pre) : (post ?? pre));
  }
}
/* 建档时点的报价（= 公布前的最近收盘价），用于把市值换算到「公布后收盘」时点 */
const beatQ = await quotes([...new Set(beatCand.map((c) => c.r.symbol))].concat(beatLog.map((x) => x.sym)));
/* 东财快讯语料：给存档记录补「公司指引」，跟着存档落盘，方便复盘 */
const KX = await buildKx().catch(() => []);

/* 旧记录迁移：补中文行业/简介、指引、建档时点价（算公布后收盘市值用） */
for (const rec of beatLog) {
  if (!rec.zhDone) {
    const z = await companyZh(rec.sym);
    if (z) { rec.sec = z.ind; rec.desc = z.desc; }
    rec.zhDone = true;
  }
  if (rec.capPx == null) {
    const q = beatQ[rec.sym];
    if (q && q.regularMarketPrice) rec.capPx = +Number(q.regularMarketPrice).toFixed(2);
  }
  if (rec.px != null && rec.mcapAt == null && rec.capPx) rec.mcapAt = Math.round(rec.mcap * rec.px / rec.capPx);
  if (!rec.guide) { const g = await earnGuide(KX, rec.sym, rec.name, rec.d); if (g) rec.guide = g; }
}

let beatAdded = 0;
for (const c of beatCand) {
  const key = c.r.symbol + "|" + c.annD;
  const old = beatByKey.get(key);
  if (old && old.chg != null) continue;
  const rc = rcMap.get(key) || null;
  const hint = rc ? rc.chg : hintMap.get(key);
  const qualifies = rc ? rc.chg > c.cut : (hint != null && hint > c.cut);
  if (!qualifies && !old) continue;                  /* 没到门槛的新候选不留档 */
  let rec = old;
  if (!rec) {
    const ya = await yahooActual(c.r.symbol);
    const zpro = await companyZh(c.r.symbol);
    const ra = ya && ya.actual != null ? +ya.actual : numOf(c.r.eps);
    const re = ya && ya.estimate != null ? +ya.estimate : numOf(c.r.epsForecast);
    const capPxQ = beatQ[c.r.symbol];
    const capPx = capPxQ && capPxQ.regularMarketPrice ? +Number(capPxQ.regularMarketPrice).toFixed(2) : null;
    rec = {
      d: c.annD, sess: c.sess, sym: c.r.symbol, name: cleanName(c.r.name) || c.r.symbol,
      size: c.size, cut: c.cut,
      chg: rc ? rc.chg : null, at: rc ? rc.at : null, px: rc ? +rc.px.toFixed(2) : null,
      mcap: Math.round(c.mcap),
      capPx, mcapAt: (rc && capPx) ? Math.round(c.mcap * rc.px / capPx) : null,
      epsAct: ra != null ? +ra.toFixed(3) : null,
      epsEst: re != null ? +re.toFixed(3) : null,
      surp: ra != null && re ? +(((ra - re) / Math.abs(re)) * 100).toFixed(1) : null,
      rev: ya && ya.fund && ya.fund.rev ? Math.round(ya.fund.rev) : null,
      net: ya && ya.fund && ya.fund.net ? Math.round(ya.fund.net) : null,
      sec: (zpro && zpro.ind) || "—",
      desc: (zpro && zpro.desc) || "",
      guide: await earnGuide(KX, c.r.symbol, cleanName(c.r.name) || c.r.symbol, c.annD),
      q: quarterOf(c.annD),
      addedAt: new Date().toISOString(),
      zhDone: true,
      isNew: true,
    };
    beatLog.push(rec); beatByKey.set(key, rec); beatAdded++;
  } else if (rc) {
    /* 补算后不达门槛的（pending 阶段只是粗筛）直接撤档 */
    if (rc.chg <= rec.cut) { beatLog = beatLog.filter((y) => y !== rec); beatByKey.delete(key); continue; }
    rec.chg = rc.chg; rec.at = rc.at; rec.px = +rc.px.toFixed(2); rec.isNew = true;
    if (rec.capPx) rec.mcapAt = Math.round(rec.mcap * rec.px / rec.capPx);
    if (!rec.guide) { const g = await earnGuide(KX, rec.sym, rec.name, rec.d); if (g) rec.guide = g; }
  }
}

/* 兜底补齐：pending 记录可能在后续场次里不再出现在候选名单（盘前的不会进次日 post 名单），
   每轮单独扫一遍近 10 天的 pending，够门槛就定稿、不够就撤档。 */
const pendingOld = beatLog.filter((x) => x.chg == null);
for (const rec of pendingOld) {
  if (Date.parse(TODAY) - Date.parse(rec.d) > 10 * 864e5) continue;
  const rc = await reactionChg(rec.sym, rec.d, rec.sess);
  if (!rc) continue;
  if (rc.chg <= rec.cut) { beatLog = beatLog.filter((y) => y !== rec); beatByKey.delete(rec.sym + "|" + rec.d); continue; }
  rec.chg = rc.chg; rec.at = rc.at; rec.px = +rc.px.toFixed(2);
  if (rec.capPx) rec.mcapAt = Math.round(rec.mcap * rec.px / rec.capPx);
  if (!rec.guide) { const g = await earnGuide(KX, rec.sym, rec.name, rec.d); if (g) rec.guide = g; }
}
/* 富途兜底：Yahoo 缺营收/净利时，用富途「业绩」页补齐（只补缺项）
   安全阀：富途返回的 reportTime 必须与公布日相差 ≤10 天，且财季为最新一期，避免把上一季的数贴到本季
   （investing.com 有 Cloudflare 403，未采用；Yahoo 仍是主源，Nasdaq 补日历，东财补指引表述） */
async function futuEarn(sym) {
  const u = `https://www.futunn.com/stock/${encodeURIComponent(sym)}-US/earnings`;
  try {
    const ctl = new AbortController();
    const tm = setTimeout(() => ctl.abort(), 20000);
    const r = await fetch(u, { headers: { "User-Agent": UA, "Accept-Language": "zh-CN,zh;q=0.9" }, signal: ctl.signal });
    clearTimeout(tm);
    if (!r.ok) return null;
    const h = await r.text();
    const i = h.indexOf('"earningReport":');
    if (i < 0) return null;
    let st = h.indexOf("{", i), depth = 0, end = -1, inStr = false, esc = false;
    for (let k = st; k < h.length; k++) {
      const c = h[k];
      if (inStr) { if (esc) esc = false; else if (c === "\\") esc = true; else if (c === '"') inStr = false; continue; }
      if (c === '"') { inStr = true; continue; }
      if (c === "{") depth++; else if (c === "}") { depth--; if (depth === 0) { end = k + 1; break; } }
    }
    if (end < 0) return null;
    const j = JSON.parse(h.slice(st, end));
    const ind = j.indicators || [];
    const pick = (t) => ind.find((x) => x.type === t) || {};
    const n = (v) => (v == null || !Number.isFinite(+v) ? null : +v / 1e4);   /* 富途指标按「万」放大 */
    const rev = pick(1), eps = pick(2), net = pick(4);
    const rt = j.reportTime ? +j.reportTime * 1000 : null;
    return { rev: n(rev.actualValue), revEst: n(rev.predictValue),
      epsAct: n(eps.actualValue), epsEst: n(eps.predictValue), net: n(net.actualValue),
      fy: (j.titleInfo || {}).fiscalYear || null, fq: (j.titleInfo || {}).quarter || null, rt };
  } catch { return null; }
}
const futuNeed = beatLog.filter((x) => x.rev == null || x.net == null).slice(0, 8);
let futuOk = 0;
for (const rec of futuNeed) {
  const f = await futuEarn(rec.sym);
  if (!f || f.rev == null) continue;
  if (f.rt != null && Math.abs(f.rt - Date.parse(rec.d + "T00:00:00Z")) > 10 * 864e5) continue;  /* 对不上公布日就不用 */
  if (rec.rev == null) rec.rev = f.rev;
  if (rec.net == null && f.net != null) rec.net = f.net;
  if (rec.epsAct == null && f.epsAct != null) rec.epsAct = f.epsAct;
  if (rec.epsEst == null && f.epsEst != null) rec.epsEst = f.epsEst;
  rec.srcExtra = "富途";
  futuOk++;
}
if (futuNeed.length) console.log("富途补业绩：" + futuOk + "/" + futuNeed.length + " 条补齐");

/* 只保留最近 4 个季度、最多 400 条 */
const qs = [...new Set(beatLog.map((x) => x.q))].sort().reverse().slice(0, 4);
beatLog = beatLog.filter((x) => qs.includes(x.q)).slice(-400);
zhSave();
writeFileSync("earn-beat-log.json", JSON.stringify(beatLog, null, 1));
const beatQuarters = qs.map((q) => ({ q, rows: beatLog.filter((x) => x.q === q).sort((a, b) => b.d.localeCompare(a.d)) }));
console.log("业绩超预期存档：" + beatLog.length + " 条（本轮新增 " + beatAdded + "）· 季度 " + qs.join("/") +
  " · 待收盘确认 " + beatLog.filter((x) => x.chg == null).length + " 条 · 指引已补 " + beatLog.filter((x) => x.guide && x.guide.length).length + " 条");

const out = {  meta: { syncedAt: new Date().toISOString(), source: "Yahoo Finance / Nasdaq", preDate: TODAY, postDate: YEST },
  quotes: quotesOut, sectors, btc, eth, breadth, spxVol,
  earnings: { preDate: TODAY, postDate: YEST,
              pre: pre.rows, preTotal: pre.total, preHit: pre.hit, preCached: pre.fromCache,
              post: post.rows, postTotal: post.total, postHit: post.hit, postCached: post.fromCache },
  nextEarn,
  crosscheck,
  tracks: trackData,
  highs,
  earnBeat: { updatedAt: new Date().toISOString(), quarters: beatQuarters, total: beatLog.length,
              pending: beatLog.filter((x) => x.chg == null).length },
  gpuRent,
  movers,
};
writeFileSync("cal-cache.json", JSON.stringify(CALCACHE, null, 1), "utf8");
writeFileSync("live-extra.js", "window.YF_DATA = " + JSON.stringify(out, null, 1) + ";\n", "utf8");
console.log(`live-extra.js｜校验 ${crosscheck ? crosscheck.okCount + "/" + crosscheck.total : "n/a"}｜板块 ${Object.keys(sectors).length}｜盘前 ${pre.rows.length}/${pre.total}｜盘后 ${post.rows.length}/${post.total}｜下次财报 ${Object.keys(nextEarn).length}｜BTC ${btc ? "ok" : "fail"}｜量能 ${spxVol ? "ok" : "fail"}`);
