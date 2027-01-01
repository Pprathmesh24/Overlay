import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FileKeyStore, SystemKeyStore, type KeyCipher } from "../src/main/keyStore";

const KEY = "sk-ant-test-123";
let folder: string;
let path: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "overlay-key-"));
  path = join(folder, "data", "api-key");
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

/** Reverses the text, so a test can tell the stored bytes from the key. */
function cipher(partial: Partial<KeyCipher> = {}): KeyCipher {
  const flip = (text: string) => [...text].reverse().join("");
  return {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (text) => Buffer.from(flip(text)),
    decryptStringAsync: async (bytes) => ({ result: flip(bytes.toString()), shouldReEncrypt: false }),
    ...partial,
  };
}

describe("the key in the system's secret store", () => {
  it("is saved encrypted, for the owner only, and read back at the next launch", async () => {
    const store = new SystemKeyStore(path, cipher());
    await store.open();
    expect(store.load()).toEqual({ ok: false, problem: "missing" });
    expect(await store.save(`  ${KEY}\n`)).toBe(true);
    expect(store.load()).toEqual({ ok: true, key: KEY });
    expect(readFileSync(path, "utf8")).not.toContain(KEY);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(folder, "data"))).toEqual(["api-key"]);

    const next = new SystemKeyStore(path, cipher());
    await next.open();
    expect(next.load()).toEqual({ ok: true, key: KEY });
  });

  it("a key that can't be saved leaves the one in use", async () => {
    const store = new SystemKeyStore(path, cipher());
    await store.save(KEY);
    expect(await store.save("two words")).toBe(false);
    const failing = new SystemKeyStore(path, cipher({ encryptStringAsync: async () => Promise.reject(new Error("denied")) }));
    await failing.open();
    expect(await failing.save("sk-ant-other")).toBe(false);
    expect(failing.load()).toEqual({ ok: true, key: KEY });
  });

  it("denied access or a damaged file counts as no key, without throwing", async () => {
    await new SystemKeyStore(path, cipher()).save(KEY);
    const denied = new SystemKeyStore(path, cipher({ decryptStringAsync: async () => Promise.reject(new Error("denied")) }));
    await denied.open();
    expect(denied.load()).toEqual({ ok: false, problem: "locked" });
    writeFileSync(path, "");
    const damaged = new SystemKeyStore(path, cipher());
    await damaged.open();
    expect(damaged.load()).toEqual({ ok: false, problem: "unreadable" });
  });

  it("encrypts again when the system's secret was replaced", async () => {
    await new SystemKeyStore(path, cipher()).save(KEY);
    let encrypted = 0;
    const base = cipher();
    const store = new SystemKeyStore(path, {
      ...base,
      encryptStringAsync: (text) => ((encrypted += 1), base.encryptStringAsync(text)),
      decryptStringAsync: async (bytes) => ({ ...(await base.decryptStringAsync(bytes)), shouldReEncrypt: true }),
    });
    await store.open();
    expect(store.load()).toEqual({ ok: true, key: KEY });
    expect(encrypted).toBe(1);
  });

  it("refuses to save on Linux without a real secret store", async () => {
    const plain = cipher({ getSelectedStorageBackend: () => "basic_text" });
    expect(await new SystemKeyStore(path, plain, "linux").save(KEY)).toBe(false);
    expect(await new SystemKeyStore(path, cipher({ getSelectedStorageBackend: () => "gnome_libsecret" }), "linux").save(KEY)).toBe(true);
  });
});

it("builds without an Apple signature keep using the private file", async () => {
  const store = new FileKeyStore(path);
  await store.open();
  expect(store.load()).toEqual({ ok: false, problem: "missing" });
  expect(await store.save(KEY)).toBe(true);
  expect(readFileSync(path, "utf8")).toBe(KEY);
  expect(store.load()).toEqual({ ok: true, key: KEY });
});
