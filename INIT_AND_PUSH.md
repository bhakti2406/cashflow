# How to create the GitHub repo and push CashPilot

Everything is ready. You just need to run these commands on your machine.

## 1. Unzip
Unzip `cashpilot-repo.zip` somewhere, then open a terminal in that folder.

## 2. Initialise git and make the first commit
```bash
git init
git add .
git commit -m "Initial commit: CashPilot rolling cash flow cockpit"
```

## 3. Create the repo on GitHub and push

### Option A — with the GitHub CLI (easiest)
If you have the `gh` CLI installed and logged in:
```bash
gh repo create cashpilot --private --source=. --remote=origin --push
```
That creates the repo and pushes in one step. Use `--public` instead of `--private` if you want it public.

### Option B — manually
1. Go to https://github.com/new
2. Name it `cashpilot`, leave it empty (no README/gitignore/licence — you already have them), click **Create repository**.
3. Then run (replace YOUR-USERNAME):
```bash
git remote add origin https://github.com/YOUR-USERNAME/cashpilot.git
git branch -M main
git push -u origin main
```

## 4. Run it
```bash
npm install
npm run dev
```

## 5. (Optional) Deploy with the AI analyst working
1. Import the repo at https://vercel.com/new
2. In the project's **Settings → Environment Variables**, add:
   - `ANTHROPIC_API_KEY` = your key from https://console.anthropic.com/
3. Deploy. The analyst will work live; without the key, the rest of the app still works and the analyst uses its deterministic fallback.

That's it.
