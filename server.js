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
app.use(express.json({ limit: "600kb" }));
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
  const system = String(req.body?.system || "").slice(0, 12000);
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
              ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
              generationConfig: { maxOutputTokens: 2048, temperature: 0.95 },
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

// --- characters: public, posted directly. Upstash Redis if configured (permanent), else JSON file ---
const UR = process.env.UPSTASH_REDIS_REST_URL, UT = process.env.UPSTASH_REDIS_REST_TOKEN;
const redis = async cmd => {
  const r = await fetch(UR, { method: "POST", headers: { Authorization: `Bearer ${UT}`, "Content-Type": "application/json" }, body: JSON.stringify(cmd) });
  return (await r.json()).result;
};
const clip = (v, n) => String(v ?? "").slice(0, n);
const hash = o => crypto.createHash("sha256").update(String(o || "")).digest("hex").slice(0, 32);
const writeFile = l => { fs.mkdirSync(path.dirname(DB_FILE), { recursive: true }); fs.writeFileSync(DB_FILE, JSON.stringify(l)); };
const dimg = (v, n) => { v = String(v || ""); return v.startsWith("data:image/") && v.length <= n ? v : ""; };
async function all() {
  if (UR) { const f = (await redis(["HGETALL", "chars2"])) || []; const o = []; for (let i = 1; i < f.length; i += 2) { try { o.push(JSON.parse(f[i])); } catch {} } return o; }
  try { return JSON.parse(fs.readFileSync(DB_FILE, "utf8")); } catch { return []; }
}
async function put(c) {
  if (UR) {
    const { cover, ...rest } = c;
    await redis(["HSET", "chars2", c.id, JSON.stringify(rest)]);
    await redis(cover ? ["HSET", "cover2", c.id, cover] : ["HDEL", "cover2", c.id]);
    return;
  }
  writeFile([...(await all()).filter(x => x.id !== c.id), c]);
}
async function del(id) {
  if (UR) { await redis(["HDEL", "chars2", id]); await redis(["HDEL", "cover2", id]); return; }
  writeFile((await all()).filter(x => x.id !== id));
}
const coverOf = async c => (UR ? (await redis(["HGET", "cover2", c.id])) || "" : c.cover || "");
function clean(b) {
  const color = String(b.color || "");
  return { name: clip(b.name, 40), emoji: clip(b.emoji, 8), persona: clip(b.persona, 1000), back: clip(b.back, 1500),
    scenario: clip(b.scenario, 2000), opening: clip(b.opening, 500),
    age: clip(b.age, 20), gender: clip(b.gender, 20), job: clip(b.job, 60), look: clip(b.look, 600), style: clip(b.style, 600),
    img: dimg(b.img, 40000), cover: dimg(b.cover, 140000), color: /^#[0-9a-f]{6}$/i.test(color) ? color : "" };
}
const owner = req => { const o = req.get("x-owner"); return o && o.length >= 8 ? hash(o) : null; };

app.get("/api/characters", async (req, res) => {
  try {
    const me = owner(req);
    res.json((await all()).sort((a, b) => b.at - a.at).slice(0, 100).map(({ owner: o, cover, ...c }) => ({ ...c, mine: !!me && o === me })));
  } catch (e) { console.error(e.message); res.json([]); }
});
app.get("/api/characters/:id", async (req, res) => {
  try {
    const me = owner(req), ex = (await all()).find(x => x.id === req.params.id);
    if (!ex) return res.status(404).json({ error: "not found" });
    const { owner: o, ...c } = ex;
    res.json({ ...c, cover: await coverOf(ex), mine: !!me && o === me });
  } catch (e) { console.error(e.message); res.status(500).json({ error: "failed" }); }
});
app.post("/api/characters", limit, async (req, res) => {
  const me = owner(req), c = clean(req.body || {});
  if (!me) return res.status(400).json({ error: "no owner" });
  if (!c.name.trim() || !c.persona.trim()) return res.status(400).json({ error: "name and persona required" });
  try {
    if ((await all()).length >= 500) return res.status(429).json({ error: "full" });
    const id = crypto.randomUUID();
    await put({ id, ...c, owner: me, at: Date.now() });
    res.json({ ok: true, id });
  } catch (e) { console.error(e.message); res.status(500).json({ error: "save failed" }); }
});
app.put("/api/characters/:id", limit, async (req, res) => {
  const me = owner(req);
  try {
    const ex = (await all()).find(x => x.id === req.params.id);
    if (!ex) return res.status(404).json({ error: "not found" });
    if (!me || ex.owner !== me) return res.status(403).json({ error: "not yours" });
    await put({ ...ex, ...clean(req.body || {}) });
    res.json({ ok: true });
  } catch (e) { console.error(e.message); res.status(500).json({ error: "save failed" }); }
});
app.delete("/api/characters/:id", limit, async (req, res) => {
  const me = owner(req);
  try {
    const ex = (await all()).find(x => x.id === req.params.id);
    if (!ex) return res.json({ ok: true });
    if (!me || ex.owner !== me) return res.status(403).json({ error: "not yours" });
    await del(ex.id);
    res.json({ ok: true });
  } catch (e) { console.error(e.message); res.status(500).json({ error: "delete failed" }); }
});

app.listen(PORT, () => console.log(`StoryChat running: http://localhost:${PORT}`));
