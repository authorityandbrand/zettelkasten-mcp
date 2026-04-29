// Google Drive REST client — gated on env.GAUTH presence + DRIVE_SYNC_ENABLED
// + DRIVE_FOLDER_ID. When any of those are missing, isDriveEnabled() returns
// false and every call short-circuits to a no-op result. zette continues to
// work end-to-end against D1 only.
//
// Auth path: env.GAUTH (service binding to google-auth-worker) returns a
// fresh access_token via its SA-first chain. We bypass gws-worker entirely
// because its OAuth refresh_token is currently revoked.

const DRIVE_API = "https://www.googleapis.com/drive/v3";
const UPLOAD_API = "https://www.googleapis.com/upload/drive/v3";
const MD_MIME = "text/markdown";

export function isDriveEnabled(env) {
  return env.DRIVE_SYNC_ENABLED === "true"
    && !!env.GAUTH
    && !!env.DRIVE_FOLDER_ID;
}

export async function getAccessToken(env, { force = false } = {}) {
  if (!env.GAUTH) {
    return { ok: false, error: "no_gauth_binding", message: "GAUTH service binding not configured" };
  }
  const url = force ? "https://gauth.internal/token/refresh" : "https://gauth.internal/token";
  const resp = await env.GAUTH.fetch(new Request(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ force }),
  }));
  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    return { ok: false, error: `gauth_${resp.status}`, message: text.slice(0, 300) };
  }
  const data = await resp.json().catch(() => ({}));
  if (!data.access_token) {
    return { ok: false, error: "no_access_token", message: data.message ?? "GAUTH returned no access_token" };
  }
  return { ok: true, access_token: data.access_token, method: data.method };
}

async function authedFetch(env, path, init = {}) {
  const tok = await getAccessToken(env);
  if (!tok.ok) throw new Error(`gauth: ${tok.error} — ${tok.message}`);
  const headers = new Headers(init.headers || {});
  headers.set("Authorization", `Bearer ${tok.access_token}`);
  return fetch(path.startsWith("http") ? path : `${DRIVE_API}${path}`, { ...init, headers });
}

// List markdown files in the case folder. Returns id, name, modifiedTime, md5Checksum.
export async function listFolder(env, folderId = env.DRIVE_FOLDER_ID, { pageSize = 200 } = {}) {
  const out = [];
  let pageToken = null;
  do {
    const params = new URLSearchParams({
      q: `'${folderId}' in parents and trashed = false and mimeType = '${MD_MIME}'`,
      fields: "nextPageToken, files(id, name, modifiedTime, md5Checksum)",
      pageSize: String(pageSize),
    });
    if (pageToken) params.set("pageToken", pageToken);
    const resp = await authedFetch(env, `/files?${params}`);
    if (!resp.ok) throw new Error(`drive list ${resp.status}: ${await resp.text()}`);
    const data = await resp.json();
    out.push(...(data.files || []));
    pageToken = data.nextPageToken;
  } while (pageToken);
  return out;
}

export async function getMetadata(env, fileId) {
  const params = new URLSearchParams({
    fields: "id, name, modifiedTime, md5Checksum, parents, trashed",
  });
  const resp = await authedFetch(env, `/files/${fileId}?${params}`);
  if (!resp.ok) throw new Error(`drive get ${resp.status}: ${await resp.text()}`);
  return resp.json();
}

export async function getContent(env, fileId) {
  const resp = await authedFetch(env, `/files/${fileId}?alt=media`);
  if (!resp.ok) throw new Error(`drive content ${resp.status}: ${await resp.text()}`);
  return resp.text();
}

// Multipart upload to /upload/drive/v3 — single round trip with metadata + body.
function buildMultipart(metadata, body, boundary) {
  return [
    `--${boundary}`,
    "Content-Type: application/json; charset=UTF-8",
    "",
    JSON.stringify(metadata),
    `--${boundary}`,
    `Content-Type: ${MD_MIME}; charset=UTF-8`,
    "",
    body,
    `--${boundary}--`,
    "",
  ].join("\r\n");
}

export async function createFile(env, name, body, folderId = env.DRIVE_FOLDER_ID) {
  const boundary = "zette-" + crypto.randomUUID();
  const payload = buildMultipart({ name, parents: [folderId], mimeType: MD_MIME }, body, boundary);
  const resp = await authedFetch(env, `${UPLOAD_API}/files?uploadType=multipart&fields=id,name,modifiedTime,md5Checksum`, {
    method: "POST",
    headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
    body: payload,
  });
  if (!resp.ok) throw new Error(`drive create ${resp.status}: ${await resp.text()}`);
  return resp.json();
}

export async function updateFile(env, fileId, body) {
  const resp = await authedFetch(env, `${UPLOAD_API}/files/${fileId}?uploadType=media&fields=id,name,modifiedTime,md5Checksum`, {
    method: "PATCH",
    headers: { "Content-Type": MD_MIME },
    body,
  });
  if (!resp.ok) throw new Error(`drive update ${resp.status}: ${await resp.text()}`);
  return resp.json();
}

export async function findFileByName(env, name, folderId = env.DRIVE_FOLDER_ID) {
  const params = new URLSearchParams({
    q: `'${folderId}' in parents and name = '${name.replace(/'/g, "\\'")}' and trashed = false`,
    fields: "files(id, name, modifiedTime, md5Checksum)",
    pageSize: "1",
  });
  const resp = await authedFetch(env, `/files?${params}`);
  if (!resp.ok) throw new Error(`drive find ${resp.status}: ${await resp.text()}`);
  const data = await resp.json();
  return (data.files || [])[0] || null;
}

// Move a file to a sibling subfolder (e.g. _trash). Resolves/creates the folder.
export async function moveToSubfolder(env, fileId, subfolderName, parentId = env.DRIVE_FOLDER_ID) {
  const folder = await findOrCreateFolder(env, subfolderName, parentId);
  const meta = await getMetadata(env, fileId);
  const removeParents = (meta.parents || []).join(",");
  const params = new URLSearchParams({
    addParents: folder.id,
    removeParents,
    fields: "id, parents, name",
  });
  const resp = await authedFetch(env, `/files/${fileId}?${params}`, { method: "PATCH" });
  if (!resp.ok) throw new Error(`drive move ${resp.status}: ${await resp.text()}`);
  return resp.json();
}

async function findOrCreateFolder(env, name, parentId) {
  const params = new URLSearchParams({
    q: `'${parentId}' in parents and name = '${name}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`,
    fields: "files(id, name)",
    pageSize: "1",
  });
  const findResp = await authedFetch(env, `/files?${params}`);
  if (findResp.ok) {
    const found = (await findResp.json()).files?.[0];
    if (found) return found;
  }
  const createResp = await authedFetch(env, "/files?fields=id,name", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name,
      parents: [parentId],
      mimeType: "application/vnd.google-apps.folder",
    }),
  });
  if (!createResp.ok) throw new Error(`drive folder ${createResp.status}: ${await createResp.text()}`);
  return createResp.json();
}
