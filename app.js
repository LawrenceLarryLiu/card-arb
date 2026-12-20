/* Card Arb — offline US/UK Pokemon price arbitrage. Data lives in IndexedDB; refresh is manual. */
"use strict";

const GRADES = { raw: "Raw NM", grade9: "Grade 9", psa10: "PSA 10" };
const DEFAULTS = {
  usSellFeePct: 13.25, usSellFixed: 0.40, usShip: 5,
  ukSellFeePct: 0, ukSellFixed: 0, ukShip: 3.5,
  ukImportVatPct: 20, usImportDutyPct: 0,
  fxSpreadPct: 1, buyDiscountPct: 0,
  minSales30d: 3, minProfitGbp: 10, includeUnknown: false,
  ghOwner: "", ghRepo: "", ghToken: "", ghBranch: "data", ghWorkflow: "refresh.yml",
};

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/* ---------- storage ---------- */
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};
const idb = {
  _db: null,
  open() {
    if (this._db) return Promise.resolve(this._db);
    return new Promise((res, rej) => {
      const r = indexedDB.open("cardarb", 1);
      r.onupgradeneeded = () => r.result.createObjectStore("kv");
      r.onsuccess = () => res((this._db = r.result));
      r.onerror = () => rej(r.error);
    });
  },
  async get(k) {
    try { const db = await this.open(); return await new Promise((res, rej) => { const q = db.transaction("kv").objectStore("kv").get(k); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); }); }
    catch { return undefined; }
  },
  async set(k, v) {
    try { const db = await this.open(); await new Promise((res, rej) => { const t = db.transaction("kv", "readwrite"); t.objectStore("kv").put(v, k); t.oncomplete = res; t.onerror = () => rej(t.error); }); return true; }
    catch { return false; }
  },
};

let S = { ...DEFAULTS, ...store.get("settings", {}) };
let DATA = null;
const ui = { dir: store.get("dir", "US>UK"), grade: "all", sort: "profit", q: "", set: "all" };

/* ---------- money ---------- */
const fmt = (v, cur, dp) => v == null || isNaN(v) ? "—" :
  (v < 0 ? "−" : "") + (cur === "us" ? "$" : "£") + Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: dp ?? (Math.abs(v) < 100 ? 2 : 0), maximumFractionDigits: dp ?? (Math.abs(v) < 100 ? 2 : 0) });
const pct = (v) => v == null || !isFinite(v) ? "—" : (v >= 0 ? "+" : "−") + Math.abs(v * 100).toFixed(0) + "%";

function rate() { return DATA?.fx?.gbpPerUsd || 0.79; }
function convert(v, from) { return from === "us" ? v * rate() : v / rate(); }

/* Profit of buying `item` in grade `g` in region `from` and selling in the other region.
   buyOverride = asking price in the buy region's currency (calculator). */
function calc(item, g, dir, buyOverride) {
  const from = dir === "US>UK" ? "us" : "uk", to = from === "us" ? "uk" : "us";
  const b = item[from]?.[g], s = item[to]?.[g];
  const buyMkt = b?.price, sell = s?.price;
  if (sell == null || (buyMkt == null && buyOverride == null)) return null;
  const buy = buyOverride != null ? buyOverride : buyMkt * (1 - S.buyDiscountPct / 100);
  const converted = convert(buy, from);
  const fxCost = converted * S.fxSpreadPct / 100;
  const importPct = to === "uk" ? S.ukImportVatPct : S.usImportDutyPct;
  const importCost = (converted + fxCost) * importPct / 100;
  const cost = converted + fxCost + importCost;
  const feePct = to === "uk" ? S.ukSellFeePct : S.usSellFeePct;
  const fixed = to === "uk" ? S.ukSellFixed : S.usSellFixed;
  const ship = to === "uk" ? S.ukShip : S.usShip;
  const fee = sell * feePct / 100 + fixed;
  const net = sell - fee - ship;
  const profit = net - cost;
  return { from, to, b, s, buy, converted, fxCost, importCost, importPct, cost, sell, fee, ship, net, profit, roi: profit / cost };
}

function liquid(e) {
  if (!e) return false;
  if (e.sales30d == null) return S.includeUnknown;
  return e.sales30d >= S.minSales30d;
}

const STALE_DAYS = 45;
function daysOld(d) { return d ? Math.floor((Date.now() - new Date(d)) / 86400000) : null; }
function ukAge() {
  const sets = Object.values(DATA?.ukSets || {});
  if (!sets.length) return null;
  const ds = sets.map((s) => daysOld(s.asOf));
  return { n: sets.length, newest: Math.min(...ds), oldest: Math.max(...ds) };
}

function gradesFor(item) { return item.kind === "sealed" ? ["raw"] : ["raw", "psa10", "grade9"]; }
function gradeLabel(item, g) { return item.kind === "sealed" ? "Sealed" : GRADES[g]; }

/* ---------- top 20 ---------- */
function opportunities() {
  if (!DATA) return [];
  const out = [];
  const minProfit = (dir) => dir === "US>UK" ? S.minProfitGbp : S.minProfitGbp / rate();
  for (const it of DATA.items) {
    if (ui.grade === "sealed" && it.kind !== "sealed") continue;
    if (ui.grade !== "all" && ui.grade !== "sealed" && it.kind === "sealed") continue;
    for (const g of gradesFor(it)) {
      if (ui.grade !== "all" && ui.grade !== "sealed" && g !== ui.grade) continue;
      const r = calc(it, g, ui.dir);
      if (!r || r.profit < minProfit(ui.dir)) continue;
      if (!liquid(r.b) || !liquid(r.s)) continue;
      out.push({ it, g, r });
    }
  }
  out.sort((a, b) => ui.sort === "roi" ? b.r.roi - a.r.roi : b.r.profit - a.r.profit);
  return out;
}

function renderTop() {
  $$("#dirSeg button").forEach((b) => b.classList.toggle("on", b.dataset.dir === ui.dir));
  $$("#gradeChips .chip").forEach((b) => b.classList.toggle("on", b.dataset.g === ui.grade));
  $("#sortBtn").textContent = "Sort: " + (ui.sort === "roi" ? "ROI %" : "Profit");
  const list = $("#topList");
  if (!DATA) { list.innerHTML = emptyState(); $("#topCount").textContent = ""; return; }
  if (!DATA.items.some((i) => i.uk)) {
    $("#topCount").textContent = "";
    list.innerHTML = `<div class="empty">No UK prices in this data yet, so there's nothing to compare.<br><small>${esc(DATA.status?.uk || "")}</small><br>US prices are still searchable in the Search tab.</div>`;
    return;
  }
  const opps = opportunities();
  $("#topCount").textContent = `${opps.length} qualifying · showing top ${Math.min(20, opps.length)}`;
  list.innerHTML = opps.length ? opps.slice(0, 20).map((o, i) => oppRow(o, i + 1)).join("") :
    `<div class="empty">Nothing clears your filters right now.<br>Try lowering “Min profit” or “Min sales / 30 days” in Settings.</div>`;
}

function oppRow({ it, g, r }, rank) {
  const fb = (r.b.fallback || r.s.fallback) ? `<span class="badge fb">eBay</span>` : "";
  const ukE = r.from === "uk" ? r.b : r.s, age = daysOld(ukE.asOf);
  const old = age != null && age > STALE_DAYS ? `<span class="badge fb">UK ${age}d old</span>` : "";
  return `<button class="item" data-id="${esc(it.id)}" data-g="${g}">
    <span class="rank">${rank}</span>
    ${thumb(it)}
    <span>
      <div class="title">${esc(it.name)}</div>
      <div class="sub"><span class="badge">${gradeLabel(it, g)}</span>${fb}${old}${esc(it.set)}${it.number ? " · " + esc(it.number) : ""}</div>
      <div class="path num"><span class="${r.from}">${fmt(r.buy, r.from)}</span> → <span class="${r.to}">${fmt(r.sell, r.to)}</span></div>
    </span>
    <span class="profit num"><b class="${r.profit >= 0 ? "pos" : "neg"}">${fmt(r.profit, r.to, 0)}</b><small>${pct(r.roi)}</small></span>
  </button>`;
}

function thumb(it) {
  return it.image ? `<img class="thumb" loading="lazy" src="${esc(it.image)}" alt="" onerror="this.style.visibility='hidden'">` : `<span class="thumb"></span>`;
}

function emptyState() {
  return `<div class="empty">No data on this device yet.<br>Tap <b>refresh</b> (top right) while you're online.<br><small>Set up your GitHub details in Settings first.</small></div>`;
}

/* ---------- search ---------- */
function renderSetChips() {
  if (!DATA) { $("#setChips").innerHTML = ""; return; }
  const sets = ["all", ...DATA.sets.map((s) => s.name).reverse()];
  $("#setChips").innerHTML = sets.map((s) => `<button class="chip ${ui.set === s ? "on" : ""}" data-set="${esc(s)}">${s === "all" ? "All sets" : esc(s)}</button>`).join("");
}

function renderSearch() {
  const list = $("#searchList");
  if (!DATA) { list.innerHTML = emptyState(); return; }
  const terms = ui.q.toLowerCase().split(/\s+/).filter(Boolean);
  let res = DATA.items.filter((it) => {
    if (ui.set !== "all" && it.set !== ui.set) return false;
    const hay = `${it.name} ${it.set} ${it.number || ""} ${it.rarity || ""}`.toLowerCase();
    return terms.every((t) => hay.includes(t));
  });
  if (!terms.length && ui.set === "all") {
    list.innerHTML = `<div class="empty">${DATA.items.length.toLocaleString()} items across ${DATA.sets.length} sets.<br>Search by name, number or product type.</div>`;
    return;
  }
  res.sort((a, b) => (b.us?.psa10?.price || b.us?.raw?.price || 0) - (a.us?.psa10?.price || a.us?.raw?.price || 0));
  const shown = res.slice(0, 100);
  list.innerHTML = shown.map((it) => {
    const g = "raw";
    const us = it.us?.[g]?.price, uk = it.uk?.[g]?.price;
    const p10 = it.kind === "card" ? `<span class="badge">PSA 10</span><span class="us">${fmt(it.us?.psa10?.price, "us")}</span> / <span class="uk">${fmt(it.uk?.psa10?.price, "uk")}</span>` : "";
    return `<button class="item norank" data-id="${esc(it.id)}" data-g="${g}">
      ${thumb(it)}
      <span>
        <div class="title">${esc(it.name)}</div>
        <div class="sub">${esc(it.set)}${it.number ? " · " + esc(it.number) : ""}${it.rarity ? " · " + esc(it.rarity) : ""}</div>
        <div class="pair num"><span><span class="badge">${it.kind === "sealed" ? "Sealed" : "Raw"}</span><span class="us">${fmt(us, "us")}</span> / <span class="uk">${fmt(uk, "uk")}</span></span><span>${p10}</span></div>
      </span><span></span>
    </button>`;
  }).join("") + (res.length > 100 ? `<div class="empty">${res.length - 100} more — refine your search.</div>` : "") +
    (!res.length ? `<div class="empty">No matches.</div>` : "");
}

/* ---------- detail sheet ---------- */
function openSheet(id, g) {
  const it = DATA.items.find((x) => x.id === id);
  if (!it) return;
  const sheet = $("#sheet");
  const rows = gradesFor(it).map((gr) => {
    const cell = (reg) => {
      const e = it[reg]?.[gr];
      if (!e) return `<td>—</td>`;
      const meta = [e.src, e.sales30d != null ? `${e.sales30d} sales/30d` : "sales n/a"];
      if (e.fallback) meta.push(`primary ${fmt(e.primaryPrice, reg)}`);
      if (e.lastSold) meta.push(`last ${fmt(e.lastSold, reg)} ${e.lastSoldDate || ""}`);
      if (e.asOf) meta.push(`as of ${e.asOf} (${daysOld(e.asOf)}d)`);
      return `<td class="num"><b class="${reg}">${fmt(e.price, reg)}</b>${e.fallback ? ' <span class="badge fb">eBay</span>' : ""}<small>${esc(meta.join(" · "))}</small></td>`;
    };
    return `<tr><td>${gradeLabel(it, gr)}</td>${cell("us")}${cell("uk")}</tr>`;
  }).join("");
  const links = [it.tcgUrl && `<a href="${esc(it.tcgUrl)}" target="_blank" rel="noopener">TCGplayer</a>`,
    it.pcUrl && `<a href="${esc(it.pcUrl)}" target="_blank" rel="noopener">PriceCharting</a>`,
    it.ukUrl && `<a href="${esc(it.ukUrl)}" target="_blank" rel="noopener">UK source</a>`].filter(Boolean).join("");

  sheet.innerHTML = `<div class="grab"></div>
    <div class="hero">${it.image ? `<img src="${esc(it.image)}" alt="">` : "<span></span>"}
      <div><h2>${esc(it.name)}</h2><div class="sub">${esc(it.set)}${it.number ? " · " + esc(it.number) : ""}${it.rarity ? " · " + esc(it.rarity) : ""}</div>
      <div class="note" style="margin-top:6px">FX: £1 = $${(1 / rate()).toFixed(4)} (${esc(DATA.fx?.date || "")})</div></div></div>
    <table class="prices"><thead><tr><th>Grade</th><th class="us">US</th><th class="uk">UK</th></tr></thead><tbody>${rows}</tbody></table>
    <div class="card">
      <h3>Deal check</h3>
      <div class="calc-in">
        <label class="f">Grade<select id="cGrade">${gradesFor(it).map((gr) => `<option value="${gr}" ${gr === g ? "selected" : ""}>${gradeLabel(it, gr)}</option>`).join("")}</select></label>
        <label class="f">Direction<select id="cDir"><option value="US>UK" ${ui.dir === "US>UK" ? "selected" : ""}>Buy US → sell UK</option><option value="UK>US" ${ui.dir === "UK>US" ? "selected" : ""}>Buy UK → sell US</option></select></label>
        <label class="f" style="grid-column:1/-1"><span id="cAskLbl">Asking price</span><input id="cAsk" type="number" inputmode="decimal" step="0.01" placeholder="Leave blank to use market price"></label>
      </div>
      <div class="breakdown" id="cOut"></div>
    </div>
    <div class="links">${links}</div>`;
  const recalc = () => {
    const gr = $("#cGrade").value, dir = $("#cDir").value;
    const from = dir === "US>UK" ? "us" : "uk";
    $("#cAskLbl").textContent = `Asking price (${from === "us" ? "$" : "£"})`;
    const askRaw = $("#cAsk").value;
    const r = calc(it, gr, dir, askRaw === "" ? undefined : parseFloat(askRaw));
    if (!r) { $("#cOut").innerHTML = `<div>Missing ${from === "us" ? "UK" : "US"} price for this grade.</div>`; return; }
    const to = r.to;
    $("#cOut").innerHTML = `
      <div><span>Buy (${askRaw === "" ? "market" : "asking"})</span><span class="num">${fmt(r.buy, r.from)} = ${fmt(r.converted, to)}</span></div>
      ${r.fxCost ? `<div><span>FX spread ${S.fxSpreadPct}%</span><span class="num">${fmt(r.fxCost, to)}</span></div>` : ""}
      ${r.importCost ? `<div><span>${to === "uk" ? "UK import VAT" : "US duty"} ${r.importPct}%</span><span class="num">${fmt(r.importCost, to)}</span></div>` : ""}
      <div><span>Sell at market</span><span class="num">${fmt(r.sell, to)}</span></div>
      <div><span>Selling fees</span><span class="num">−${fmt(r.fee, to)}</span></div>
      <div><span>Shipping</span><span class="num">−${fmt(r.ship, to)}</span></div>
      <div class="total"><span>Profit</span><span class="num ${r.profit >= 0 ? "pos" : "neg"}">${fmt(r.profit, to)} (${pct(r.roi)})</span></div>
      ${askRaw === "" ? "" : `<div><span>Break-even asking price</span><span class="num">${fmt(breakEven(it, gr, dir), r.from)}</span></div>`}
      ${(!liquid(r.b) || !liquid(r.s)) ? `<div style="color:var(--warn)"><span>⚠ Thin sales on one side — price is less reliable</span></div>` : ""}`;
  };
  ["cGrade", "cDir"].forEach((i) => $("#" + i).addEventListener("change", recalc));
  $("#cAsk").addEventListener("input", recalc);
  recalc();
  $("#sheetBg").classList.add("on");
  requestAnimationFrame(() => sheet.classList.add("on"));
  sheet.scrollTop = 0;
}

function breakEven(it, g, dir) {
  // profit is linear in buy price: solve calc(...).profit = 0
  const a = calc(it, g, dir, 0), b = calc(it, g, dir, 100);
  if (!a || !b) return null;
  const slope = (b.profit - a.profit) / 100;
  return slope ? -a.profit / slope : null;
}

function closeSheet() { $("#sheet").classList.remove("on"); $("#sheetBg").classList.remove("on"); }

/* ---------- settings ---------- */
const SETTINGS_UI = [
  ["Selling in the US", [
    ["usSellFeePct", "Selling fee %", "eBay.com ≈ 13.25% for trading cards"],
    ["usSellFixed", "Fixed fee per sale ($)"],
    ["usShip", "Shipping cost ($)"],
    ["usImportDutyPct", "US import duty %", "Trading cards are generally duty-free"],
  ]],
  ["Selling in the UK", [
    ["ukSellFeePct", "Selling fee %", "eBay.co.uk private sellers pay no final value fee; business sellers ≈ 12.8%"],
    ["ukSellFixed", "Fixed fee per sale (£)"],
    ["ukShip", "Shipping cost (£)"],
    ["ukImportVatPct", "UK import VAT %", "20% once you're over the £390 personal allowance; set 0 if you're within it"],
  ]],
  ["Buying & FX", [
    ["fxSpreadPct", "FX spread / card fee %"],
    ["buyDiscountPct", "Typical discount vs market %", "How far under market you usually buy at shows"],
  ]],
  ["Top 20 filters", [
    ["minSales30d", "Min sales / 30 days (each side)"],
    ["minProfitGbp", "Min profit (£)"],
    ["includeUnknown", "Include items with unknown sales volume", null, "bool"],
  ]],
];

function renderSettings() {
  const groups = SETTINGS_UI.map(([title, rows]) => `<div class="set-group"><h3>${title}</h3>${rows.map(([k, label, hint, type]) =>
    `<div class="set-row"><span>${label}${hint ? `<small>${hint}</small>` : ""}</span>${type === "bool"
      ? `<input type="checkbox" data-k="${k}" ${S[k] ? "checked" : ""} style="width:22px;height:22px">`
      : `<input type="number" inputmode="decimal" step="any" data-k="${k}" value="${S[k]}">`}</div>`).join("")}</div>`).join("");
  const d = DATA;
  $("#settingsForm").innerHTML = groups + `
    <div class="set-group"><h3>Refresh (GitHub)</h3>
      <div class="set-row"><span>Owner<small>Your GitHub username</small></span><input class="wide" type="text" data-k="ghOwner" value="${esc(S.ghOwner)}" autocapitalize="off" autocorrect="off"></div>
      <div class="set-row"><span>Data repo<small>Private repo running the scraper</small></span><input class="wide" type="text" data-k="ghRepo" value="${esc(S.ghRepo)}" autocapitalize="off" autocorrect="off"></div>
      <div class="set-row"><span>Access token<small>Fine-grained token: this repo only, Actions read/write + Contents read</small></span><input class="wide" type="password" data-k="ghToken" value="${esc(S.ghToken)}" autocomplete="off"></div>
      <div style="padding:10px 0">
        <button class="btn" id="runScrape">Run a fresh scrape now</button>
        <button class="btn ghost" id="pullLatest">Just download the latest data</button>
        <button class="btn ghost" id="resetDefaults">Reset fees & filters to defaults</button>
      </div>
    </div>
    <div class="set-group"><h3>Data</h3>
      <div class="note" style="padding:10px 0">${d ? `Generated ${new Date(d.generatedAt).toLocaleString()} · ${d.items.length.toLocaleString()} items · ${d.sets.length} sets<br>
        ${Object.entries(d.status || {}).map(([k, v]) => `${esc(k)}: ${esc(v)}`).join("<br>")}<br>
        Sales threshold for using eBay last-sold fallback: ${d.minSales30d}/30d` : "No data downloaded yet."}</div>
    </div>`;
  $$("#settingsForm input[data-k]").forEach((inp) => inp.addEventListener("change", () => {
    const k = inp.dataset.k;
    S[k] = inp.type === "checkbox" ? inp.checked : inp.type === "number" ? parseFloat(inp.value) || 0 : inp.value.trim();
    store.set("settings", S);
    renderTop();
  }));
  $("#runScrape").onclick = () => refresh(true);
  $("#pullLatest").onclick = () => refresh(false);
  $("#resetDefaults").onclick = () => {
    const keep = { ghOwner: S.ghOwner, ghRepo: S.ghRepo, ghToken: S.ghToken, ghBranch: S.ghBranch, ghWorkflow: S.ghWorkflow };
    S = { ...DEFAULTS, ...keep }; store.set("settings", S); renderSettings(); renderTop();
  };
}

/* ---------- refresh ---------- */
let busy = false;
function toast(msg, ms) {
  const t = $("#toast"); t.innerHTML = msg; t.classList.add("on");
  clearTimeout(toast._t); if (ms) toast._t = setTimeout(() => t.classList.remove("on"), ms);
}
const gh = (path, opts = {}) => fetch(`https://api.github.com/repos/${S.ghOwner}/${S.ghRepo}${path}`, {
  ...opts, headers: { Authorization: `Bearer ${S.ghToken}`, "X-GitHub-Api-Version": "2022-11-28", Accept: "application/vnd.github+json", ...(opts.headers || {}) },
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function downloadData() {
  let res;
  if (S.ghOwner && S.ghRepo && S.ghToken) {
    res = await gh(`/contents/data/data.json?ref=${encodeURIComponent(S.ghBranch)}`, { headers: { Accept: "application/vnd.github.raw+json" }, cache: "no-store" });
  } else {
    res = await fetch("data.json", { cache: "no-store" }); // same-origin fallback (local testing)
  }
  if (!res.ok) throw new Error(`download failed (HTTP ${res.status})`);
  const d = await res.json();
  if (!d.items) throw new Error("unexpected data file");
  DATA = d;
  await idb.set("data", d);
  renderAll();
  return d;
}

async function refresh(runScrape) {
  if (busy) return;
  if (!navigator.onLine) { toast("You're offline — showing saved data.", 3000); return; }
  busy = true; $("#refreshBtn").classList.add("spin");
  try {
    if (runScrape) {
      if (!(S.ghOwner && S.ghRepo && S.ghToken)) { toast("Add your GitHub details in Settings first.", 4000); return; }
      const t0 = Date.now();
      toast("Starting a fresh scrape…");
      const r = await gh(`/actions/workflows/${S.ghWorkflow}/dispatches`, { method: "POST", body: JSON.stringify({ ref: "main" }) });
      if (r.status !== 204) throw new Error(`couldn't start the scrape (HTTP ${r.status})`);
      let run = null;
      for (let i = 0; i < 180; i++) { // up to ~60 min
        await sleep(i < 3 ? 5000 : 20000);
        const lr = await gh(`/actions/workflows/${S.ghWorkflow}/runs?event=workflow_dispatch&per_page=5`, { cache: "no-store" });
        if (!lr.ok) continue;
        run = (await lr.json()).workflow_runs.find((w) => new Date(w.created_at).getTime() >= t0 - 60000) || run;
        const mins = Math.round((Date.now() - t0) / 60000);
        if (!run) { toast(`Waiting for the job to start… (${mins} min)`); continue; }
        if (run.status !== "completed") { toast(`Scraping prices… ${mins} min so far.<br><small>Usually 10–25 min. You can keep using the app — saved data stays put.</small>`); continue; }
        if (run.conclusion !== "success") throw new Error(`scrape ${run.conclusion} — check the Actions tab on GitHub`);
        break;
      }
      if (!run || run.status !== "completed") throw new Error("scrape is taking too long; try “download latest” later");
    }
    toast("Downloading data…");
    const d = await downloadData();
    toast(`Updated · ${d.items.length.toLocaleString()} items`, 3000);
  } catch (e) {
    toast(`Refresh failed: ${esc(e.message)}. Your saved data is unchanged.`, 6000);
  } finally {
    busy = false; $("#refreshBtn").classList.remove("spin");
  }
}

/* ---------- status / nav ---------- */
function ago(iso) {
  const m = Math.round((Date.now() - new Date(iso)) / 60000);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60); if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}
function renderStatus() {
  const on = navigator.onLine;
  $("#status").innerHTML = `<span class="dot ${on ? "" : "off"}"></span>${on ? "Online" : "Offline"}` +
    (DATA ? ` · data ${ago(DATA.generatedAt)} · £1 = $${(1 / rate()).toFixed(3)}` : " · no data yet") +
    (DATA ? ((a) => a ? ` · UK ${a.n} set${a.n > 1 ? "s" : ""}, ${a.newest === a.oldest ? a.newest : a.newest + "–" + a.oldest}d old` : " · no UK prices")(ukAge()) : "");
}
function renderAll() { renderStatus(); renderTop(); renderSetChips(); renderSearch(); renderSettings(); }

function bind() {
  $$("nav.tabs button").forEach((b) => b.addEventListener("click", () => {
    $$("nav.tabs button").forEach((x) => x.classList.toggle("on", x === b));
    $$(".view").forEach((v) => v.classList.toggle("on", v.id === "v-" + b.dataset.v));
    window.scrollTo(0, 0);
  }));
  $("#dirSeg").addEventListener("click", (e) => { const b = e.target.closest("button"); if (!b) return; ui.dir = b.dataset.dir; store.set("dir", ui.dir); renderTop(); });
  $("#gradeChips").addEventListener("click", (e) => { const b = e.target.closest("button"); if (!b) return; ui.grade = b.dataset.g; renderTop(); });
  $("#sortBtn").addEventListener("click", () => { ui.sort = ui.sort === "profit" ? "roi" : "profit"; renderTop(); });
  $("#setChips").addEventListener("click", (e) => { const b = e.target.closest("button"); if (!b) return; ui.set = b.dataset.set; renderSetChips(); renderSearch(); });
  let qt; $("#q").addEventListener("input", (e) => { clearTimeout(qt); qt = setTimeout(() => { ui.q = e.target.value; renderSearch(); }, 120); });
  document.addEventListener("click", (e) => { const it = e.target.closest(".item"); if (it) openSheet(it.dataset.id, it.dataset.g); });
  $("#sheetBg").addEventListener("click", closeSheet);
  let y0 = null;
  $("#sheet").addEventListener("touchstart", (e) => { y0 = $("#sheet").scrollTop <= 0 ? e.touches[0].clientY : null; }, { passive: true });
  $("#sheet").addEventListener("touchend", (e) => { if (y0 != null && e.changedTouches[0].clientY - y0 > 90) closeSheet(); y0 = null; });
  $("#refreshBtn").addEventListener("click", () => refresh(!!(S.ghOwner && S.ghRepo && S.ghToken)));
  window.addEventListener("online", renderStatus); window.addEventListener("offline", renderStatus);
  setInterval(renderStatus, 60000);
}

(async function init() {
  bind();
  DATA = (await idb.get("data")) || null;
  renderAll();
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
})();
