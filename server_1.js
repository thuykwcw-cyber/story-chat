import express from "express";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import crypto from "crypto";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MODEL = process.env.GEMINI_MODEL || "gemini-3.8-flash"; // copy a current model name from ai.google.dev if this one errors
const PORT = process.env.PORT || 3000;
const DB_FILE = path.join(__dirname, "data", "characters.json");

const KEY = process.env.GEMINI_API_KEY;
if (!KEY) {
  console.error("Set GEMINI_API_KEY first (see README.md)");
  process.exit(1);
}
const app = express();
app.use(express.json({ limit: "100kb" }));
app.get("/", (_req, res) => res.sendFile(path.join(__dirname, "index.html")));

// --- tiny per-IP rate limit (30 requests / minute) ---
const hits = new Map();
function limit(req, res, next) {
  const now = Date.now(), k = req.ip;
  const a = (hits.get(k) || []).filter(t => now - t < 60000);
  if (a.length >= 30) return res.status(429).json({ error: "slow down" });
  a.push(now); hits.set(k, a); next();
}

// --- AI chat: the browser sends the full roleplay prompt, the key stays here ---
app.post("/api/chat", limit, async (req, res) => {
  const prompt = String(req.body?.prompt || "").slice(0, 30000);
  if (!prompt) return res.status(400).json({ error: "empty prompt" });
  const models = [MODEL, ...(process.env.GEMINI_FALLBACKS || "gemini-3.7-flash,gemini-3.6-flash").split(",")]
    .map(m => m.trim()).filter((m, i, l) => m && l.indexOf(m) === i);
  for (const m of models) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const r = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-goog-api-key": KEY },
            body: JSON.stringify({
              contents: [{ role: "user", parts: [{ text: prompt }] }],
              generationConfig: { maxOutputTokens: 600, temperature: 0.9 },
            }),
          }
        );
        if (r.ok) {
          const j = await r.json();
          const text = (j.candidates?.[0]?.content?.parts || []).map(p => p.text || "").join("\n");
          return res.json({ text: text || "Narrator: ..." });
        }
        console.error(m, r.status, (await r.text()).slice(0, 300));
        if (r.status === 503 || r.status === 429) await new Promise(ok => setTimeout(ok, 1500)); // busy: retry
        else break; // other error (e.g. 404 wrong model): next model
      } catch (e) { console.error(e.message); }
    }
  }
  res.status(502).json({ error: "AI is busy, try again" });
});

// --- community characters (JSON file; swap for a real database later) ---
const load = () => { try { return JSON.parse(fs.readFileSync(DB_FILE, "utf8")); } catch { return []; } };
const store = l => { fs.mkdirSync(path.dirname(DB_FILE), { recursive: true }); fs.writeFileSync(DB_FILE, JSON.stringify(l, null, 1)); };
const clip = (v, n) => String(v ?? "").slice(0, n);

app.get("/api/characters", (_req, res) => res.json(load().sort((a, b) => b.at - a.at).slice(0, 200)));
app.post("/api/characters", limit, (req, res) => {
  const b = req.body || {};
  if (!b.name || !b.persona) return res.status(400).json({ error: "name and persona required" });
  const l = load();
  l.push({ id: crypto.randomUUID(), name: clip(b.name, 40), emoji: clip(b.emoji, 8),
           persona: clip(b.persona, 1000), back: clip(b.back, 1500), at: Date.now() });
  store(l); res.json({ ok: true });
});

app.listen(PORT, () => console.log(`StoryChat running: http://localhost:${PORT}`));
