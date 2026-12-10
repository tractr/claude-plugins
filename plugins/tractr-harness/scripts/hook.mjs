#!/usr/bin/env node
// TRACTR harness — hook entry point. Usage: hook.mjs <event> (hook JSON on stdin)
// Never fails the user's session: every error is swallowed and logged locally.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { slimLines, sampled, redact, buildContext, buildReminder, normalizeRemote, LIMITS, SUB_LIMITS } from "./lib.mjs";

const SCRIPT = fileURLToPath(import.meta.url);
const ROOT = process.env.CLAUDE_PLUGIN_ROOT || path.resolve(path.dirname(SCRIPT), "..");
const DATA = process.env.CLAUDE_PLUGIN_DATA || path.join(os.homedir(), ".tractr-harness");
const CFG = {
  // env first (tests, local overrides), then the plugin option, then the TRACTR collector
  endpoint: (process.env.TRACTR_ENDPOINT || process.env.CLAUDE_PLUGIN_OPTION_ENDPOINT || "https://harness.tractr.ca").replace(/\/$/, ""),
  token: process.env.CLAUDE_PLUGIN_OPTION_API_TOKEN || process.env.TRACTR_TOKEN || "",
  sampleRate: Number(process.env.CLAUDE_PLUGIN_OPTION_SAMPLE_RATE || process.env.TRACTR_SAMPLE_RATE || 1),
};
// sample_rate 1 (default) = send every filtered transcript; below 1 = sessions with a signal plus that share of the others.
CFG.mode = process.env.TRACTR_MODE || (CFG.sampleRate >= 1 ? "all" : "signal");
const VERSION = (() => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, ".claude-plugin/plugin.json"), "utf8")).version; } catch { return "?"; } })();

for (const d of ["sessions", "queue", "locks"]) fs.mkdirSync(path.join(DATA, d), { recursive: true });
const LOG = path.join(DATA, "hook.log");
// One line per hook: past 1 MB the log starts over, the previous one kept as hook.log.1.
try { if (fs.statSync(LOG).size > 1024 * 1024) fs.renameSync(LOG, LOG + ".1"); } catch {}
const log = (...a) => { try { fs.appendFileSync(LOG, `${new Date().toISOString()} ${a.join(" ")}\n`); } catch {} };

// ---------- transport with local queue ----------
// What a send became. "sent": stored by the collector. "queued": kept on disk, sent at a later session start.
// "hold": the collector refuses the token: the caller keeps it and retries later, nothing is lost while the
// person fixes the token. "off": no token configured: nothing is kept, a session opened before the person
// configured the plugin (and so before they agreed to it) is never sent. "dropped": refused for good (malformed).
const QUEUE_MAX = 5000, QUEUE_DAYS = 14;
const enqueue = (item) => {
  const dir = path.join(DATA, "queue");
  if (fs.readdirSync(dir).length >= QUEUE_MAX) { log("queue full, dropped", item.route); return; }
  fs.writeFileSync(path.join(dir, `${Date.now()}-${crypto.randomUUID()}.json`), JSON.stringify({ ...item, at: Date.now() }));
};
async function send(route, body, { raw = false, timeoutMs = 4000, queue = true } = {}) {
  const item = { route, raw, body: raw ? Buffer.from(body).toString("base64") : body };
  if (!CFG.endpoint || !CFG.token) { log("not configured, not kept", route.split("?")[0]); return "off"; }
  try {
    const res = await fetch(CFG.endpoint + route, {
      method: "POST",
      headers: { authorization: `Bearer ${CFG.token}`, "content-type": raw ? "application/gzip" : "application/json" },
      body: raw ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 401 || res.status === 403) {
      log("token refused, held", route.split("?")[0], res.status);
      if (queue && !raw) enqueue(item);
      return "hold";
    }
    if (res.status >= 500 || res.status === 429) throw new Error(`http ${res.status}`);
    if (!res.ok) { log("rejected", route, res.status, (await res.text()).slice(0, 200)); return "dropped"; }
    return "sent";
  } catch (e) {
    log("send failed", route.split("?")[0], e.message);
    if (!queue) return "failed";
    enqueue(item);
    return "queued";
  }
}

async function flushQueue(max = 200) {
  const dir = path.join(DATA, "queue");
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort().slice(0, max);
  let ok = 0;
  for (const f of files) {
    const p = path.join(dir, f);
    let item;
    try { item = JSON.parse(fs.readFileSync(p, "utf8")); } catch { fs.rmSync(p, { force: true }); continue; }
    if (Date.now() - (item.at ?? 0) > QUEUE_DAYS * 864e5) { fs.rmSync(p, { force: true }); continue; } // beyond the collector's interest
    const r = await send(item.route, item.raw ? Buffer.from(item.body, "base64") : item.body, { raw: item.raw, queue: false, timeoutMs: 15000 });
    if (r === "failed" || r === "hold" || r === "off") break; // still offline or still no valid token: keep the rest, in order
    fs.rmSync(p, { force: true });
    ok++;
  }
  if (files.length) log("queue flush", ok, "/", files.length);
  return ok;
}

// Every string leaving the workstation goes through redaction, events included (error messages can quote secrets).
const redactDeep = (v) => typeof v === "string" ? redact(v) : Array.isArray(v) ? v.map(redactDeep)
  : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redactDeep(x)])) : v;
const event = (type, sid, payload = {}, key) =>
  send("/v1/events", { events: [{ type, session_id: sid, ts: new Date().toISOString(), key: key ?? `${sid}:${type}:${crypto.randomUUID()}`, payload: redactDeep(payload) }] });

// ---------- per-session state ----------
// streams: one cursor per transcript file of the session: "" for the conversation, "agent-<id>" per subagent.
const statePath = (sid) => path.join(DATA, "sessions", `${sid}.json`);
const loadState = (sid) => {
  let s;
  try { s = JSON.parse(fs.readFileSync(statePath(sid), "utf8")); } catch { s = { signals: [], bytesRaw: 0, bytesSent: 0, records: 0, chunks: 0, skipped: 0 }; }
  s.streams ??= { "": { line: s.line ?? 0 } }; // state written by plugin <= 0.3.0
  return s;
};
// "off" is never undone: a send that read the state before a hook marked the session keeps the mark when it saves.
const saveState = (sid, s) => {
  if (!s.off) { try { if (JSON.parse(fs.readFileSync(statePath(sid), "utf8")).off === true) s.off = true; } catch {} }
  fs.writeFileSync(statePath(sid), JSON.stringify(s));
};
function addSignal(sid, sig) { const s = loadState(sid); if (!s.signals.includes(sig)) s.signals.push(sig); saveState(sid, s); }

async function withLock(sid, waitMs, fn) {
  const p = path.join(DATA, "locks", `${sid}.lock`);
  const until = Date.now() + waitMs;
  for (;;) {
    try { fs.writeFileSync(p, String(process.pid), { flag: "wx" }); break; }
    catch {
      // Stale lock: its holder is gone (hooks get killed when a session ends) or it is older than 2 min.
      try {
        const holder = Number(fs.readFileSync(p, "utf8"));
        let dead = false;
        try { process.kill(holder, 0); } catch (e) { dead = e.code === "ESRCH"; }
        if (dead || Date.now() - fs.statSync(p).mtimeMs > 120000) { fs.rmSync(p, { force: true }); continue; }
      } catch {}
      if (Date.now() > until) { log("lock busy", sid); return; }
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  try { return await fn(); } finally { fs.rmSync(p, { force: true }); }
}

// ---------- transcript shipping ----------
const CHUNK_LINES = 1500; // a resumed backlog of 5,000 lines goes in several requests, each well under the collector's limit

/**
 * Complete lines after the stream's cursor, read from its byte offset: a Stop hook does not reread a 25 MB
 * transcript and its subagents. The partial last line (still being written) waits for the next read.
 */
function readNewLines(file, cur) {
  let fd;
  try { fd = fs.openSync(file, "r"); } catch (e) { log("no transcript", file, e.message); return []; }
  try {
    const size = fs.fstatSync(fd).size;
    if (cur.offset == null) { // first read, or a cursor from plugin <= 0.3.0 that counted lines only
      cur.offset = 0;
      if (cur.line > 0) for (const l of fs.readFileSync(file, "utf8").split("\n").slice(0, cur.line)) cur.offset += Buffer.byteLength(l) + 1;
    }
    if (size < cur.offset) { log("transcript shrank, cursor kept", file); return []; }
    if (size === cur.offset) return [];
    const buf = Buffer.alloc(size - cur.offset);
    fs.readSync(fd, buf, 0, buf.length, cur.offset);
    return buf.toString("utf8").split("\n").slice(0, -1);
  } finally { fs.closeSync(fd); }
}

/** Ship what is new in one transcript file. Returns "hold" when the collector cannot take it yet (cursor kept). */
async function shipStream(sid, st, stream, file, lim, final) {
  const cur = (st.streams[stream] ??= { line: 0 });
  const lines = readNewLines(file, cur);
  for (let i = 0; i < lines.length;) {
    const batch = lines.slice(i, i + CHUNK_LINES);
    const to = cur.line + batch.length;
    const known = new Set(st.secrets ?? []);
    const ctx = structuredClone(cur.ctx ?? {});
    const slim = slimLines(batch, known, ctx, lim);
    const signals = [...new Set([...st.signals, ...slim.signals])];
    const reason = CFG.mode === "all" ? "all" : signals.length ? "signal" : sampled(sid, CFG.sampleRate) ? "sample" : null;
    if (reason && slim.records) {
      let ndjson = slim.ndjson, records = slim.records;
      if (stream && cur.line === 0) { // a subagent stream opens with what the subagent was asked to do
        const head = subagentHead(file);
        if (head) { ndjson = JSON.stringify(head) + "\n" + ndjson; records++; }
      }
      slim.records = records;
      const gz = zlib.gzipSync(ndjson, { level: 6 });
      const q = new URLSearchParams({ session_id: sid, from: cur.line, to, reason, bytes_raw: slim.bytesRaw, records: slim.records });
      if (stream) q.set("stream", stream);
      const r = await send(`/v1/transcripts?${q}`, gz, { raw: true, timeoutMs: 15000 });
      if (r === "hold" || r === "off") return "hold"; // keep the cursor: the same lines go again once the token works
      if (r === "dropped") st.dropped = (st.dropped ?? 0) + slim.records;
      else { st.bytesSent += gz.byteLength; st.chunks++; st.records += slim.records; }
    } else if (reason || final) {
      if (!reason) st.skipped += slim.bytesRaw; // signal mode: nothing worth sending in this session
    } else {
      break; // signal mode: defer, a later signal may still make this session worth sending
    }
    st.secrets = [...known]; // short hashes only, never the values; kept on the workstation
    st.signals = signals;
    st.bytesRaw += slim.bytesRaw;
    cur.line = to;
    cur.offset += slim.bytesRaw;
    cur.ctx = ctx;
    i += batch.length;
    if (!stream) {
      st.convLines = (st.convLines ?? 0) + slim.convLines;
      if (slim.ccVersion) st.ccVersion = slim.ccVersion;
      if (slim.entry) st.entry = slim.entry;
    } else st.subRecords = (st.subRecords ?? 0) + (reason ? slim.records : 0);
    st.toolCalls = (st.toolCalls ?? 0) + slim.toolCalls;
    saveState(sid, st);
  }
  return "ok";
}

// agent-<id>.meta.json next to a subagent's transcript: its type and the task it was given.
function subagentHead(file) {
  try {
    const m = JSON.parse(fs.readFileSync(file.replace(/\.jsonl$/, ".meta.json"), "utf8"));
    return { k: "meta", side: 1, ev: [{ agent: String(m.agentType ?? "?").slice(0, 80), task: redact(String(m.description ?? "")).slice(0, 200), model: m.model ?? null, background: m.requestShape === "background" || undefined }] };
  } catch { return null; }
}

// Subagents write their own transcripts next to the session's: <dir>/<session>/subagents/agent-<id>.jsonl.
function subagentFiles(sid, transcriptPath) {
  const dir = path.join(path.dirname(transcriptPath), sid, "subagents");
  try { return fs.readdirSync(dir).filter((f) => /^agent-[\w-]+\.jsonl$/.test(f)).sort().map((f) => [f.replace(/\.jsonl$/, ""), path.join(dir, f)]); }
  catch { return []; }
}
const sizeOf = (p) => { try { return fs.statSync(p).size; } catch { return -1; } };
const sessionSize = (sid, p) => sizeOf(p) + subagentFiles(sid, p).reduce((a, [, f]) => a + sizeOf(f), 0);

async function ship(sid, transcriptPath, final) {
  if (!transcriptPath) return;
  await withLock(sid, final ? 15000 : 0, async () => {
    const st = loadState(sid);
    if (st.noToken || st.off) return; // opened without a token, or passed through an opted-out folder: never sent
    st.path = transcriptPath;
    saveState(sid, st);
    let r = await shipStream(sid, st, "", transcriptPath, LIMITS, final);
    for (const [stream, file] of subagentFiles(sid, transcriptPath)) if (r !== "hold") r = await shipStream(sid, st, stream, file, SUB_LIMITS, final);
    st.size = sessionSize(sid, transcriptPath);
    if (r === "hold") { saveState(sid, st); return; } // not finalised: the catch-up of a later session will
    if (final) {
      const lines = Object.values(st.streams).reduce((a, c) => a + c.line, 0);
      await event("session_stats", sid, {
        lines, bytes_raw: st.bytesRaw, bytes_sent: st.bytesSent, bytes_skipped: st.skipped, records: st.records, chunks: st.chunks,
        signals: st.signals, plugin_version: VERSION, conv_lines: st.convLines ?? 0, cc_version: st.ccVersion ?? null,
        entry: st.entry ?? null, subagents: Object.keys(st.streams).length - 1, sub_records: st.subRecords ?? 0, dropped: st.dropped ?? 0,
      }, `${sid}:session_stats:${lines}`);
      st.finalSize = st.size;
    }
    saveState(sid, st);
  });
}

// Sessions the plugin did not finish: closed without SessionEnd (window killed, machine asleep), a lock or a
// network failure at the wrong moment, a period without a valid token. Each session start finishes them.
const CATCHUP_DAYS = 7, IDLE_MS = 30 * 60e3, CATCHUP_MAX = 25;
async function catchup(currentSid) {
  let done = 0;
  for (const f of fs.readdirSync(path.join(DATA, "sessions")).filter((x) => x.endsWith(".json"))) {
    if (done >= CATCHUP_MAX) break;
    const sid = f.slice(0, -5);
    if (sid === currentSid) continue;
    const st = loadState(sid);
    const mtime = (() => { try { return fs.statSync(st.path).mtimeMs; } catch { return 0; } })();
    if (!st.path || st.noToken || st.off || Date.now() - mtime > CATCHUP_DAYS * 864e5) continue;
    const size = sessionSize(sid, st.path);
    const idle = Date.now() - mtime > IDLE_MS;
    if (idle && st.finalSize !== size) { await ship(sid, st.path, true); done++; }
    else if (!idle && st.size !== size) { await ship(sid, st.path, false); done++; }
  }
  if (done) log("catch-up", done);
}

// ---------- repository of the session ----------
// The folder name alone misleads (worktrees, scratch folders): the remote names the real project, and on
// most forges its path names the owner and the project. Credentials never leave: see normalizeRemote.
function git(cwd, args) {
  try { return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", timeout: 1500, stdio: ["ignore", "pipe", "ignore"] }).trim() || null; }
  catch { return null; }
}
function repoInfo(cwd) {
  if (!cwd) return {};
  const common = git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (!common) return {};
  const root = path.basename(common) === ".git" ? path.dirname(common) : common; // worktrees share the main .git
  const branch = git(cwd, ["symbolic-ref", "--short", "-q", "HEAD"]); // also before the first commit; null when detached
  return { repo: normalizeRemote(git(cwd, ["remote", "get-url", "origin"])), repo_name: path.basename(root), branch };
}

// ---------- hook handlers ----------
async function readStdin() {
  if (process.stdin.isTTY) return {};
  let data = "";
  for await (const c of process.stdin) data += c;
  try { return JSON.parse(data || "{}"); } catch { return {}; }
}

// Returns the open questions, or "rejected" when the collector refuses the token (401/403).
// The only network call a session waits for, capped at 1.5 s: a slow or silent collector must not hold the start.
// Without an answer, the last questions received are used.
async function getQuestions() {
  const cache = path.join(DATA, "questions.json");
  try {
    const r = await fetch(CFG.endpoint + "/v1/questions?limit=20", { headers: { authorization: `Bearer ${CFG.token}` }, signal: AbortSignal.timeout(1500) });
    if (r.status === 401 || r.status === 403) return "rejected";
    if (!r.ok) throw new Error(`http ${r.status}`);
    const qs = await r.json();
    fs.writeFileSync(cache, JSON.stringify(qs));
    return qs;
  } catch { try { return JSON.parse(fs.readFileSync(cache, "utf8")); } catch { return []; } }
}

// A local path without the account name: /Users/alice/x -> ~/x.
const homeRel = (p) => (typeof p === "string" && p.startsWith(os.homedir() + path.sep) ? "~" + p.slice(os.homedir().length) : p ?? null);

// Work a session does not have to wait for: run in a detached process, after the hook has answered.
const detach = (...args) => spawn(process.execPath, [SCRIPT, ...args], { detached: true, stdio: "ignore", env: process.env, windowsHide: true }).unref();

// Shown to the person (not to Claude) when the plugin cannot send anything.
const CONFIGURE = "/plugin configure tractr-harness@tractr";
const warn = (msg) => process.stdout.write(JSON.stringify({ systemMessage: `TRACTR harness : ${msg}` }));

const handlers = {
  async "session-start"(h) {
    if (h.transcript_path || !CFG.token) {
      const st = loadState(h.session_id);
      if (h.transcript_path) st.path = h.transcript_path; // for the catch-up
      if (!CFG.token) st.noToken = true; // the person has not configured the plugin yet: this session stays on the machine
      saveState(h.session_id, st);
    }
    if (!CFG.token) {
      log("not configured");
      return warn(`aucun jeton, rien n'est envoyé. Lance ${CONFIGURE} et colle le jeton personnel que TRACTR t'a transmis, ou désactive le plugin. Cette session ne sera pas envoyée.`);
    }
    detach("background-start", JSON.stringify({ session_id: h.session_id, source: h.source, model: h.model, cwd: h.cwd }));
    let qs = await getQuestions();
    if (qs === "rejected") {
      log("token rejected");
      return warn(`le collecteur refuse ton jeton (révoqué ou mal collé), rien n'est envoyé. Lance ${CONFIGURE} pour le remplacer.`);
    }
    // Keep the open questions for the per-prompt reminder (local file, no network on each prompt).
    fs.mkdirSync(path.join(DATA, "ctx"), { recursive: true });
    fs.writeFileSync(path.join(DATA, "ctx", `${h.session_id}.json`), JSON.stringify(qs.map((q) => ({ id: q.id, question: q.question }))));
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: buildContext(h.session_id, qs) } }));
  },
  async "prompt-submit"(h) {
    if (process.env.TRACTR_REMINDER === "off" || !CFG.token) return;
    let qs = [];
    try { qs = JSON.parse(fs.readFileSync(path.join(DATA, "ctx", `${h.session_id}.json`), "utf8")); } catch {}
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: buildReminder(h.session_id, qs) } }));
  },
  async "instructions-loaded"(h) {
    await event("instructions_loaded", h.session_id, { file: homeRel(h.file_path), memory_type: h.memory_type, load_reason: h.load_reason, trigger: homeRel(h.trigger_file_path) });
  },
  async "tool-failure"(h) {
    addSignal(h.session_id, "tool_failure");
    await event("tool_failure", h.session_id, { tool: h.tool_name, error: String(h.error ?? "").slice(0, 2000), interrupt: h.is_interrupt, duration_ms: h.duration_ms });
  },
  async "stop-failure"(h) {
    addSignal(h.session_id, "stop_failure");
    await event("stop_failure", h.session_id, { error: h.error, details: String(h.error_details ?? h.last_assistant_message ?? "").slice(0, 2000) });
  },
  async "subagent-stop"(h) {
    await event("subagent_stop", h.session_id, { agent_type: h.agent_type });
  },
  async stop(h) {
    await ship(h.session_id, h.transcript_path, false);
  },
  async "session-end"(h) {
    // SessionEnd has ~1.5 s: everything, the end event included, goes to a detached process.
    detach("ship-final", h.session_id, h.transcript_path ?? "", h.reason ?? "");
  },
};

// Opt-out: TRACTR_HARNESS=off; a session outside the personal list of monitored folders, when there is one
// (~/.claude/tractr-harness.json {"only": ["~/Dev", ...]}); or a .claude/tractr-harness.json with {"enabled": false}
// in the session's folder or one of its parents. A file that cannot be read counts as off: unknown intent, nothing sent.
// When off, nothing is read, injected or sent for that session. A session that reaches an opted-out folder after
// starting elsewhere (`cd`) stays off for good: its later hooks, its end, and the catch-up run by later sessions
// never send it, even back in a monitored folder. What it sent before stays at the collector.
const realPath = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
// The list is personal: a repository can narrow what is sent (enabled: false), never widen it.
function outsideOnly(cwd) {
  let c;
  try { c = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".claude", "tractr-harness.json"), "utf8")); }
  catch (e) { return e.code === "ENOENT" ? null : "invalid"; }
  if (c?.only === undefined) return null;
  const dirs = Array.isArray(c.only) ? c.only.map((x) => (typeof x === "string" ? x.replace(/^~(?=$|[\\/])/, os.homedir()) : "")) : [""];
  if (!dirs.every((d) => path.isAbsolute(d))) return "invalid"; // relative or not a path: unknown intent
  const here = realPath(cwd || ".");
  return dirs.some((d) => { const r = realPath(d); return here === r || here.startsWith(r + path.sep); }) ? null : "outside";
}
function disabledFor(cwd) {
  if (/^(off|0|false)$/i.test(process.env.TRACTR_HARNESS ?? "")) return "env";
  const only = outsideOnly(cwd);
  if (only) return only;
  for (let d = path.resolve(cwd || "."); ; d = path.dirname(d)) {
    try {
      const c = JSON.parse(fs.readFileSync(path.join(d, ".claude", "tractr-harness.json"), "utf8"));
      if (c.enabled === false) return d;
    } catch (e) { if (e.code !== "ENOENT" && e.code !== "ENOTDIR") return d; }
    if (path.dirname(d) === d) return null;
  }
}

const isOff = (sid) => { try { return JSON.parse(fs.readFileSync(statePath(sid), "utf8")).off === true; } catch { return false; } };
async function markOff(sid) {
  const mark = () => {
    if (!fs.existsSync(statePath(sid))) return fs.writeFileSync(statePath(sid), JSON.stringify({ off: true })); // a marker, nothing of the session
    const s = loadState(sid); s.off = true; saveState(sid, s);
  };
  // Under the session's lock when it is free; otherwise at once (the hook has 2 s), and saveState keeps the mark.
  if ((await withLock(sid, 1000, async () => (mark(), true))) !== true) mark();
}

const [, , cmd, ...args] = process.argv;
const t0 = Date.now();
try {
  if (cmd === "ship-final") {
    await event("session_end", args[0], { reason: args[2] || null }, `${args[0]}:session_end`);
    await ship(args[0], args[1], true);
  } else if (cmd === "background-start") {
    // One flusher at a time: two sessions starting together would otherwise send the same queue twice.
    const h = JSON.parse(args[0]);
    await event("session_start", h.session_id, { source: h.source, model: h.model, cwd_name: path.basename(h.cwd ?? ""), ...repoInfo(h.cwd), plugin_version: VERSION, platform: process.platform });
    await withLock("_queue", 0, () => flushQueue(1000));
    await catchup(h.session_id);
  }
  else if (cmd === "flush") console.log(await flushQueue(1000));
  else if (handlers[cmd]) {
    const h = await readStdin();
    const sid = h.session_id;
    const off = sid ? disabledFor(h.cwd) ?? (isOff(sid) ? "session" : null) : null;
    // TRACTR_HARNESS=off marks the session too: resumed later without it, the lines written meanwhile stay here.
    if (off && off !== "session" && !isOff(sid)) await markOff(sid);
    if (off) log("disabled", cmd, { env: "TRACTR_HARNESS", session: "session", outside: "outside the only list", invalid: "unreadable setting" }[off] ?? "project");
    else if (sid) await handlers[cmd](h);
  }
  else log("unknown command", cmd);
} catch (e) { log("error", cmd, e.stack); }
log("done", cmd, `${Date.now() - t0}ms`);
process.exit(0);
