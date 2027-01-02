// The key that seals a "stay signed in" token at rest. It lives in the extension origin's IndexedDB, which
// content scripts can't open (theirs is the page's), and it is non-extractable, so script can only use it
// through WebCrypto, never read its bytes. See docs/security.md for what this does and doesn't protect.

const dbName = "quark-vault";
const storeName = "keys";
const keyName = "seal";
// The last Quark address signed in to, kept here rather than in storage.local because content scripts can
// write storage.local, and a planted address would be offered as the user's Quark (issue #75).
const serverName = "server";
// Hashes of the accounts that have signed in with an auth key, which a legacy answer must never get the password
// for again (docs/legacy-upgrade.md). Kept here because content scripts can delete storage.local's copy (#143).
const keyedAccountsName = "keyedAccounts";
// User-configured equivalent-domain groups (#36). Kept here rather than in storage.local because a content script
// that wrote ["bank.example", "evil.example"] into storage.local would let evil.example fill bank.example's login.
const equivalentDomainsName = "equivalentDomains";
// Per-account 65-byte vault head pins (#242). Kept here rather than in storage.local so neither a revoked session
// nor a compromised content script can wipe rollback memory.
const vaultHeadsName = "vaultHeads";

const opened = (): Promise<IDBDatabase> =>
  new Promise((resolve, reject) => {
    const request = indexedDB.open(dbName, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(storeName);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("indexedDB open failed"));
  });

const inStore = async <T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
  const db = await opened();
  try {
    return await new Promise<T>((resolve, reject) => {
      const request = run(db.transaction(storeName, mode).objectStore(storeName));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error("indexedDB request failed"));
    });
  } finally {
    db.close();
  }
};

export const loadSealKey = async (): Promise<CryptoKey | null> => {
  const found: unknown = await inStore("readonly", (store) => store.get(keyName));
  return found instanceof CryptoKey ? found : null;
};

export const createSealKey = async (): Promise<CryptoKey> => {
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  await inStore("readwrite", (store) => store.put(key, keyName));
  return key;
};

export const deleteSealKey = async (): Promise<void> => {
  await inStore("readwrite", (store) => store.delete(keyName));
};

export const loadLastServer = async (): Promise<string> => {
  const found: unknown = await inStore("readonly", (store) => store.get(serverName));
  return typeof found === "string" ? found : "";
};

export const saveLastServer = async (server: string): Promise<void> => {
  await inStore("readwrite", (store) => store.put(server, serverName));
};

// Null when there is no record yet, as opposed to an empty one.
export const loadKeyedAccounts = async (): Promise<readonly string[] | null> => {
  const found: unknown = await inStore("readonly", (store) => store.get(keyedAccountsName));
  return Array.isArray(found) ? found.filter((id): id is string => typeof id === "string") : null;
};

export const saveKeyedAccounts = async (ids: readonly string[]): Promise<void> => {
  await inStore("readwrite", (store) => store.put([...ids], keyedAccountsName));
};

export const loadEquivalentDomains = async (): Promise<unknown> =>
  inStore("readonly", (store) => store.get(equivalentDomainsName));

export const saveEquivalentDomains = async (groups: readonly (readonly string[])[]): Promise<void> => {
  await inStore("readwrite", (store) =>
    store.put(
      groups.map((group) => [...group]),
      equivalentDomainsName,
    ),
  );
};

export const loadVaultHeads = async (): Promise<Readonly<Record<string, unknown>> | "corrupt" | null> => {
  const found: unknown = await inStore("readonly", (store) => store.get(vaultHeadsName));
  if (found === undefined) {
    return null;
  }
  return typeof found === "object" && found !== null && !Array.isArray(found)
    ? (found as Readonly<Record<string, unknown>>)
    : "corrupt";
};

export const saveVaultHeads = async (heads: Readonly<Record<string, string>>): Promise<void> => {
  await inStore("readwrite", (store) => store.put({ ...heads }, vaultHeadsName));
};
