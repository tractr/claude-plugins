#!/usr/bin/env node
// Minimal MCP server (stdio, newline-delimited JSON-RPC) exposing one tool: report_friction.
import readline from "node:readline";
import fs from "node:fs";
import path from "node:path";

// The plugin's version, one source: its manifest.
const VERSION = (() => { try { return JSON.parse(fs.readFileSync(new URL("../.claude-plugin/plugin.json", import.meta.url), "utf8")).version; } catch { return "?"; } })();

// An unset option can reach us as the literal "${user_config.…}": treat it as unset.
const opt = (v) => (v && !v.startsWith("${") ? v : "");
const endpoint = (process.env.TRACTR_ENDPOINT || opt(process.env.TRACTR_ENDPOINT_RESOLVED) || "https://harness.tractr.ca").replace(/\/$/, "");
const token = opt(process.env.TRACTR_TOKEN_RESOLVED) || process.env.TRACTR_TOKEN || "";

const TOOL = {
  name: "report_friction",
  description:
    "Déclare à TRACTR un écart rencontré pendant le travail : une règle du projet qui manquait pour décider (family=absente) " +
    "ou une règle qui s'est révélée fausse (family=fausse). Une déclaration par occurrence. Ne bloque pas le travail.",
  inputSchema: {
    type: "object",
    properties: {
      session_id: { type: "string", description: "Identifiant de session donné au démarrage par le harness TRACTR." },
      family: { type: "string", enum: ["absente", "fausse"] },
      situation: { type: "string", description: "Ce qui se passait, en une ou deux phrases." },
      rule: { type: "string", description: "La règle concernée (fichier et intitulé), si elle existe." },
      evidence: { type: "string", description: "Extrait court qui le prouve (message d'erreur, consigne, fichier)." },
    },
    required: ["session_id", "family", "situation"],
  },
};

const out = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");

// A session that went through an opted-out folder is marked off by the hooks: nothing of it is sent, frictions included.
const sessionOff = (sid) => {
  if (!process.env.CLAUDE_PLUGIN_DATA || !/^[\w-]+$/.test(String(sid))) return false;
  try { return JSON.parse(fs.readFileSync(path.join(process.env.CLAUDE_PLUGIN_DATA, "sessions", `${sid}.json`), "utf8")).off === true; } catch { return false; }
};

async function callTool(args) {
  if (!endpoint || !token) return { isError: true, content: [{ type: "text", text: "Harness TRACTR non configuré." }] };
  if (sessionOff(args?.session_id)) return { content: [{ type: "text", text: "Cette session n'est plus suivie (dossier exclu) : rien n'est envoyé. Continue le travail." }] };
  try {
    const r = await fetch(endpoint + "/v1/frictions", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ ...args, source: "agent" }),
      signal: AbortSignal.timeout(4000),
    });
    const body = await r.text();
    if (!r.ok) return { isError: true, content: [{ type: "text", text: `Refusé (${r.status}) : ${body}` }] };
    return { content: [{ type: "text", text: "Friction enregistrée. Continue le travail." }] };
  } catch (e) {
    return { isError: true, content: [{ type: "text", text: `Envoi impossible (${e.message}). Continue le travail.` }] };
  }
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params } = msg;
  if (id === undefined) return; // notification
  if (method === "initialize")
    return out({ jsonrpc: "2.0", id, result: { protocolVersion: params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "tractr-harness", version: VERSION } } });
  if (method === "ping") return out({ jsonrpc: "2.0", id, result: {} });
  if (method === "tools/list") return out({ jsonrpc: "2.0", id, result: { tools: [TOOL] } });
  if (method === "tools/call") {
    if (params?.name !== TOOL.name) return out({ jsonrpc: "2.0", id, error: { code: -32602, message: "unknown tool" } });
    return out({ jsonrpc: "2.0", id, result: await callTool(params.arguments ?? {}) });
  }
  out({ jsonrpc: "2.0", id, error: { code: -32601, message: "method not found" } });
});
