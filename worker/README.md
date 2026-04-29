# zette worker

## Overview

`zette` is the Cloudflare Worker that serves as the query and graph layer for
the Nguyen v. Fay Servicing LLC zettelkasten (4:25-cv-00952-ALM-BD, E.D. Tex.
Sherman Div.; 398 violations, 80 defendants, 763 timeline events, trial
2027-01-15). It implements the "Notary Model": Google Drive is the canonical
source of truth for notes, and the Worker maintains a derived D1 index plus an
R2 release tier used for courtroom-admissible exhibits.

## Architecture

Google Drive holds one `{zettelId}.md` per note in a single case folder. Each
file has YAML frontmatter (`title`, `type`, `tags`, `created`, `updated`,
`violation_id`, `docket_entry_id`, `timeline_event_id`, `defendant_id`,
`bates_range`, `page_number`, `statute_citation`, `jurisdiction`,
`integrity_hash`) followed by markdown body. Humans author prose in Google
Docs; metadata is managed by an Apps Script sidebar (never edited inline). An
installable `onEdit` trigger POSTs changes to this Worker.

```text
  +------------------+      +------------------+      +------------------+
  |  Google Docs     |----->|  Apps Script     |----->|  zette Worker    |
  |  (authoring)     |onEdit|  onEdit trigger  | POST |  POST /webhook   |
  +------------------+      +------------------+      +---------+--------+
                                                                |
                                     +--------------------------+-----------+
                                     |                                      |
                                     v                                      v
                               +-----------+                          +-----------+
                               |  D1       |                          |  R2       |
                               |  index    |                          |  release  |
                               |  + FTS5   |                          |  tier     |
                               |  + audit  |                          |  + hashes |
                               +-----+-----+                          +-----+-----+
                                     |                                      |
                   +-----------------+-----------------+                    |
                   |                 |                 |                    |
                   v                 v                 v                    v
           +--------------+  +---------------+  +--------------+    +--------------+
           | claude_brain |  |  NotebookLM   |  |  exhibit     |    |  FRE 902(14) |
           |  (MCP)       |  |  (8 shards)   |  |  packet gen  |    |  ledger      |
           +--------------+  +---------------+  +--------------+    +--------------+
```

All Drive I/O is routed through the `gws-worker` service binding (`env.GWS`);
the Worker does not hold its own Google tokens. NotebookLM consumers are
sharded by `violation_class` into 8 notebooks (`FEDERAL_STATUTORY`,
`CONSTITUTIONAL`, `STATE_STATUTORY`, `COMMON_LAW`, `PROCEDURAL`, `REGULATORY`,
`CONTRACTUAL`, `ETHICAL`) to stay under the 300-source-per-notebook cap.

## Endpoints

- `GET /` — server info and tool list
- `GET /health` — liveness probe; runs a D1 round-trip
- `POST /mcp` — MCP 2024-11-05 JSON-RPC (`initialize`, `tools/list`,
  `tools/call`, `ping`)
- `POST /webhook/drive` — Apps Script callback; HMAC-signed with
  `WEBHOOK_SECRET`; triggers re-index of a single `{zettelId}.md`

## Tool surface

| Tool | Description |
|---|---|
| `zk_create_note` | Create a note; writes `{zettelId}.md` to Drive via `env.GWS` and indexes it in D1. |
| `zk_get_note` | Fetch a single note (frontmatter + body) by zettel id. |
| `zk_update_note` | Patch frontmatter and/or body; bumps `updated` and `integrity_hash`. |
| `zk_delete_note` | Soft delete; marks the D1 row tombstoned and moves the Drive file to `_trash/`. |
| `zk_create_link` | Add a typed edge between two notes (e.g. `supports`, `contradicts`, `cites`). |
| `zk_remove_link` | Remove a typed edge. |
| `zk_search_notes` | Full-text search via SQLite FTS5, with LIKE fallback when FTS is unavailable. |
| `zk_get_linked_notes` | Traverse outgoing/incoming edges from a note. |
| `zk_get_all_tags` | Return tag frequency table across the corpus. |
| `zk_find_orphaned_notes` | Notes with no inbound or outbound links. |
| `zk_find_central_notes` | Notes ranked by link degree (hub detection). |
| `zk_list_notes_by_date` | Filter by `created` or `updated` window. |
| `zk_link_violation` | Attach a note to a `violation_id` from the litigation API. |
| `zk_rebuild_index` | Full re-sync: walk the Drive folder and rebuild D1 from scratch. |
| `zk_freeze_milestone` | Snapshot the corpus to R2 with a SHA-256 manifest for a named discovery milestone. |
| `zk_audit_log` | Read the append-only D1 audit ledger (who/what/when for every mutation). |

## Setup

```sh
# 1. Create the D1 database; paste the returned id into wrangler.toml.
npx wrangler d1 create zette

# 2. Apply the schema (notes, tags, links, notes_fts, audit_log).
npx wrangler d1 execute zette --file=schema.sql

# 3. Create the KV namespace and R2 bucket referenced in wrangler.toml.
npx wrangler kv namespace create zette-kv
npx wrangler r2 bucket create zette-release

# 4. Register secrets.
npx wrangler secret put APPS_SCRIPT_URL
npx wrangler secret put APPS_SCRIPT_SECRET
npx wrangler secret put WEBHOOK_SECRET
npx wrangler secret put DRIVE_FOLDER_ID

# 5. Deploy.
npx wrangler deploy
```

## Integrity / FRE 902(14)

Every note write computes a SHA-256 over the canonicalized frontmatter plus
body and stores the digest both inside the frontmatter (`integrity_hash`) and
as a row in the append-only D1 `audit_log` table. At each discovery milestone
`zk_freeze_milestone` copies the markdown snapshots to R2 and emits a signed
manifest (`{milestone}/manifest.sha256`). The combination of per-note digests,
the immutable audit ledger, and the R2 release snapshots supplies the hash-
value authentication contemplated by Fed. R. Evid. 902(14), allowing the
corpus to be admitted as self-authenticating electronic evidence without
live-witness foundation.

## Service bindings

| Binding | Target worker | Purpose |
|---|---|---|
| `GWS` | `gws-worker` | Centralized Google auth; 80 Workspace tools (Drive, Docs, Sheets, Gmail, Calendar). Primary path for all Drive I/O. |
| `GAUTH` | `google-auth-worker` | Fallback raw-bearer Google OAuth for cases where `GWS` is unavailable. |
| `SVC_CLAUDE_BRAIN` | `claude-brain` (optional) | Upstream MCP broker that fans this tool surface out to agent sessions. |
| `SVC_LITIGATION_API` | `litigation-api` (optional) | Case REST API used by `zk_link_violation` to resolve `violation_id` references. |

## Operations

```sh
# Local dev.
npx wrangler dev

# Apply a schema migration against remote D1.
npx wrangler d1 execute zette --remote --file=schema.sql

# Health check.
curl -s https://zette.<account>.workers.dev/health | jq

# List MCP tools.
curl -s -X POST https://zette.<account>.workers.dev/mcp \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | jq

# Invoke a tool.
curl -s -X POST https://zette.<account>.workers.dev/mcp \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call",
       "params":{"name":"zk_search_notes","arguments":{"query":"RESPA"}}}' | jq
```

Companion files expected alongside this README: `schema.sql` (D1 DDL),
`wrangler.toml` (bindings + secrets), `apps-script/Code.gs` (onEdit trigger
contract).
