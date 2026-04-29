// D1 helpers — note CRUD with append-only audit, integrity hashing, soft delete,
// FTS5 search (LIKE fallback), tag upsert, and link graph queries. Schema is
// defined in schema.sql and mirrors zettelkasten_mcp/models/db_models.py with
// litigation-specific columns layered on top.

import { sha256Hex } from "./crypto.js";
import { canonicalize } from "./frontmatter.js";

// ---------------------------------------------------------------------------
// ID generation — matches generate_id() in zettelkasten_mcp/models/schema.py.
// Format: YYYYMMDDTHHMMSS<microseconds:6><counter:3>. UTC.
// ---------------------------------------------------------------------------

let _lastTs = 0;
let _ctr = 0;
export function generateId() {
  const now = new Date();
  const ts = now.getTime() * 1000;
  if (ts === _lastTs) _ctr = (_ctr + 1) % 1000;
  else { _lastTs = ts; _ctr = 0; }
  const p = (n, w) => String(n).padStart(w, "0");
  const date =
    now.getUTCFullYear() +
    p(now.getUTCMonth() + 1, 2) +
    p(now.getUTCDate(), 2) + "T" +
    p(now.getUTCHours(), 2) +
    p(now.getUTCMinutes(), 2) +
    p(now.getUTCSeconds(), 2);
  const us = p(now.getUTCMilliseconds() * 1000, 6);
  return date + us + p(_ctr, 3);
}

export const nowIso = () => new Date().toISOString();

// ---------------------------------------------------------------------------
// Frontmatter shape used for the canonical hash + Drive payload.
// ---------------------------------------------------------------------------

export const NOTE_META_FIELDS = [
  "id", "title", "type", "tags", "created", "updated",
  "violation_id", "docket_entry_id", "timeline_event_id", "defendant_id",
  "bates_range", "page_number", "provenance_url",
  "statute_citation", "jurisdiction", "version", "integrity_hash",
];

export function rowToMeta(row, tags) {
  const meta = {
    id: row.id,
    title: row.title,
    type: row.note_type,
    tags: tags ?? [],
    created: row.created_at,
    updated: row.updated_at,
    version: row.version,
  };
  const opt = (k, v) => { if (v !== null && v !== undefined && v !== "") meta[k] = v; };
  opt("violation_id", row.violation_id);
  opt("docket_entry_id", row.docket_entry_id);
  opt("timeline_event_id", row.timeline_event_id);
  opt("defendant_id", row.defendant_id);
  opt("bates_range", row.bates_range);
  opt("page_number", row.page_number);
  opt("provenance_url", row.provenance_url);
  opt("statute_citation", row.statute_citation);
  opt("jurisdiction", row.jurisdiction);
  if (row.integrity_hash) meta.integrity_hash = row.integrity_hash;
  return meta;
}

export async function computeIntegrityHash(meta, body) {
  return sha256Hex(canonicalize(meta, body));
}

// ---------------------------------------------------------------------------
// Tag helpers
// ---------------------------------------------------------------------------

export async function upsertTags(db, names) {
  const ids = [];
  for (const raw of names) {
    const name = String(raw ?? "").trim();
    if (!name) continue;
    await db.prepare("INSERT OR IGNORE INTO tags (name) VALUES (?)").bind(name).run();
    const row = await db.prepare("SELECT id FROM tags WHERE name = ?").bind(name).first();
    if (row) ids.push(row.id);
  }
  return ids;
}

export async function replaceTags(db, noteId, names) {
  await db.prepare("DELETE FROM note_tags WHERE note_id = ?").bind(noteId).run();
  const ids = await upsertTags(db, names);
  if (!ids.length) return;
  const stmts = ids.map((tid) =>
    db.prepare("INSERT OR IGNORE INTO note_tags (note_id, tag_id) VALUES (?, ?)").bind(noteId, tid),
  );
  await db.batch(stmts);
}

export async function getTagsForNote(db, noteId) {
  const { results } = await db.prepare(
    "SELECT t.name FROM tags t JOIN note_tags nt ON nt.tag_id = t.id WHERE nt.note_id = ? ORDER BY t.name",
  ).bind(noteId).all();
  return results.map((r) => r.name);
}

// ---------------------------------------------------------------------------
// Note CRUD. Every mutation writes an audit_log row.
// ---------------------------------------------------------------------------

export async function getNoteRow(db, id, { includeDeleted = false } = {}) {
  const sql = includeDeleted
    ? "SELECT * FROM notes WHERE id = ?"
    : "SELECT * FROM notes WHERE id = ? AND deleted_at IS NULL";
  return db.prepare(sql).bind(id).first();
}

export async function appendAudit(db, { note_id, op, actor, version, integrity_hash, snapshot }) {
  await db.prepare(
    "INSERT INTO audit_log (note_id, op, actor, at, version, integrity_hash, snapshot) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).bind(
    note_id, op, actor ?? null, nowIso(), version ?? null,
    integrity_hash ?? null, snapshot ? JSON.stringify(snapshot) : null,
  ).run();
}

export async function insertNote(db, fields) {
  const cols = [
    "id", "title", "content", "note_type", "created_at", "updated_at",
    "version", "integrity_hash",
    "ref_type", "ref_id", "violation_id", "docket_entry_id",
    "timeline_event_id", "defendant_id",
    "bates_range", "page_number", "provenance_url",
    "statute_citation", "jurisdiction", "metadata",
  ];
  const placeholders = cols.map(() => "?").join(", ");
  const values = cols.map((c) => fields[c] ?? null);
  await db.prepare(
    `INSERT INTO notes (${cols.join(", ")}) VALUES (${placeholders})`,
  ).bind(...values).run();
}

export async function updateNoteFields(db, id, patch) {
  const allowed = [
    "title", "content", "note_type", "updated_at", "version", "integrity_hash",
    "ref_type", "ref_id", "violation_id", "docket_entry_id",
    "timeline_event_id", "defendant_id",
    "bates_range", "page_number", "provenance_url",
    "statute_citation", "jurisdiction", "metadata",
  ];
  const sets = [];
  const args = [];
  for (const k of allowed) {
    if (patch[k] !== undefined) { sets.push(`${k} = ?`); args.push(patch[k]); }
  }
  if (!sets.length) return;
  args.push(id);
  await db.prepare(`UPDATE notes SET ${sets.join(", ")} WHERE id = ?`).bind(...args).run();
}

export async function tombstoneNote(db, id, at) {
  await db.prepare("UPDATE notes SET deleted_at = ? WHERE id = ?").bind(at, id).run();
}

// ---------------------------------------------------------------------------
// Search — FTS5 with LIKE fallback when FTS5 is unavailable or query is empty.
// ---------------------------------------------------------------------------

function escapeLike(s) {
  return s.replace(/[\\%_]/g, (c) => "\\" + c);
}

export async function searchNotes(db, { query, tag, note_type, limit = 50 }) {
  const lim = Math.max(1, Math.min(500, Number(limit) || 50));
  if (query) {
    try {
      const fts = "SELECT n.* FROM notes_fts f JOIN notes n ON n.rowid = f.rowid"
        + " WHERE notes_fts MATCH ? AND n.deleted_at IS NULL"
        + (note_type ? " AND n.note_type = ?" : "")
        + (tag ? " AND n.id IN (SELECT note_id FROM note_tags nt JOIN tags t ON t.id = nt.tag_id WHERE t.name = ?)" : "")
        + " ORDER BY rank LIMIT ?";
      const args = [query];
      if (note_type) args.push(note_type);
      if (tag) args.push(tag);
      args.push(lim);
      const { results } = await db.prepare(fts).bind(...args).all();
      return results;
    } catch {
      // FTS5 not available — fall through to LIKE.
    }
  }
  const where = ["n.deleted_at IS NULL"];
  const args = [];
  if (query) {
    where.push("(n.title LIKE ? ESCAPE '\\' OR n.content LIKE ? ESCAPE '\\')");
    const pat = `%${escapeLike(query)}%`;
    args.push(pat, pat);
  }
  if (note_type) { where.push("n.note_type = ?"); args.push(note_type); }
  let sql = "SELECT DISTINCT n.* FROM notes n";
  if (tag) {
    sql += " JOIN note_tags nt ON nt.note_id = n.id JOIN tags t ON t.id = nt.tag_id";
    where.push("t.name = ?"); args.push(tag);
  }
  sql += " WHERE " + where.join(" AND ") + " ORDER BY n.updated_at DESC LIMIT ?";
  args.push(lim);
  const { results } = await db.prepare(sql).bind(...args).all();
  return results;
}

// ---------------------------------------------------------------------------
// Link graph
// ---------------------------------------------------------------------------

export const LINK_TYPES = [
  "reference", "extends", "extended_by", "refines", "refined_by",
  "contradicts", "contradicted_by", "questions", "questioned_by",
  "supports", "supported_by", "related",
];

export const INVERSE_LINK = {
  reference: "reference",
  extends: "extended_by", extended_by: "extends",
  refines: "refined_by", refined_by: "refines",
  contradicts: "contradicted_by", contradicted_by: "contradicts",
  questions: "questioned_by", questioned_by: "questions",
  supports: "supported_by", supported_by: "supports",
  related: "related",
};

export async function addLink(db, { source_id, target_id, link_type, description }) {
  await db.prepare(
    "INSERT OR IGNORE INTO links (source_id, target_id, link_type, description, created_at) VALUES (?, ?, ?, ?, ?)",
  ).bind(source_id, target_id, link_type, description ?? null, nowIso()).run();
}

export async function removeLink(db, { source_id, target_id, link_type }) {
  let sql = "DELETE FROM links WHERE source_id = ? AND target_id = ?";
  const args = [source_id, target_id];
  if (link_type) { sql += " AND link_type = ?"; args.push(link_type); }
  const res = await db.prepare(sql).bind(...args).run();
  return res.meta?.changes ?? 0;
}

export async function getLinks(db, id, { direction = "both", link_type } = {}) {
  const out = { outgoing: [], incoming: [] };
  const typeClause = link_type ? " AND l.link_type = ?" : "";
  if (direction === "outgoing" || direction === "both") {
    const sql = "SELECT n.id, n.title, n.note_type, l.link_type, l.description"
      + " FROM links l JOIN notes n ON n.id = l.target_id"
      + " WHERE l.source_id = ? AND n.deleted_at IS NULL" + typeClause;
    const args = link_type ? [id, link_type] : [id];
    const { results } = await db.prepare(sql).bind(...args).all();
    out.outgoing = results;
  }
  if (direction === "incoming" || direction === "both") {
    const sql = "SELECT n.id, n.title, n.note_type, l.link_type, l.description"
      + " FROM links l JOIN notes n ON n.id = l.source_id"
      + " WHERE l.target_id = ? AND n.deleted_at IS NULL" + typeClause;
    const args = link_type ? [id, link_type] : [id];
    const { results } = await db.prepare(sql).bind(...args).all();
    out.incoming = results;
  }
  return out;
}
