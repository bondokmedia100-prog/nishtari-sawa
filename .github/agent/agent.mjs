// A small coding agent that talks to the Gemini API directly.
// The Gemini CLI keeps its own, smaller free allowance, so this path uses the
// API instead. It reads, edits and checks files in the checked-out repo.
import { readFileSync, writeFileSync, existsSync, statSync, unlinkSync } from "node:fs";
import { execSync } from "node:child_process";
import { join, resolve, dirname } from "node:path";

const KEY = process.env.GEMINI_API_KEY || "";
const TASK = (process.env.TASK_PROMPT || "").trim();
const ROOT = process.cwd();
// a private repo must never reach a provider whose free terms exclude
// confidential input: with AI_STRICT set there is no fallback at all
const STRICT = process.env.AI_STRICT === "1";
const QUIET = process.env.AGENT_QUIET === "1";
const log = (...a) => { if (!QUIET) console.log(...a); };
const MODEL_MAIN = "gemini-3.5-flash";
const MODEL_LITE = "gemini-3.5-flash-lite";
const MAX_STEPS = 40;

if (!KEY) { console.error("no GEMINI_API_KEY"); process.exit(41); }
if (!TASK) { console.error("no TASK_PROMPT"); process.exit(42); }


function saveFinal(text) {
  try { writeFileSync("/tmp/final.txt", String(text || "").trim(), "utf8"); } catch (e) { /* best effort */ }
}

const RULES = existsSync(join(ROOT, "GEMINI.md")) ? readFileSync(join(ROOT, "GEMINI.md"), "utf8") : "";

function safePath(p) {
  const full = resolve(ROOT, p);
  if (!full.startsWith(ROOT + "/")) throw new Error("path outside repo: " + p);
  if (full.includes("/.git/")) throw new Error("no .git access");
  if (full.includes("/.github/")) throw new Error("the agent never touches .github");
  return full;
}

function listFiles() {
  const out = execSync("git ls-files", { cwd: ROOT, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
  return out.split("\n").filter(Boolean).slice(0, 400).join("\n");
}

const tools = [{
  function_declarations: [
    { name: "list_files", description: "List the files tracked in the repository.", parameters: { type: "OBJECT", properties: {} } },
    { name: "read_file", description: "Read a file, or a line range of it. Use start and lines on big files.", parameters: { type: "OBJECT", properties: { path: { type: "STRING" }, start: { type: "INTEGER", description: "First line, 1 based" }, lines: { type: "INTEGER", description: "How many lines, max 200" } }, required: ["path"] } },
    { name: "patch_file", description: "Replace one exact piece of text in a file. Use this for big files instead of rewriting them.", parameters: { type: "OBJECT", properties: { path: { type: "STRING" }, find: { type: "STRING", description: "Exact text that must appear once" }, replace: { type: "STRING", description: "Text to put in its place" } }, required: ["path", "find", "replace"] } },
    { name: "write_file", description: "Write the full new content of a file. Creates it if missing.", parameters: { type: "OBJECT", properties: { path: { type: "STRING" }, content: { type: "STRING" } }, required: ["path", "content"] } },
    { name: "delete_file", description: "Delete a file from the repository.", parameters: { type: "OBJECT", properties: { path: { type: "STRING" } }, required: ["path"] } },
    { name: "search", description: "Search the repo for a text string. Returns matching file:line lines. Use this instead of reading whole big files.", parameters: { type: "OBJECT", properties: { query: { type: "STRING" }, path: { type: "STRING", description: "Directory or file to search in, default the whole repo" } }, required: ["query"] } },
    { name: "run_check", description: "Run a safe check command: either node --check on one file, or the project tests.", parameters: { type: "OBJECT", properties: { command: { type: "STRING", description: "One of: 'test', or 'check <path>'" } }, required: ["command"] } },
  ],
}];

// a small model asked to "search" will happily grep for "if" forty times. this
// guard keeps it on distinctive text and on line ranges instead.
const COMMON_QUERIES = new Set(["{","}","(",")","if","else","return","const","let","var","function","async","await","==","===","=",">","<","up","down","db","ok","app","test","true","false","1","0","new","Date","fetch","SELECT"]);

function repoMap(limit = 60) {
  try {
    const files = execSync("git ls-files", { cwd: ROOT, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 }).split("\n").filter(Boolean);
    const rows = [];
    for (const f of files.slice(0, limit)) {
      let n = -1;
      try { n = readFileSync(join(ROOT, f), "utf8").split("\n").length; } catch (e) { n = -1; }
      rows.push(n >= 0 ? f + " (" + n + " lines)" : f);
    }
    if (files.length > limit) rows.push("... and " + (files.length - limit) + " more files");
    return rows.join("\n");
  } catch (e) { return ""; }
}

function runTool(name, args) {
  try {
    if (name === "list_files") return { result: listFiles() };
    if (name === "read_file") {
      const full = safePath(args.path);
      if (!existsSync(full)) return { result: "missing: " + args.path };
      const body = readFileSync(full, "utf8");
      const lines = body.split("\n");
      if (lines.length > 400) {
        // models name these fields differently; take whichever they send
        const from = args.start || args.line_start || args.offset || 1;
        const count = args.lines || (args.line_end ? Math.max(1, parseInt(args.line_end, 10) - parseInt(from, 10) + 1) : (args.limit || 80));
        const start = Math.max(1, parseInt(from, 10) || 1);
        const want = Math.min(200, parseInt(count, 10) || 80);
        const slice = lines.slice(start - 1, start - 1 + want);
        return { result: "lines " + start + "-" + (start - 1 + slice.length) + " of " + lines.length + "\n" + slice.join("\n") };
      }
      return { result: body };
    }
    if (name === "patch_file") {
      const full = safePath(args.path);
      if (!existsSync(full)) return { result: "missing: " + args.path };
      const find = String(args.find || "");
      if (!find) return { result: "need the exact text to replace" };
      const body = readFileSync(full, "utf8");
      const hits = body.split(find).length - 1;
      if (hits === 0) return { result: "not found: the text must match exactly" };
      if (hits > 1) return { result: "found " + hits + " times, needs to be unique: give more context" };
      writeFileSync(full, body.replace(find, String(args.replace || "")), "utf8");
      return { result: "patched: " + args.path };
    }
    if (name === "write_file") {
      const full = safePath(args.path);
      if (String(args.content).length > 400000) return { result: "refused: file too large" };
      if (!existsSync(dirname(full))) execSync(`mkdir -p "${dirname(full)}"`);
      writeFileSync(full, args.content, "utf8");
      return { result: "written: " + args.path };
    }
    if (name === "delete_file") {
      const full = safePath(args.path);
      if (existsSync(full)) unlinkSync(full);
      return { result: "deleted: " + args.path };
    }
    if (name === "search") {
      const q = String(args.query || "");
      if (!q) return { result: "need a query" };
      if (q.trim().length < 4 || COMMON_QUERIES.has(q.trim())) {
        return { result: "too short or too common to be useful. Search for a distinctive name from the task (a route, a function, a constant), or use read_file with start and lines." };
      }
      const full = safePath(String(args.path || "."));
      const quoted = "'" + q.replace(/'/g, "'\\''") + "'";
      let out = "";
      try {
        out = execSync("grep -rnF --binary-files=without-match --exclude-dir=node_modules --exclude-dir=.git -e " + quoted + " -- . | head -60", { cwd: full, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 });
      } catch (e) { out = String(e.stdout || ""); }
      return { result: out.trim() ? out.slice(0, 3000) : "no match for " + q };
    }
    if (name === "run_check") {
      const cmd = String(args.command || "");
      let shell;
      if (cmd === "test") shell = "cd server && npm test";
      else if (cmd.startsWith("check ")) shell = `node --check "${safePath(cmd.slice(6).trim())}"`;
      else return { result: "refused: only 'test' or 'check <path>'" };
      try {
        const out = execSync(shell, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 180000, maxBuffer: 8 * 1024 * 1024 });
        return { result: "ok\n" + out.slice(-4000) };
      } catch (e) {
        return { result: "failed\n" + String((e.stdout || "") + (e.stderr || "")).slice(-4000) };
      }
    }
    return { result: "unknown tool" };
  } catch (e) {
    return { result: "error: " + e.message };
  }
}

async function call(model, contents) {
  const body = {
    system_instruction: { parts: [{ text: RULES + "\n\nانت شغال جوه المستودع. استخدم الأدوات. متلفش كتير: ٣ بحث أو قراءة كفاية، وبعدها اكتب الكود. متقولش DONE غير لما تكون كتبت ملف. لما تخلص اكتب ملخص سطرين بالعربي." }] },
    contents,
    tools,
    generation_config: { temperature: 0.2, max_output_tokens: 4096 },
  };
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": KEY },
    body: JSON.stringify(body),
  });
  const data = await r.json().catch(() => null);
  if (!r.ok) return { error: r.status, data };
  return { parts: (data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts) || [] };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// free tiers rate limit per minute as well as per day, and an agent loop fires
// many calls quickly, so wait and retry instead of dying on the first 429
// flash-lite cannot carry a real edit: it searches in circles and never writes.
// so when flash's daily quota is gone, the whole task moves to groq instead.
let flashChecked = false;
let flashGone = false;

async function callWithRetry(contents) {
  let model = MODEL_MAIN;
  let lastErr = 0;
  let waited = false;
  for (let attempt = 0; attempt < 6; attempt++) {
    const res = await call(model, contents);
    // a handover from flash to lite is not a strike: the task is still moving
    if (!res.error) { flashChecked = true; res.retried = waited; return res; }
    lastErr = res.error;
    if (res.error !== 429 && res.error !== 503) return res;
    // flash out of quota on the very first call: hand the task to groq rather
    // than dropping to a model that cannot finish it
    if (model === MODEL_MAIN && res.error === 429 && !flashChecked) {
      flashChecked = true;
      flashGone = true;
      console.log("flash quota is gone for today, running the whole task on groq");
      return { error: 429 };
    }
    if (model === MODEL_MAIN) { model = MODEL_LITE; console.log("quota on flash, switching to lite"); await sleep(3000); continue; }
    waited = true;
    const wait = Math.min(20000, 5000 * Math.pow(2, attempt % 3));
    console.log("limited (" + res.error + "), waiting " + wait + "ms");
    await sleep(wait);
  }
  return { error: lastErr };
}

// ---------- Groq, used when Google is out ----------
// Groq's free tier caps tokens per minute, so this path sends less and clips
// tool results hard. It is a rescue path, not the main one.
const GROQ_KEY = process.env.GROQ_API_KEY || "";
const GROQ_MODEL = process.env.GROQ_MODEL || "openai/gpt-oss-120b";
const GROQ_CLIP = 900;
// two free models so one hitting its per-minute cap does not end the task
const GROQ_MODELS = [GROQ_MODEL, "qwen/qwen3.8-27b"].filter((m, i, a) => a.indexOf(m) === i);

// Gemini writes schema types in upper case; OpenAI-compatible APIs want lower case
function lowerTypes(o) {
  if (Array.isArray(o)) return o.map(lowerTypes);
  if (o && typeof o === "object") {
    const out = {};
    for (const [k, v] of Object.entries(o)) out[k] = (k === "type" && typeof v === "string") ? v.toLowerCase() : lowerTypes(v);
    return out;
  }
  return o;
}

function groqTools() {
  return tools[0].function_declarations.map((f) => ({
    type: "function",
    function: { name: f.name, description: f.description, parameters: lowerTypes(f.parameters) },
  }));
}

async function runGroq() {
  if (!GROQ_KEY) return { ok: false, why: "no GROQ_API_KEY" };
  const messages = [
    { role: "system", content: RULES.slice(0, 1500) + "\n\nانت شغال جوه المستودع. استخدم الأدوات. لما تخلص قول DONE واكتب ملخص سطرين بالعربي. استخدم search تلاقي المكان، ولو الملف كبير اكتب الكود الجديد في ملف منفصل واربطه بتعديل صغير. متستخدمش أي أداة غير اللي في القايمة. متقعدش تقرا كتير: بعد ٤ قراءات ابدأ اكتب. اكتب الكود وعدل الملفات قبل ما تخلص، ومتقولش خلصت غير لما تكون كتبت." },
    { role: "user", content: "الطلب:\n" + TASK },
  ];
  let finalText = "";
  let lastGroqErr = "";
  let mi = 0;
  for (let step = 0; step < 22; step++) {
    // groq rejects the whole request when it is over the per-minute budget, so
    // old tool results are dropped instead of piling up
    if (messages.length > 9) {
      let start = Math.max(2, messages.length - 6);
      while (start > 2 && messages[start].role === "tool") start--;
      if (start > 2) messages.splice(2, start - 2);
    }
    let r = null, data = null;
    for (let attempt = 0; attempt < 6; attempt++) {
      r = await fetch("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer " + GROQ_KEY },
        body: JSON.stringify({ model: GROQ_MODELS[mi], messages, tools: groqTools(), tool_choice: "auto", parallel_tool_calls: false, reasoning_effort: "low", temperature: 0.2, max_completion_tokens: GROQ_MODELS[mi].startsWith("qwen") ? 900 : 2000 }),
      });
      data = await r.json().catch(() => null);
      if (r.ok) break;
      // a bad request never succeeds on retry; only quota and server errors do,
      // plus groq's tool_use_failed which is a bad generation and can pass next time
      const code = (data && data.error && data.error.code) || "";
      const retryable = r.status === 429 || r.status >= 500 || code === "tool_use_failed";
      // the free tier is 8000 tokens a minute, so a quota wait has to be long enough to free some
      const wait = code === "tool_use_failed" ? 1500 : retryable ? 20000 : 0;
      console.log("groq " + r.status + (retryable ? ", waiting " + wait + "ms" : " no retry") + " " + JSON.stringify(data || {}).slice(0, 400));
      if (!retryable) { lastGroqErr = "groq " + r.status + " " + (code || ""); data = null; break; }
      await sleep(wait);
      data = null;
    }
    if (!data) {
      if (mi < GROQ_MODELS.length - 1) { mi++; console.log("groq: " + GROQ_MODELS[mi] + " instead"); continue; }
      console.log("GROQ ERROR after retries");
      return { ok: false, why: lastGroqErr || "groq failed" };
    }
    const msg = data.choices && data.choices[0] && data.choices[0].message;
    if (!msg) return { ok: false, why: "empty groq response" };
    if (msg.content) { finalText = msg.content; log("[groq " + step + "] " + msg.content.slice(0, 300)); }
    const calls = msg.tool_calls || [];
    messages.push({ role: "assistant", content: msg.content || "", tool_calls: calls.length ? calls : undefined });
    if (!calls.length) return { ok: true, text: finalText };
    for (const c of calls) {
      let args = {};
      try { args = JSON.parse(c.function.arguments || "{}"); } catch (e) { args = {}; }
      log("groq tool:", c.function.name, JSON.stringify(args).slice(0, 160));
      const out = runTool(c.function.name, args);
      messages.push({ role: "tool", tool_call_id: c.id, content: String(out.result || "").slice(0, GROQ_CLIP) });
    }
    await sleep(1500);
  }
  return { ok: true, text: finalText };
}

// Workers AI through the relay: same Cloudflare account, same free daily
// allowance, and it takes a real tool schema, unlike Groq's tight free tier.
const AI_URL = process.env.AI_RELAY_URL || "";
const AI_SECRET = process.env.AI_RELAY_SECRET || "";
const AI_MODEL = process.env.WORKERS_AI_MODEL || "@cf/openai/gpt-oss-120b";

async function workersAiChat(messages) {
  const r = await fetch(AI_URL, {
    method: "POST",
    headers: { "content-type": "application/json", "x-agent-secret": AI_SECRET },
    body: JSON.stringify({ model: AI_MODEL, input: { messages, tools: groqTools(), tool_choice: "auto", max_tokens: 1200 } }),
  });
  const d = await r.json().catch(() => null);
  if (!d || !d.ok) return { error: (d && d.error) || ("relay " + r.status) };
  const out = d.out || {};
  const msg = out.choices && out.choices[0] && out.choices[0].message;
  if (!msg) return { error: "empty response" };
  return { msg };
}

// the loop that actually edits: small context, exact-text patches, hard stop
async function runWorkersAi() {
  if (!AI_URL || !AI_SECRET) return { ok: false, why: "relay not configured" };
  const messages = [
    { role: "system", content: RULES.slice(0, 1200) + "\n\n" + "انت شغال جوه المستودع وعندك أدوات. أي ملف أكبر من ٤٠٠ سطر اقراه بمدى سطور بس: read_file بـ start و lines. عدّل بـ patch_file بنص قديم بالظبط ونص جديد. ممنوع تقرا ملف كبير كله، وممنوع تبحث بكلمة قصيرة أو شائعة. بعد ٣ قراءات ابدأ اكتب. لما تخلص اكتب ملخص سطرين بالعربي." },
    { role: "user", content: "الطلب:\n" + TASK + (MAP ? "\n\nملفات المستودع وعدد سطورها:\n" + MAP : "") },
  ];
  let finalText = "";
  const seen = new Set();
  let wrote = false;
  for (let step = 0; step < 60; step++) {
    const res = await workersAiChat(messages);
    if (res.error) return { ok: false, why: "workers ai: " + res.error, text: finalText };
    const msg = res.msg;
    if (msg.content) { finalText = msg.content; log("[wai " + step + "] " + msg.content.slice(0, 300)); }
    const calls = msg.tool_calls || [];
    messages.push({ role: "assistant", content: msg.content || "", tool_calls: calls.length ? calls : undefined });
    if (!calls.length) return { ok: true, text: finalText };
    for (const c of calls) {
      let args = {};
      try { args = JSON.parse(c.function.arguments || "{}"); } catch (e) { args = {}; }
      const sig = c.function.name + "|" + JSON.stringify(args);
      let result;
      if (seen.has(sig)) {
        result = "you already ran this exact call. Use read_file with start and lines, then patch_file.";
      } else {
        seen.add(sig);
        log("wai tool:", c.function.name, JSON.stringify(args).slice(0, 160));
        const out = runTool(c.function.name, args);
        result = String(out.result || "");
        if (/^(patched|written|deleted)/.test(result)) wrote = true;
      }
      messages.push({ role: "tool", tool_call_id: c.id, content: result.slice(0, 1500) });
    }
    // keep the request small: drop the oldest tool round once it grows
    if (messages.length > 13) messages.splice(2, messages.length - 13);
    // reading is not progress: after a few rounds it has to edit
    if (!wrote && step === 6) {
      messages.push({ role: "user", content: "بطّل قراءة. نفّذ patch_file دلوقتي: النص القديم بالظبط زي ما هو في الملف، والنص الجديد المطلوب. متبعتش أي قراءة أو بحث تاني قبل التعديل." });
    }
  }
  return { ok: true, text: finalText };
}

let finalText = "";
const MAP = repoMap();
const contents = [{ role: "user", parts: [{ text: "الطلب:\n" + TASK + (MAP ? "\n\nملفات المستودع وعدد سطورها:\n" + MAP : "") }] }];

// plan once with the strongest free model, then execute the plan step by step
let PLAN = "";
try {
  const p = await call(MODEL_MAIN, [{ role: "user", parts: [{ text: "اعمل خطة قصيرة (٥ سطور بالكتير) لتنفيذ الطلب ده في المستودع. اذكر الملفات اللي هتلمسها والترتيب." }] }]);
  PLAN = (p.parts || []).map((x) => x.text || "").join("").trim().slice(0, 700);
  if (PLAN) {
    log("plan: " + PLAN.replace(/\n/g, " | ").slice(0, 300));
    contents[0].parts[0].text = "الخطة:\n" + PLAN + "\n\n" + contents[0].parts[0].text;
  }
} catch (e) { console.log("plan failed: " + e.message); }

// the relay route first: it is the one free model here that both takes tools
// and has an allowance big enough for a real edit
if (AI_URL && AI_SECRET) {
  console.log("workers ai route: " + AI_MODEL);
  const w = await runWorkersAi();
  let dirty = "";
  try { dirty = execSync("git status --porcelain", { cwd: ROOT, encoding: "utf8" }); } catch (e) { dirty = ""; }
  if (dirty.trim()) {
    console.log("=== final ===");
    console.log(w.text || "(no final message)");
    saveFinal(w.text || "عدلت الملفات، شوف الـ PR.");
    process.exit(0);
  }
  if (STRICT) {
    console.log("strict: the approved route did not finish, refusing to fall back");
    saveFinal("مقدرتش أخلص الطلب على المسار المعتمد، ومش هحوّله لموديل تاني من غير موافقة.");
    process.exit(1);
  }
  console.log("workers ai changed nothing: " + (w.why || "no edits") + " — falling back to gemini/groq");
}
if (STRICT) {
  console.log("strict: no approved model route is configured for this repo");
  saveFinal("مفيش مسار موديل معتمد للريبو ده، فمش هنفذ الطلب.");
  process.exit(1);
}

let strikes = 0;
const seenCalls = new Set();
let wrote = false;
for (let step = 0; step < MAX_STEPS; step++) {
  const res = await callWithRetry(contents);
  if (res.retried) strikes++;
  if (strikes >= 2 && STRICT) { console.log("strict: refusing the groq fallback"); saveFinal("الموديل الأساسي مش متاح، ومش هنزل لمسار تاني."); process.exit(1); }
  if (strikes >= 2) {
    console.log("google keeps limiting, moving this task to groq");
    const g = await runGroq();
    console.log("=== final ===");
    console.log(g.ok ? g.text : "failed: " + g.why);
    saveFinal(g.ok ? g.text : "مقدرتش أكمل الطلب: " + g.why);
    process.exit(g.ok ? 0 : 1);
  }
  if (res.error) {
    console.log("MODEL ERROR " + res.error + " " + JSON.stringify(res.data || {}).slice(0, 300));
    const g = await runGroq();
    console.log("=== final ===");
    console.log(g.ok ? g.text : "failed: " + g.why);
    saveFinal(g.ok ? g.text : "مقدرتش أكمل الطلب: " + g.why);
    process.exit(g.ok ? 0 : 1);
  }
  await sleep(2000);

  const parts = res.parts || [];
  const calls = parts.filter((p) => p.functionCall);
  const texts = parts.filter((p) => p.text).map((p) => p.text).join("\n").trim();
  if (texts) { finalText = texts; log("[" + step + "] " + texts.slice(0, 400)); }

  contents.push({ role: "model", parts });
  if (!calls.length) break;

  const responses = calls.map((c) => {
    const name = c.functionCall.name;
    const args = c.functionCall.args || {};
    const sig = name + "|" + JSON.stringify(args);
    if (seenCalls.has(sig)) {
      log("repeat:", name, JSON.stringify(args).slice(0, 120));
      return { functionResponse: { name, response: { result: "you already ran this exact call and its result is above. Do not repeat it: read the lines with read_file(start, lines), then edit with patch_file." } } };
    }
    seenCalls.add(sig);
    log("tool:", name, JSON.stringify(args).slice(0, 200));
    const out = runTool(name, args);
    if (/^(patched|written|deleted)/.test(String(out.result || ""))) wrote = true;
    return { functionResponse: { name, response: out } };
  });
  if (!wrote && step >= 5) {
    const last = responses[responses.length - 1].functionResponse.response;
    last.result = String(last.result || "") + "\n\n(لسه مفيش أي تعديل. بطّل بحث: read_file بالمدى اللي فيه المكان، وبعدها patch_file بنص مميز، وبعدها اكتب ملخص سطرين.)";
  }
  contents.push({ role: "user", parts: responses });
}

console.log("=== final ===");
console.log(finalText || "(no final message)");
saveFinal(finalText);
