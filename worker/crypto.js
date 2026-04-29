// Crypto helpers — SHA-256 hex, HMAC-SHA256 hex, timing-safe equality.
// All operations use Web Crypto so they run unchanged in the Cloudflare
// Workers runtime. Used by integrity hashing (FRE 902(14)) and the
// /webhook/drive HMAC verification path.

const enc = new TextEncoder();

function toHex(buf) {
  const b = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < b.length; i++) s += b[i].toString(16).padStart(2, "0");
  return s;
}

export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(text));
  return toHex(digest);
}

export async function hmacSha256Hex(secret, text) {
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(text));
  return toHex(sig);
}

// Constant-time equality on equal-length hex strings. Returns false for any
// length mismatch without leaking the comparison short-circuit.
export function timingSafeEqualHex(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
