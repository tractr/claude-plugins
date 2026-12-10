// Filtering, redaction and signal detection for Claude Code transcripts. Node, zero dependencies.
import { createHash } from "node:crypto";

// Successful tool outputs are not kept: they are where file contents, environment dumps and client data
// leak past the pattern redaction, and nothing downstream reads them. A result keeps its link to its call
// (and its error flag); errors keep their text.
export const LIMITS = { text: 4000, toolIn: 300, toolOut: 0, error: 2000 };
// Subagent transcripts: what they did (tools, errors, answers) matters, their tool outputs do not.
// They weigh about as much as the sessions themselves.
export const SUB_LIMITS = { text: 2000, toolIn: 300, toolOut: 0, error: 1000 };
// Fields that say what a call is for, moved in front of the clipped input: "description" comes after a long
// Bash command and would otherwise be cut.
const KEY_FIELDS = ["description", "subagent_type", "skill", "file_path", "notebook_path", "path", "pattern", "url", "query", "command"];
function orderInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return input;
  const out = {};
  for (const k of KEY_FIELDS) if (k in input) out[k] = input[k];
  for (const [k, v] of Object.entries(input)) if (!(k in out)) out[k] = v;
  return out;
}

// [regex, replacement, index of the group holding the secret value (0 = whole match, null = not a secret)]
// Order matters: specific token formats first, generic key=value last.
const PATTERNS = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY]", null],
  [/\bsk-ant-[A-Za-z0-9_-]{16,}/g, "[REDACTED_ANTHROPIC_KEY]", 0],
  [/\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/g, "[REDACTED_API_KEY]", 0],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[REDACTED_AWS_KEY]", 0],
  [/\bgh[pousr]_[A-Za-z0-9]{30,}\b/g, "[REDACTED_GITHUB_TOKEN]", 0],
  [/\bglpat-[A-Za-z0-9_-]{20,}\b/g, "[REDACTED_GITLAB_TOKEN]", 0],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g, "[REDACTED_SLACK_TOKEN]", 0],
  [/\b[rs]k_(?:live|test)_[A-Za-z0-9]{10,}/g, "[REDACTED_STRIPE_KEY]", 0],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, "[REDACTED_GITHUB_TOKEN]", 0],
  [/\bnpm_[A-Za-z0-9]{30,}\b/g, "[REDACTED_NPM_TOKEN]", 0],
  [/\bthc_[A-Za-z0-9_-]{20,}\b/g, "[REDACTED_HARNESS_TOKEN]", 0],
  [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "[REDACTED_JWT]", 0],
  [/\b(Bearer|Basic)\s+([A-Za-z0-9._~+/=-]{16,})/g, "$1 [REDACTED]", 2],
  [/(\/\/)[^\s/:@]+:([^\s/@]+)@/g, "$1[REDACTED_CREDENTIALS]@", 2],
  // A name that contains one of these words, prefixed or suffixed (STRIPE_SECRET_KEY, CLOUDFLARE_API_TOKEN,
  // db-password), quoted or not, JSON-escaped or not ({\"password\": \"x\"} inside a tool input).
  [/((?:\b[A-Za-z0-9]+[_-]){0,4}(?:password|passwd|pwd|mot de passe|mdp|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credentials?)(?:[_-][A-Za-z0-9]+){0,4}\\?["']?\s*(?:[:=]|\best\b)\s*\\?["'`]?)([^\s"'`,;\\]{6,})/gi, "$1[REDACTED]", 2],
  [/\b[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}\b/g, "[EMAIL]", 0], // bounded: an unbounded run is quadratic on long hyphenated text
];

const hashSecret = (s) => createHash("sha256").update(s).digest("hex").slice(0, 32);
const TOKEN = /[^\s"'`,;:()[\]{}<>@/=*|]{6,}/g;

/** Hashes of the secret values found in s: lets a session mask a secret again when it is repeated without context. */
export function collectSecrets(s, into = new Set()) {
  if (typeof s !== "string") return into;
  for (const [re, , g] of PATTERNS) {
    if (g === null) continue;
    for (const m of s.matchAll(re)) if (m[g] && m[g].length >= 6) into.add(hashSecret(m[g]));
  }
  return into;
}

export function redact(s, known) {
  if (typeof s !== "string") return s;
  let out = s;
  for (const [re, rep] of PATTERNS) out = out.replace(re, rep);
  if (known?.size) out = out.replace(TOKEN, (t) => (known.has(hashSecret(t)) ? "[REDACTED_KNOWN_SECRET]" : t));
  return out;
}

export function trunc(v, n) {
  const s = typeof v === "string" ? v : JSON.stringify(v ?? "");
  return s.length <= n ? s : s.slice(0, n) + `…[+${s.length - n}]`;
}

// Redact before truncating: a cut could otherwise leave half a secret unmatched.
const clip = (v, n, known) => trunc(redact(typeof v === "string" ? v : JSON.stringify(v ?? ""), known), n);

function toolResultText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((c) => (c?.type === "text" ? c.text : `[${c?.type}]`)).join("\n");
  return JSON.stringify(content ?? "");
}

// Words a user types when correcting the agent. Deliberately narrow.
const CORRECTION = /^(?:non\b|pas (?:ça|comme ça)|annule|reviens? en arri[eè]re|c'est faux|ce n'est pas|arr[eê]te|stop\b|no\b|wrong\b|that's not|undo\b|revert\b)/i;

const meta = (rec, ev) => ({ slim: { k: "meta", ts: rec.timestamp, side: rec.isSidechain ? 1 : undefined, ev: [ev] }, signals: [] });

/**
 * Session metadata Claude Code writes outside the conversation: kept when it tells what the session was
 * about or how it went. `ctx` (carried between batches) drops repeats: titles and PR links are rewritten often.
 */
function slimSide(rec, known, ctx, lim) {
  const none = { slim: null, signals: [] };
  if (rec.type === "attachment") {
    const a = rec.attachment ?? {};
    // A message typed while Claude works is queued as an attachment, not written as a user message;
    // corrections often arrive this way.
    if (a.type === "queued_command" && a.commandMode === "prompt" && typeof a.prompt === "string" && !a.prompt.trimStart().startsWith("<")) {
      const signals = CORRECTION.test(a.prompt.trim()) ? ["correction"] : [];
      return { slim: { k: "user", ts: rec.timestamp, side: rec.isSidechain ? 1 : undefined, q: 1, ev: [{ text: clip(a.prompt, lim.text, known) }] }, signals };
    }
    if (a.type === "invoked_skills" || a.type === "skill_mention") {
      const names = [...new Set(a.type === "skill_mention" ? [a.skillName] : (a.skills ?? []).map((x) => x?.name))]
        .filter((n) => typeof n === "string" && !(ctx.skills ??= []).includes(n));
      if (!names.length) return none;
      ctx.skills.push(...names);
      return meta(rec, { skills: names });
    }
    if (a.type === "hook_blocking_error") {
      const r = meta(rec, { hook: String(a.hookName ?? "?"), err: true, out: clip(a.blockingError, lim.error, known) });
      r.signals.push("hook_block");
      return r;
    }
    return none; // tool listings, reminders, environment snapshots, file copies: context, not activity
  }
  if (rec.type === "custom-title" && typeof rec.customTitle === "string" && rec.customTitle !== ctx.title) {
    ctx.title = rec.customTitle;
    return meta(rec, { title: clip(rec.customTitle, 200, known) });
  }
  if (rec.type === "pr-link" && typeof rec.prUrl === "string" && !(ctx.prs ??= []).includes(rec.prUrl)) {
    ctx.prs.push(rec.prUrl);
    return meta(rec, { pr: clip(rec.prUrl, 200, known) });
  }
  if (rec.type === "system" && rec.subtype === "compact_boundary") return meta(rec, { compact: rec.compactMetadata?.trigger ?? "?" });
  return none;
}

/** Tokens by model, once per API message (a message is split into one record per content block). */
function countUsage(rec, ctx) {
  const m = rec.message;
  if (rec.type !== "assistant" || !m?.usage || !m.model || m.model === "<synthetic>" || m.id === ctx.lastMid) return;
  ctx.lastMid = m.id;
  const u = ((ctx.usage ??= {})[m.model] ??= [0, 0, 0, 0, 0]);
  u[0]++; u[1] += m.usage.input_tokens ?? 0; u[2] += m.usage.output_tokens ?? 0;
  u[3] += m.usage.cache_read_input_tokens ?? 0; u[4] += m.usage.cache_creation_input_tokens ?? 0;
}

/**
 * Slim one raw transcript record. Returns null for records that carry nothing useful for analysis.
 * Also reports signals found in it.
 */
export function slimRecord(rec, known, ctx = {}, lim = LIMITS) {
  const signals = [];
  if (!rec) return { slim: null, signals };
  if (rec.type !== "user" && rec.type !== "assistant") return slimSide(rec, known, ctx, lim);
  if (rec.isMeta) return { slim: null, signals }; // hook/system injected context, not the conversation
  countUsage(rec, ctx);
  const m = rec.message ?? {};
  const base = { k: rec.type, ts: rec.timestamp, side: rec.isSidechain ? 1 : undefined };
  if (typeof m.content === "string") {
    if (rec.type === "user") {
      if (CORRECTION.test(m.content.trim())) signals.push("correction");
      if (rec.permissionMode) (ctx.modes ??= {})[rec.permissionMode] = (ctx.modes[rec.permissionMode] ?? 0) + 1;
    }
    return { slim: { ...base, ev: [{ text: clip(m.content, lim.text, known) }] }, signals };
  }
  if (!Array.isArray(m.content)) return { slim: null, signals };
  const ev = [];
  for (const b of m.content) {
    if (!b || typeof b !== "object") continue;
    if (b.type === "text" && b.text) {
      if (rec.type === "user" && CORRECTION.test(b.text.trim())) signals.push("correction");
      ev.push({ text: clip(b.text, lim.text, known) });
    } else if (b.type === "tool_use") {
      if (/report_friction$/.test(b.name ?? "")) signals.push("friction");
      ev.push({ tool: b.name, id: b.id, in: clip(orderInput(b.input), lim.toolIn, known) });
    } else if (b.type === "tool_result") {
      const err = Boolean(b.is_error);
      if (err) signals.push("tool_error");
      const n = err ? lim.error : lim.toolOut;
      ev.push({ res: b.tool_use_id, err: err || undefined, out: n ? clip(toolResultText(b.content), n, known) : undefined });
    }
    // thinking, images, redacted_thinking: dropped
  }
  if (!ev.length) return { slim: null, signals };
  return { slim: { ...base, ev }, signals };
}

/**
 * Slim a batch of raw JSONL lines. `known` (hashes of secrets already seen in the session) and `ctx`
 * (repeats already sent, last message counted) are updated in place and carried to the next batch.
 * Ends the batch with one "usage" record: tokens by model, permission modes, entry point.
 */
export function slimLines(lines, known = new Set(), ctx = {}, lim = LIMITS) {
  for (const line of lines) collectSecrets(line, known);
  const out = [];
  const signals = new Set();
  let bytesRaw = 0;
  let toolCalls = 0;
  let toolErrors = 0;
  // Health of the filter itself: conversation records in the raw transcript, and the Claude Code version
  // that wrote them. Conversation records but no output means the transcript format changed.
  let convLines = 0;
  let ccVersion, entry, lastTs, side;
  for (const line of lines) {
    bytesRaw += Buffer.byteLength(line) + 1;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    if ((rec?.type === "user" || rec?.type === "assistant") && !rec.isMeta) convLines++;
    if (typeof rec?.version === "string") ccVersion = rec.version;
    if (typeof rec?.entrypoint === "string") entry = rec.entrypoint;
    if (typeof rec?.timestamp === "string") lastTs = rec.timestamp;
    if (rec?.isSidechain) side = 1;
    const { slim, signals: s } = slimRecord(rec, known, ctx, lim);
    s.forEach((x) => signals.add(x));
    if (slim) {
      for (const e of slim.ev) { if (e.tool) toolCalls++; if (e.err) toolErrors++; }
      out.push(JSON.stringify(slim));
    }
  }
  if (ctx.usage || ctx.modes) {
    out.push(JSON.stringify({ k: "usage", ts: lastTs, side, models: ctx.usage, modes: ctx.modes, entry, cc: ccVersion }));
    delete ctx.usage; delete ctx.modes;
  }
  return { ndjson: out.length ? out.join("\n") + "\n" : "", records: out.length, bytesRaw, signals: [...signals], toolCalls, toolErrors, convLines, ccVersion, entry, known, ctx };
}

/**
 * Git remote URL -> "host/path", without protocol, user, credentials, port or ".git".
 * git@git.example.com:team/x.git, ssh://git@host:22/team/x, https://user:pw@host/team/x.git -> host/team/x
 */
export function normalizeRemote(url) {
  if (typeof url !== "string" || !url.trim()) return null;
  let s = url.trim();
  if (/^(?:\/|\.|~|file:|[A-Za-z]:[\\/])/.test(s)) return null; // local remote: its path would only leak the workstation
  const scp = s.match(/^(?:[^@/\s]+@)?([^:/\s]+):(?!\/\/)(.+)$/); // scp-like: [user@]host:path
  if (scp && !/^[a-z+]+:\/\//i.test(s)) s = `${scp[1]}/${scp[2]}`;
  else s = s.replace(/^[a-z+]+:\/\//i, "").replace(/^[^@/]*@/, "").replace(/^([^/:]+):\d+\//, "$1/");
  s = s.replace(/\.git\/?$/, "").replace(/\/+$/, "");
  const [host, ...rest] = s.split("/");
  return rest.length ? `${host.toLowerCase()}/${rest.join("/")}` : null;
}

/** Deterministic sampling: every chunk of one session gets the same answer. */
export function sampled(sessionId, rate) {
  if (rate >= 1) return true;
  if (rate <= 0) return false;
  let h = 2166136261;
  for (const ch of sessionId) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); }
  return ((h >>> 0) % 10000) / 10000 < rate;
}

// Claude Code caps additionalContext at 10,000 characters (beyond: saved to a file, 2,000-char preview).
export const CONTEXT_BUDGET = 9000;
const QUESTION_MAX = 600;

/** Text injected at SessionStart: the reporting rule, then as many open questions as fit in the budget. */
export function buildContext(sessionId, questions = [], budget = CONTEXT_BUDGET) {
  const head = [
    `[TRACTR harness] Cette session est suivie par TRACTR pour améliorer l'usine logicielle. Identifiant de session : ${sessionId}.`,
    `Appelle l'outil report_friction, avec session_id="${sessionId}", uniquement quand une règle du projet (CLAUDE.md, skill, convention écrite) t'a gêné pour faire la tâche demandée :`,
    `- famille "absente" : il te fallait une règle pour décider et elle n'existe pas ;`,
    `- famille "fausse" : une règle existe mais elle est inapplicable ou contredite par le dépôt.`,
    `Une déclaration par occurrence. Pas de remarque générale sur le projet, ni d'écart qui n'a pas affecté ton travail. N'interromps pas le travail pour ça ; quand tu en déclares une, dis-le à l'utilisateur en une phrase dans ta réponse.`,
  ].join("\n");
  if (!questions.length) return head;
  const intro = "\nQuestions ouvertes de l'équipe TRACTR, à poser une seule fois par session, et seulement si l'utilisateur te demande de modifier du code ou un comportement qui touche son sujet (pas pour une lecture, une explication ou un résumé) ; sinon ne la pose pas. Pose-la avec la réponse recommandée :";
  let out = head + intro;
  let shown = 0;
  for (const q of questions) {
    const line = `\n- (#${q.id}) ${trunc(q.question, QUESTION_MAX)}${q.recommended ? ` Réponse recommandée : ${trunc(q.recommended, QUESTION_MAX)}` : ""}`;
    if (out.length + line.length > budget - 80) break;
    out += line;
    shown++;
  }
  if (!shown) return head;
  if (shown < questions.length) out += `\n(${questions.length - shown} autre(s) question(s) non affichée(s).)`;
  return out;
}

/** One-line reminder injected on every user prompt: the start-of-session rule fades in multi-turn sessions. */
export function buildReminder(sessionId, questions = []) {
  let s = `[TRACTR harness] Rappel : si, pour cette demande, une règle du projet manque (famille "absente") ou se révèle fausse (famille "fausse"), appelle report_friction avec session_id="${sessionId}".`;
  const qs = questions.slice(0, 3).map((q) => `(#${q.id}) ${trunc(q.question, 160)}`);
  if (qs.length) s += ` Question ouverte, à poser une seule fois par session, et seulement si l'utilisateur te demande de modifier du code ou un comportement qui touche son sujet (pas pour une lecture, une explication ou un résumé) ; sinon ne la pose pas : ${qs.join(" ; ")}`;
  return s;
}
