import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { blake2b } from "@noble/hashes/blake2.js";
import { randomBytes } from "node:crypto";
import type { Client } from "./client.ts";

// The per-account vault the way the Quark app writes it (quark#3459, #5355), written here independently of
// the extension's src/shared/vaultCrypto.ts and src/shared/vaultIntegrity.ts, so the e2e tests seed and read
// what the app would.

const ad = Buffer.concat([Buffer.from("quark-vault-item-v1"), Buffer.from([0, 1])]);

export type Item = Record<string, unknown>;

export type WireItem = Readonly<{ id: number; ciphertext: string; nonce: string; formatVersion: number }>;

export type WireVaultState = Readonly<{
  counter: number;
  manifest: string | null;
  items: readonly WireItem[];
}>;

export const sealItem = (vaultKey: Uint8Array, item: Item) => {
  const nonce = randomBytes(24);
  const ciphertext = xchacha20poly1305(vaultKey, nonce, ad).encrypt(Buffer.from(JSON.stringify(item)));
  return { ciphertext: Buffer.from(ciphertext).toString("base64"), nonce: nonce.toString("base64"), formatVersion: 1 };
};

export const openItem = (vaultKey: Uint8Array, stored: { ciphertext: string; nonce: string }): Item =>
  JSON.parse(
    Buffer.from(xchacha20poly1305(vaultKey, Buffer.from(stored.nonce, "base64"), ad).decrypt(Buffer.from(stored.ciphertext, "base64"))).toString(),
  ) as Item;

const writeBe64 = (buf: Buffer, offset: number, value: number): void => {
  const high = Math.floor(value / 0x100000000);
  const low = value - high * 0x100000000;
  buf.writeUInt32BE(high, offset);
  buf.writeUInt32BE(low, offset + 4);
};

const drawRandomItemId = (taken: ReadonlySet<number>): number => {
  for (;;) {
    const bytes = randomBytes(7);
    const high21 = ((bytes[0]! & 0x1f) << 16) | (bytes[1]! << 8) | bytes[2]!;
    const low32 = ((bytes[3]! << 24) | (bytes[4]! << 16) | (bytes[5]! << 8) | bytes[6]!) >>> 0;
    const id = high21 * 0x100000000 + low32;
    if (id >= 1 && id <= Number.MAX_SAFE_INTEGER && !taken.has(id)) {
      return id;
    }
  }
};

export const signManifest = (
  vaultKey: Uint8Array,
  counter: number,
  items: readonly WireItem[],
  writtenAtMillis = Date.now(),
): string => {
  const keyFp = blake2b(Buffer.from("quark-vault-key-fingerprint-v1"), { dkLen: 16, key: vaultKey });
  const manifestKey = blake2b(Buffer.from("quark-vault-manifest-key-v1"), { dkLen: 32, key: vaultKey });
  const itemPrefix = Buffer.concat([Buffer.from("quark-vault-item-digest-v1"), Buffer.from([0])]);
  const sorted = [...items].sort((a, b) => a.id - b.id);

  const body = Buffer.alloc(60 + sorted.length * 40);
  Buffer.concat([Buffer.from("quark-vault-manifest-v1"), Buffer.from([0])]).copy(body, 0);
  Buffer.from(keyFp).copy(body, 24);
  writeBe64(body, 40, counter);
  writeBe64(body, 48, writtenAtMillis);
  body.writeUInt32BE(sorted.length, 56);

  let offset = 60;
  for (const item of sorted) {
    const nonce = Buffer.from(item.nonce, "base64");
    const ciphertext = Buffer.from(item.ciphertext, "base64");
    const msg = Buffer.alloc(itemPrefix.length + 8 + 4 + 4 + nonce.length + 4 + ciphertext.length);
    itemPrefix.copy(msg, 0);
    let at = itemPrefix.length;
    writeBe64(msg, at, item.id);
    at += 8;
    msg.writeUInt32BE(item.formatVersion, at);
    at += 4;
    msg.writeUInt32BE(nonce.length, at);
    at += 4;
    nonce.copy(msg, at);
    at += nonce.length;
    msg.writeUInt32BE(ciphertext.length, at);
    at += 4;
    ciphertext.copy(msg, at);
    const digest = blake2b(msg, { dkLen: 32 });
    writeBe64(body, offset, item.id);
    offset += 8;
    Buffer.from(digest).copy(body, offset);
    offset += 32;
  }

  const mac = blake2b(body, { dkLen: 32, key: manifestKey });
  return Buffer.concat([body, Buffer.from(mac)]).toString("base64");
};

// A new random vault key, wrapped as `nonce || XChaCha20-Poly1305(key)` under the password's vault wrap key, in the
// body PUT /vault/key takes: the auth key re-confirms the password, and the salt is the account's auth salt.
export const newVault = (authKey: string, vaultWrapKey: Uint8Array, saltBase64: string) => {
  const vaultKey = randomBytes(32);
  const nonce = randomBytes(24);
  const wrapped = Buffer.concat([nonce, xchacha20poly1305(vaultWrapKey, nonce).encrypt(vaultKey)]);
  return {
    vaultKey: new Uint8Array(vaultKey),
    body: {
      password: authKey,
      wrappedByPassword: wrapped.toString("base64"),
      saltPw: saltBase64,
      kdfParams: { alg: "argon2id13+hkdf-sha256", opsLimit: 3, memLimit: 64 << 20 },
    },
  };
};

// The account's items, decrypted, by id: what the extension has stored, as the Quark app reads and commits it.
export const vaultItems = (api: Client, token: string, vaultKey: Uint8Array) => {
  const key = Buffer.from(vaultKey);
  const state = (): Promise<WireVaultState> =>
    api.expectOk<WireVaultState>(api.call("GET", "/vault/state", undefined, token), "GET /vault/state");
  const commit = (body: { expectedCounter: number; manifest: string; put?: readonly WireItem[]; delete?: readonly number[] }) =>
    api.expectOk<{ counter: number }>(
      api.call(
        "POST",
        "/vault/commit",
        {
          expectedCounter: body.expectedCounter,
          manifest: body.manifest,
          ...(body.put === undefined
            ? {}
            : {
                put: body.put.map(({ id, ciphertext, nonce, formatVersion }) => ({
                  id,
                  ciphertext,
                  nonce,
                  formatVersion,
                })),
              }),
          ...(body.delete === undefined ? {} : { delete: body.delete }),
        },
        token,
      ),
      "POST /vault/commit",
    );

  return {
    state,
    commit,
    sealWithId: (id: number, item: Item): WireItem => ({ id, ...sealItem(key, item) }),
    signManifest: (counter: number, items: readonly WireItem[], writtenAtMillis?: number): string =>
      signManifest(key, counter, items, writtenAtMillis),
    add: async (item: Item): Promise<number> => {
      const current = await state();
      const id = drawRandomItemId(new Set(current.items.map((i) => i.id)));
      const wire: WireItem = { id, ...sealItem(key, item) };
      const nextItems = [...current.items, wire];
      await commit({
        expectedCounter: current.counter,
        manifest: signManifest(key, current.counter + 1, nextItems),
        put: [wire],
      });
      return id;
    },
    get: async (id: number): Promise<Item> => {
      const current = await state();
      const found = current.items.find((i) => i.id === id);
      if (found === undefined) throw new Error(`item ${id} not found in /vault/state`);
      return openItem(key, found);
    },
    list: async (): Promise<Map<number, Item>> => {
      const current = await state();
      return new Map(current.items.map((item) => [item.id, openItem(key, item)]));
    },
    put: async (id: number, item: Item): Promise<void> => {
      const current = await state();
      const wire: WireItem = { id, ...sealItem(key, item) };
      const nextItems = [...current.items.filter((i) => i.id !== id), wire];
      await commit({
        expectedCounter: current.counter,
        manifest: signManifest(key, current.counter + 1, nextItems),
        put: [wire],
      });
    },
    remove: async (id: number): Promise<void> => {
      const current = await state();
      if (!current.items.some((i) => i.id === id)) return;
      const nextItems = current.items.filter((i) => i.id !== id);
      await commit({
        expectedCounter: current.counter,
        manifest: signManifest(key, current.counter + 1, nextItems),
        delete: [id],
      });
    },
  };
};
