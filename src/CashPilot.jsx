import React, { useState, useEffect, useMemo, useRef, useCallback } from "react";
import { AreaChart, Area, XAxis, YAxis, ReferenceLine, Tooltip, ResponsiveContainer } from "recharts";

/* Persistence adapter: uses localStorage in the browser (works in a normal hosted app). */
const storage = {
  async get(key) {
    try { const v = localStorage.getItem(key); return v == null ? null : { key, value: v }; }
    catch { return null; }
  },
  async set(key, value) {
    try { localStorage.setItem(key, value); return { key, value }; } catch { return null; }
  },
};

/* ============================================================
   CashPilot — rolling cash flow cockpit
   Engine is an exact port of the verified Excel model:
   1. Advances on order value only, in the order month.
   2. Sales balance at order + delivery + payment term (Standard).
      Milestone orders follow their schedule (must total 100%).
   3. Purchases: advance (cost x adv%) in order month;
      transport + other exp ON delivery;
      cost balance at delivery + CREDIT PERIOD.
   4. Transaction expenses summed monthly; income entered negative.
   5. Opening -> closing chain across 18 months (Jul-26 .. Dec-27).
   ============================================================ */

const N_MONTHS = 18;
const MONTH_NAMES = ["Jul","Aug","Sep","Oct","Nov","Dec","Jan","Feb","Mar","Apr","May","Jun"];
const monthLabel = (i) => `${MONTH_NAMES[i % 12]}-${i < 6 ? 26 : 26 + Math.floor((i + 6) / 12)}`;
const MONTHS = Array.from({ length: N_MONTHS }, (_, i) => monthLabel(i));

const uid = () => Math.random().toString(36).slice(2, 9);

/* ---------------- seed data (user's real sales orders) ---------------- */
const SEED = {
  openingBalance: 0,
  sales: [
    { id: uid(), name: "SO-1", customer: "Galfar", product: "Cable Tray", monthIdx: 0, value: 34489, delivery: 3, term: 2, advPct: 0, type: "standard", milestones: [] },
    { id: uid(), name: "SO-2", customer: "Masar Petro", product: "Supply order", monthIdx: 0, value: 1575, delivery: 3, term: 2, advPct: 0, type: "standard", milestones: [] },
    { id: uid(), name: "SO-3", customer: "MES", product: "Matalyte", monthIdx: 0, value: 8883, delivery: 3, term: 2, advPct: 0, type: "standard", milestones: [] },
  ],
  purchases: [
    { id: uid(), name: "PO-1 (sample)", vendor: "Equipment vendor", monthIdx: 0, cost: 26900, transport: 800, other: 0, delivery: 1, credit: 2, advPct: 0 },
  ],
  expenses: Array.from({ length: N_MONTHS }, (_, i) => ({
    salary: i < 12 ? 1450 : 0, office: i < 12 ? (i === 0 ? 491 : 441) : 0, rent: i < 12 ? 380 : 0,
    bank: i < 12 ? 25 : 0, vat: [60,0,25,30,20,35,0,0,0,0,0,0,0,0,0,0,0,0][i] || 0,
    loanTake: 0, loanRepay: 0, bondIssue: 0, bondReturn: 0, otherExp: 0, otherInc: 0,
  })),
};

/* ---------------- calculation engine (pure) ---------------- */
function computeCashFlow(data) {
  const mk = () => ({ amounts: Array(N_MONTHS).fill(0), items: Array.from({ length: N_MONTHS }, () => []) });
  const rows = {
    salesAdv: mk(), salesBal: mk(), milestoneIn: mk(), loanTake: mk(), bondIssue: mk(),
    purAdv: mk(), purTrans: mk(), purBal: mk(), txExp: mk(), loanRepay: mk(), bondReturn: mk(),
  };
  const beyond = []; // payments falling past the horizon
  const warnings = [];
  const add = (row, m, amt, label, ref) => {
    if (!amt) return;
    if (m >= N_MONTHS) { beyond.push({ label, amt, month: m }); return; }
    if (m < 0) return;
    row.amounts[m] += amt;
    row.items[m].push({ label, amt, ref });
  };

  for (const s of data.sales) {
    const v = Number(s.value) || 0;
    const m0 = Number(s.monthIdx) || 0;
    if (!v) continue;
    if (s.type === "milestone") {
      const tot = (s.milestones || []).reduce((a, ms) => a + (Number(ms.pct) || 0), 0);
      if (Math.round(tot * 10000) !== 1000000 / 100) { /* pct stored as %, check below */ }
      if (Math.abs(tot - 100) > 0.01) warnings.push(`${s.name} (${s.customer || "customer"}): milestones total ${tot}% — must be 100%.`);
      for (const ms of s.milestones || []) {
        const amt = v * (Number(ms.pct) || 0) / 100;
        add(rows.milestoneIn, m0 + (Number(ms.offset) || 0), amt, `${s.name} · ${ms.desc || "milestone"} (${ms.pct}%)`, s.id);
      }
    } else {
      const adv = (Number(s.advPct) || 0) / 100;
      add(rows.salesAdv, m0, v * adv, `${s.name} · advance ${s.advPct}% — ${s.customer || ""}`, s.id);
      add(rows.salesBal, m0 + (Number(s.delivery) || 0) + (Number(s.term) || 0), v * (1 - adv), `${s.name} · balance — ${s.customer || ""}`, s.id);
    }
  }

  for (const p of data.purchases) {
    const c = Number(p.cost) || 0, tr = (Number(p.transport) || 0) + (Number(p.other) || 0);
    const m0 = Number(p.monthIdx) || 0, d = Number(p.delivery) || 0, cr = Number(p.credit) || 0;
    const adv = (Number(p.advPct) || 0) / 100;
    if (!c && !tr) continue;
    add(rows.purAdv, m0, c * adv, `${p.name} · advance ${p.advPct}% — ${p.vendor || ""}`, p.id);
    add(rows.purTrans, m0 + d, tr, `${p.name} · transport + other — ${p.vendor || ""}`, p.id);
    add(rows.purBal, m0 + d + cr, c * (1 - adv), `${p.name} · balance (credit ${cr} mo) — ${p.vendor || ""}`, p.id);
  }

  data.expenses.forEach((e, i) => {
    const tx = (Number(e.salary) || 0) + (Number(e.office) || 0) + (Number(e.rent) || 0) + (Number(e.bank) || 0)
      + (Number(e.vat) || 0) + (Number(e.otherExp) || 0) + (Number(e.otherInc) || 0);
    add(rows.txExp, i, tx, `Monthly expenses (salary ${e.salary}, office ${e.office}, rent ${e.rent}, bank ${e.bank}, VAT ${e.vat}${e.otherExp ? `, other ${e.otherExp}` : ""}${e.otherInc ? `, income ${e.otherInc}` : ""})`, `exp-${i}`);
    add(rows.loanTake, i, Number(e.loanTake) || 0, "Loan taken", `exp-${i}`);
    add(rows.loanRepay, i, Number(e.loanRepay) || 0, "Loan repayment", `exp-${i}`);
    add(rows.bondIssue, i, Number(e.bondIssue) || 0, "Bond issue", `exp-${i}`);
    add(rows.bondReturn, i, Number(e.bondReturn) || 0, "Bond return", `exp-${i}`);
  });

  const totalIn = [], totalOut = [], net = [], opening = [], closing = [];
  for (let m = 0; m < N_MONTHS; m++) {
    totalIn[m] = rows.salesAdv.amounts[m] + rows.salesBal.amounts[m] + rows.milestoneIn.amounts[m] + rows.loanTake.amounts[m] + rows.bondIssue.amounts[m];
    totalOut[m] = rows.purAdv.amounts[m] + rows.purTrans.amounts[m] + rows.purBal.amounts[m] + rows.txExp.amounts[m] + rows.loanRepay.amounts[m] + rows.bondReturn.amounts[m];
    net[m] = totalIn[m] - totalOut[m];
    opening[m] = m === 0 ? (Number(data.openingBalance) || 0) : closing[m - 1];
    closing[m] = opening[m] + net[m];
  }
  const firstGap = closing.findIndex((c) => c < -0.005);
  const lowest = closing.reduce((a, c, i) => (c < closing[a] ? i : a), 0);
  const avgOut = totalOut.reduce((a, b) => a + b, 0) / N_MONTHS;
  if (beyond.length) warnings.push(`${beyond.length} payment(s) fall beyond ${MONTHS[N_MONTHS - 1]} and are NOT in these totals: ${beyond.slice(0, 3).map(b => b.label).join("; ")}${beyond.length > 3 ? "…" : ""}`);
  return { rows, totalIn, totalOut, net, opening, closing, firstGap, lowest, avgOut, warnings, beyond };
}

/* ---------------- formatting ---------------- */
const fmt = (n) => {
  if (n === 0 || n === undefined || n === null || Math.abs(n) < 0.005) return "–";
  const s = Math.abs(n).toLocaleString("en-US", { maximumFractionDigits: 0 });
  return n < 0 ? `(${s})` : s;
};
const fmtFull = (n) => (n < 0 ? `(${Math.abs(n).toLocaleString("en-US", { maximumFractionDigits: 0 })})` : n.toLocaleString("en-US", { maximumFractionDigits: 0 }));

/* ---------------- tiny UI atoms ---------------- */
const Chip = ({ children, tone = "slate" }) => {
  const tones = {
    slate: "bg-slate-100 text-slate-700", green: "bg-emerald-50 text-emerald-800",
    red: "bg-red-50 text-red-800", amber: "bg-amber-50 text-amber-800", navy: "bg-[#16233B] text-white",
  };
  return <span className={`inline-block rounded px-1.5 py-0.5 text-[11px] font-medium ${tones[tone]}`}>{children}</span>;
};

const Field = ({ label, children, w = "" }) => (
  <label className={`flex flex-col gap-1 ${w}`}>
    <span className="text-[10px] uppercase tracking-wider text-slate-500 font-semibold">{label}</span>
    {children}
  </label>
);

const inputCls = "border border-slate-300 rounded px-2 py-1.5 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-[#16233B]/30 w-full font-mono";
const inputMust = inputCls + " bg-[#FDF6E3] border-[#C99A2E]"; // brass = must-fill (Excel yellow convention)

/* ============================================================ */
export default function CashPilot() {
  const [data, setData] = useState(SEED);
  const [loaded, setLoaded] = useState(false);
  const [tab, setTab] = useState("dashboard");
  const [drill, setDrill] = useState(null); // {monthIdx, focus?}
  const saveTimer = useRef(null);

  /* ---- persistence ---- */
  useEffect(() => {
    (async () => {
      try {
        const r = await storage.get("cashpilot-v1");
        if (r && r.value) setData(JSON.parse(r.value));
      } catch (e) { /* first run: keep seed */ }
      setLoaded(true);
    })();
  }, []);
  useEffect(() => {
    if (!loaded) return;
    clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(async () => {
      try { await storage.set("cashpilot-v1", JSON.stringify(data)); } catch (e) { console.error("save failed", e); }
    }, 700);
    return () => clearTimeout(saveTimer.current);
  }, [data, loaded]);

  const cf = useMemo(() => computeCashFlow(data), [data]);

  const update = useCallback((patch) => setData((d) => ({ ...d, ...patch })), []);

  const resetSample = async () => {
    if (!window.confirm("Replace everything with the sample data? Your current entries will be lost.")) return;
    setData(SEED);
  };
  const exportJson = () => {
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob); a.download = "cashpilot-data.json"; a.click();
  };
  const importJson = (file) => {
    const fr = new FileReader();
    fr.onload = () => { try { setData(JSON.parse(fr.result)); } catch { alert("That file isn't valid CashPilot JSON."); } };
    fr.readAsText(file);
  };

  const TABS = [
    ["dashboard", "Dashboard"], ["sales", "Sales orders"], ["purchases", "Purchase orders"],
    ["expenses", "Expenses"], ["statement", "Statement"], ["analyst", "AI analyst"],
  ];

  return (
    <div className="min-h-screen bg-[#FAFAF7] text-slate-900" style={{ fontFamily: "Archivo, system-ui, sans-serif" }}>
      <style>{`
        @import url('https://fonts.googleapis.com/css2?family=Archivo:wght@400;500;600;700;800&family=IBM+Plex+Mono:wght@400;500;600&display=swap');
        .font-mono { font-family: 'IBM Plex Mono', ui-monospace, monospace; font-variant-numeric: tabular-nums; }
        @media (prefers-reduced-motion: reduce) { * { transition: none !important; animation: none !important; } }
      `}</style>

      {/* header */}
      <header className="bg-[#16233B] text-white px-5 py-3 flex items-center gap-4 flex-wrap">
        <div className="flex items-baseline gap-2">
          <span className="text-lg font-extrabold tracking-tight">CashPilot</span>
          <span className="text-[11px] text-slate-300">rolling cash flow · {MONTHS[0]} → {MONTHS[N_MONTHS - 1]}</span>
        </div>
        <nav className="flex gap-1 flex-wrap ml-auto">
          {TABS.map(([k, l]) => (
            <button key={k} onClick={() => setTab(k)}
              className={`px-3 py-1.5 rounded text-sm font-semibold transition-colors ${tab === k ? "bg-white text-[#16233B]" : "text-slate-200 hover:bg-white/10"}`}>
              {l}
            </button>
          ))}
        </nav>
      </header>

      {/* warnings ribbon */}
      {cf.warnings.length > 0 && (
        <div className="bg-amber-50 border-b border-amber-200 px-5 py-2 text-[13px] text-amber-900">
          ⚠ {cf.warnings.map((w, i) => <div key={i}>{w}</div>)}
        </div>
      )}

      <main className="p-4 md:p-6 max-w-[1200px] mx-auto">
        {tab === "dashboard" && <Dashboard cf={cf} data={data} update={update} openDrill={(m) => { setDrill({ monthIdx: m }); setTab("statement"); }} goAnalyst={() => setTab("analyst")} />}
        {tab === "sales" && <SalesEditor data={data} update={update} />}
        {tab === "purchases" && <PurchaseEditor data={data} update={update} />}
        {tab === "expenses" && <ExpensesEditor data={data} update={update} />}
        {tab === "statement" && <Statement cf={cf} drill={drill} setDrill={setDrill} />}
        {tab === "analyst" && <Analyst cf={cf} data={data} />}

        <footer className="mt-10 flex gap-3 items-center text-[12px] text-slate-500 flex-wrap">
          <button onClick={exportJson} className="underline hover:text-slate-800">Export data (JSON)</button>
          <label className="underline hover:text-slate-800 cursor-pointer">Import data
            <input type="file" accept=".json" className="hidden" onChange={(e) => e.target.files[0] && importJson(e.target.files[0])} />
          </label>
          <button onClick={resetSample} className="underline hover:text-slate-800">Reset to sample</button>
          <span className="ml-auto">Engine mirrors the verified Excel model · data saved automatically</span>
        </footer>
      </main>
    </div>
  );
}

/* ================= Dashboard ================= */
function Dashboard({ cf, data, update, openDrill, goAnalyst }) {
  const gapIdx = cf.firstGap;
  const cushion = Math.max(cf.avgOut * 0.25, 500); // amber threshold
  const runwayMonths = gapIdx === -1 ? N_MONTHS : gapIdx;
  const totalCollect = cf.totalIn.reduce((a, b) => a + b, 0);
  const totalPay = cf.totalOut.reduce((a, b) => a + b, 0);

  // deterministic insight for the first gap
  const insight = useMemo(() => {
    if (gapIdx === -1) return null;
    const short = -cf.closing[gapIdx];
    const outs = ["purBal", "purTrans", "purAdv", "txExp"].flatMap((k) => cf.rows[k].items[gapIdx]);
    const biggest = outs.sort((a, b) => b.amt - a.amt)[0];
    return { month: MONTHS[gapIdx], short, biggest };
  }, [cf, gapIdx]);

  const chartData = MONTHS.map((m, i) => ({ m, closing: Math.round(cf.closing[i]) }));

  return (
    <div className="flex flex-col gap-5">
      {/* KPI cards */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <Kpi label="Opening cash" value={fmtFull(Number(data.openingBalance) || 0)}
          extra={<input type="number" className={inputMust + " mt-1 text-right"} value={data.openingBalance}
            onChange={(e) => update({ openingBalance: e.target.value })} aria-label="Opening cash balance" />} />
        <Kpi label="Next cash gap" tone={gapIdx === -1 ? "green" : "red"}
          value={gapIdx === -1 ? "None" : MONTHS[gapIdx]}
          sub={gapIdx === -1 ? "18 months clear" : `short ${fmtFull(-cf.closing[gapIdx])}`} />
        <Kpi label="Lowest balance" tone={cf.closing[cf.lowest] < 0 ? "red" : cf.closing[cf.lowest] < cushion ? "amber" : "green"}
          value={fmtFull(Math.round(cf.closing[cf.lowest]))} sub={MONTHS[cf.lowest]} />
        <Kpi label="Runway" value={`${runwayMonths} mo`} sub={`in ${fmtFull(Math.round(totalCollect))} · out ${fmtFull(Math.round(totalPay))}`} />
      </div>

      {/* insight banner */}
      {insight ? (
        <div className="bg-red-50 border border-red-200 rounded-lg px-4 py-3 text-[14px] text-red-900 flex flex-wrap gap-2 items-center">
          <span className="font-bold">⚠ Cash gap: {insight.month} — short {fmtFull(Math.round(insight.short))}.</span>
          {insight.biggest && <span>Largest payment that month: {insight.biggest.label} ({fmtFull(Math.round(insight.biggest.amt))}).</span>}
          <button onClick={() => openDrill(gapIdx)} className="underline font-semibold">See what makes it up</button>
          <button onClick={goAnalyst} className="underline font-semibold">Ask the analyst how to fix it</button>
        </div>
      ) : (
        <div className="bg-emerald-50 border border-emerald-200 rounded-lg px-4 py-3 text-[14px] text-emerald-900">
          ✓ No negative month projected across the 18-month horizon.
        </div>
      )}

      {/* signature: cash runway strip */}
      <section aria-label="Cash runway by month">
        <h2 className="text-[11px] uppercase tracking-widest font-bold text-slate-500 mb-2">Cash runway — closing balance by month (tap a tile to drill in)</h2>
        <div className="grid gap-1" style={{ gridTemplateColumns: `repeat(${N_MONTHS}, minmax(0,1fr))` }}>
          {MONTHS.map((m, i) => {
            const c = cf.closing[i];
            const neg = c < -0.005, tight = !neg && c < cushion;
            return (
              <button key={m} onClick={() => openDrill(i)} title={`${m}: closing ${fmtFull(Math.round(c))}`}
                className={`rounded-md py-2 px-0.5 flex flex-col items-center gap-0.5 border transition-transform hover:-translate-y-0.5 focus:outline-none focus:ring-2 focus:ring-[#16233B]
                ${neg ? "bg-[#B0392E] border-[#8f2d24] text-white" : tight ? "bg-amber-100 border-amber-300 text-amber-900" : "bg-[#1F7A5C]/10 border-[#1F7A5C]/30 text-[#14523d]"}`}>
                <span className="text-[9px] font-bold">{m.split("-")[0]}</span>
                <span className="text-[9px] font-mono leading-none">{neg ? "▼" : tight ? "▲" : "•"}</span>
              </button>
            );
          })}
        </div>
        <div className="flex gap-4 mt-1.5 text-[11px] text-slate-500">
          <span><span className="inline-block w-2.5 h-2.5 rounded-sm bg-[#1F7A5C]/40 mr-1" />healthy</span>
          <span><span className="inline-block w-2.5 h-2.5 rounded-sm bg-amber-300 mr-1" />tight (&lt; {fmtFull(Math.round(cushion))})</span>
          <span><span className="inline-block w-2.5 h-2.5 rounded-sm bg-[#B0392E] mr-1" />negative</span>
        </div>
      </section>

      {/* balance chart */}
      <section className="bg-white rounded-xl border border-slate-200 p-3">
        <h2 className="text-[11px] uppercase tracking-widest font-bold text-slate-500 mb-1">Projected closing balance</h2>
        <div style={{ height: 220 }}>
          <ResponsiveContainer>
            <AreaChart data={chartData} margin={{ top: 8, right: 8, left: 8, bottom: 0 }}>
              <defs>
                <linearGradient id="bal" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="#1F7A5C" stopOpacity={0.35} />
                  <stop offset="100%" stopColor="#1F7A5C" stopOpacity={0.02} />
                </linearGradient>
              </defs>
              <XAxis dataKey="m" tick={{ fontSize: 10, fontFamily: "IBM Plex Mono" }} interval={2} />
              <YAxis tick={{ fontSize: 10, fontFamily: "IBM Plex Mono" }} width={58} tickFormatter={(v) => v.toLocaleString()} />
              <Tooltip formatter={(v) => fmtFull(v)} labelStyle={{ fontFamily: "Archivo" }} contentStyle={{ fontFamily: "IBM Plex Mono", fontSize: 12 }} />
              <ReferenceLine y={0} stroke="#B0392E" strokeDasharray="4 3" />
              <Area type="monotone" dataKey="closing" stroke="#16233B" strokeWidth={2} fill="url(#bal)" />
            </AreaChart>
          </ResponsiveContainer>
        </div>
      </section>
    </div>
  );
}

const Kpi = ({ label, value, sub, tone, extra }) => (
  <div className="bg-white rounded-xl border border-slate-200 p-3 flex flex-col">
    <span className="text-[10px] uppercase tracking-widest font-bold text-slate-500">{label}</span>
    <span className={`text-xl font-extrabold font-mono mt-0.5 ${tone === "red" ? "text-[#B0392E]" : tone === "amber" ? "text-amber-700" : tone === "green" ? "text-[#1F7A5C]" : "text-slate-900"}`}>{value}</span>
    {sub && <span className="text-[11px] text-slate-500 font-mono">{sub}</span>}
    {extra}
  </div>
);

/* ================= Sales editor ================= */
function SalesEditor({ data, update }) {
  const set = (id, patch) => update({ sales: data.sales.map((s) => (s.id === id ? { ...s, ...patch } : s)) });
  const addOrder = () => update({ sales: [...data.sales, { id: uid(), name: `SO-${data.sales.length + 1}`, customer: "", product: "", monthIdx: 0, value: 0, delivery: 0, term: 0, advPct: 0, type: "standard", milestones: [] }] });
  const remove = (id) => update({ sales: data.sales.filter((s) => s.id !== id) });

  return (
    <div className="flex flex-col gap-3">
      <Header title="Sales orders" sub="Advance is received in the order month; the balance lands at order + delivery + payment term. Milestone contracts follow their own schedule."
        action={<button onClick={addOrder} className="bg-[#16233B] text-white rounded px-3 py-1.5 text-sm font-semibold">+ Add sales order</button>} />
      {data.sales.length === 0 && <Empty text="No sales orders yet. Add your first order to see when its cash arrives." action={addOrder} actionLabel="Add a sales order" />}
      {data.sales.map((s) => <SalesCard key={s.id} s={s} set={(p) => set(s.id, p)} remove={() => remove(s.id)} />)}
    </div>
  );
}

function SalesCard({ s, set, remove }) {
  const v = Number(s.value) || 0, adv = (Number(s.advPct) || 0) / 100;
  const m0 = Number(s.monthIdx) || 0;
  const balIdx = m0 + (Number(s.delivery) || 0) + (Number(s.term) || 0);
  const msTotal = (s.milestones || []).reduce((a, m) => a + (Number(m.pct) || 0), 0);
  const setMs = (i, patch) => set({ milestones: s.milestones.map((m, j) => (j === i ? { ...m, ...patch } : m)) });

  return (
    <div className="bg-white rounded-xl border border-slate-200 p-3 flex flex-col gap-3">
      <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-8 gap-2">
        <Field label="Order no"><input className={inputCls} value={s.name} onChange={(e) => set({ name: e.target.value })} /></Field>
        <Field label="Customer"><input className={inputCls} value={s.customer} onChange={(e) => set({ customer: e.target.value })} /></Field>
        <Field label="Product"><input className={inputCls} value={s.product} onChange={(e) => set({ product: e.target.value })} /></Field>
        <Field label="Order month">
          <select className={inputCls} value={s.monthIdx} onChange={(e) => set({ monthIdx: Number(e.target.value) })}>
            {MONTHS.map((m, i) => <option key={m} value={i}>{m}</option>)}
          </select>
        </Field>
        <Field label="Order value"><input type="number" className={inputCls + " text-right"} value={s.value} onChange={(e) => set({ value: e.target.value })} /></Field>
        <Field label="Delivery (mo)"><input type="number" className={inputMust + " text-right"} value={s.delivery} onChange={(e) => set({ delivery: e.target.value })} /></Field>
        <Field label="Pay term (mo)"><input type="number" className={inputCls + " text-right"} value={s.term} onChange={(e) => set({ term: e.target.value })} disabled={s.type === "milestone"} /></Field>
        <Field label="Advance %"><input type="number" className={inputCls + " text-right"} value={s.advPct} onChange={(e) => set({ advPct: e.target.value })} disabled={s.type === "milestone"} /></Field>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="flex rounded overflow-hidden border border-slate-300 text-[12px] font-semibold">
          {["standard", "milestone"].map((t) => (
            <button key={t} onClick={() => set({ type: t, milestones: t === "milestone" && !(s.milestones || []).length ? [{ desc: "Signing", pct: 10, offset: 0 }, { desc: "Delivery", pct: 60, offset: Number(s.delivery) || 0 }, { desc: "Final", pct: 30, offset: (Number(s.delivery) || 0) + 2 }] : s.milestones })}
              className={`px-3 py-1 ${s.type === t ? "bg-[#16233B] text-white" : "bg-white text-slate-600"}`}>{t === "standard" ? "Standard" : "Milestone"}</button>
          ))}
        </div>
        {s.type === "standard" ? (
          <>
            {adv > 0 && <Chip tone="green">Advance {fmtFull(Math.round(v * adv))} → {MONTHS[m0]}</Chip>}
            <Chip tone="green">Balance {fmtFull(Math.round(v * (1 - adv)))} → {balIdx < N_MONTHS ? MONTHS[balIdx] : "beyond horizon ⚠"}</Chip>
          </>
        ) : (
          <Chip tone={Math.abs(msTotal - 100) < 0.01 ? "green" : "red"}>{Math.abs(msTotal - 100) < 0.01 ? "✓ schedule = 100%" : `✗ schedule = ${msTotal}% (must be 100%)`}</Chip>
        )}
        <button onClick={remove} className="ml-auto text-[12px] text-slate-400 hover:text-[#B0392E] underline">Delete order</button>
      </div>

      {s.type === "milestone" && (
        <div className="border-t border-slate-100 pt-2 flex flex-col gap-1.5">
          {(s.milestones || []).map((m, i) => {
            const ri = m0 + (Number(m.offset) || 0);
            return (
              <div key={i} className="grid grid-cols-2 md:grid-cols-5 gap-2 items-end">
                <Field label="Milestone"><input className={inputCls} value={m.desc} onChange={(e) => setMs(i, { desc: e.target.value })} /></Field>
                <Field label="%"><input type="number" className={inputCls + " text-right"} value={m.pct} onChange={(e) => setMs(i, { pct: e.target.value })} /></Field>
                <Field label="Months after order"><input type="number" className={inputCls + " text-right"} value={m.offset} onChange={(e) => setMs(i, { offset: e.target.value })} /></Field>
                <div className="text-[12px] font-mono text-slate-600 pb-2">{fmtFull(Math.round(v * (Number(m.pct) || 0) / 100))} → {ri < N_MONTHS ? MONTHS[ri] : "beyond ⚠"}</div>
                <button onClick={() => set({ milestones: s.milestones.filter((_, j) => j !== i) })} className="text-[12px] text-slate-400 hover:text-[#B0392E] underline pb-2 text-left">remove</button>
              </div>
            );
          })}
          <button onClick={() => set({ milestones: [...(s.milestones || []), { desc: "", pct: 0, offset: 0 }] })} className="self-start text-[12px] font-semibold text-[#16233B] underline">+ add milestone</button>
        </div>
      )}
    </div>
  );
}

/* ================= Purchase editor ================= */
function PurchaseEditor({ data, update }) {
  const set = (id, patch) => update({ purchases: data.purchases.map((p) => (p.id === id ? { ...p, ...patch } : p)) });
  const addOrder = () => update({ purchases: [...data.purchases, { id: uid(), name: `PO-${data.purchases.length + 1}`, vendor: "", monthIdx: 0, cost: 0, transport: 0, other: 0, delivery: 0, credit: 0, advPct: 0 }] });
  const remove = (id) => update({ purchases: data.purchases.filter((p) => p.id !== id) });

  return (
    <div className="flex flex-col gap-3">
      <Header title="Purchase orders" sub="Three payments per order: advance (cost × adv%) in the order month · transport + other on delivery · cost balance at delivery + credit period."
        action={<button onClick={addOrder} className="bg-[#16233B] text-white rounded px-3 py-1.5 text-sm font-semibold">+ Add purchase order</button>} />
      {data.purchases.length === 0 && <Empty text="No purchase orders yet. Add one — the credit period is where your working capital hides." action={addOrder} actionLabel="Add a purchase order" />}
      {data.purchases.map((p) => {
        const c = Number(p.cost) || 0, adv = (Number(p.advPct) || 0) / 100;
        const m0 = Number(p.monthIdx) || 0, d = Number(p.delivery) || 0, cr = Number(p.credit) || 0;
        const tr = (Number(p.transport) || 0) + (Number(p.other) || 0);
        const idx = (i) => (i < N_MONTHS ? MONTHS[i] : "beyond ⚠");
        return (
          <div key={p.id} className="bg-white rounded-xl border border-slate-200 p-3 flex flex-col gap-2.5">
            <div className="grid grid-cols-2 md:grid-cols-5 lg:grid-cols-10 gap-2">
              <Field label="Order no"><input className={inputCls} value={p.name} onChange={(e) => set(p.id, { name: e.target.value })} /></Field>
              <Field label="Vendor"><input className={inputCls} value={p.vendor} onChange={(e) => set(p.id, { vendor: e.target.value })} /></Field>
              <Field label="Order month">
                <select className={inputCls} value={p.monthIdx} onChange={(e) => set(p.id, { monthIdx: Number(e.target.value) })}>
                  {MONTHS.map((m, i) => <option key={m} value={i}>{m}</option>)}
                </select>
              </Field>
              <Field label="Purchase cost"><input type="number" className={inputCls + " text-right"} value={p.cost} onChange={(e) => set(p.id, { cost: e.target.value })} /></Field>
              <Field label="Transport"><input type="number" className={inputCls + " text-right"} value={p.transport} onChange={(e) => set(p.id, { transport: e.target.value })} /></Field>
              <Field label="Other exp"><input type="number" className={inputCls + " text-right"} value={p.other} onChange={(e) => set(p.id, { other: e.target.value })} /></Field>
              <Field label="Delivery (mo)"><input type="number" className={inputCls + " text-right"} value={p.delivery} onChange={(e) => set(p.id, { delivery: e.target.value })} /></Field>
              <Field label="Credit (mo)"><input type="number" className={inputMust + " text-right"} value={p.credit} onChange={(e) => set(p.id, { credit: e.target.value })} /></Field>
              <Field label="Advance %"><input type="number" className={inputCls + " text-right"} value={p.advPct} onChange={(e) => set(p.id, { advPct: e.target.value })} /></Field>
              <div className="flex items-end pb-1"><button onClick={() => remove(p.id)} className="text-[12px] text-slate-400 hover:text-[#B0392E] underline">Delete</button></div>
            </div>
            <div className="flex flex-wrap gap-2">
              {c * adv > 0 && <Chip tone="red">Adv {fmtFull(Math.round(c * adv))} → {idx(m0)}</Chip>}
              {tr > 0 && <Chip tone="red">Transport+other {fmtFull(Math.round(tr))} → {idx(m0 + d)}</Chip>}
              {c > 0 && <Chip tone="red">Balance {fmtFull(Math.round(c * (1 - adv)))} → {idx(m0 + d + cr)}{cr > 0 ? ` (credit ${cr} mo)` : ""}</Chip>}
            </div>
          </div>
        );
      })}
    </div>
  );
}

/* ================= Expenses editor ================= */
function ExpensesEditor({ data, update }) {
  const cols = [["salary","Salary"],["office","Office"],["rent","Rent"],["bank","Bank"],["vat","VAT"],["otherExp","Other exp"],["otherInc","Other inc (−)"],["loanTake","Loan in"],["loanRepay","Loan repay"],["bondIssue","Bond in"],["bondReturn","Bond return"]];
  const set = (i, k, v) => update({ expenses: data.expenses.map((e, j) => (j === i ? { ...e, [k]: v } : e)) });
  return (
    <div className="flex flex-col gap-3">
      <Header title="Monthly expenses & financing" sub="Expenses positive, income negative — they combine into one 'Transaction expenses' line. Loans and bonds get their own statement rows." />
      <div className="overflow-x-auto bg-white rounded-xl border border-slate-200">
        <table className="text-[12px] font-mono border-collapse min-w-[900px]">
          <thead>
            <tr className="bg-[#16233B] text-white sticky top-0">
              <th className="text-left px-2 py-1.5 font-semibold sticky left-0 bg-[#16233B]" style={{ fontFamily: "Archivo" }}>Month</th>
              {cols.map(([k, l]) => <th key={k} className="px-2 py-1.5 text-right font-semibold" style={{ fontFamily: "Archivo" }}>{l}</th>)}
            </tr>
          </thead>
          <tbody>
            {data.expenses.map((e, i) => (
              <tr key={i} className={i % 2 ? "bg-slate-50" : "bg-white"}>
                <td className="px-2 py-1 font-semibold sticky left-0 bg-inherit" style={{ fontFamily: "Archivo" }}>{MONTHS[i]}</td>
                {cols.map(([k]) => (
                  <td key={k} className="px-1 py-0.5">
                    <input type="number" value={e[k]} onChange={(ev) => set(i, k, ev.target.value)}
                      className="w-20 text-right border border-transparent hover:border-slate-300 focus:border-[#16233B] rounded px-1 py-0.5 bg-transparent focus:bg-white focus:outline-none" />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/* ================= Statement with drill-down ================= */
function Statement({ cf, drill, setDrill }) {
  const ROWS = [
    ["in", "CASH INFLOWS", null],
    ["row", "Advances from customers", "salesAdv"],
    ["row", "Balance collections", "salesBal"],
    ["row", "Milestone collections", "milestoneIn"],
    ["row", "Loan taken", "loanTake"],
    ["row", "Bond issue", "bondIssue"],
    ["tot", "Total cash inflows", "totalIn"],
    ["gap", "", null],
    ["in", "CASH OUTFLOWS", null],
    ["row", "Advances to suppliers", "purAdv"],
    ["row", "Transport & other (on delivery)", "purTrans"],
    ["row", "Supplier balances (after credit)", "purBal"],
    ["row", "Transaction expenses", "txExp"],
    ["row", "Loan repayment", "loanRepay"],
    ["row", "Bond return", "bondReturn"],
    ["tot", "Total cash outflows", "totalOut"],
    ["gap", "", null],
    ["net", "NET CASH FLOW", "net"],
    ["bal", "Opening balance", "opening"],
    ["bal2", "Closing balance", "closing"],
  ];
  const val = (key, m) => (["totalIn","totalOut","net","opening","closing"].includes(key) ? cf[key][m] : cf.rows[key].amounts[m]);

  const drillItems = useMemo(() => {
    if (!drill) return null;
    const m = drill.monthIdx;
    const inflows = ["salesAdv","salesBal","milestoneIn","loanTake","bondIssue"].flatMap((k) => cf.rows[k].items[m].map((it) => ({ ...it, dir: "in" })));
    const outflows = ["purAdv","purTrans","purBal","txExp","loanRepay","bondReturn"].flatMap((k) => cf.rows[k].items[m].map((it) => ({ ...it, dir: "out" })));
    return { m, inflows, outflows };
  }, [drill, cf]);

  return (
    <div className="flex flex-col gap-3">
      <Header title="Rolling cash flow statement" sub="Tap any number to see exactly which orders make it up — every figure is traceable." />
      <div className="overflow-x-auto bg-white rounded-xl border border-slate-200">
        <table className="text-[12px] font-mono border-collapse min-w-[1100px] w-full">
          <thead>
            <tr>
              <th className="sticky left-0 z-20 bg-[#16233B] text-white text-left px-3 py-2" style={{ fontFamily: "Archivo" }}>Line item</th>
              {MONTHS.map((m, i) => (
                <th key={m} className={`px-2 py-2 text-right text-white sticky top-0 ${cf.closing[i] < 0 ? "bg-[#B0392E]" : "bg-[#16233B]"}`} style={{ fontFamily: "Archivo" }}>{m}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {ROWS.map(([kind, label, key], ri) => {
              if (kind === "gap") return <tr key={ri}><td colSpan={N_MONTHS + 1} className="h-2" /></tr>;
              if (kind === "in") return (
                <tr key={ri} className="bg-slate-100">
                  <td className="sticky left-0 bg-slate-100 px-3 py-1 font-bold text-slate-600 text-[11px] tracking-wider" style={{ fontFamily: "Archivo" }}>{label}</td>
                  <td colSpan={N_MONTHS} />
                </tr>
              );
              const bold = kind !== "row";
              return (
                <tr key={ri} className={kind === "bal2" ? "bg-[#16233B] text-white" : bold ? "bg-slate-50" : ""}>
                  <td className={`sticky left-0 px-3 py-1 whitespace-nowrap ${kind === "bal2" ? "bg-[#16233B] font-bold" : bold ? "bg-slate-50 font-bold" : "bg-white"} `} style={{ fontFamily: "Archivo", boxShadow: "2px 0 3px rgba(0,0,0,0.06)" }}>{label}</td>
                  {MONTHS.map((m, mi) => {
                    const v = val(key, mi);
                    const neg = v < -0.005;
                    const clickable = kind === "row" || kind === "net" || kind === "bal2";
                    return (
                      <td key={mi} className={`px-2 py-1 text-right ${neg ? (kind === "bal2" ? "text-red-300 font-bold" : "text-[#B0392E] font-semibold") : ""} ${clickable ? "cursor-pointer hover:bg-amber-50 hover:text-slate-900" : ""}`}
                        onClick={clickable ? () => setDrill({ monthIdx: mi }) : undefined}>
                        {fmt(v)}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {drillItems && (
        <div className="bg-white rounded-xl border-2 border-[#16233B] p-4">
          <div className="flex items-center gap-3 mb-2">
            <h3 className="font-extrabold text-lg">{MONTHS[drillItems.m]} — what makes it up</h3>
            <span className="text-[12px] font-mono text-slate-500">net {fmtFull(Math.round(cf.net[drillItems.m]))} · closing {fmtFull(Math.round(cf.closing[drillItems.m]))}</span>
            <button onClick={() => setDrill(null)} className="ml-auto text-slate-400 hover:text-slate-800 text-sm underline">Close</button>
          </div>
          <div className="grid md:grid-cols-2 gap-4">
            {[["Cash in", drillItems.inflows, "#1F7A5C"], ["Cash out", drillItems.outflows, "#B0392E"]].map(([t, items, color]) => (
              <div key={t}>
                <h4 className="text-[11px] uppercase tracking-widest font-bold mb-1" style={{ color }}>{t} · {fmtFull(Math.round(items.reduce((a, b) => a + b.amt, 0)))}</h4>
                {items.length === 0 && <p className="text-[13px] text-slate-400">Nothing this month.</p>}
                <ul className="flex flex-col gap-1">
                  {items.sort((a, b) => b.amt - a.amt).map((it, i) => (
                    <li key={i} className="flex justify-between gap-3 text-[13px] border-b border-slate-100 pb-1">
                      <span>{it.label}</span>
                      <span className="font-mono font-semibold whitespace-nowrap" style={{ color }}>{fmtFull(Math.round(it.amt))}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

/* ================= AI Analyst ================= */
function Analyst({ cf, data }) {
  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const scroller = useRef(null);
  useEffect(() => { scroller.current?.scrollTo(0, scroller.current.scrollHeight); }, [messages, busy]);

  const snapshot = useMemo(() => {
    const lines = [];
    lines.push(`HORIZON: ${MONTHS[0]}..${MONTHS[N_MONTHS - 1]} (18 months). Opening cash: ${data.openingBalance}.`);
    lines.push(`CLOSING BALANCES: ${MONTHS.map((m, i) => `${m}=${Math.round(cf.closing[i])}`).join(", ")}`);
    lines.push(`NET: ${MONTHS.map((m, i) => `${m}=${Math.round(cf.net[i])}`).join(", ")}`);
    if (cf.firstGap >= 0) lines.push(`FIRST CASH GAP: ${MONTHS[cf.firstGap]} short ${Math.round(-cf.closing[cf.firstGap])}.`); else lines.push("FIRST CASH GAP: none.");
    lines.push("PER-MONTH COMPOSITION (only non-zero items; amounts already computed by the engine — cite these, do not recalculate them):");
    for (let m = 0; m < N_MONTHS; m++) {
      const ins = ["salesAdv","salesBal","milestoneIn","loanTake","bondIssue"].flatMap((k) => cf.rows[k].items[m]);
      const outs = ["purAdv","purTrans","purBal","txExp","loanRepay","bondReturn"].flatMap((k) => cf.rows[k].items[m]);
      if (!ins.length && !outs.length) continue;
      lines.push(`${MONTHS[m]}: IN[${ins.map((i) => `${i.label}=${Math.round(i.amt)}`).join("; ")}] OUT[${outs.map((i) => `${i.label}=${Math.round(i.amt)}`).join("; ")}]`);
    }
    lines.push(`SALES ORDERS: ${data.sales.map((s) => `${s.name}(${s.customer}, ${s.product}, ${MONTHS[s.monthIdx]}, value ${s.value}, delivery ${s.delivery}, term ${s.term}, adv ${s.advPct}%, ${s.type}${s.type === "milestone" ? ` schedule ${(s.milestones || []).map((x) => `${x.pct}%@+${x.offset}mo`).join("/")}` : ""})`).join(" | ")}`);
    lines.push(`PURCHASE ORDERS: ${data.purchases.map((p) => `${p.name}(${p.vendor}, ${MONTHS[p.monthIdx]}, cost ${p.cost}, transport ${p.transport}, other ${p.other}, delivery ${p.delivery}, CREDIT ${p.credit}mo, adv ${p.advPct}%)`).join(" | ")}`);
    if (cf.warnings.length) lines.push(`WARNINGS: ${cf.warnings.join(" / ")}`);
    return lines.join("\n");
  }, [cf, data]);

  const RULES = `You are CashPilot's analyst for a small trading business. Answer ONLY from the DATA snapshot below.
Rules: (1) Cite specific orders and months by name with their amounts from the snapshot. (2) When you add or subtract, show the arithmetic inline (e.g., 800 + 26,900 = 27,700). (3) If something isn't in the data, say "That's not in your data" and name what's missing — never invent orders or figures. (4) Timing model: sales advance in order month; sales balance at order+delivery+term; milestones per schedule; purchase advance in order month; transport+other on delivery; supplier balance at delivery+credit. (5) For what-if questions, work step by step from the snapshot amounts and clearly label the result as an estimate to verify by editing the orders. (6) Be concise: a short answer, the numbers, then at most 2 practical suggestions.`;

  const ask = async (q) => {
    const question = (q ?? input).trim();
    if (!question || busy) return;
    setInput("");
    const nextMsgs = [...messages, { role: "user", content: question }];
    setMessages(nextMsgs);
    setBusy(true);
    try {
      const history = nextMsgs.slice(-6).map((m) => ({ role: m.role, content: m.content }));
      history[history.length - 1] = { role: "user", content: `${RULES}\n\nDATA:\n${snapshot}\n\nQUESTION: ${question}` };
      const res = await fetch("/api/chat", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messages: history }),
      });
      if (!res.ok) throw new Error("proxy " + res.status);
      const out = await res.json();
      const text = (out.content || []).filter((b) => b.type === "text").map((b) => b.text).join("\n") || "No answer returned.";
      setMessages((ms) => [...ms, { role: "assistant", content: text }]);
    } catch (e) {
      const m = cf.firstGap;
      const fallback = m >= 0
        ? `I couldn't reach the AI service — your data and statement still work. Deterministic breakdown of your first gap (${MONTHS[m]}): cash in ${fmtFull(Math.round(cf.totalIn[m]))}, cash out ${fmtFull(Math.round(cf.totalOut[m]))}, closing ${fmtFull(Math.round(cf.closing[m]))}. Open the Statement tab and tap ${MONTHS[m]} to see every item. Then try me again.`
        : "I couldn't reach the AI service — your data and statement still work. No cash gap is projected. Try again in a moment.";
      setMessages((ms) => [...ms, { role: "assistant", content: fallback }]);
    }
    setBusy(false);
  };

  const chips = [
    cf.firstGap >= 0 ? `Why is ${MONTHS[cf.firstGap]} negative?` : "Which month has my highest cash surplus?",
    "Which supplier payments are the largest, and when?",
    data.sales[0] ? `What if ${data.sales[0].customer || data.sales[0].name} pays a 20% advance?` : "What if my biggest client pays a 20% advance?",
    "Run a health check on my orders",
  ];

  return (
    <div className="flex flex-col gap-3">
      <Header title="AI analyst" sub="Answers from your actual orders and the computed statement — it cites the orders it used and shows its arithmetic. It will say when something isn't in your data." />
      <div className="bg-white rounded-xl border border-slate-200 flex flex-col" style={{ height: "60vh", minHeight: 380 }}>
        <div ref={scroller} className="flex-1 overflow-y-auto p-4 flex flex-col gap-3">
          {messages.length === 0 && (
            <div className="text-[14px] text-slate-500">
              <p className="font-semibold text-slate-700 mb-1">Ask me about your cash flow.</p>
              <p>I can explain any month, trace an order's payments, or estimate a what-if. Try one of the questions below.</p>
            </div>
          )}
          {messages.map((m, i) => (
            <div key={i} className={`max-w-[85%] rounded-xl px-3.5 py-2.5 text-[14px] whitespace-pre-wrap leading-relaxed ${m.role === "user" ? "self-end bg-[#16233B] text-white" : "self-start bg-slate-100 text-slate-900"}`}>
              {m.content}
            </div>
          ))}
          {busy && <div className="self-start bg-slate-100 rounded-xl px-3.5 py-2.5 text-[14px] text-slate-500">Analysing your numbers…</div>}
        </div>
        <div className="border-t border-slate-200 p-3 flex flex-col gap-2">
          <div className="flex gap-1.5 flex-wrap">
            {chips.map((c) => (
              <button key={c} onClick={() => ask(c)} disabled={busy}
                className="text-[12px] border border-slate-300 rounded-full px-2.5 py-1 hover:bg-[#16233B] hover:text-white transition-colors disabled:opacity-40">{c}</button>
            ))}
          </div>
          <div className="flex gap-2">
            <input value={input} onChange={(e) => setInput(e.target.value)} onKeyDown={(e) => e.key === "Enter" && ask()}
              placeholder="e.g. How much do I owe vendors in October?" className={inputCls + " flex-1"} style={{ fontFamily: "Archivo" }} />
            <button onClick={() => ask()} disabled={busy || !input.trim()}
              className="bg-[#1F7A5C] text-white rounded px-4 py-1.5 text-sm font-bold disabled:opacity-40">Ask</button>
          </div>
        </div>
      </div>
    </div>
  );
}

/* ================= shared bits ================= */
const Header = ({ title, sub, action }) => (
  <div className="flex flex-wrap items-start gap-3">
    <div>
      <h1 className="text-xl font-extrabold tracking-tight">{title}</h1>
      {sub && <p className="text-[13px] text-slate-500 max-w-2xl">{sub}</p>}
    </div>
    {action && <div className="ml-auto">{action}</div>}
  </div>
);

const Empty = ({ text, action, actionLabel }) => (
  <div className="bg-white border-2 border-dashed border-slate-300 rounded-xl p-8 text-center text-slate-500">
    <p className="mb-3">{text}</p>
    <button onClick={action} className="bg-[#16233B] text-white rounded px-4 py-2 text-sm font-semibold">{actionLabel}</button>
  </div>
);
