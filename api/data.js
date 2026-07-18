// Shared dataset API (works on Vercel out of the box once a Blob store exists).
// One JSON document holds the whole team's CashPilot data — everyone who opens
// the app reads and writes the same "database".
//
// Setup (one time, in the Vercel dashboard):
//   Storage → Create → Blob → connect to this project (adds BLOB_READ_WRITE_TOKEN)
//   then redeploy. Optional: set CASHPILOT_PASSCODE to require a shared passcode.
// Until then the endpoint returns 501 and the app falls back to per-device storage.

import { put, list } from "@vercel/blob";

const PATHNAME = "cashpilot-data.json";

export default async function handler(req, res) {
  const pass = process.env.CASHPILOT_PASSCODE;
  if (pass && req.headers["x-cashpilot-key"] !== pass) {
    res.status(401).json({ error: "Passcode required" });
    return;
  }
  if (!process.env.BLOB_READ_WRITE_TOKEN) {
    res.status(501).json({ error: "Shared storage not configured — create a Vercel Blob store for this project" });
    return;
  }
  try {
    if (req.method === "GET") {
      const { blobs } = await list({ prefix: PATHNAME, limit: 1 });
      if (!blobs.length) {
        res.status(200).json({ data: null });
        return;
      }
      // query-string cache-buster: overwritten blobs can serve stale CDN copies otherwise
      const r = await fetch(`${blobs[0].url}?ts=${Date.now()}`, { cache: "no-store" });
      const data = await r.json();
      res.status(200).json({ data });
    } else if (req.method === "PUT" || req.method === "POST") {
      const body = req.body;
      if (!body || typeof body !== "object" || !Array.isArray(body.sales) || !Array.isArray(body.expenses)) {
        res.status(400).json({ error: "Body must be a CashPilot dataset" });
        return;
      }
      await put(PATHNAME, JSON.stringify(body), {
        access: "public",
        addRandomSuffix: false,
        allowOverwrite: true,
        contentType: "application/json",
        cacheControlMaxAge: 60,
      });
      res.status(200).json({ ok: true });
    } else {
      res.status(405).json({ error: "Method not allowed" });
    }
  } catch (e) {
    res.status(500).json({ error: String(e) });
  }
}
