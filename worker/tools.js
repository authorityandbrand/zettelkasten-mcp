// 16 zk_* tool implementations. Each takes (env, args, ctx) and returns a
// string suitable for an MCP `content[].text` payload. Drive sync is
// best-effort: when isDriveEnabled() is false or a Drive call throws, the
// D1 write still succeeds and we record the failure in the audit row.

import * as db from "./db.js";
import * as drive from "./drive.js";
import { serialize as serializeFrontmatter, parse as parseFrontmatter } from "./frontmatter.js";

const NOTE_TYPES = ["fleeting", "literature", "permanent", "structure", "hub"];

function fmtNote(meta, body) {
  const tags = (meta.tags || []).join(", ") || "(none)";
  const lines = [
    `# ${meta.title}`,
    "",
    `- ID: ${meta.id}`,
    `- Type: ${meta.type}`,
    `- Created: ${meta.created}`,
    `- Updated: ${meta.updated}`,
    `- Version: ${meta.version}`,
    `- Tags: ${tags}`,
  ];
  if (meta.violation_id) lines.push(`- Violation: ${meta.violation_id}`);
  if (meta.docket_entry_id) lines.push(`- Docket: ${meta.docket_entry_id}`);
  if (meta.timeline_event_id) lines.push(`- Timeline: ${meta.timeline_event_id}`);
  if (meta.defendant_id) lines.push(`- Defendant: ${meta.defendant_id}`);
  if (meta.bates_range) lines.push(`- Bates: ${meta.bates_range}`);
  if (meta.statute_citation) lines.push(`- Statute: ${meta.statute_citation}`);
  if (meta.jurisdiction) lines.push(`- Jurisdiction: ${meta.jurisdiction}`);
  if (meta.integrity_hash) lines.push(`- Hash: ${meta.integrity_hash.slice(0, 12)}...`);
  lines.push("", body || "");
  return lines.join("\n");
}

function parseTags(tags) {
  if (Array.isArray(tags)) return tags.map((t) => String(t).trim()).filter(Boolean);
  if (typeof tags === "string") return tags.split(",").map((t) => t.trim()).filter(Boolean);
  return [];
}

const LITIGATION_FIELDS = [
  "violation_id", "docket_entry_id", "timeline_event_id", "defendant_id",
  "bates_range", "page_number", "provenance_url",
  "statute_citation", "jurisdiction",
];

async function syncDriveBestEffort(env, op, fileName, body) {
  if (!drive.isDriveEnabled(env)) return { skipped: "drive_disabled" };
  try {
    if (op === "create") {
      const created = await drive.createFile(env, fileName, body);
      return { ok: true, fileId: created.id, modifiedTime: created.modifiedTime };
    }
    if (op === "update") {
      const existing = await drive.findFileByName(env, fileName);
      if (existing) {
        const updated = await drive.updateFile(env, existing.id, body);
        return { ok: true, fileId: updated.id, modifiedTime: updated.modifiedTime };
      }
      const created = await drive.createFile(env, fileName, body);
      return { ok: true, fileId: created.id, modifiedTime: created.modifiedTime };
    }
    if (op === "delete") {
      const existing = await drive.findFileByName(env, fileName);
      if (!existing) return { skipped: "not_found_in_drive" };
      const moved = await drive.moveToSubfolder(env, existing.id, "_trash");
      return { ok: true, fileId: moved.id };
    }
  } catch (err) {
    return { ok: false, error: String(err.message ?? err) };
  }
  return { skipped: "unknown_op" };
}

// ---------------------------------------------------------------------------

export async function zk_create_note(env, args, ctx) {
  const { title, content, note_type = "permanent", tags } = args;
  if (!title) throw new Error("title is required");
  if (!content) throw new Error("content is required");
  const type = String(note_type).toLowerCase();
  if (!NOTE_TYPES.includes(type)) {
    throw new Error(`Invalid note_type. Valid: ${NOTE_TYPES.join(", ")}`);
  }

  const id = db.generateId();
  const ts = db.nowIso();
  const tagList = parseTags(tags);

  const litigation = {};
  for (const f of LITIGATION_FIELDS) if (args[f] !== undefined) litigation[f] = args[f];

  const meta = { id, title, type, tags: tagList, created: ts, updated: ts, version: 1, ...litigation };
  const integrity_hash = await db.computeIntegrityHash(meta, content);
  meta.integrity_hash = integrity_hash;

  await db.insertNote(env.DB, {
    id, title, content, note_type: type,
    created_at: ts, updated_at: ts, version: 1, integrity_hash,
    violation_id: litigation.violation_id ?? null,
    docket_entry_id: litigation.docket_entry_id ?? null,
    timeline_event_id: litigation.timeline_event_id ?? null,
    defendant_id: litigation.defendant_id ?? null,
    bates_range: litigation.bates_range ?? null,
    page_number: litigation.page_number ?? null,
    provenance_url: litigation.provenance_url ?? null,
    statute_citation: litigation.statute_citation ?? null,
    jurisdiction: litigation.jurisdiction ?? null,
    metadata: args.metadata ? JSON.stringify(args.metadata) : null,
  });
  await db.replaceTags(env.DB, id, tagList);

  const md = serializeFrontmatter(meta, content);
  const drv = await syncDriveBestEffort(env, "create", `${id}.md`, md);

  await db.appendAudit(env.DB, {
    note_id: id, op: "create", actor: ctx.actor, version: 1, integrity_hash,
    snapshot: { title, type, tags: tagList, drive: drv },
  });

  return `Created note ${id}: ${title}\n  type=${type} hash=${integrity_hash.slice(0, 12)}...\n  drive: ${JSON.stringify(drv)}`;
}

export async function zk_get_note(env, args) {
  const { id, title } = args;
  let row;
  if (id) row = await db.getNoteRow(env.DB, id);
  else if (title) row = await env.DB.prepare("SELECT * FROM notes WHERE title = ? AND deleted_at IS NULL LIMIT 1").bind(title).first();
  else throw new Error("Provide id or title");
  if (!row) return "Note not found";
  const tags = await db.getTagsForNote(env.DB, row.id);
  return fmtNote(db.rowToMeta(row, tags), row.content);
}

export async function zk_update_note(env, args, ctx) {
  const { id } = args;
  if (!id) throw new Error("id is required");
  const existing = await db.getNoteRow(env.DB, id);
  if (!existing) return `Note not found: ${id}`;

  const nextTitle = args.title ?? existing.title;
  const nextContent = args.content ?? existing.content;
  const nextType = args.note_type ? String(args.note_type).toLowerCase() : existing.note_type;
  if (!NOTE_TYPES.includes(nextType)) throw new Error(`Invalid note_type`);

  const updated_at = db.nowIso();
  const version = (existing.version || 1) + 1;

  const patch = { title: nextTitle, content: nextContent, note_type: nextType, updated_at, version };
  for (const f of LITIGATION_FIELDS) if (args[f] !== undefined) patch[f] = args[f];
  if (args.metadata !== undefined) patch.metadata = JSON.stringify(args.metadata);

  const tagList = args.tags !== undefined
    ? parseTags(args.tags)
    : await db.getTagsForNote(env.DB, id);

  const meta = {
    id, title: nextTitle, type: nextType, tags: tagList,
    created: existing.created_at, updated: updated_at, version,
  };
  for (const f of LITIGATION_FIELDS) {
    const v = patch[f] ?? existing[f];
    if (v !== null && v !== undefined && v !== "") meta[f] = v;
  }
  const integrity_hash = await db.computeIntegrityHash(meta, nextContent);
  meta.integrity_hash = integrity_hash;
  patch.integrity_hash = integrity_hash;

  await db.updateNoteFields(env.DB, id, patch);
  if (args.tags !== undefined) await db.replaceTags(env.DB, id, tagList);

  const md = serializeFrontmatter(meta, nextContent);
  const drv = await syncDriveBestEffort(env, "update", `${id}.md`, md);

  await db.appendAudit(env.DB, {
    note_id: id, op: "update", actor: ctx.actor, version, integrity_hash,
    snapshot: { drive: drv },
  });

  return `Updated note ${id} (v${version}) hash=${integrity_hash.slice(0, 12)}...`;
}

export async function zk_delete_note(env, args, ctx) {
  const { id } = args;
  if (!id) throw new Error("id is required");
  const row = await db.getNoteRow(env.DB, id);
  if (!row) return `Note not found or already deleted: ${id}`;
  const at = db.nowIso();
  await db.tombstoneNote(env.DB, id, at);
  const drv = await syncDriveBestEffort(env, "delete", `${id}.md`, "");
  await db.appendAudit(env.DB, {
    note_id: id, op: "delete", actor: ctx.actor, version: row.version,
    integrity_hash: row.integrity_hash,
    snapshot: { tombstoned_at: at, drive: drv },
  });
  return `Soft-deleted note ${id} at ${at} (recoverable via audit_log)`;
}

export async function zk_create_link(env, args, ctx) {
  const { source_id, target_id, link_type = "reference", description, bidirectional = true } = args;
  if (!source_id || !target_id) throw new Error("source_id and target_id are required");
  if (source_id === target_id) throw new Error("source_id and target_id must differ");
  const type = String(link_type).toLowerCase();
  if (!db.LINK_TYPES.includes(type)) throw new Error(`Invalid link_type`);

  await db.addLink(env.DB, { source_id, target_id, link_type: type, description });
  if (bidirectional && db.INVERSE_LINK[type]) {
    await db.addLink(env.DB, {
      source_id: target_id, target_id: source_id,
      link_type: db.INVERSE_LINK[type], description,
    });
  }
  await db.appendAudit(env.DB, {
    note_id: source_id, op: "link_add", actor: ctx.actor,
    snapshot: { target_id, link_type: type, bidirectional },
  });
  return `Linked ${source_id} -[${type}]-> ${target_id}${bidirectional ? " (and inverse)" : ""}`;
}

export async function zk_remove_link(env, args, ctx) {
  const { source_id, target_id, link_type, bidirectional = true } = args;
  if (!source_id || !target_id) throw new Error("source_id and target_id are required");
  const type = link_type ? String(link_type).toLowerCase() : null;
  let removed = await db.removeLink(env.DB, { source_id, target_id, link_type: type });
  if (bidirectional) {
    const inv = type ? db.INVERSE_LINK[type] : null;
    removed += await db.removeLink(env.DB, { source_id: target_id, target_id: source_id, link_type: inv });
  }
  await db.appendAudit(env.DB, {
    note_id: source_id, op: "link_remove", actor: ctx.actor,
    snapshot: { target_id, link_type: type, removed },
  });
  return removed ? `Removed ${removed} link(s)` : "No matching links";
}

export async function zk_search_notes(env, args) {
  const results = await db.searchNotes(env.DB, args);
  if (!results.length) return "No notes matched.";
  const lines = [`Found ${results.length} note(s):`];
  for (const r of results) lines.push(`- [${r.id}] (${r.note_type}) ${r.title}`);
  return lines.join("\n");
}

export async function zk_get_linked_notes(env, args) {
  const { id, direction = "both", link_type } = args;
  if (!id) throw new Error("id is required");
  const lt = link_type ? String(link_type).toLowerCase() : null;
  const links = await db.getLinks(env.DB, id, { direction, link_type: lt });
  const lines = [];
  if (direction === "outgoing" || direction === "both") {
    lines.push("Outgoing:");
    if (!links.outgoing.length) lines.push("  (none)");
    for (const r of links.outgoing) lines.push(`  -[${r.link_type}]-> [${r.id}] ${r.title}`);
  }
  if (direction === "incoming" || direction === "both") {
    lines.push("Incoming:");
    if (!links.incoming.length) lines.push("  (none)");
    for (const r of links.incoming) lines.push(`  <-[${r.link_type}]- [${r.id}] ${r.title}`);
  }
  return lines.join("\n");
}

export async function zk_get_all_tags(env) {
  const { results } = await env.DB.prepare(
    "SELECT t.name, COUNT(nt.note_id) AS n FROM tags t"
    + " LEFT JOIN note_tags nt ON nt.tag_id = t.id"
    + " LEFT JOIN notes n ON n.id = nt.note_id"
    + " WHERE n.deleted_at IS NULL OR n.id IS NULL"
    + " GROUP BY t.id ORDER BY n DESC, t.name",
  ).all();
  if (!results.length) return "No tags.";
  return results.map((r) => `- ${r.name} (${r.n})`).join("\n");
}

export async function zk_find_orphaned_notes(env) {
  const { results } = await env.DB.prepare(
    "SELECT n.* FROM notes n"
    + " LEFT JOIN links l1 ON l1.source_id = n.id"
    + " LEFT JOIN links l2 ON l2.target_id = n.id"
    + " WHERE n.deleted_at IS NULL AND l1.id IS NULL AND l2.id IS NULL"
    + " ORDER BY n.updated_at DESC",
  ).all();
  if (!results.length) return "No orphaned notes.";
  return `Orphaned (${results.length}):\n` + results.map((r) => `- [${r.id}] ${r.title}`).join("\n");
}

export async function zk_find_central_notes(env, args) {
  const lim = Math.max(1, Math.min(100, Number(args?.limit) || 10));
  const { results } = await env.DB.prepare(
    "SELECT n.id, n.title, n.note_type,"
    + " (SELECT COUNT(*) FROM links WHERE source_id = n.id) +"
    + " (SELECT COUNT(*) FROM links WHERE target_id = n.id) AS degree"
    + " FROM notes n WHERE n.deleted_at IS NULL"
    + " ORDER BY degree DESC LIMIT ?",
  ).bind(lim).all();
  if (!results.length) return "No notes.";
  return results.map((r) => `- [${r.id}] (deg=${r.degree}) ${r.title}`).join("\n");
}

export async function zk_list_notes_by_date(env, args) {
  const { start, end, limit = 100 } = args;
  const where = ["deleted_at IS NULL"];
  const a = [];
  if (start) { where.push("created_at >= ?"); a.push(start); }
  if (end)   { where.push("created_at <= ?"); a.push(end); }
  const lim = Math.max(1, Math.min(1000, Number(limit) || 100));
  a.push(lim);
  const { results } = await env.DB.prepare(
    "SELECT id, title, note_type, created_at FROM notes WHERE "
    + where.join(" AND ") + " ORDER BY created_at DESC LIMIT ?",
  ).bind(...a).all();
  if (!results.length) return "No notes in range.";
  return results.map((r) => `- ${r.created_at} [${r.id}] (${r.note_type}) ${r.title}`).join("\n");
}

// Attach (or replace) the violation_id cross-ref on a note. Optionally verifies
// the violation exists by calling SVC_LITIGATION_API if bound.
export async function zk_link_violation(env, args, ctx) {
  const { id, violation_id, verify = true } = args;
  if (!id || !violation_id) throw new Error("id and violation_id are required");
  const row = await db.getNoteRow(env.DB, id);
  if (!row) return `Note not found: ${id}`;

  if (verify && env.SVC_LITIGATION_API) {
    const resp = await env.SVC_LITIGATION_API.fetch(new Request(
      `https://litigation.internal/api/violations/${encodeURIComponent(violation_id)}`,
    ));
    if (!resp.ok) {
      return `Violation ${violation_id} not found in litigation API (${resp.status}). Use verify=false to attach anyway.`;
    }
  }

  const updated_at = db.nowIso();
  const version = (row.version || 1) + 1;
  await db.updateNoteFields(env.DB, id, { violation_id, updated_at, version });

  const tags = await db.getTagsForNote(env.DB, id);
  const meta = db.rowToMeta({ ...row, violation_id, updated_at, version }, tags);
  const integrity_hash = await db.computeIntegrityHash(meta, row.content);
  meta.integrity_hash = integrity_hash;
  await db.updateNoteFields(env.DB, id, { integrity_hash });

  const md = serializeFrontmatter(meta, row.content);
  const drv = await syncDriveBestEffort(env, "update", `${id}.md`, md);
  await db.appendAudit(env.DB, {
    note_id: id, op: "update", actor: ctx.actor, version, integrity_hash,
    snapshot: { violation_id, drive: drv },
  });
  return `Linked note ${id} -> violation ${violation_id} (v${version})`;
}

// Walk Drive (when enabled) and re-index every .md into D1. Existing rows are
// updated; new files become new rows. Soft-deletes are NOT undone here — that
// requires an explicit restore.
export async function zk_rebuild_index(env, args, ctx) {
  if (!drive.isDriveEnabled(env)) {
    return "Drive sync not enabled — set DRIVE_SYNC_ENABLED=true, bind GAUTH, and set DRIVE_FOLDER_ID.";
  }
  const files = await drive.listFolder(env);
  let created = 0, updated = 0, errors = 0;
  for (const f of files) {
    if (!f.name.endsWith(".md")) continue;
    const id = f.name.replace(/\.md$/, "");
    try {
      const text = await drive.getContent(env, f.id);
      const { meta, body } = parseFrontmatter(text);
      if (!meta.id || meta.id !== id) continue;

      const existing = await db.getNoteRow(env.DB, id, { includeDeleted: true });
      const ts = db.nowIso();
      const integrity_hash = await db.computeIntegrityHash(meta, body);
      const tagList = Array.isArray(meta.tags) ? meta.tags : [];

      const fields = {
        id, title: String(meta.title ?? ""), content: body,
        note_type: String(meta.type ?? "permanent"),
        created_at: meta.created ?? ts, updated_at: meta.updated ?? ts,
        version: Number(meta.version) || 1, integrity_hash,
        violation_id: meta.violation_id ?? null,
        docket_entry_id: meta.docket_entry_id ?? null,
        timeline_event_id: meta.timeline_event_id ?? null,
        defendant_id: meta.defendant_id ?? null,
        bates_range: meta.bates_range ?? null,
        page_number: meta.page_number ?? null,
        provenance_url: meta.provenance_url ?? null,
        statute_citation: meta.statute_citation ?? null,
        jurisdiction: meta.jurisdiction ?? null,
        metadata: null,
      };
      if (existing) {
        await db.updateNoteFields(env.DB, id, fields);
        updated++;
      } else {
        await db.insertNote(env.DB, fields);
        created++;
      }
      await db.replaceTags(env.DB, id, tagList);
      await db.appendAudit(env.DB, {
        note_id: id, op: "rebuild", actor: ctx.actor,
        version: fields.version, integrity_hash,
        snapshot: { drive_file_id: f.id, md5: f.md5Checksum },
      });
    } catch (err) {
      errors++;
      console.error(`rebuild ${f.id}: ${err.message}`);
    }
  }
  return `Rebuild complete: created=${created} updated=${updated} errors=${errors} (drive files=${files.length})`;
}

// Snapshot the current corpus to R2 with a SHA-256 manifest. Filename layout:
//   releases/<label>/<id>.md
//   releases/<label>/manifest.sha256
export async function zk_freeze_milestone(env, args, ctx) {
  const { label } = args;
  if (!label) throw new Error("label is required (e.g. 'initial-disclosures-2026-05-01')");
  if (!env.NOTES) return "R2 binding NOTES not configured.";
  const slug = String(label).replace(/[^a-zA-Z0-9._-]+/g, "-");
  const prefix = `releases/${slug}/`;

  const { results } = await env.DB.prepare(
    "SELECT * FROM notes WHERE deleted_at IS NULL ORDER BY id",
  ).all();

  const manifest = [];
  for (const row of results) {
    const tags = await db.getTagsForNote(env.DB, row.id);
    const meta = db.rowToMeta(row, tags);
    const md = serializeFrontmatter(meta, row.content);
    await env.NOTES.put(`${prefix}${row.id}.md`, md, {
      httpMetadata: { contentType: "text/markdown; charset=utf-8" },
    });
    manifest.push(`${row.integrity_hash || ""}  ${row.id}.md`);
  }
  const manifestText = manifest.join("\n") + "\n";
  await env.NOTES.put(`${prefix}manifest.sha256`, manifestText, {
    httpMetadata: { contentType: "text/plain; charset=utf-8" },
  });
  await db.appendAudit(env.DB, {
    note_id: "_milestone_", op: "freeze", actor: ctx.actor,
    snapshot: { label: slug, count: results.length },
  });
  return `Froze ${results.length} note(s) to R2 prefix ${prefix} (manifest.sha256 written).`;
}

export async function zk_audit_log(env, args) {
  const { id, op, since, limit = 100 } = args || {};
  const where = [];
  const a = [];
  if (id) { where.push("note_id = ?"); a.push(id); }
  if (op) { where.push("op = ?"); a.push(op); }
  if (since) { where.push("at >= ?"); a.push(since); }
  let sql = "SELECT * FROM audit_log";
  if (where.length) sql += " WHERE " + where.join(" AND ");
  sql += " ORDER BY at DESC LIMIT ?";
  const lim = Math.max(1, Math.min(1000, Number(limit) || 100));
  a.push(lim);
  const { results } = await env.DB.prepare(sql).bind(...a).all();
  if (!results.length) return "No audit entries.";
  return results.map((r) =>
    `${r.at}  ${r.op.padEnd(12)} note=${r.note_id} v=${r.version ?? "-"} actor=${r.actor ?? "-"} hash=${(r.integrity_hash ?? "").slice(0, 12)}`,
  ).join("\n");
}
