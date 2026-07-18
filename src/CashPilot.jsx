import React, { useState, useEffect, useMemo, useRef, useCallback } from "react";
import { AreaChart, Area, XAxis, YAxis, ReferenceLine, Tooltip, ResponsiveContainer } from "recharts";

/* Persistence: ONE shared cloud dataset via /api/data (Vercel Blob) so the whole
   team sees the same numbers. localStorage acts as a cache and as the fallback
   when the Blob store isn't configured (per-device mode, like before). */
const LOCAL_KEY = "cashpilot-v3";
const PASS_KEY = "cashpilot-pass";
const local = {
  get() { try { return JSON.parse(localStorage.getItem(LOCAL_KEY)); } catch { return null; } },
  set(d) { try { localStorage.setItem(LOCAL_KEY, JSON.stringify(d)); } catch { /* storage full/blocked */ } },
};
const authHeaders = () => {
  try { const p = localStorage.getItem(PASS_KEY); return p ? { "x-cashpilot-key": p } : {}; } catch { return {}; }
};
async function cloudLoad() {
  const res = await fetch("/api/data", { headers: authHeaders() });
  if (res.status === 401) { const e = new Error("auth"); e.auth = true; throw e; }
  if (!res.ok) throw new Error(`cloud ${res.status}`);
  return (await res.json()).data; // null when the store is empty
}
async function cloudSave(data) {
  const res = await fetch("/api/data", {
    method: "PUT",
    headers: { "Content-Type": "application/json", ...authHeaders() },
    body: JSON.stringify(data),
  });
  if (res.status === 401) { const e = new Error("auth"); e.auth = true; throw e; }
  if (!res.ok) throw new Error(`cloud ${res.status}`);
}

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

/* expense categories shared by the Admin recurring grid and the itemised ledger */
const ADMIN_CATEGORIES = ["Fuel", "Stationary", "Electricity", "Water", "Office maint", "Visa/CR/Regi", "Food", "Rent-Infra", "Car install", "Other"];

/* ---------------- seed data: imported from the verified Excel sheet
   "Rolling Cash Flow — July 2026 Onwards (after modification)" ---------------- */
const SEED = {
  openingBalance: 11099.9,
  sales: [
    { id: uid(), name: "SO-1", customer: "Galfar", product: "Cable Tray", monthIdx: 0, value: 34489, delivery: 2, term: 2, advPct: 0, type: "standard", milestones: [] },
    { id: uid(), name: "SO-2", customer: "Masar Petro", product: "Cable Tray", monthIdx: 0, value: 1575, delivery: 0, term: 1, advPct: 0, type: "standard", milestones: [] },
    { id: uid(), name: "SO-3", customer: "MES", product: "Matalyte", monthIdx: 0, value: 8883, delivery: 0, term: 1, advPct: 0, type: "standard", milestones: [] },
  ],
  purchases: [
    { id: uid(), name: "PO-1", vendor: "Mumbai Tushar", monthIdx: 0, cost: 26900, transport: 4000, other: 0, delivery: 2, credit: 2, advPct: 0 },
    { id: uid(), name: "PO-2", vendor: "Ducab", monthIdx: 0, cost: 1428, transport: 0, other: 0, delivery: 1, credit: 0, advPct: 0 },
    { id: uid(), name: "PO-3 (MES order)", vendor: "Matalyte", monthIdx: 0, cost: 4700, transport: 0, other: 0, delivery: 1, credit: 0, advPct: 0 },
  ],
  /* Salary 2,855/mo for the first 12 months (Hemen 675, Sanil 580, Sandeep 400,
     Gokul 275, Directors 2-4 275 each, Others 100). One-offs and income per sheet. */
  expenses: Array.from({ length: N_MONTHS }, (_, i) => ({
    salary: i < 12 ? 2855 : 0,
    office: i === 0 ? 13026.5 : 0,
    rent: 0, bank: 0, vat: 0,
    loanTake: 0, loanRepay: 0, bondIssue: 0, bondReturn: 0,
    otherExp: i === 0 ? 13026.5 : i === 4 ? 36416 : 0,
    otherInc: i === 0 ? -2743.2 : i === 1 ? -16537.5 : i === 4 ? -34401 : 0,
    note: i === 0 ? "Jun pending office + other; income: Jun order closing"
      : i === 1 ? "Income: Slipring Motor / Europe"
      : i === 4 ? "Al Ghalbi transaction" : "",
  })),
  draftDeal: null, // populated lazily by the Deal evaluator (see emptyDraftDeal)
  /* Admin detail (mirrors the Excel ADMIN ACTIVITIES sheet). Salary/Office in the
     statement are the SUMS of these rows — edit here, totals flow through. */
  admin: {
    employees: [
      ["Hemen", 675], ["Sanil", 580], ["Sandeep", 400], ["Gokul", 275],
      ["Director 2", 275], ["Director 3", 275], ["Director 4", 275], ["Others", 100],
    ].map(([name, v]) => ({ id: uid(), name, values: Array.from({ length: N_MONTHS }, (_, i) => (i < 12 ? v : 0)) })),
    officeCats: ADMIN_CATEGORIES.map((name) => ({ id: uid(), name, values: Array.from({ length: N_MONTHS }, (_, i) => (name === "Other" && i === 0 ? 13026.5 : 0)) })),
    entries: [], // itemised one-off / per-employee expenses: {id, monthIdx, empId, category, amount, note}
  },
};

/* ---------------- admin detail roll-up (pure) ----------------
   When data.admin exists, Salary and Office in the statement are the
   SUMS of the admin detail rows (per-employee salaries, per-category
   office costs, plus itemised one-off entries) — the expenses table's
   own salary/office cells are ignored, like the Excel roll-up formulas. */
function adminTotals(admin) {
  const sum = (rows) => Array.from({ length: N_MONTHS }, (_, m) =>
    (rows || []).reduce((a, r) => a + (Number(r.values?.[m]) || 0), 0));
  const office = sum(admin.officeCats);
  for (const en of admin.entries || []) {
    const m = Number(en.monthIdx) || 0;
    if (m >= 0 && m < N_MONTHS) office[m] += Number(en.amount) || 0;
  }
  return { salary: sum(admin.employees), office };
}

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

  const at = data.admin ? adminTotals(data.admin) : null;
  const empName = (id) => (data.admin?.employees || []).find((r) => r.id === id)?.name || "";
  data.expenses.forEach((e, i) => {
    const sal = at ? at.salary[i] : (Number(e.salary) || 0);
    const off = at ? at.office[i] : (Number(e.office) || 0);
    const tx = sal + off + (Number(e.rent) || 0) + (Number(e.bank) || 0)
      + (Number(e.vat) || 0) + (Number(e.otherExp) || 0) + (Number(e.otherInc) || 0);
    const items = at ? (data.admin.entries || []).filter((en) => (Number(en.monthIdx) || 0) === i) : [];
    const itemised = items.length ? ` · incl. ${items.map((en) => `${en.category}${en.empId ? ` ${empName(en.empId)}` : ""} ${Math.round(Number(en.amount) || 0)}${en.note ? ` (${en.note})` : ""}`).join(", ")}` : "";
    add(rows.txExp, i, tx, `Monthly expenses (salary ${sal}, office ${off}, rent ${e.rent}, bank ${e.bank}, VAT ${e.vat}${e.otherExp ? `, other ${e.otherExp}` : ""}${e.otherInc ? `, income ${e.otherInc}` : ""})${e.note ? ` — ${e.note}` : ""}${itemised}`, `exp-${i}`);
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

/* ============================================================
   Deal evaluator engine (pure) — "can we afford to win this order?"
   Same timing model as computeCashFlow, but scoped to ONE prospective
   deal (a sales side + one or more supplier cost lines), evaluated in
   isolation so we can see the cash the deal itself demands, independent
   of the running forecast.
   ============================================================ */
const DEAL_HORIZON = 36; // months relative to the order — longer than the app window so far-out terms still resolve

const emptyDraftDeal = () => ({
  name: "Prospective order", customer: "", monthIdx: 0,
  value: 0, delivery: 0, term: 0, advPct: 0,
  costs: [{ id: uid(), vendor: "", cost: 0, transport: 0, other: 0, delivery: 0, credit: 0, advPct: 0 }],
});

/* Dated cash events for a deal, as offsets (in months) from the order month. */
function dealEvents(deal) {
  const ev = [];
  const v = Number(deal.value) || 0;
  const sAdv = (Number(deal.advPct) || 0) / 100;
  if (v) {
    if (sAdv > 0) ev.push({ offset: 0, amt: v * sAdv, dir: "in", label: `Customer advance ${deal.advPct}%` });
    ev.push({ offset: (Number(deal.delivery) || 0) + (Number(deal.term) || 0), amt: v * (1 - sAdv), dir: "in", label: "Customer balance" });
  }
  for (const c of deal.costs || []) {
    const cost = Number(c.cost) || 0;
    const tr = (Number(c.transport) || 0) + (Number(c.other) || 0);
    const d = Number(c.delivery) || 0, cr = Number(c.credit) || 0;
    const pAdv = (Number(c.advPct) || 0) / 100;
    const who = c.vendor ? ` — ${c.vendor}` : "";
    if (cost * pAdv > 0) ev.push({ offset: 0, amt: cost * pAdv, dir: "out", label: `Supplier advance ${c.advPct}%${who}` });
    if (tr > 0) ev.push({ offset: d, amt: tr, dir: "out", label: `Transport + other${who}` });
    if (cost * (1 - pAdv) > 0) ev.push({ offset: d + cr, amt: cost * (1 - pAdv), dir: "out", label: `Supplier balance (credit ${cr} mo)${who}` });
  }
  return ev;
}

/* Cumulative deal-only cash curve + the headline metrics. */
function dealCurve(deal) {
  const ev = dealEvents(deal);
  const monthly = Array(DEAL_HORIZON).fill(0);
  let beyond = 0;
  for (const e of ev) {
    const signed = e.dir === "in" ? e.amt : -e.amt;
    if (e.offset >= DEAL_HORIZON) { beyond += signed; continue; }
    monthly[e.offset] += signed;
  }
  const cum = [];
  let running = 0, peakFunding = 0, peakMonth = 0, gapMonths = 0;
  for (let m = 0; m < DEAL_HORIZON; m++) {
    running += monthly[m];
    cum[m] = running;
    if (running < peakFunding) { peakFunding = running; peakMonth = m; }
    if (running < -0.005) gapMonths++;
  }
  // break-even: first month the curve is >= 0 and never dips below again
  let breakevenMonth = -1;
  for (let m = 0; m < DEAL_HORIZON; m++) {
    if (cum[m] >= -0.005 && cum.slice(m).every((x) => x >= -0.005)) { breakevenMonth = m; break; }
  }
  const value = Number(deal.value) || 0;
  const totalCost = (deal.costs || []).reduce((a, c) => a + (Number(c.cost) || 0) + (Number(c.transport) || 0) + (Number(c.other) || 0), 0);
  const grossMargin = value - totalCost;
  const marginPct = value > 0 ? (grossMargin / value) * 100 : 0;
  return {
    ev, monthly, cum, beyond,
    peakFunding: -peakFunding,      // report as a positive "funding required" figure
    peakMonth, gapMonths, breakevenMonth,
    grossMargin, marginPct, value, totalCost,
    selfFinancing: peakFunding >= -0.005,
  };
}

/* Smallest customer advance % (0..100) that makes the deal never dip negative. null if none does. */
function minAdvanceToSelfFinance(deal) {
  if ((Number(deal.value) || 0) <= 0) return null;
  for (let pct = 0; pct <= 100; pct++) {
    if (dealCurve({ ...deal, advPct: pct }).selfFinancing) return pct;
  }
  return null;
}

/* Smallest uniform supplier credit (0..12 mo) that makes the deal self-financing. null if none does. */
function minCreditToSelfFinance(deal) {
  if ((Number(deal.value) || 0) <= 0) return null;
  for (let cr = 0; cr <= 12; cr++) {
    const probed = { ...deal, costs: (deal.costs || []).map((c) => ({ ...c, credit: cr })) };
    if (dealCurve(probed).selfFinancing) return cr;
  }
  return null;
}

/* Convert a draft deal into real SO / PO records the main engine understands. */
function draftToSalesOrder(deal) {
  return {
    id: uid(), name: deal.name || "Prospective order", customer: deal.customer || "", product: "",
    monthIdx: Number(deal.monthIdx) || 0, value: Number(deal.value) || 0,
    delivery: Number(deal.delivery) || 0, term: Number(deal.term) || 0,
    advPct: Number(deal.advPct) || 0, type: "standard", milestones: [],
  };
}
function draftToPurchaseOrders(deal) {
  return (deal.costs || [])
    .filter((c) => (Number(c.cost) || 0) || (Number(c.transport) || 0) || (Number(c.other) || 0))
    .map((c, i) => ({
      id: uid(), name: `${deal.name || "Deal"} · PO-${i + 1}`, vendor: c.vendor || "",
      monthIdx: Number(deal.monthIdx) || 0, cost: Number(c.cost) || 0,
      transport: Number(c.transport) || 0, other: Number(c.other) || 0,
      delivery: Number(c.delivery) || 0, credit: Number(c.credit) || 0, advPct: Number(c.advPct) || 0,
    }));
}

/* Overlay the draft deal on the current forecast and classify the impact per month. */
function dealCompanyImpact(data, deal) {
  const draftSO = draftToSalesOrder(deal);
  const draftPOs = draftToPurchaseOrders(deal);
  const baseline = computeCashFlow(data);
  const scenario = computeCashFlow({
    ...data,
    sales: [...data.sales, draftSO],
    purchases: [...data.purchases, ...draftPOs],
  });
  let newGap = null, deepened = null;
  for (let m = 0; m < N_MONTHS; m++) {
    const b = baseline.closing[m], s = scenario.closing[m];
    if (s < -0.005 && b >= -0.005 && !newGap) newGap = { month: m, short: -s };
    if (s < -0.005 && b < -0.005 && s < b - 0.005 && !deepened) deepened = { month: m, extra: b - s };
  }
  return { baseline, scenario, newGap, deepened };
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

  /* ---- persistence: shared cloud first, per-device fallback ---- */
  const [cloudState, setCloudState] = useState("checking"); // checking | shared | local
  useEffect(() => {
    (async () => {
      let fromCloud = null, cloudOk = false;
      for (let attempt = 0; attempt < 2; attempt++) {
        try { fromCloud = await cloudLoad(); cloudOk = true; break; }
        catch (e) {
          if (e && e.auth) {
            const p = window.prompt("This shared CashPilot needs the team passcode:");
            if (!p) break;
            try { localStorage.setItem(PASS_KEY, p); } catch { /* ignore */ }
            continue; // retry with the passcode
          }
          break; // cloud unavailable (not configured / offline) → local mode
        }
      }
      const cached = local.get();
      if (cloudOk && fromCloud) setData(fromCloud);
      else if (cached) setData(cached);
      if (cloudOk && !fromCloud) {
        // brand-new shared store: seed it with this device's data (or the imported sheet)
        const initial = cached || SEED;
        setData(initial);
        try { await cloudSave(initial); } catch { cloudOk = false; }
      }
      setCloudState(cloudOk ? "shared" : "local");
      setLoaded(true);
    })();
  }, []);
  useEffect(() => {
    if (!loaded) return;
    clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(async () => {
      local.set(data);
      if (cloudState === "shared") {
        try { await cloudSave(data); }
        catch (e) { console.error("cloud save failed", e); setCloudState("local"); }
      }
    }, 700);
    return () => clearTimeout(saveTimer.current);
  }, [data, loaded, cloudState]);

  const cf = useMemo(() => computeCashFlow(data), [data]);

  const update = useCallback((patch) => setData((d) => ({ ...d, ...patch })), []);

  const resetSample = async () => {
    if (!window.confirm("Replace everything with the imported Excel sheet data (July 2026 model)? Your current entries will be lost.")) return;
    setData(SEED);
  };
  const exportJson = () => {
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob); a.download = "cashpilot-data.json"; a.click();
  };
  const exportExcel = async () => {
    const mod = await import("xlsx");
    const XLSX = mod.default ?? mod;
    const num = (v) => Math.round((Number(v) || 0) * 100) / 100;
    const wb = XLSX.utils.book_new();
    const sheet = (name, aoa) => XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), name);
    sheet("Sales Orders", [
      ["Order no", "Customer", "Product", "Order month", "Order value", "Delivery (mo)", "Pay term (mo)", "Advance %", "Type"],
      ...data.sales.map((s) => [s.name, s.customer, s.product, MONTHS[s.monthIdx], num(s.value), num(s.delivery), num(s.term), num(s.advPct), s.type]),
    ]);
    sheet("Purchase Orders", [
      ["Order no", "Vendor", "Order month", "Purchase cost", "Transport", "Other exp", "Delivery (mo)", "Credit (mo)", "Advance %"],
      ...data.purchases.map((p) => [p.name, p.vendor, MONTHS[p.monthIdx], num(p.cost), num(p.transport), num(p.other), num(p.delivery), num(p.credit), num(p.advPct)]),
    ]);
    const at = data.admin ? adminTotals(data.admin) : null;
    sheet("Expenses", [
      ["Month", "Salary", "Office", "Rent", "Bank", "VAT", "Other exp", "Other inc (−)", "Loan in", "Loan repay", "Bond in", "Bond return", "Note"],
      ...data.expenses.map((e, i) => [MONTHS[i], num(at ? at.salary[i] : e.salary), num(at ? at.office[i] : e.office), num(e.rent), num(e.bank), num(e.vat), num(e.otherExp), num(e.otherInc), num(e.loanTake), num(e.loanRepay), num(e.bondIssue), num(e.bondReturn), e.note || ""]),
    ]);
    if (data.admin) {
      sheet("Admin Salaries", [
        ["Employee", ...MONTHS],
        ...data.admin.employees.map((r) => [r.name, ...r.values.map(num)]),
        ["TOTAL", ...at.salary.map(num)],
      ]);
      sheet("Admin Office", [
        ["Category", ...MONTHS],
        ...data.admin.officeCats.map((r) => [r.name, ...r.values.map(num)]),
        ["TOTAL incl. itemised", ...at.office.map(num)],
      ]);
      const ens = data.admin.entries || [];
      if (ens.length) {
        const who = (id) => data.admin.employees.find((r) => r.id === id)?.name || "";
        sheet("Itemised Expenses", [
          ["Month", "Person", "Category", "Amount", "Note"],
          ...ens.map((en) => [MONTHS[Number(en.monthIdx) || 0], en.empId ? who(en.empId) : "Company / general", en.category, num(en.amount), en.note || ""]),
        ]);
        sheet("Cost per Person", [
          ["Person", "Salary (18 mo)", "Itemised extras", "Total cost"],
          ...data.admin.employees.map((emp) => {
            const sal = emp.values.reduce((a, v) => a + (Number(v) || 0), 0);
            const extras = ens.filter((en) => en.empId === emp.id).reduce((a, en) => a + (Number(en.amount) || 0), 0);
            return [emp.name, num(sal), num(extras), num(sal + extras)];
          }),
          ["Company / general", 0, num(ens.filter((en) => !en.empId).reduce((a, en) => a + (Number(en.amount) || 0), 0)), num(ens.filter((en) => !en.empId).reduce((a, en) => a + (Number(en.amount) || 0), 0))],
        ]);
      }
    }
    sheet("Statement", [
      ["Line item", ...MONTHS],
      ["Advances from customers", ...cf.rows.salesAdv.amounts.map(num)],
      ["Balance collections", ...cf.rows.salesBal.amounts.map(num)],
      ["Milestone collections", ...cf.rows.milestoneIn.amounts.map(num)],
      ["Loan taken", ...cf.rows.loanTake.amounts.map(num)],
      ["Bond issue", ...cf.rows.bondIssue.amounts.map(num)],
      ["TOTAL CASH INFLOWS", ...cf.totalIn.map(num)],
      ["Advances to suppliers", ...cf.rows.purAdv.amounts.map(num)],
      ["Transport & other (on delivery)", ...cf.rows.purTrans.amounts.map(num)],
      ["Supplier balances (after credit)", ...cf.rows.purBal.amounts.map(num)],
      ["Transaction expenses", ...cf.rows.txExp.amounts.map(num)],
      ["Loan repayment", ...cf.rows.loanRepay.amounts.map(num)],
      ["Bond return", ...cf.rows.bondReturn.amounts.map(num)],
      ["TOTAL CASH OUTFLOWS", ...cf.totalOut.map(num)],
      ["NET CASH FLOW", ...cf.net.map(num)],
      ["Opening balance", ...cf.opening.map(num)],
      ["Closing balance", ...cf.closing.map(num)],
    ]);
    XLSX.writeFile(wb, "CashPilot.xlsx");
  };
  const importJson = (file) => {
    const fr = new FileReader();
    fr.onload = () => { try { setData(JSON.parse(fr.result)); } catch { alert("That file isn't valid CashPilot JSON."); } };
    fr.readAsText(file);
  };

  const TABS = [
    ["dashboard", "Dashboard"], ["sales", "Sales orders"], ["purchases", "Purchase orders"],
    ["expenses", "Expenses"], ["admin", "Admin"], ["statement", "Statement"], ["evaluator", "Deal evaluator"], ["analyst", "AI analyst"],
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
        {tab === "expenses" && <ExpensesEditor data={data} update={update} goAdmin={() => setTab("admin")} />}
        {tab === "admin" && <AdminEditor data={data} update={update} />}
        {tab === "statement" && <Statement cf={cf} drill={drill} setDrill={setDrill} />}
        {tab === "evaluator" && <DealEvaluator data={data} update={update} goDashboard={() => setTab("dashboard")} />}
        {tab === "analyst" && <Analyst cf={cf} data={data} />}

        <footer className="mt-10 flex gap-3 items-center text-[12px] text-slate-500 flex-wrap">
          <button onClick={exportExcel} className="underline hover:text-slate-800 font-semibold">Download Excel (.xlsx)</button>
          <button onClick={exportJson} className="underline hover:text-slate-800">Export data (JSON)</button>
          <label className="underline hover:text-slate-800 cursor-pointer">Import data
            <input type="file" accept=".json" className="hidden" onChange={(e) => e.target.files[0] && importJson(e.target.files[0])} />
          </label>
          <button onClick={resetSample} className="underline hover:text-slate-800">Reset to imported sheet data</button>
          <span className="ml-auto" title={cloudState === "shared" ? "Everyone opening this app sees and edits this same data." : "Set up a Vercel Blob store to share one database with the whole team (see README)."}>
            {cloudState === "shared" ? <span className="text-[#1F7A5C] font-semibold">● shared team data — saved automatically</span>
              : cloudState === "local" ? <span className="text-amber-700">● this device only — cloud store not set up</span>
              : "connecting…"}
          </span>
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
function ExpensesEditor({ data, update, goAdmin }) {
  const cols = [["salary","Salary"],["office","Office"],["rent","Rent"],["bank","Bank"],["vat","VAT"],["otherExp","Other exp"],["otherInc","Other inc (−)"],["loanTake","Loan in"],["loanRepay","Loan repay"],["bondIssue","Bond in"],["bondReturn","Bond return"],["note","Note","text"]];
  const set = (i, k, v) => update({ expenses: data.expenses.map((e, j) => (j === i ? { ...e, [k]: v } : e)) });
  const cellCls = "text-right border border-slate-300 rounded px-1.5 py-1 bg-white focus:outline-none focus:ring-2 focus:ring-[#16233B]/30 focus:border-[#16233B]";
  const at = data.admin ? adminTotals(data.admin) : null;
  return (
    <div className="flex flex-col gap-3">
      <Header title="Monthly expenses & financing" sub={`Every cell is an input — tap a number and type; it saves automatically. Expenses positive, income negative (they combine into one 'Transaction expenses' line). Loans and bonds get their own statement rows.${at ? " Salary and Office are totals rolled up from the Admin tab — tap one to edit the detail." : ""}`} />
      <div className="overflow-x-auto bg-white rounded-xl border border-slate-200">
        <table className="text-[12px] font-mono border-collapse min-w-[1150px]">
          <thead>
            <tr className="bg-[#16233B] text-white sticky top-0">
              <th className="text-left px-2 py-1.5 font-semibold sticky left-0 bg-[#16233B]" style={{ fontFamily: "Archivo" }}>Month</th>
              {cols.map(([k, l]) => <th key={k} className={`px-2 py-1.5 font-semibold ${k === "note" ? "text-left" : "text-right"}`} style={{ fontFamily: "Archivo" }}>{l}{at && (k === "salary" || k === "office") ? " ⇢" : ""}</th>)}
            </tr>
          </thead>
          <tbody>
            {data.expenses.map((e, i) => (
              <tr key={i} className={i % 2 ? "bg-slate-50" : "bg-white"}>
                <td className="px-2 py-1 font-semibold sticky left-0 bg-inherit" style={{ fontFamily: "Archivo" }}>{MONTHS[i]}</td>
                {cols.map(([k, , type]) => (
                  <td key={k} className="px-1 py-0.5">
                    {at && (k === "salary" || k === "office") ? (
                      <button onClick={goAdmin} title="Rolled up from the Admin tab — click to edit the detail"
                        className="w-24 text-right px-1.5 py-1 rounded bg-slate-100 text-slate-600 font-semibold border border-dashed border-slate-300 hover:border-[#16233B] hover:text-[#16233B]">
                        {fmt(at[k][i]) === "–" ? "–" : fmtFull(Math.round(at[k][i] * 100) / 100)}
                      </button>
                    ) : type === "text" ? (
                      <input type="text" value={e[k] ?? ""} onChange={(ev) => set(i, k, ev.target.value)} placeholder="—"
                        className={`w-52 text-left ${cellCls}`} style={{ fontFamily: "Archivo" }} />
                    ) : (
                      <input type="number" value={e[k]} onChange={(ev) => set(i, k, ev.target.value)}
                        className={`w-24 ${cellCls}`} />
                    )}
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

/* ================= Admin detail sheet ================= */
function AdminEditor({ data, update }) {
  const admin = data.admin;
  const initAdmin = () => update({
    admin: {
      employees: [{ id: uid(), name: "", values: Array(N_MONTHS).fill(0) }],
      officeCats: ADMIN_CATEGORIES.map((name) => ({ id: uid(), name, values: Array(N_MONTHS).fill(0) })),
      entries: [],
    },
  });
  if (!admin) {
    return (
      <div className="flex flex-col gap-3">
        <Header title="Admin — salaries & office costs" sub="Per-employee salaries and per-category office costs that roll up automatically into the statement's Salary and Office lines." />
        <Empty text="This data set has no admin detail yet (it was imported from an older export). Enable it to break salary and office costs down per person / per category." action={initAdmin} actionLabel="Enable admin detail" />
      </div>
    );
  }

  const at = adminTotals(admin);
  const entries = admin.entries || [];
  const patch = (key, rows) => update({ admin: { ...admin, [key]: rows } });
  const grid = (key) => ({
    rows: admin[key],
    setName: (id, name) => patch(key, admin[key].map((r) => (r.id === id ? { ...r, name } : r))),
    setCell: (id, m, v) => patch(key, admin[key].map((r) => (r.id === id ? { ...r, values: r.values.map((x, j) => (j === m ? v : x)) } : r))),
    fillRow: (id) => patch(key, admin[key].map((r) => (r.id === id ? { ...r, values: Array(N_MONTHS).fill(Number(r.values[0]) || 0) } : r))),
    addRow: (label) => patch(key, [...admin[key], { id: uid(), name: label, values: Array(N_MONTHS).fill(0) }]),
    removeRow: (id) => patch(key, admin[key].filter((r) => r.id !== id)),
  });

  // recurring-grid-only totals (the statement Office line additionally includes the itemised entries)
  const officeGridTotals = Array.from({ length: N_MONTHS }, (_, m) =>
    admin.officeCats.reduce((a, r) => a + (Number(r.values?.[m]) || 0), 0));

  const headcount = admin.employees.filter((r) => r.values.some((v) => (Number(v) || 0) > 0)).length;
  const extrasTotal = entries.reduce((a, en) => a + (Number(en.amount) || 0), 0);
  return (
    <div className="flex flex-col gap-5">
      <Header title="Admin — salaries, staff expenses & office costs" sub="The detail behind the statement: salaries per employee, itemised one-off expenses (visa, car, fuel — tagged to a person or to the company), and recurring office costs per category. Change any number and the whole forecast updates instantly. '→ fill' copies the Jul-26 value across all 18 months." />

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <Kpi label="People on payroll" value={String(headcount)} sub={`of ${admin.employees.length} rows`} />
        <Kpi label="Payroll · Jul-26" value={fmtFull(Math.round(at.salary[0]))} sub="flows to Salary column" />
        <Kpi label="Itemised extras · 18 mo" value={fmtFull(Math.round(extrasTotal))} sub={`${entries.length} entr${entries.length === 1 ? "y" : "ies"} — in Office totals`} />
        <Kpi label="Admin cost · 18 mo" value={fmtFull(Math.round(at.salary.reduce((a, b) => a + b, 0) + at.office.reduce((a, b) => a + b, 0)))} sub="salaries + office + extras" />
      </div>

      <AdminGrid title="Salaries — one row per employee" accent="#1F7A5C" g={grid("employees")} totals={at.salary} totalLabel="Total → statement Salary" addLabel="+ add employee" namePh="Employee name" />

      <AdminLedger entries={entries} employees={admin.employees}
        add={() => patch("entries", [...entries, { id: uid(), monthIdx: 0, empId: "", category: "Fuel", amount: 0, note: "" }])}
        set={(id, p) => patch("entries", entries.map((en) => (en.id === id ? { ...en, ...p } : en)))}
        remove={(id) => patch("entries", entries.filter((en) => en.id !== id))} />

      <EmployeeCostSummary employees={admin.employees} entries={entries} />

      <AdminGrid title="Office running costs — recurring, one row per category" accent="#B0392E" g={grid("officeCats")} totals={officeGridTotals} totalLabel="Recurring total" addLabel="+ add category" namePh="Category" />
    </div>
  );
}

/* Itemised one-off / per-person expenses: month · person · category · amount · note. */
function AdminLedger({ entries, employees, add, set, remove }) {
  const selCls = "border border-slate-300 rounded px-1.5 py-1 bg-white text-[12px] focus:outline-none focus:ring-2 focus:ring-[#16233B]/30 w-full";
  const sorted = [...entries].sort((a, b) => (Number(a.monthIdx) || 0) - (Number(b.monthIdx) || 0));
  return (
    <section className="flex flex-col gap-2">
      <div className="flex items-center gap-2 flex-wrap">
        <h2 className="text-[11px] uppercase tracking-widest font-bold text-[#C99A2E]">Staff & one-off expenses — itemised (visa, car, fuel…)</h2>
        <span className="text-[11px] text-slate-500">each entry flows into that month's Office total and the per-person summary below</span>
        <button onClick={add} className="ml-auto bg-[#16233B] text-white rounded px-3 py-1.5 text-[12px] font-semibold">+ Add expense</button>
      </div>
      {sorted.length === 0 ? (
        <div className="bg-white border-2 border-dashed border-slate-300 rounded-xl p-5 text-center text-slate-500 text-[13px]">
          No itemised expenses yet. Add one — e.g. <span className="font-semibold">Aug-26 · Hemen · Fuel · 40</span> — and it lands in that month's totals and in the person's cost summary.
        </div>
      ) : (
        <div className="overflow-x-auto bg-white rounded-xl border border-slate-200">
          <table className="text-[12px] border-collapse w-full min-w-[820px]" style={{ fontFamily: "Archivo" }}>
            <thead>
              <tr className="bg-[#16233B] text-white">
                {["Month", "Person", "Category", "Amount", "Note (what was it?)", ""].map((h, i) => (
                  <th key={i} className={`px-2 py-1.5 font-semibold ${h === "Amount" ? "text-right" : "text-left"}`}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {sorted.map((en, ri) => (
                <tr key={en.id} className={ri % 2 ? "bg-slate-50" : "bg-white"}>
                  <td className="px-1 py-1 w-28">
                    <select className={selCls} value={en.monthIdx} onChange={(e) => set(en.id, { monthIdx: Number(e.target.value) })}>
                      {MONTHS.map((m, i) => <option key={m} value={i}>{m}</option>)}
                    </select>
                  </td>
                  <td className="px-1 py-1 w-40">
                    <select className={selCls} value={en.empId || ""} onChange={(e) => set(en.id, { empId: e.target.value })}>
                      <option value="">— company / general —</option>
                      {employees.map((emp) => <option key={emp.id} value={emp.id}>{emp.name || "unnamed"}</option>)}
                    </select>
                  </td>
                  <td className="px-1 py-1 w-36">
                    <select className={selCls} value={en.category} onChange={(e) => set(en.id, { category: e.target.value })}>
                      {ADMIN_CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
                    </select>
                  </td>
                  <td className="px-1 py-1 w-28">
                    <input type="number" className={selCls + " text-right font-mono"} value={en.amount} onChange={(e) => set(en.id, { amount: e.target.value })} />
                  </td>
                  <td className="px-1 py-1">
                    <input type="text" className={selCls} placeholder="e.g. visa renewal, car bought for him" value={en.note ?? ""} onChange={(e) => set(en.id, { note: e.target.value })} />
                  </td>
                  <td className="px-2 py-1 w-16 text-right">
                    <button onClick={() => remove(en.id)} className="text-[11px] text-slate-400 hover:text-[#B0392E] underline">remove</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

/* Cost of employment: salary + itemised extras per person, split by category. */
function EmployeeCostSummary({ employees, entries }) {
  const rows = employees.map((emp) => {
    const sal = emp.values.reduce((a, v) => a + (Number(v) || 0), 0);
    const mine = entries.filter((en) => en.empId === emp.id);
    const byCat = {};
    for (const en of mine) byCat[en.category] = (byCat[en.category] || 0) + (Number(en.amount) || 0);
    const extras = mine.reduce((a, en) => a + (Number(en.amount) || 0), 0);
    return { id: emp.id, name: emp.name || "unnamed", sal, byCat, extras, total: sal + extras };
  });
  const general = entries.filter((en) => !en.empId);
  if (general.length) {
    const byCat = {};
    let extras = 0;
    for (const en of general) { byCat[en.category] = (byCat[en.category] || 0) + (Number(en.amount) || 0); extras += Number(en.amount) || 0; }
    rows.push({ id: "general", name: "Company / general", sal: 0, byCat, extras, total: extras });
  }
  const cats = ADMIN_CATEGORIES.filter((c) => rows.some((r) => r.byCat[c]));
  return (
    <section className="flex flex-col gap-2">
      <h2 className="text-[11px] uppercase tracking-widest font-bold text-slate-500">What each person costs the company — 18 months (salary + itemised extras)</h2>
      <div className="overflow-x-auto bg-white rounded-xl border border-slate-200">
        <table className="text-[12px] font-mono border-collapse w-full min-w-[640px]">
          <thead>
            <tr className="bg-[#16233B] text-white" style={{ fontFamily: "Archivo" }}>
              <th className="text-left px-3 py-1.5 font-semibold">Person</th>
              <th className="text-right px-3 py-1.5 font-semibold">Salary</th>
              {cats.map((c) => <th key={c} className="text-right px-3 py-1.5 font-semibold">{c}</th>)}
              <th className="text-right px-3 py-1.5 font-semibold">Extras</th>
              <th className="text-right px-3 py-1.5 font-semibold">Total cost</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r, ri) => (
              <tr key={r.id} className={ri % 2 ? "bg-slate-50" : "bg-white"}>
                <td className="px-3 py-1 font-semibold" style={{ fontFamily: "Archivo" }}>{r.name}</td>
                <td className="px-3 py-1 text-right">{fmt(r.sal)}</td>
                {cats.map((c) => <td key={c} className="px-3 py-1 text-right">{fmt(r.byCat[c] || 0)}</td>)}
                <td className="px-3 py-1 text-right font-semibold">{fmt(r.extras)}</td>
                <td className="px-3 py-1 text-right font-bold text-[#16233B]">{fmt(r.total)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {cats.length === 0 && <p className="text-[12px] text-slate-500">Add itemised expenses above and per-category columns (fuel, visa, …) appear here automatically.</p>}
    </section>
  );
}

function AdminGrid({ title, accent, g, totals, totalLabel = "Total → statement", addLabel, namePh }) {
  const cellCls = "w-20 text-right border border-slate-300 rounded px-1.5 py-1 bg-white focus:outline-none focus:ring-2 focus:ring-[#16233B]/30 focus:border-[#16233B]";
  return (
    <section className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <h2 className="text-[11px] uppercase tracking-widest font-bold" style={{ color: accent }}>{title}</h2>
        <button onClick={() => g.addRow("")} className="ml-auto text-[12px] font-semibold text-[#16233B] underline">{addLabel}</button>
      </div>
      <div className="overflow-x-auto bg-white rounded-xl border border-slate-200">
        <table className="text-[12px] font-mono border-collapse min-w-[1700px]">
          <thead>
            <tr className="bg-[#16233B] text-white">
              <th className="text-left px-2 py-1.5 font-semibold sticky left-0 bg-[#16233B] z-10" style={{ fontFamily: "Archivo" }}>Name</th>
              {MONTHS.map((m) => <th key={m} className="px-2 py-1.5 text-right font-semibold" style={{ fontFamily: "Archivo" }}>{m}</th>)}
              <th className="px-2 py-1.5" />
            </tr>
          </thead>
          <tbody>
            {g.rows.map((r, ri) => (
              <tr key={r.id} className={ri % 2 ? "bg-slate-50" : "bg-white"}>
                <td className="px-1.5 py-0.5 sticky left-0 bg-inherit z-10" style={{ boxShadow: "2px 0 3px rgba(0,0,0,0.06)" }}>
                  <input type="text" value={r.name} placeholder={namePh} onChange={(e) => g.setName(r.id, e.target.value)}
                    className="w-28 border border-slate-300 rounded px-1.5 py-1 bg-white focus:outline-none focus:ring-2 focus:ring-[#16233B]/30" style={{ fontFamily: "Archivo" }} />
                </td>
                {MONTHS.map((m, mi) => (
                  <td key={m} className="px-1 py-0.5">
                    <input type="number" value={r.values[mi]} onChange={(e) => g.setCell(r.id, mi, e.target.value)} className={cellCls} />
                  </td>
                ))}
                <td className="px-2 py-0.5 whitespace-nowrap">
                  <button onClick={() => g.fillRow(r.id)} title="Copy the Jul-26 value across all 18 months" className="text-[11px] text-slate-500 hover:text-[#16233B] underline mr-2">→ fill</button>
                  <button onClick={() => g.removeRow(r.id)} className="text-[11px] text-slate-400 hover:text-[#B0392E] underline">remove</button>
                </td>
              </tr>
            ))}
            <tr className="bg-[#16233B]/5 border-t-2" style={{ borderColor: accent }}>
              <td className="px-2 py-1.5 font-bold sticky left-0 bg-[#FAFAF7]" style={{ fontFamily: "Archivo" }}>{totalLabel}</td>
              {totals.map((t, mi) => <td key={mi} className="px-2 py-1.5 text-right font-bold" style={{ color: accent }}>{fmt(t)}</td>)}
              <td />
            </tr>
          </tbody>
        </table>
      </div>
    </section>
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
    if (data.admin) {
      const at2 = adminTotals(data.admin);
      lines.push(`ADMIN DETAIL (rolls up into Salary/Office): payroll ${data.admin.employees.map((r) => `${r.name || "unnamed"}=${Math.round(Number(r.values[0]) || 0)}/mo`).join(", ")} (Jul-26 total ${Math.round(at2.salary[0])}). Office categories with activity: ${data.admin.officeCats.filter((r) => r.values.some((v) => Number(v))).map((r) => `${r.name} (${r.values.map((v, m) => (Number(v) ? `${MONTHS[m]}=${Math.round(Number(v))}` : null)).filter(Boolean).join(", ")})`).join(" | ") || "none"}.`);
      const ens = data.admin.entries || [];
      if (ens.length) {
        const who = (id) => data.admin.employees.find((r) => r.id === id)?.name || "company";
        lines.push(`ITEMISED STAFF/ONE-OFF EXPENSES (already inside the Office totals): ${ens.map((en) => `${MONTHS[Number(en.monthIdx) || 0]} ${en.empId ? who(en.empId) : "company"} ${en.category} ${Math.round(Number(en.amount) || 0)}${en.note ? ` (${en.note})` : ""}`).join("; ")}`);
      }
    }
    const dd = data.draftDeal;
    if (dd && (Number(dd.value) || 0) > 0) {
      const c = dealCurve(dd);
      const minAdv = minAdvanceToSelfFinance(dd), minCredit = minCreditToSelfFinance(dd);
      lines.push(`PROSPECTIVE DEAL (being evaluated, NOT yet in the forecast): ${dd.name || "order"}(${dd.customer || "customer"}, order month ${MONTHS[Number(dd.monthIdx) || 0]}, value ${dd.value}, delivery ${dd.delivery}, term ${dd.term}, customer advance ${dd.advPct}%). Costs: ${(dd.costs || []).map((x) => `${x.vendor || "supplier"} cost ${x.cost}, transport ${x.transport}, other ${x.other}, delivery ${x.delivery}, credit ${x.credit}mo, supplier advance ${x.advPct}%`).join(" | ")}. VERDICT: gross margin ${Math.round(c.grossMargin)} (${c.marginPct.toFixed(1)}%), peak funding required ${Math.round(c.peakFunding)}, ${c.gapMonths} month(s) underwater, self-financing=${c.selfFinancing}. Min customer advance to self-finance: ${minAdv == null ? "none within 0-100%" : minAdv + "%"}. Min supplier credit to self-finance: ${minCredit == null ? "none within 0-12mo" : minCredit + " mo"}.`);
    }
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
    ...(data.draftDeal && (Number(data.draftDeal.value) || 0) > 0 ? ["Is my prospective deal worth taking?"] : []),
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

/* ================= Deal evaluator ================= */
function DealEvaluator({ data, update, goDashboard }) {
  const deal = data.draftDeal || emptyDraftDeal();
  const setDeal = (patch) => update({ draftDeal: { ...deal, ...patch } });
  const setCost = (id, patch) => setDeal({ costs: deal.costs.map((c) => (c.id === id ? { ...c, ...patch } : c)) });
  const addCost = () => setDeal({ costs: [...deal.costs, { id: uid(), vendor: "", cost: 0, transport: 0, other: 0, delivery: 0, credit: 0, advPct: 0 }] });
  const removeCost = (id) => setDeal({ costs: deal.costs.length > 1 ? deal.costs.filter((c) => c.id !== id) : deal.costs });

  const curve = useMemo(() => dealCurve(deal), [deal]);
  const minAdv = useMemo(() => minAdvanceToSelfFinance(deal), [deal]);
  const minCredit = useMemo(() => minCreditToSelfFinance(deal), [deal]);
  const impact = useMemo(() => dealCompanyImpact(data, deal), [data, deal]);

  const hasDeal = (Number(deal.value) || 0) > 0 || (deal.costs || []).some((c) => (Number(c.cost) || 0) > 0);
  const losing = hasDeal && curve.grossMargin <= 0;
  const relLabel = (off) => (off < N_MONTHS - (Number(deal.monthIdx) || 0) + 6 ? monthOffLabel(Number(deal.monthIdx) || 0, off) : `+${off} mo`);

  // chart: baseline vs with-deal company closing balance
  const chartData = MONTHS.map((m, i) => ({ m, baseline: Math.round(impact.baseline.closing[i]), withDeal: Math.round(impact.scenario.closing[i]) }));

  // verdict tone + copy
  let tone = "green", title = "Self-financing as structured", detail = "The deal's own cash never goes negative — no bridge funding needed.";
  if (!hasDeal) { tone = "slate"; title = "Enter a prospective order"; detail = "Fill in what the customer pays and what it costs you — the verdict updates live."; }
  else if (losing) { tone = "red"; title = `Losing deal — gross margin ${fmtFull(Math.round(curve.grossMargin))} (${curve.marginPct.toFixed(1)}%)`; detail = "No payment terms fix a deal that costs more than it earns. Reprice or walk away."; }
  else if (impact.newGap) { tone = "red"; title = `Creates a company cash gap in ${MONTHS[impact.newGap.month]} — short ${fmtFull(Math.round(impact.newGap.short))}`; detail = `The deal is fine alone, but overlaid on your forecast it pushes ${MONTHS[impact.newGap.month]} negative. ${fixLine(minAdv, minCredit)}`; }
  else if (!curve.selfFinancing) { tone = "amber"; title = `Needs ${fmtFull(Math.round(curve.peakFunding))} of funding for ${curve.gapMonths} month${curve.gapMonths === 1 ? "" : "s"}`; detail = `${impact.deepened ? `Deepens your existing ${MONTHS[impact.deepened.month]} gap by ${fmtFull(Math.round(impact.deepened.extra))}. ` : ""}${fixLine(minAdv, minCredit)}`; }

  const toneCls = {
    green: "bg-emerald-50 border-emerald-200 text-emerald-900",
    amber: "bg-amber-50 border-amber-200 text-amber-900",
    red: "bg-red-50 border-red-200 text-red-900",
    slate: "bg-slate-50 border-slate-200 text-slate-700",
  }[tone];

  const addToPlan = () => {
    if (!hasDeal) return;
    if (!window.confirm("Add this deal to your live forecast? It becomes a real sales order (and purchase orders) you can edit afterwards.")) return;
    update({
      sales: [...data.sales, draftToSalesOrder(deal)],
      purchases: [...data.purchases, ...draftToPurchaseOrders(deal)],
      draftDeal: null,
    });
    goDashboard();
  };
  const clearDeal = () => setDeal(emptyDraftDeal());

  return (
    <div className="flex flex-col gap-4">
      <Header title="Deal evaluator" sub="Before you sign: enter a prospective order's sales and cost terms. It answers what cash gap the deal creates, for how long, and what advance % or supplier credit makes it self-financing — decided now, not discovered in October."
        action={<button onClick={clearDeal} className="text-[12px] text-slate-400 hover:text-[#B0392E] underline">Clear</button>} />

      {/* verdict banner */}
      <div className={`rounded-lg border px-4 py-3 ${toneCls}`}>
        <div className="font-bold text-[15px]">{tone === "green" ? "✓ " : tone === "slate" ? "" : "⚠ "}{title}</div>
        <div className="text-[13px] mt-0.5">{detail}</div>
      </div>

      {/* input: two paired columns */}
      <div className="grid lg:grid-cols-2 gap-3">
        {/* sales side */}
        <div className="bg-white rounded-xl border border-slate-200 p-3 flex flex-col gap-2.5">
          <h3 className="text-[11px] uppercase tracking-widest font-bold text-[#1F7A5C]">What the customer pays</h3>
          <div className="grid grid-cols-2 gap-2">
            <Field label="Order name"><input className={inputCls} value={deal.name} onChange={(e) => setDeal({ name: e.target.value })} /></Field>
            <Field label="Customer"><input className={inputCls} value={deal.customer} onChange={(e) => setDeal({ customer: e.target.value })} /></Field>
            <Field label="Order value"><input type="number" className={inputMust + " text-right"} value={deal.value} onChange={(e) => setDeal({ value: e.target.value })} /></Field>
            <Field label="Order month">
              <select className={inputCls} value={deal.monthIdx} onChange={(e) => setDeal({ monthIdx: Number(e.target.value) })}>
                {MONTHS.map((m, i) => <option key={m} value={i}>{m}</option>)}
              </select>
            </Field>
            <Field label="Delivery (mo)"><input type="number" className={inputCls + " text-right"} value={deal.delivery} onChange={(e) => setDeal({ delivery: e.target.value })} /></Field>
            <Field label="Pay term (mo)"><input type="number" className={inputCls + " text-right"} value={deal.term} onChange={(e) => setDeal({ term: e.target.value })} /></Field>
            <Field label="Customer advance %"><input type="number" className={inputCls + " text-right"} value={deal.advPct} onChange={(e) => setDeal({ advPct: e.target.value })} /></Field>
          </div>
        </div>

        {/* cost side */}
        <div className="bg-white rounded-xl border border-slate-200 p-3 flex flex-col gap-2.5">
          <div className="flex items-center gap-2">
            <h3 className="text-[11px] uppercase tracking-widest font-bold text-[#B0392E]">What it costs you</h3>
            <button onClick={addCost} className="ml-auto text-[12px] font-semibold text-[#16233B] underline">+ add supplier</button>
          </div>
          {deal.costs.map((c) => (
            <div key={c.id} className="border border-slate-100 rounded-lg p-2 grid grid-cols-2 md:grid-cols-4 gap-2">
              <Field label="Vendor" w="col-span-2 md:col-span-4"><input className={inputCls} value={c.vendor} onChange={(e) => setCost(c.id, { vendor: e.target.value })} /></Field>
              <Field label="Cost"><input type="number" className={inputCls + " text-right"} value={c.cost} onChange={(e) => setCost(c.id, { cost: e.target.value })} /></Field>
              <Field label="Transport"><input type="number" className={inputCls + " text-right"} value={c.transport} onChange={(e) => setCost(c.id, { transport: e.target.value })} /></Field>
              <Field label="Other exp"><input type="number" className={inputCls + " text-right"} value={c.other} onChange={(e) => setCost(c.id, { other: e.target.value })} /></Field>
              <Field label="Delivery (mo)"><input type="number" className={inputCls + " text-right"} value={c.delivery} onChange={(e) => setCost(c.id, { delivery: e.target.value })} /></Field>
              <Field label="Credit (mo)"><input type="number" className={inputMust + " text-right"} value={c.credit} onChange={(e) => setCost(c.id, { credit: e.target.value })} /></Field>
              <Field label="Supplier advance %"><input type="number" className={inputCls + " text-right"} value={c.advPct} onChange={(e) => setCost(c.id, { advPct: e.target.value })} /></Field>
              {deal.costs.length > 1 && <div className="flex items-end"><button onClick={() => removeCost(c.id)} className="text-[12px] text-slate-400 hover:text-[#B0392E] underline">remove</button></div>}
            </div>
          ))}
        </div>
      </div>

      {/* KPI row */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <Kpi label="Gross margin" tone={curve.grossMargin < 0 ? "red" : "green"} value={fmtFull(Math.round(curve.grossMargin))} sub={`${curve.marginPct.toFixed(1)}% of value`} />
        <Kpi label="Peak funding needed" tone={curve.peakFunding > 0.005 ? "amber" : "green"} value={curve.peakFunding > 0.005 ? fmtFull(Math.round(curve.peakFunding)) : "None"} sub={curve.peakFunding > 0.005 ? `worst at ${relLabel(curve.peakMonth)}` : "self-financing"} />
        <Kpi label="Months underwater" tone={curve.gapMonths > 0 ? "amber" : "green"} value={`${curve.gapMonths} mo`} sub={curve.gapMonths > 0 ? "deal cash is negative" : "never negative"} />
        <Kpi label="Cash break-even" value={curve.breakevenMonth >= 0 ? relLabel(curve.breakevenMonth) : "—"} sub={curve.breakevenMonth >= 0 ? "deal turns cash-positive" : "not within horizon"} />
      </div>

      {/* fix hint + add-to-plan */}
      {hasDeal && (
        <div className="flex flex-wrap items-center gap-2">
          {!losing && !curve.selfFinancing && minAdv != null && <Chip tone="amber">A {minAdv}% customer advance makes it self-financing</Chip>}
          {!losing && !curve.selfFinancing && minCredit != null && <Chip tone="amber">…or {minCredit} mo supplier credit</Chip>}
          {curve.selfFinancing && !losing && <Chip tone="green">No bridge funding required</Chip>}
          <button onClick={addToPlan} className="ml-auto bg-[#1F7A5C] text-white rounded px-4 py-1.5 text-sm font-bold">Add to plan →</button>
        </div>
      )}

      {/* company impact chart */}
      <section className="bg-white rounded-xl border border-slate-200 p-3">
        <h2 className="text-[11px] uppercase tracking-widest font-bold text-slate-500 mb-1">Company closing balance — before vs. with this deal</h2>
        <div style={{ height: 220 }}>
          <ResponsiveContainer>
            <AreaChart data={chartData} margin={{ top: 8, right: 8, left: 8, bottom: 0 }}>
              <XAxis dataKey="m" tick={{ fontSize: 10, fontFamily: "IBM Plex Mono" }} interval={2} />
              <YAxis tick={{ fontSize: 10, fontFamily: "IBM Plex Mono" }} width={58} tickFormatter={(v) => v.toLocaleString()} />
              <Tooltip formatter={(v, n) => [fmtFull(v), n === "withDeal" ? "With deal" : "Baseline"]} labelStyle={{ fontFamily: "Archivo" }} contentStyle={{ fontFamily: "IBM Plex Mono", fontSize: 12 }} />
              <ReferenceLine y={0} stroke="#B0392E" strokeDasharray="4 3" />
              <Area type="monotone" dataKey="baseline" stroke="#94a3b8" strokeWidth={1.5} fill="none" />
              <Area type="monotone" dataKey="withDeal" stroke="#16233B" strokeWidth={2} fill="#16233B" fillOpacity={0.06} />
            </AreaChart>
          </ResponsiveContainer>
        </div>
        <div className="flex gap-4 mt-1 text-[11px] text-slate-500">
          <span><span className="inline-block w-3 h-0.5 bg-slate-400 mr-1 align-middle" />baseline</span>
          <span><span className="inline-block w-3 h-0.5 bg-[#16233B] mr-1 align-middle" />with this deal</span>
        </div>
      </section>

      {/* deal timeline — every figure traceable */}
      {hasDeal && (
        <section className="overflow-x-auto bg-white rounded-xl border border-slate-200">
          <table className="text-[12px] font-mono border-collapse min-w-[720px] w-full">
            <thead>
              <tr className="bg-[#16233B] text-white">
                <th className="text-left px-3 py-2 sticky left-0 bg-[#16233B]" style={{ fontFamily: "Archivo" }}>Month (from order)</th>
                {curve.cum.slice(0, monthsShown(deal)).map((_, i) => <th key={i} className="px-2 py-2 text-right" style={{ fontFamily: "Archivo" }}>{relLabel(i)}</th>)}
              </tr>
            </thead>
            <tbody>
              <tr>
                <td className="sticky left-0 bg-white px-3 py-1 font-bold" style={{ fontFamily: "Archivo" }}>Deal net</td>
                {curve.monthly.slice(0, monthsShown(deal)).map((v, i) => <td key={i} className={`px-2 py-1 text-right ${v < -0.005 ? "text-[#B0392E]" : ""}`}>{fmt(v)}</td>)}
              </tr>
              <tr className="bg-slate-50">
                <td className="sticky left-0 bg-slate-50 px-3 py-1 font-bold" style={{ fontFamily: "Archivo" }}>Cumulative</td>
                {curve.cum.slice(0, monthsShown(deal)).map((v, i) => <td key={i} className={`px-2 py-1 text-right font-bold ${v < -0.005 ? "text-[#B0392E]" : "text-[#14523d]"}`}>{fmt(v)}</td>)}
              </tr>
            </tbody>
          </table>
        </section>
      )}
    </div>
  );
}

// helper: label a month by absolute calendar position when it's inside the app window, else a relative offset
function monthOffLabel(monthIdx, off) {
  const abs = monthIdx + off;
  return abs < N_MONTHS ? MONTHS[abs] : `+${off} mo`;
}
// how many timeline columns to render: through the last event, capped
function monthsShown(deal) {
  const ev = dealEvents(deal);
  const last = ev.reduce((a, e) => Math.max(a, e.offset), 0);
  return Math.min(DEAL_HORIZON, Math.max(6, last + 2));
}
// shared fix-suggestion sentence
function fixLine(minAdv, minCredit) {
  const parts = [];
  if (minAdv != null) parts.push(`a ${minAdv}% customer advance`);
  if (minCredit != null) parts.push(`${minCredit} month${minCredit === 1 ? "" : "s"} supplier credit`);
  if (!parts.length) return "No advance % or supplier credit within range makes it self-financing — it needs an external bridge.";
  return `${parts.join(" or ")} would make it self-financing.`;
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
