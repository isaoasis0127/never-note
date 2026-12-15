// Per-note public sharing.
//
// Why a separate copy instead of "just a link to the note": the app
// has no auth, and a note lives at workspaces/<invite code>/notes/<id>
// — so anything that points at the real note necessarily reveals the
// invite code, which unlocks the whole workspace. A share therefore
// publishes a COPY of the note under shares/<random token>, and the
// copy never contains the invite code:
//   - title / body, with [[CODE:id]] note-link tokens stripped
//     (they embed the workspace code)
//   - attachments re-uploaded to shares/<token>/... in Storage (the
//     original download URLs embed workspaces/<code>/... in their path)
//
// The token is the only secret for a share. It is long and random
// (about 143 bits), and shares can only be fetched one document at
// a time by exact token (see firestore.rules / storage.rules).
import { doc, setDoc, deleteDoc, serverTimestamp } from "firebase/firestore";
import { ref as storageRef, uploadBytes, getDownloadURL, deleteObject } from "firebase/storage";
import { db, storage } from "@/lib/firebase";

const TOKEN_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
export const SHARE_TOKEN_LENGTH = 24;
const SHARE_TOKEN_PATTERN = /^[A-Za-z0-9]{24}$/;

export function isValidShareToken(token) {
  return typeof token === "string" && SHARE_TOKEN_PATTERN.test(token);
}

export function generateShareToken() {
  const out = [];
  const limit = 256 - (256 % TOKEN_ALPHABET.length); // rejection sampling: no modulo bias
  while (out.length < SHARE_TOKEN_LENGTH) {
    const bytes = new Uint8Array(SHARE_TOKEN_LENGTH * 2);
    crypto.getRandomValues(bytes);
    for (const b of bytes) {
      if (b >= limit) continue;
      out.push(TOKEN_ALPHABET[b % TOKEN_ALPHABET.length]);
      if (out.length === SHARE_TOKEN_LENGTH) break;
    }
  }
  return out.join("");
}

export function makeShareUrl(origin, token) {
  return `${origin}/share/?t=${token}`;
}

// Note-link tokens embed the invite code, so they must not travel
// into a public copy. (Same pattern as lib/noteLinks.js.)
const NOTE_LINK_TOKEN = /\[\[(?:[A-Z]+-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{6}:)?[A-Za-z0-9]+\]\]/g;

export function sanitizeContentForShare(content) {
  return (content || "").replace(NOTE_LINK_TOKEN, "");
}

function sharedFilePath(token, fileName) {
  const safeName = fileName.replace(/[^\w.\-]+/g, "_");
  const rand = Math.random().toString(36).slice(2, 8);
  return `shares/${token}/${Date.now()}-${rand}-${safeName}`;
}

// What viewers get: everything about a shared file except `src`
// (the original workspace path, which contains the invite code).
function toPublicFile({ name, size, contentType, path, url }) {
  return { name, size, contentType, path, url };
}

// Writes (or fully rewrites) the public copy. Full overwrite on
// purpose: it makes every write self-healing if the share document
// was ever removed or altered by someone holding the link.
export async function writeShareDoc(token, { title, content, sharedFiles }) {
  await setDoc(doc(db, "shares", token), {
    title: title || "",
    content: sanitizeContentForShare(content),
    attachments: (sharedFiles || []).map(toPublicFile),
    updatedAt: serverTimestamp(),
  });
}

// Uploads a File we already hold in the browser to the share folder.
// Used for attachments added while a note is being shared — no
// download needed, so no CORS involved.
export async function uploadFileToShare(token, file, src) {
  const path = sharedFilePath(token, file.name);
  const fileRef = storageRef(storage, path);
  const contentType = file.type || "application/octet-stream";
  await uploadBytes(fileRef, file, { contentType });
  const url = await getDownloadURL(fileRef);
  return { src, name: file.name, size: file.size, contentType, path, url };
}

// Copies an existing attachment into the share folder. This has to
// download the original first, which the browser only allows if the
// Storage bucket has a CORS rule for this site (README: 「添付ファイル
// を共有に含めるための設定」). Without it, fetch() throws a TypeError.
async function copyAttachmentToShare(token, attachment) {
  const res = await fetch(attachment.url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const blob = await res.blob();
  const file = new File([blob], attachment.name, {
    type: attachment.contentType || blob.type || "application/octet-stream",
  });
  return uploadFileToShare(token, file, attachment.path);
}

// Brings the shared files in line with the note's current
// attachments: copies ones that aren't shared yet, drops shared
// copies whose attachment no longer exists. Returns the new list plus
// the attachments that could not be copied.
export async function reconcileSharedFiles(token, attachments, existingShared) {
  const existing = existingShared || [];
  const current = attachments || [];
  const keep = existing.filter((f) => current.some((a) => a.path === f.src));
  const orphans = existing.filter((f) => !current.some((a) => a.path === f.src));
  await Promise.allSettled(orphans.map((f) => deleteObject(storageRef(storage, f.path))));

  const files = [...keep];
  const failed = [];
  for (const a of current) {
    if (keep.some((f) => f.src === a.path)) continue;
    try {
      files.push(await copyAttachmentToShare(token, a));
    } catch (err) {
      failed.push(a);
    }
  }
  return { files, failed };
}

// Removes the public copy and its files. Best-effort on the files
// (a missing object shouldn't block revoking access).
export async function deleteShare(token, sharedFiles) {
  await Promise.allSettled((sharedFiles || []).map((f) => deleteObject(storageRef(storage, f.path))));
  await deleteDoc(doc(db, "shares", token));
}
