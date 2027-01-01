// The Claude API key in a private file, used where the system can't keep it (keyStore.ts says
// when). The key is never logged or displayed.
//
// The file must be a regular file readable only by its owner (no group or other bits). A file
// others can read, or a symbolic link, is ignored rather than trusted.

import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const KEY_FILE_PATH = join(homedir(), "Library", "Application Support", "Overlay", "api-key");

export type KeyResult = { ok: true; key: string } | { ok: false; problem: "missing" | "not_a_file" | "readable_by_others" | "empty" | "unreadable" };

export function loadKeyFile(path = KEY_FILE_PATH): KeyResult {
  let stats;
  try {
    stats = lstatSync(path);
  } catch {
    return { ok: false, problem: "missing" };
  }
  if (!stats.isFile()) return { ok: false, problem: "not_a_file" };
  if ((stats.mode & 0o077) !== 0) return { ok: false, problem: "readable_by_others" };
  let key: string;
  try {
    key = readFileSync(path, "utf8").trim();
  } catch {
    return { ok: false, problem: "unreadable" };
  }
  return key.length > 0 ? { ok: true, key } : { ok: false, problem: "empty" };
}

/** A key as typed: no spaces or control characters inside, of a sane length. */
export function isPlausibleKey(key: string): boolean {
  return key.length > 0 && key.length <= 1_000 && /^[\x21-\x7e]+$/.test(key);
}

/**
 * Settings → API Key: the folder is made owner-only (0700), the
 * key is written to a new owner-only (0600) file and moved over the old one, so it's never
 * readable by others even briefly. Returns whether it was saved; the key is never logged.
 */
export function saveKeyFile(key: string, path = KEY_FILE_PATH): boolean {
  const trimmed = key.trim();
  if (!isPlausibleKey(trimmed)) return false;
  const folder = dirname(path);
  const temporary = join(folder, `.api-key-${randomUUID()}`);
  try {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    writeFileSync(temporary, trimmed, { mode: 0o600, flag: "wx" });
    renameSync(temporary, path);
    chmodSync(path, 0o600);
    return true;
  } catch {
    rmSync(temporary, { force: true });
    return false;
  }
}
