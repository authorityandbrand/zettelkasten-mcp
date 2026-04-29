-- Zette worker D1 schema.
--
-- Base layout mirrors src/zettelkasten_mcp/models/db_models.py, with
-- litigation-specific extensions for Nguyen v. Fay Servicing (4:25-cv-00952).
-- Gemini-recommended additions:
--   - cross-reference fields (violation_id, docket_entry_id, timeline_event_id, defendant_id)
--   - evidentiary fields (bates_range, page_number, provenance_url, statute_citation, jurisdiction)
--   - chain-of-custody fields (integrity_hash, version, deleted_at)
--   - polymorphic ref_type/ref_id + metadata JSON for class-specific attrs
--   - FTS5 virtual table over title/content/bates_range/statute_citation
--
-- Apply with: npx wrangler d1 execute zettelkasten --file=schema.sql

CREATE TABLE IF NOT EXISTS notes (
  id                TEXT PRIMARY KEY,
  title             TEXT NOT NULL,
  content           TEXT NOT NULL,
  note_type         TEXT NOT NULL DEFAULT 'permanent',
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,

  -- Soft delete + versioning (no hard deletes in a litigation record).
  deleted_at        TEXT,
  version           INTEGER NOT NULL DEFAULT 1,

  -- Chain-of-custody — SHA-256 over title || content || bates_range.
  integrity_hash    TEXT,

  -- Polymorphic cross-reference to federal litigation API entities.
  ref_type          TEXT,           -- 'violation' | 'docket' | 'timeline' | 'defendant' | NULL
  ref_id            TEXT,
  violation_id      TEXT,
  docket_entry_id   TEXT,
  timeline_event_id TEXT,
  defendant_id      TEXT,

  -- Evidentiary provenance.
  bates_range       TEXT,           -- e.g. 'DEF-00123 to DEF-00127'
  page_number       INTEGER,
  provenance_url    TEXT,           -- R2 URL to source document
  statute_citation  TEXT,           -- e.g. '15 U.S.C. § 1692f'
  jurisdiction      TEXT,           -- e.g. 'E.D. Tex.', 'TX', '5th Cir.'

  -- Class-specific attributes (damage_amount, severity, etc.) without migrations.
  metadata          TEXT            -- JSON
);

CREATE INDEX IF NOT EXISTS idx_notes_title       ON notes(title);
CREATE INDEX IF NOT EXISTS idx_notes_note_type   ON notes(note_type);
CREATE INDEX IF NOT EXISTS idx_notes_created     ON notes(created_at);
CREATE INDEX IF NOT EXISTS idx_notes_deleted     ON notes(deleted_at);
CREATE INDEX IF NOT EXISTS idx_notes_ref         ON notes(ref_type, ref_id);
CREATE INDEX IF NOT EXISTS idx_notes_violation   ON notes(violation_id);
CREATE INDEX IF NOT EXISTS idx_notes_docket      ON notes(docket_entry_id);
CREATE INDEX IF NOT EXISTS idx_notes_timeline    ON notes(timeline_event_id);
CREATE INDEX IF NOT EXISTS idx_notes_defendant   ON notes(defendant_id);
CREATE INDEX IF NOT EXISTS idx_notes_bates       ON notes(bates_range);
CREATE INDEX IF NOT EXISTS idx_notes_statute     ON notes(statute_citation);

CREATE TABLE IF NOT EXISTS tags (
  id   INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS note_tags (
  note_id TEXT    NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  tag_id  INTEGER NOT NULL REFERENCES tags(id)  ON DELETE CASCADE,
  PRIMARY KEY (note_id, tag_id)
);

CREATE TABLE IF NOT EXISTS links (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id   TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  target_id   TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  link_type   TEXT NOT NULL DEFAULT 'reference',
  description TEXT,
  created_at  TEXT NOT NULL,
  UNIQUE (source_id, target_id, link_type)
);

CREATE INDEX IF NOT EXISTS idx_links_source ON links(source_id);
CREATE INDEX IF NOT EXISTS idx_links_target ON links(target_id);

-- Append-only audit trail of every mutation (no updates/deletes allowed).
CREATE TABLE IF NOT EXISTS audit_log (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  note_id        TEXT NOT NULL,
  op             TEXT NOT NULL,          -- 'create' | 'update' | 'delete' | 'restore' | 'link_add' | 'link_remove' | 'freeze' | 'rebuild'
  actor          TEXT,                   -- caller identifier (from auth layer)
  at             TEXT NOT NULL,
  version        INTEGER,
  integrity_hash TEXT,
  snapshot       TEXT                    -- JSON snapshot of the note after op
);

CREATE INDEX IF NOT EXISTS idx_audit_note ON audit_log(note_id);
CREATE INDEX IF NOT EXISTS idx_audit_at   ON audit_log(at);

-- FTS5 over the fields a litigation analyst actually searches.
-- Uses contentless external-content pattern synced via triggers below.
CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(
  title,
  content,
  bates_range,
  statute_citation,
  content='notes',
  content_rowid='rowid',
  tokenize='porter unicode61'
);

-- Keep notes_fts in sync with notes (rowid-based external content table).
CREATE TRIGGER IF NOT EXISTS notes_ai AFTER INSERT ON notes BEGIN
  INSERT INTO notes_fts(rowid, title, content, bates_range, statute_citation)
  VALUES (new.rowid, new.title, new.content, new.bates_range, new.statute_citation);
END;

CREATE TRIGGER IF NOT EXISTS notes_ad AFTER DELETE ON notes BEGIN
  INSERT INTO notes_fts(notes_fts, rowid, title, content, bates_range, statute_citation)
  VALUES ('delete', old.rowid, old.title, old.content, old.bates_range, old.statute_citation);
END;

CREATE TRIGGER IF NOT EXISTS notes_au AFTER UPDATE ON notes BEGIN
  INSERT INTO notes_fts(notes_fts, rowid, title, content, bates_range, statute_citation)
  VALUES ('delete', old.rowid, old.title, old.content, old.bates_range, old.statute_citation);
  INSERT INTO notes_fts(rowid, title, content, bates_range, statute_citation)
  VALUES (new.rowid, new.title, new.content, new.bates_range, new.statute_citation);
END;
