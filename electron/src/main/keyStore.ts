// Where the Claude API key is kept. Builds signed with an Apple Developer ID encrypt it with a
// secret the system keeps (the Keychain; DPAPI on Windows) through Electron's safeStorage.
// Other Mac builds use an owner-only file (apiKey.ts): without an
// Apple Team ID, macOS asks for the person's password after every update before the Keychain
// answers (checked 2027-01-01). The key is never logged or displayed.

import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isPlausibleKey, loadKeyFile, saveKeyFile } from "./apiKey";

export type StoredKey = { ok: true; key: string } | { ok: false; problem: string };

export interface KeyStore {
  /** Reads the key once at launch; `load` answers from memory where reading it is slow. */
  open(): Promise<void>;
  load(): StoredKey;
  /** Returns whether it was saved. The key in use changes only when it was. */
  save(key: string): Promise<boolean>;
  /** Shown under the key field in Settings. */
  readonly note: string;
}

/** The part of Electron's `safeStorage` this uses, so tests can pass a fake one. */
export interface KeyCipher {
  isAsyncEncryptionAvailable(): Promise<boolean>;
  encryptStringAsync(plainText: string): Promise<Buffer>;
  decryptStringAsync(encrypted: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }>;
  /** Linux only. "basic_text" means there's no real secret store. */
  getSelectedStorageBackend?(): string;
}

export class FileKeyStore implements KeyStore {
  readonly note = "The key is kept in a file on this Mac that only your account can read. It's sent only to Claude.";

  constructor(private readonly path?: string) {}

  async open(): Promise<void> {}

  load(): StoredKey {
    return loadKeyFile(this.path);
  }

  async save(key: string): Promise<boolean> {
    return saveKeyFile(key, this.path);
  }
}

export class SystemKeyStore implements KeyStore {
  readonly note: string;
  private stored: StoredKey = { ok: false, problem: "missing" };

  constructor(
    private readonly path: string,
    private readonly cipher: KeyCipher,
    private readonly platform: NodeJS.Platform = process.platform,
  ) {
    this.note =
      platform === "darwin"
        ? "The key is encrypted on this Mac, and the Keychain holds what unlocks it. It's sent only to Claude."
        : "The key is encrypted on this computer. It's sent only to Claude.";
  }

  async open(): Promise<void> {
    let encrypted: Buffer;
    try {
      encrypted = readFileSync(this.path);
    } catch (error) {
      this.stored = { ok: false, problem: (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable" };
      return;
    }
    try {
      if (!(await this.available())) {
        this.stored = { ok: false, problem: "no_secret_store" };
        return;
      }
      const { result, shouldReEncrypt } = await this.cipher.decryptStringAsync(encrypted);
      this.stored = isPlausibleKey(result) ? { ok: true, key: result } : { ok: false, problem: "unreadable" };
      // The system's secret was replaced: keep the key readable with the new one.
      if (shouldReEncrypt && this.stored.ok) await this.save(result);
    } catch {
      // Access was denied, or the file came from another computer. Entering the key again fixes it.
      this.stored = { ok: false, problem: "locked" };
    }
  }

  load(): StoredKey {
    return this.stored;
  }

  async save(key: string): Promise<boolean> {
    const trimmed = key.trim();
    if (!isPlausibleKey(trimmed)) return false;
    const folder = dirname(this.path);
    const temporary = join(folder, `.api-key-${randomUUID()}`);
    try {
      if (!(await this.available())) return false;
      const encrypted = await this.cipher.encryptStringAsync(trimmed);
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      writeFileSync(temporary, encrypted, { mode: 0o600, flag: "wx" });
      renameSync(temporary, this.path);
      chmodSync(this.path, 0o600);
    } catch {
      rmSync(temporary, { force: true });
      return false;
    }
    this.stored = { ok: true, key: trimmed };
    return true;
  }

  /** Never falls back to Chromium's fixed password on Linux, which anyone could undo. */
  private async available(): Promise<boolean> {
    if (this.platform === "linux" && this.cipher.getSelectedStorageBackend?.() === "basic_text") return false;
    return this.cipher.isAsyncEncryptionAvailable();
  }
}
