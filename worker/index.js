// Zette Worker — Zettelkasten MCP for Nguyen v. Fay Servicing.
//
// Architecture: Notary Model. Drive is the canonical source of truth (when
// enabled); D1 is the derived index + FTS5 + append-only audit ledger; R2 is
// the discovery-milestone release tier. The MCP tool surface lives at
// POST /mcp. See README.md for the full data flow.
//
// Drive sync is opt-in: gated on env.DRIVE_SYNC_ENABLED=="true" + GAUTH binding
// + DRIVE_FOLDER_ID secret. When any of those are missing, every tool still
// works against D1; Drive operations short-circuit harmlessly.

import * as t from "./tools.js";
import { LINK_TYPES } from "./db.js";
import { isDriveEnabled, getAccessToken } from "./drive.js";
import { hmacSha256Hex, timingSafeEqualHex } from "./crypto.js";

const MCP_PROTOCOL_VERSION = "2024-11-05";
const NOTE_TYPES = ["fleeting", "literature", "permanent", "structure", "hub"];

// ---------------------------------------------------------------------------
// Tool catalog
// ---------------------------------------------------------------------------

const TOOLS = [
  {
    name: "zk_create_note",
    description: "Create a Zettelkasten note. Writes the canonical .md to Drive (when sync is enabled) and indexes it in D1 with SHA-256 integrity hash + audit row.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        content: { type: "string" },
        note_type: { type: "string", enum: NOTE_TYPES, default: "permanent" },
        tags: { type: "string", description: "Comma-separated tags" },
        violation_id: { type: "string" },
        docket_entry_id: { type: "string" },
        timeline_event_id: { type: "string" },
        defendant_id: { type: "string" },
        bates_range: { type: "string" },
        page_number: { type: "integer" },
        provenance_url: { type: "string" },
        statute_citation: { type: "string" },
        jurisdiction: { type: "string" },
        metadata: { type: "object" },
      },
      required: ["title", "content"],
    },
    handler: t.zk_create_note,
  },
  {
    name: "zk_get_note",
    description: "Fetch a note (frontmatter + body) by id or title.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" }, title: { type: "string" } },
    },
    handler: t.zk_get_note,
  },
  {
    name: "zk_update_note",
    description: "Update a note's title, content, type, tags, or litigation cross-refs. Bumps version and integrity_hash.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        title: { type: "string" },
        content: { type: "string" },
        note_type: { type: "string", enum: NOTE_TYPES },
        tags: { type: "string" },
        violation_id: { type: "string" },
        docket_entry_id: { type: "string" },
        timeline_event_id: { type: "string" },
        defendant_id: { type: "string" },
        bates_range: { type: "string" },
        page_number: { type: "integer" },
        provenance_url: { type: "string" },
        statute_citation: { type: "string" },
        jurisdiction: { type: "string" },
        metadata: { type: "object" },
      },
      required: ["id"],
    },
    handler: t.zk_update_note,
  },
  {
    name: "zk_delete_note",
    description: "Soft-delete a note (sets deleted_at, audits the tombstone, moves Drive file to _trash). Recoverable.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    handler: t.zk_delete_note,
  },
  {
    name: "zk_create_link",
    description: "Create a typed semantic edge between two notes. Bidirectional by default (writes the inverse edge).",
    inputSchema: {
      type: "object",
      properties: {
        source_id: { type: "string" },
        target_id: { type: "string" },
        link_type: { type: "string", enum: LINK_TYPES, default: "reference" },
        description: { type: "string" },
        bidirectional: { type: "boolean", default: true },
      },
      required: ["source_id", "target_id"],
    },
    handler: t.zk_create_link,
  },
  {
    name: "zk_remove_link",
    description: "Remove edges between two notes (specific link_type or all). Bidirectional by default.",
    inputSchema: {
      type: "object",
      properties: {
        source_id: { type: "string" },
        target_id: { type: "string" },
        link_type: { type: "string", enum: LINK_TYPES },
        bidirectional: { type: "boolean", default: true },
      },
      required: ["source_id", "target_id"],
    },
    handler: t.zk_remove_link,
  },
  {
    name: "zk_search_notes",
    description: "Search notes by query (FTS5 with LIKE fallback), tag, and/or note_type.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        tag: { type: "string" },
        note_type: { type: "string", enum: NOTE_TYPES },
        limit: { type: "integer", default: 50 },
      },
    },
    handler: t.zk_search_notes,
  },
  {
    name: "zk_get_linked_notes",
    description: "Traverse outgoing/incoming/both edges from a note, optionally filtered by link_type.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        direction: { type: "string", enum: ["outgoing", "incoming", "both"], default: "both" },
        link_type: { type: "string", enum: LINK_TYPES },
      },
      required: ["id"],
    },
    handler: t.zk_get_linked_notes,
  },
  {
    name: "zk_get_all_tags",
    description: "List all tags with note counts (excluding soft-deleted notes).",
    inputSchema: { type: "object", properties: {} },
    handler: t.zk_get_all_tags,
  },
  {
    name: "zk_find_orphaned_notes",
    description: "Notes with no inbound or outbound links.",
    inputSchema: { type: "object", properties: {} },
    handler: t.zk_find_orphaned_notes,
  },
  {
    name: "zk_find_central_notes",
    description: "Notes ranked by total link degree (hub detection).",
    inputSchema: {
      type: "object",
      properties: { limit: { type: "integer", default: 10 } },
    },
    handler: t.zk_find_central_notes,
  },
  {
    name: "zk_list_notes_by_date",
    description: "Notes whose created_at falls in [start, end] (ISO 8601 strings).",
    inputSchema: {
      type: "object",
      properties: {
        start: { type: "string" },
        end: { type: "string" },
        limit: { type: "integer", default: 100 },
      },
    },
    handler: t.zk_list_notes_by_date,
  },
  {
    name: "zk_link_violation",
    description: "Attach (or replace) a violation_id cross-ref on a note. Optionally verifies via SVC_LITIGATION_API.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        violation_id: { type: "string" },
        verify: { type: "boolean", default: true },
      },
      required: ["id", "violation_id"],
    },
    handler: t.zk_link_violation,
  },
  {
    name: "zk_rebuild_index",
    description: "Walk Drive (when enabled) and re-index every .md into D1. Existing rows are updated; new files become new rows.",
    inputSchema: { type: "object", properties: {} },
    handler: t.zk_rebuild_index,
  },
  {
    name: "zk_freeze_milestone",
    description: "Snapshot the current corpus to R2 with a SHA-256 manifest (FRE 902(14) hash-value authentication).",
    inputSchema: {
      type: "object",
      properties: { label: { type: "string", description: "e.g. initial-disclosures-2026-05-01" } },
      required: ["label"],
    },
    handler: t.zk_freeze_milestone,
  },
  {
    name: "zk_audit_log",
    description: "Read the append-only audit ledger. Filter by id, op, or since timestamp.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        op: { type: "string", enum: ["create", "update", "delete", "restore", "link_add", "link_remove", "freeze", "rebuild"] },
        since: { type: "string" },
        limit: { type: "integer", default: 100 },
      },
    },
    handler: t.zk_audit_log,
  },
];

const TOOL_MAP = Object.fromEntries(TOOLS.map((x) => [x.name, x]));

// ---------------------------------------------------------------------------
// JSON-RPC + HTTP plumbing
// ---------------------------------------------------------------------------

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Zette-Signature, X-Zette-Actor",
};

const json = (body, status = 200, extra = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...CORS, ...extra },
  });

function rpcResult(id, result) { return { jsonrpc: "2.0", id, result }; }
function rpcError(id, code, message, data) {
  const err = { code, message };
  if (data !== undefined) err.data = data;
  return { jsonrpc: "2.0", id, error: err };
}

async function handleRpc(env, msg, ctx) {
  const { id, method, params } = msg;
  try {
    if (method === "initialize") {
      return rpcResult(id, {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: env.SERVER_NAME ?? "zettelkasten-mcp", version: env.SERVER_VERSION ?? "1.2.1" },
      });
    }
    if (method === "tools/list") {
      return rpcResult(id, {
        tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
      });
    }
    if (method === "tools/call") {
      const name = params?.name;
      const args = params?.arguments ?? {};
      const tool = TOOL_MAP[name];
      if (!tool) return rpcError(id, -32601, `Unknown tool: ${name}`);
      const text = await tool.handler(env, args, ctx);
      return rpcResult(id, { content: [{ type: "text", text: String(text) }] });
    }
    if (method === "ping") return rpcResult(id, {});
    return rpcError(id, -32601, `Method not found: ${method}`);
  } catch (err) {
    return rpcError(id, -32000, err.message ?? "Internal error");
  }
}

// HMAC-verified webhook from the Apps Script onEdit trigger. Body shape:
//   { fileId, event: "edit"|"create"|"delete", timestamp }
// Header: X-Zette-Signature: sha256=<hex>
async function handleDriveWebhook(request, env) {
  const secret = env.WEBHOOK_SECRET;
  if (!secret) return json({ error: "WEBHOOK_SECRET not configured" }, 503);
  const raw = await request.text();
  const header = request.headers.get("X-Zette-Signature") || "";
  const expected = await hmacSha256Hex(secret, raw);
  const provided = header.replace(/^sha256=/, "");
  if (!timingSafeEqualHex(expected, provided)) {
    return json({ error: "invalid_signature" }, 401);
  }
  let body;
  try { body = JSON.parse(raw); } catch { return json({ error: "invalid_json" }, 400); }
  const ts = Number(body.timestamp ?? 0);
  if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > 5 * 60 * 1000) {
    return json({ error: "stale_timestamp" }, 401);
  }
  if (!body.fileId) return json({ error: "fileId required" }, 400);

  // Re-index just this single file. We delegate to zk_rebuild_index's logic
  // by reading it directly here — the full walk would be wasteful for one edit.
  if (!isDriveEnabled(env)) return json({ ok: true, skipped: "drive_disabled" });
  try {
    const drive = await import("./drive.js");
    const meta = await drive.getMetadata(env, body.fileId);
    if (meta.trashed) return json({ ok: true, ignored: "trashed" });
    if (!meta.name?.endsWith(".md")) return json({ ok: true, ignored: "not_markdown" });
    const text = await drive.getContent(env, body.fileId);
    const fm = await import("./frontmatter.js");
    const { meta: noteMeta, body: noteBody } = fm.parse(text);
    if (!noteMeta.id) return json({ ok: false, error: "missing_id_in_frontmatter" }, 400);

    const dbm = await import("./db.js");
    const integrity_hash = await dbm.computeIntegrityHash(noteMeta, noteBody);
    const ts2 = dbm.nowIso();
    const fields = {
      id: noteMeta.id, title: String(noteMeta.title ?? ""), content: noteBody,
      note_type: String(noteMeta.type ?? "permanent"),
      created_at: noteMeta.created ?? ts2, updated_at: noteMeta.updated ?? ts2,
      version: Number(noteMeta.version) || 1, integrity_hash,
      violation_id: noteMeta.violation_id ?? null,
      docket_entry_id: noteMeta.docket_entry_id ?? null,
      timeline_event_id: noteMeta.timeline_event_id ?? null,
      defendant_id: noteMeta.defendant_id ?? null,
      bates_range: noteMeta.bates_range ?? null,
      page_number: noteMeta.page_number ?? null,
      provenance_url: noteMeta.provenance_url ?? null,
      statute_citation: noteMeta.statute_citation ?? null,
      jurisdiction: noteMeta.jurisdiction ?? null,
      metadata: null,
    };
    const existing = await dbm.getNoteRow(env.DB, noteMeta.id, { includeDeleted: true });
    if (existing) await dbm.updateNoteFields(env.DB, noteMeta.id, fields);
    else await dbm.insertNote(env.DB, fields);
    await dbm.replaceTags(env.DB, noteMeta.id, Array.isArray(noteMeta.tags) ? noteMeta.tags : []);
    await dbm.appendAudit(env.DB, {
      note_id: noteMeta.id, op: "rebuild", actor: "apps-script",
      version: fields.version, integrity_hash,
      snapshot: { drive_file_id: body.fileId, source: "webhook" },
    });
    return json({ ok: true, id: noteMeta.id, integrity_hash });
  } catch (err) {
    return json({ ok: false, error: err.message ?? String(err) }, 500);
  }
}

// ---------------------------------------------------------------------------
// HTTP entrypoint
// ---------------------------------------------------------------------------

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: CORS });
    }

    if (url.pathname === "/" && request.method === "GET") {
      return json({
        server: env.SERVER_NAME ?? "zettelkasten-mcp",
        version: env.SERVER_VERSION ?? "1.2.1",
        worker_version: env.WORKER_VERSION ?? "0.1.0",
        case_number: env.CASE_NUMBER,
        case_name: env.CASE_NAME,
        drive_sync: {
          enabled: isDriveEnabled(env),
          gauth_bound: !!env.GAUTH,
          folder_id_set: !!env.DRIVE_FOLDER_ID,
          flag: env.DRIVE_SYNC_ENABLED ?? "false",
        },
        bindings: {
          DB: !!env.DB, KV: !!env.KV, NOTES: !!env.NOTES,
          GAUTH: !!env.GAUTH, SVC_LITIGATION_API: !!env.SVC_LITIGATION_API,
        },
        tools: TOOLS.map((x) => x.name),
        endpoints: {
          mcp: "POST /mcp",
          health: "GET /health",
          debug_auth: "GET /debug/auth",
          webhook: "POST /webhook/drive",
        },
      });
    }

    if (url.pathname === "/health" && request.method === "GET") {
      try {
        const row = await env.DB.prepare(
          "SELECT (SELECT COUNT(*) FROM notes WHERE deleted_at IS NULL) AS notes,"
          + " (SELECT COUNT(*) FROM links) AS links,"
          + " (SELECT COUNT(*) FROM audit_log) AS audit",
        ).first();
        return json({ ok: true, ...row });
      } catch (err) {
        return json({ ok: false, error: err.message }, 500);
      }
    }

    if (url.pathname === "/debug/auth" && request.method === "GET") {
      const tok = await getAccessToken(env);
      return json({
        gauth_bound: !!env.GAUTH,
        drive_sync_flag: env.DRIVE_SYNC_ENABLED ?? "false",
        folder_id_set: !!env.DRIVE_FOLDER_ID,
        token: tok.ok
          ? { ok: true, method: tok.method }
          : { ok: false, error: tok.error, message: tok.message },
      });
    }

    if (url.pathname === "/webhook/drive" && request.method === "POST") {
      return handleDriveWebhook(request, env);
    }

    if (url.pathname === "/mcp" && request.method === "POST") {
      let body;
      try { body = await request.json(); }
      catch { return json(rpcError(null, -32700, "Parse error"), 400); }

      const ctx = { actor: request.headers.get("X-Zette-Actor") ?? "anonymous" };

      if (Array.isArray(body)) {
        const responses = await Promise.all(body.map((m) => handleRpc(env, m, ctx)));
        return json(responses.filter((r) => r.id !== undefined && r.id !== null));
      }
      const response = await handleRpc(env, body, ctx);
      if (body.id === undefined || body.id === null) {
        return new Response(null, { status: 204, headers: CORS });
      }
      return json(response);
    }

    return json({ error: "Not found" }, 404);
  },
};
