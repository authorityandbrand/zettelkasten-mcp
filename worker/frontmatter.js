// YAML frontmatter for zette notes — minimal subset matching the python-frontmatter
// output used by zettelkasten_mcp/storage/note_repository.py. Supports:
//   - scalar strings, numbers, booleans, null
//   - inline string lists: `tags: [a, b, c]`
//   - escaping of values containing `:`, `#`, leading/trailing whitespace, or quotes
// We deliberately do NOT support nested mappings or block sequences — those don't
// appear in zette frontmatter and adding them would invite accidental YAML
// ambiguity with prose content.

const FM_DELIM = "---";

function needsQuoting(s) {
  if (s === "") return true;
  if (s !== s.trim()) return true;
  if (/[:#\n\r"']/.test(s)) return true;
  // YAML reserved scalar shapes
  if (/^(true|false|null|yes|no|on|off|~)$/i.test(s)) return true;
  if (/^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(s)) return true;
  return false;
}

function quote(s) {
  return `"${String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function unquote(s) {
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    return s.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

function serializeValue(v) {
  if (v === null || v === undefined) return "null";
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "null";
  if (Array.isArray(v)) {
    const items = v.map((x) => (typeof x === "string" && needsQuoting(x) ? quote(x) : serializeValue(x)));
    return `[${items.join(", ")}]`;
  }
  const s = String(v);
  return needsQuoting(s) ? quote(s) : s;
}

function parseValue(raw) {
  const s = raw.trim();
  if (s === "" || s === "null" || s === "~") return null;
  if (s === "true") return true;
  if (s === "false") return false;
  if (/^-?\d+$/.test(s)) return parseInt(s, 10);
  if (/^-?\d+\.\d+$/.test(s)) return parseFloat(s);
  if (s.startsWith("[") && s.endsWith("]")) {
    const inner = s.slice(1, -1).trim();
    if (inner === "") return [];
    // Naive split on commas not inside quotes — sufficient for tag lists.
    const items = [];
    let buf = "", inQ = null;
    for (const ch of inner) {
      if (inQ) {
        buf += ch;
        if (ch === inQ) inQ = null;
      } else if (ch === '"' || ch === "'") {
        inQ = ch; buf += ch;
      } else if (ch === ",") {
        items.push(buf.trim()); buf = "";
      } else {
        buf += ch;
      }
    }
    if (buf.trim() !== "") items.push(buf.trim());
    return items.map((x) => unquote(x));
  }
  return unquote(s);
}

// Produce the canonical text used for integrity_hash computation. Sorts keys,
// strips the integrity_hash field itself, normalises line endings, and trims.
export function canonicalize(meta, body) {
  const skip = new Set(["integrity_hash"]);
  const keys = Object.keys(meta).filter((k) => !skip.has(k)).sort();
  const lines = [];
  for (const k of keys) lines.push(`${k}: ${serializeValue(meta[k])}`);
  const head = lines.join("\n");
  const norm = (body ?? "").replace(/\r\n/g, "\n").replace(/\s+$/g, "");
  return `${head}\n---\n${norm}\n`;
}

export function serialize(meta, body) {
  const keys = Object.keys(meta);
  const lines = [FM_DELIM];
  for (const k of keys) lines.push(`${k}: ${serializeValue(meta[k])}`);
  lines.push(FM_DELIM);
  lines.push("");
  lines.push(body ?? "");
  return lines.join("\n");
}

export function parse(text) {
  const norm = text.replace(/\r\n/g, "\n");
  if (!norm.startsWith(FM_DELIM + "\n")) {
    return { meta: {}, body: norm };
  }
  const end = norm.indexOf("\n" + FM_DELIM, FM_DELIM.length + 1);
  if (end === -1) return { meta: {}, body: norm };
  const head = norm.slice(FM_DELIM.length + 1, end);
  // Body begins after the closing delim line + its newline.
  let bodyStart = end + 1 + FM_DELIM.length;
  if (norm.charAt(bodyStart) === "\n") bodyStart += 1;
  const body = norm.slice(bodyStart);
  const meta = {};
  for (const line of head.split("\n")) {
    if (line.trim() === "" || line.trim().startsWith("#")) continue;
    const idx = line.indexOf(":");
    if (idx === -1) continue;
    const k = line.slice(0, idx).trim();
    const v = line.slice(idx + 1);
    if (k) meta[k] = parseValue(v);
  }
  return { meta, body };
}
