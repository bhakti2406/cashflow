# CashPilot

A rolling **cash flow cockpit** for a trading / contracting business, with an embedded AI analyst.

It turns sales orders, purchase orders (with supplier **credit periods**), milestone service contracts, and monthly expenses into an **18-month rolling cash flow statement** — and lets you ask an AI analyst questions about your own numbers.

The calculation engine is an exact port of a verified Excel model.

## Features

- **Dashboard** — KPI cards (opening cash, next cash gap, lowest balance, runway), a colour-coded 18-month cash-runway strip, and a projected-balance chart.
- **Sales orders** — advance in the order month; balance at *order + delivery + payment term*. Standard or **milestone** contracts (schedule must total 100%).
- **Purchase orders** — three separately-timed payments per order: advance (order month), transport + other (on delivery), and cost balance (**delivery + credit period**).
- **Expenses** — monthly recurring costs and financing (loans/bonds); income entered as negative.
- **Admin** — per-employee salaries and per-category office costs that **roll up automatically** into the statement's Salary/Office lines.
- **Statement** — the full 18-month statement where **every number drills down** to the exact orders behind it.
- **Deal evaluator** — price a prospective order before signing: the cash gap it creates, peak funding needed, and the advance % / supplier credit that makes it self-financing.
- **AI analyst** — grounded in a snapshot of your actual data; cites the orders it used, shows its arithmetic, and says when something isn't in your data. Falls back to a deterministic breakdown if the AI call fails.
- **One shared team database** (Vercel Blob) with per-device fallback, plus **Excel (.xlsx) download** and JSON export/import. No accounts required.

## Cash timing rules (the engine)

1. Advances are on **order value only**, in the **order month** (purchases: on cost only).
2. Sales balance (standard) at **order + delivery + payment term**; milestones follow their schedule.
3. Purchase transport + other paid **on delivery**; cost balance at **delivery + credit period**.
4. Transaction expenses summed monthly; income negative.
5. Opening → closing chain across 18 months (Jul-26 … Dec-27); payments past the horizon are flagged.

## Run locally

Requires Node.js 18+.

```bash
npm install
npm run dev
```

Open the printed localhost URL.

## The AI analyst (optional)

The analyst calls Anthropic's API through a small serverless proxy (`api/chat.js`) so your API key stays on the server and is never shipped to the browser.

- **Locally:** the `npm run dev` server doesn't run the `/api` function, so the analyst uses its deterministic fallback. To test the live analyst locally, run it via the Vercel CLI (`vercel dev`) with the env var set.
- **Deployed (Vercel):** set an environment variable `ANTHROPIC_API_KEY` in your project settings. The proxy in `api/chat.js` works on Vercel with no extra config. Get a key at https://console.anthropic.com/.

Everything else in the app works fully without an API key.

## Shared team database (optional, recommended)

Out of the box, data is stored per device (browser local storage). To give the whole team **one shared database** — everyone opens the app and sees the same live numbers:

1. In the Vercel dashboard open your project → **Storage** → **Create Database** → **Blob** → connect it to this project. This automatically adds the `BLOB_READ_WRITE_TOKEN` env var.
2. **Redeploy** the project.
3. (Optional) Add an env var `CASHPILOT_PASSCODE` with a shared passcode — the app will prompt for it once per device.

The footer shows the live mode: **“● shared team data”** (cloud connected) or **“● this device only”** (not set up yet — the app still works exactly as before). The first device to connect seeds the shared store with its data.

The `api/data.js` function stores the entire dataset as a single JSON document in Vercel Blob — think of it as the one shared workbook. **Download Excel (.xlsx)** in the footer exports it as a real Excel file at any time (sales, purchases, expenses, admin salaries/office detail, and the full 18-month statement).

## Deploy

The repo is Vercel-ready: import it at https://vercel.com/new, add the `ANTHROPIC_API_KEY` env var, and deploy. (For other hosts, port `api/chat.js` to that host's serverless function format and serve the Vite `dist/` build.)

## Project structure

```
cashpilot/
├─ api/
│  ├─ chat.js          # serverless proxy for the AI analyst
│  └─ data.js          # shared team dataset (Vercel Blob)
├─ src/
│  ├─ CashPilot.jsx    # the whole app (engine + UI)
│  ├─ main.jsx
│  └─ index.css
├─ index.html
├─ package.json
├─ vite.config.js
├─ tailwind.config.js
└─ postcss.config.js
```

## Data & privacy

With the Blob store connected, the team's data lives as one JSON document in your Vercel Blob storage (optionally guarded by `CASHPILOT_PASSCODE`); each browser also keeps a local cache. Without it, data stays in the browser's local storage only. Export as Excel or JSON from the footer. The AI analyst sends a snapshot of your numbers to Anthropic's API **only when you ask it a question**.

## Licence

MIT — see `LICENSE`.
