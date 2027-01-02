import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { toBase64 } from "../src/shared/authKey";
import { deriveKeys, standardCost } from "../src/shared/deriveAuthKey";
import { openItem, sealItem, type SealedItem, type VaultItem } from "../src/shared/vaultCrypto";
import { buildManifest } from "../src/shared/vaultIntegrity";

// The per-account vault as a test Quark serves it (autobutler-org/quark#3459, #5355): the vault key wrapped under the
// login password, every item as ciphertext sealed with the real crypto, and the authenticated manifest served by
// GET /api/v1/vault/state and updated atomically by POST /api/v1/vault/commit.

export const loginPassword = "correct horse";
export const vaultKey = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
export const wrapCost = standardCost;
const salt = Uint8Array.from({ length: 16 }, (_, i) => 100 + i);

const wrapKey = (await deriveKeys(loginPassword, salt, wrapCost)).vaultWrapKey;
const nonce = Uint8Array.from({ length: 24 }, (_, i) => i);
export const wrappedVaultKey = {
  wrappedByPassword: toBase64(Uint8Array.from([...nonce, ...xchacha20poly1305(wrapKey, nonce).encrypt(vaultKey)])),
  saltPw: toBase64(salt),
  wrappedByPhrase: toBase64(new Uint8Array(72)),
  saltRp: toBase64(salt),
  kdfParams: { alg: "argon2id13+hkdf-sha256+recovery", ...wrapCost },
};

export type EntryFixture = Readonly<{ id: number } & Record<string, unknown>>;

export type StoredWireItem = SealedItem & Readonly<{ id: number; createdAt: string; updatedAt: string }>;

const json = (status: number, body: unknown = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

export const sealedFor = (id: number, item: VaultItem, updatedAt = "2024-01-01", key: Uint8Array = vaultKey): StoredWireItem => ({
  id,
  ...sealItem(item, key),
  createdAt: "2024-01-01",
  updatedAt,
});

// What the extension sent in a commit put item, decrypted with the test's vault key.
export const opened = (body: unknown, key: Uint8Array = vaultKey): VaultItem | null => openItem(body as SealedItem, key);

export const vaultRoutes = (
  fixtures: readonly EntryFixture[],
  options: Readonly<{ preManifest?: boolean; writtenAtMillis?: number; key?: Uint8Array }> = {},
) => {
  const activeKey = options.key ?? vaultKey;
  const initialItems = new Map<number, StoredWireItem>(
    fixtures.map(({ id, ...item }) => [id, sealedFor(id, { kind: "entry", ...item }, "2024-01-01", activeKey)]),
  );
  const initialWrittenAt = options.writtenAtMillis ?? Date.UTC(2026, 9, 20, 12, 30, 0);
  const initialManifest = options.preManifest
    ? null
    : toBase64(
        buildManifest({
          vaultKey: activeKey,
          counter: 1,
          writtenAtMillis: initialWrittenAt,
          items: [...initialItems.values()],
        }).rawBytes,
      );

  const state = {
    hasVault: true,
    wrappedKey: wrappedVaultKey,
    counter: options.preManifest ? 0 : 1,
    manifest: initialManifest,
    items: initialItems,
    writeUpgradeRequired: false,
  };

  const recomputeManifest = (counter: number, writtenAtMillis = Date.UTC(2026, 9, 21, 12, 0, 0), key: Uint8Array = activeKey) => {
    state.counter = counter;
    state.manifest = toBase64(
      buildManifest({
        vaultKey: key,
        counter,
        writtenAtMillis,
        items: [...state.items.values()],
      }).rawBytes,
    );
  };

  // The answer to a vault route, or null for any other path.
  const handle = (method: string, path: string, body: unknown): Response | null => {
    if (!path.startsWith("/vault/")) {
      return null;
    }
    if (method === "GET" && path === "/vault/key") {
      return state.hasVault ? json(200, state.wrappedKey) : json(404, { error: "no vault" });
    }
    if (method === "GET" && path === "/vault/state") {
      if (!state.hasVault) {
        return json(404, { error: "this account has no vault yet" });
      }
      return json(200, {
        counter: state.counter,
        manifest: state.manifest,
        items: [...state.items.values()],
      });
    }
    if (method === "POST" && path === "/vault/commit") {
      if (state.writeUpgradeRequired) {
        return json(426, { error: "update Quark or the browser extension to save changes to this vault" });
      }
      if (!state.hasVault) {
        return json(409, { error: "this account has no vault yet" });
      }
      const req = (body ?? {}) as {
        expectedCounter?: number;
        manifest?: string;
        put?: readonly (SealedItem & { id: number })[];
        delete?: readonly number[];
      };
      if (req.expectedCounter !== state.counter) {
        return json(409, { error: "vault changed on another device", counter: state.counter });
      }
      if (typeof req.manifest !== "string" || req.manifest === "") {
        return json(400, { error: "vault manifest has the wrong size or shape" });
      }
      for (const putItem of req.put ?? []) {
        const existing = state.items.get(putItem.id);
        state.items.set(putItem.id, {
          id: putItem.id,
          ciphertext: putItem.ciphertext,
          nonce: putItem.nonce,
          formatVersion: putItem.formatVersion,
          createdAt: existing?.createdAt ?? "2024-02-01",
          updatedAt: "2024-02-01",
        });
      }
      for (const deletedId of req.delete ?? []) {
        state.items.delete(deletedId);
      }
      state.counter = req.expectedCounter + 1;
      state.manifest = req.manifest;
      return json(200, { counter: state.counter });
    }
    return json(404, { error: "no route" });
  };

  return { state, handle, recomputeManifest };
};

type Area = Readonly<{ set: (items: Record<string, unknown>) => Promise<void> }>;

// What an earlier unlock leaves in storage.session.
export const openVault = (session: Area, server: string, usedAt = Date.now(), key: Uint8Array = vaultKey): Promise<void> =>
  session.set({ vault: { server, key: toBase64(key), usedAt } });

// A fetch that answers the /api/v1 vault routes for `fixtures` and anything else with an empty 200.
export const vaultFetch = (fixtures: readonly EntryFixture[]) => {
  const routes = vaultRoutes(fixtures);
  return (input: string, init?: RequestInit): Promise<Response> => {
    const path = new URL(input).pathname.replace(/^\/api\/v1/, "");
    const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    return Promise.resolve(routes.handle(init?.method ?? "GET", path, body) ?? json(200, {}));
  };
};
