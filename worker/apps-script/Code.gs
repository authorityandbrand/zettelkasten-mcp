/**
 * zette — Apps Script companion (Drive-primary "Notary Model")
 * Case: Nguyen v. Fay Servicing, 4:25-cv-00952-ALM-BD
 *
 * This script is the Drive-side contract the Cloudflare Worker "zette" calls.
 * Drive is the source of truth; the Worker is the index + query layer.
 * Never hard-delete: every mutation must preserve the evidentiary chain.
 *
 * ---------------------------------------------------------------------------
 * DEPLOYMENT
 * ---------------------------------------------------------------------------
 * 1. In the Apps Script editor: Services -> add "Drive API" (advanced service,
 *    identifier: Drive, v3). Required for md5Checksum on files.
 * 2. Project Settings -> Script properties, set the four secrets below.
 * 3. Deploy -> New deployment -> type "Web app":
 *      - Execute as: Me (the case owner)
 *      - Who has access: Anyone with the link
 *    Copy the /exec URL.
 * 4. In the Worker (wrangler): `wrangler secret put APPS_SCRIPT_URL`
 *    and paste the /exec URL. Also set APPS_SCRIPT_SECRET / WEBHOOK_SECRET
 *    to match script properties.
 * 5. Run `installOnEditTrigger` once from the editor to register the
 *    installable onEdit trigger (simple onEdit cannot call UrlFetchApp).
 *
 * ---------------------------------------------------------------------------
 * SCRIPT PROPERTIES (File -> Project Settings -> Script properties)
 * ---------------------------------------------------------------------------
 *   CASE_FOLDER_ID        Drive folder ID that is the case root
 *   WORKER_WEBHOOK_URL    e.g. https://zette.<account>.workers.dev/webhook/drive
 *   APPS_SCRIPT_SECRET    HMAC secret for inbound requests (Worker -> here)
 *   WEBHOOK_SECRET        HMAC secret for outbound webhooks (here -> Worker)
 * ---------------------------------------------------------------------------
 */

const MAX_SKEW_SECONDS = 300;
const DELETED_FOLDER_NAME = 'Deleted';
const RELEASES_FOLDER_NAME = 'releases';

// ---------- Router ---------------------------------------------------------

function doPost(e) {
  try {
    const rawBody = (e && e.postData && e.postData.contents) || '';
    const headers = (e && e.parameter) ? e.parameter : {};
    // Apps Script does not expose request headers directly; the Worker must
    // send signature + timestamp inside the JSON body as well.
    const parsed = rawBody ? JSON.parse(rawBody) : {};
    const signature = parsed.__sig || '';
    const timestamp = parsed.__ts || 0;

    if (!verifyInbound(rawBody, signature, timestamp)) {
      return jsonResponse({ error: 'unauthorized' }, 401);
    }

    const action = parsed.action;
    const args = parsed.args || {};
    switch (action) {
      case 'list_notes':       return jsonResponse(list_notes());
      case 'read_note':        return jsonResponse(read_note(args));
      case 'write_note':       return jsonResponse(write_note(args));
      case 'delete_note':      return jsonResponse(delete_note(args));
      case 'freeze_milestone': return jsonResponse(freeze_milestone(args));
      default:
        return jsonResponse({ error: 'unknown_action' }, 400);
    }
  } catch (err) {
    console.error('doPost error', err && err.stack ? err.stack : err);
    return jsonResponse({ error: 'internal_error' }, 500);
  }
}

// ---------- Actions --------------------------------------------------------

function list_notes() {
  const folder = getCaseFolder();
  const files = folder.getFilesByType(MimeType.PLAIN_TEXT);
  const out = [];
  while (files.hasNext()) {
    const f = files.next();
    if (!/\.md$/i.test(f.getName())) continue;
    out.push({
      fileId: f.getId(),
      name: f.getName(),
      modifiedTime: f.getLastUpdated().toISOString(),
      md5: getMd5(f.getId()),
    });
  }
  // Also include markdown stored as application/octet-stream.
  const all = folder.getFiles();
  while (all.hasNext()) {
    const f = all.next();
    if (!/\.md$/i.test(f.getName())) continue;
    if (out.some((x) => x.fileId === f.getId())) continue;
    out.push({
      fileId: f.getId(),
      name: f.getName(),
      modifiedTime: f.getLastUpdated().toISOString(),
      md5: getMd5(f.getId()),
    });
  }
  return out;
}

function read_note(args) {
  const file = DriveApp.getFileById(args.fileId);
  return {
    fileId: file.getId(),
    name: file.getName(),
    content: file.getBlob().getDataAsString('UTF-8'),
    modifiedTime: file.getLastUpdated().toISOString(),
  };
}

function write_note(args) {
  if (!args.zettelId || typeof args.content !== 'string') {
    throw new Error('write_note requires zettelId and content');
  }
  const folder = getCaseFolder();
  const name = args.zettelId.endsWith('.md') ? args.zettelId : (args.zettelId + '.md');
  // Bytes-for-bytes write — do NOT re-parse frontmatter.
  const blob = Utilities.newBlob(args.content, 'text/markdown', name);
  let file = findChildByName(folder, name);
  if (file) {
    // Overwrite content while preserving fileId + Drive revision history.
    Drive.Files.update({ name: name }, file.getId(), blob);
    file = DriveApp.getFileById(file.getId());
  } else {
    file = folder.createFile(blob);
  }
  return { fileId: file.getId(), modifiedTime: file.getLastUpdated().toISOString() };
}

function delete_note(args) {
  if (!args.fileId) throw new Error('delete_note requires fileId');
  const file = DriveApp.getFileById(args.fileId);
  const deleted = getOrCreateChildFolder(getCaseFolder(), DELETED_FOLDER_NAME);
  const stamped = Utilities.formatDate(new Date(), 'UTC', "yyyyMMdd'T'HHmmss'Z'")
    + '__' + file.getName();
  file.setName(stamped);
  file.moveTo(deleted);
  return { fileId: file.getId(), deletedTo: deleted.getId(), name: stamped };
}

function freeze_milestone(args) {
  const label = (args && args.label) ? String(args.label) : 'milestone';
  const root = getCaseFolder();
  const releases = getOrCreateChildFolder(root, RELEASES_FOLDER_NAME);
  const dateStr = Utilities.formatDate(new Date(), 'UTC', 'yyyy-MM-dd');
  const snapshot = getOrCreateChildFolder(releases, dateStr + '__' + label);
  const files = root.getFiles();
  let copied = 0;
  while (files.hasNext()) {
    const f = files.next();
    if (!/\.md$/i.test(f.getName())) continue;
    f.makeCopy(f.getName(), snapshot);
    copied += 1;
  }
  return { snapshotId: snapshot.getId(), label: label, date: dateStr, copied: copied };
}

// ---------- Outbound webhook (installable onEdit) -------------------------

function installOnEditTrigger() {
  const triggers = ScriptApp.getProjectTriggers();
  for (const t of triggers) {
    if (t.getHandlerFunction() === 'onDriveEdit') ScriptApp.deleteTrigger(t);
  }
  // Apps Script cannot attach onEdit to Drive itself, so we use a time-driven
  // change-detection trigger. The Worker treats "edit" events as hints.
  ScriptApp.newTrigger('onDriveEdit').timeBased().everyMinutes(5).create();
}

function onDriveEdit() {
  const props = PropertiesService.getScriptProperties();
  const url = props.getProperty('WORKER_WEBHOOK_URL');
  const secret = props.getProperty('WEBHOOK_SECRET');
  if (!url || !secret) return;

  const since = Number(props.getProperty('LAST_SCAN_TS') || 0);
  const now = Date.now();
  const folder = getCaseFolder();
  const files = folder.getFiles();
  while (files.hasNext()) {
    const f = files.next();
    if (!/\.md$/i.test(f.getName())) continue;
    const mtime = f.getLastUpdated().getTime();
    if (mtime <= since) continue;
    const body = JSON.stringify({
      fileId: f.getId(),
      event: 'edit',
      timestamp: Math.floor(mtime / 1000),
    });
    const sig = hmacSha256(body, secret);
    UrlFetchApp.fetch(url, {
      method: 'post',
      contentType: 'application/json',
      payload: body,
      headers: { 'X-Zette-Signature': sig },
      muteHttpExceptions: true,
    });
  }
  props.setProperty('LAST_SCAN_TS', String(now));
}

// ---------- Auth / crypto -------------------------------------------------

function verifyInbound(rawBody, signature, timestamp) {
  const secret = PropertiesService.getScriptProperties().getProperty('APPS_SCRIPT_SECRET');
  if (!secret || !signature) return false;
  const ts = Number(timestamp);
  if (!ts) return false;
  const nowSec = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - ts) > MAX_SKEW_SECONDS) return false;
  const expected = hmacSha256(rawBody, secret);
  return timingSafeEqual(expected, String(signature));
}

function hmacSha256(payload, secret) {
  const bytes = Utilities.computeHmacSha256Signature(payload, secret);
  return bytes.map((b) => {
    const v = (b < 0 ? b + 256 : b).toString(16);
    return v.length === 1 ? '0' + v : v;
  }).join('');
}

function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// ---------- Utilities -----------------------------------------------------

function jsonResponse(obj, status) {
  const out = ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
  // Apps Script Web Apps ignore status codes on success; surface via body too.
  if (status && status >= 400) {
    return ContentService.createTextOutput(JSON.stringify(
      Object.assign({ _status: status }, obj)
    )).setMimeType(ContentService.MimeType.JSON);
  }
  return out;
}

function getCaseFolder() {
  const id = PropertiesService.getScriptProperties().getProperty('CASE_FOLDER_ID');
  if (!id) throw new Error('CASE_FOLDER_ID not configured');
  return DriveApp.getFolderById(id);
}

function getOrCreateChildFolder(parent, name) {
  const it = parent.getFoldersByName(name);
  return it.hasNext() ? it.next() : parent.createFolder(name);
}

function findChildByName(folder, name) {
  const it = folder.getFilesByName(name);
  return it.hasNext() ? it.next() : null;
}

function getMd5(fileId) {
  // Requires Drive advanced service enabled.
  const meta = Drive.Files.get(fileId, { fields: 'md5Checksum' });
  return meta && meta.md5Checksum ? meta.md5Checksum : '';
}
