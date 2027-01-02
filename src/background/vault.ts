import type { Api, CommitPutItem, SignedIn, StoredItem, VaultStateSnapshot } from "../shared/api";
import { fromBase64, toBase64, type DeriveKeys } from "../shared/authKey";
import { deriveKeys, standardCost } from "../shared/deriveAuthKey";
import { t } from "../shared/i18n";
import { parseOtpSecret } from "../shared/totp";
import {
  err,
  matchModes,
  ok,
  type Connection,
  type Credentials,
  type EntryDetail,
  type EntrySummary,
  type MatchMode,
  type Result,
  type VaultHealth,
} from "../shared/types";
import { isEntry, itemString, openItem, sealItem, unwrapVaultKey, urlHostOf, type VaultItem } from "../shared/vaultCrypto";
import {
  buildManifest,
  constantTimeEquals,
  drawItemId,
  manifestToPin,
  pinsEqual,
  summarizeAlert,
  vaultIntegrityMaxSafeInt,
  vaultServerPinKey,
  verifyVaultIntegrity,
  wireItemDigest,
  type VaultIntegrityAlert,
  type VaultIntegrityPin,
} from "../shared/vaultIntegrity";
import { headPinStore, type HeadPinStore } from "./headPins";
import { clearOpenVault, loadOpenVault, saveOpenVault } from "./storage";

// The account's vault, opened in the worker (autobutler-org/quark#3459, #5355). The Quark stores the vault key
// wrapped under the login password's vaultWrapKey, every item as ciphertext, and an authenticated binary manifest;
// the worker unwraps the key with the password the user types, keeps it in storage.session, verifies the manifest
// and local head pin on every read, and commits encrypted updates atomically.

// Like the Quark app's VaultConfig.autoLockAfter: a vault left unused this long locks and forgets its key.
export const autoLockMs = 15 * 60_000;

const maxCommitRetries = 3;

export type NewEntry = Credentials & Readonly<{ name: string; url: string }>;

const folderIdOf = (item: VaultItem): number | null => (typeof item.folderId === "number" ? item.folderId : null);

// Missing or unknown matchMode (from an older or newer client) reads as baseDomain, matching the Quark app (#3207).
const matchModeOf = (item: VaultItem): MatchMode => {
  const value = item.matchMode;
  return typeof value === "string" && matchModes.some((mode) => mode === value) ? (value as MatchMode) : "baseDomain";
};

const summaryOf = (id: number, updatedAt: string, item: VaultItem): EntrySummary => {
  const url = itemString(item, "url");
  return {
    id,
    name: itemString(item, "name"),
    url,
    urlHost: urlHostOf(url),
    folderId: folderIdOf(item),
    updatedAt,
    matchMode: matchModeOf(item),
    hasTotp: parseOtpSecret(itemString(item, "totpSecret")) !== null,
  };
};

const detailOf = (id: number, item: VaultItem): EntryDetail => {
  const url = itemString(item, "url");
  return {
    id,
    name: itemString(item, "name"),
    url,
    urlHost: urlHostOf(url),
    matchMode: matchModeOf(item),
    username: itemString(item, "username"),
    password: itemString(item, "password"),
    totpSecret: itemString(item, "totpSecret"),
  };
};

// As the app's VaultItemData.toJson writes a new entry: kind and name always, other fields only when set.
const newItem = (entry: NewEntry): VaultItem =>
  Object.fromEntries(Object.entries({ kind: "entry", ...entry }).filter(([key, value]) => key === "name" || value !== ""));

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((byte, i) => byte === b[i]);

const pinKeyOf = (connection: Connection): string => connection.account ?? vaultServerPinKey(connection.server);

const storageErrorAlert = (servedCounter: number, servedWrittenAtMillis: number | null, candidatePin: VaultIntegrityPin): VaultIntegrityAlert => ({
  kind: "pinStorageError",
  manifestStripped: false,
  badManifest: false,
  missingCount: 0,
  alteredItemIds: [],
  unexpectedItemIds: [],
  servedCounter,
  pinnedCounter: null,
  servedWrittenAtMillis,
  pinnedWrittenAtMillis: null,
  candidatePin,
});

const deduplicateValidItems = (items: readonly StoredItem[]): readonly StoredItem[] => {
  const byId = new Map<number, StoredItem>();
  for (const item of items) {
    if (
      !byId.has(item.id) &&
      Number.isSafeInteger(item.id) &&
      item.id >= 1 &&
      item.id <= vaultIntegrityMaxSafeInt &&
      wireItemDigest(item) !== null
    ) {
      byId.set(item.id, item);
    }
  }
  return [...byId.values()];
};

export const createVault = (
  api: Api,
  derive: DeriveKeys = deriveKeys,
  now: () => number = Date.now,
  pins: HeadPinStore = headPinStore,
) => {
  let lastAlert: VaultIntegrityAlert | null = null;
  let lastUnopenableCount = 0;

  const resetHealth = (): void => {
    lastAlert = null;
    lastUnopenableCount = 0;
  };

  // The open key for this server, or null when locked. Only a user's action (`touch`) restarts the auto-lock; a
  // page asking what matches it does not.
  const openKey = async (server: string, touch: boolean): Promise<Uint8Array | null> => {
    const open = await loadOpenVault();
    if (open === null || open.server !== server) {
      resetHealth();
      return null;
    }
    if (now() - open.usedAt >= autoLockMs) {
      resetHealth();
      await clearOpenVault();
      return null;
    }
    if (touch) {
      await saveOpenVault({ ...open, usedAt: now() });
    }
    return fromBase64(open.key);
  };

  const withKey = async <T>(connection: Connection, touch: boolean, run: (key: Uint8Array) => Promise<Result<T>>): Promise<Result<T>> => {
    const key = await openKey(connection.server, touch);
    return key === null ? err({ kind: "locked" }) : run(key);
  };

  const openEntry = (stored: StoredItem, key: Uint8Array): VaultItem | null => {
    const item = openItem(stored, key);
    return item !== null && isEntry(item) ? item : null;
  };

  const decryptSnapshot = (items: readonly StoredItem[], key: Uint8Array): readonly EntrySummary[] => {
    const summaries: EntrySummary[] = [];
    let unopenableCount = 0;
    for (const stored of items) {
      const opened = openItem(stored, key);
      if (opened === null) {
        unopenableCount += 1;
        continue;
      }
      if (isEntry(opened)) {
        summaries.push(summaryOf(stored.id, stored.updatedAt, opened));
      }
    }
    lastUnopenableCount = unopenableCount;
    return summaries;
  };

  const syncState = async (
    connection: Connection,
    key: Uint8Array,
    allowBootstrapRetry = true,
  ): Promise<Result<Readonly<{ state: VaultStateSnapshot; alert: VaultIntegrityAlert | null }>>> => {
    const loaded = await api.vaultState(connection);
    if (!loaded.ok) {
      return loaded;
    }
    const pinKey = pinKeyOf(connection);
    const pinResult = await pins.read(pinKey);
    const check = verifyVaultIntegrity({ vaultKey: key, state: loaded.value, pinResult });

    switch (check.status) {
      case "verified": {
        const alreadySaved = pinResult.status === "present" && pinsEqual(pinResult.pin, check.nextPin);
        if (!alreadySaved && !(await pins.write(pinKey, check.nextPin))) {
          const alert = storageErrorAlert(check.manifest.counter, check.manifest.writtenAtMillis, check.nextPin);
          lastAlert = alert;
          return ok({ state: loaded.value, alert });
        }
        lastAlert = null;
        return ok({ state: loaded.value, alert: null });
      }
      case "needsBootstrap": {
        const manifest = buildManifest({
          vaultKey: key,
          counter: 1,
          writtenAtMillis: now(),
          items: loaded.value.items,
        });
        const committed = await api.commitVault(connection, {
          expectedCounter: 0,
          manifest: toBase64(manifest.rawBytes),
        });
        if (!committed.ok) {
          return committed;
        }
        if (!committed.value.committed) {
          return allowBootstrapRetry
            ? syncState(connection, key, false)
            : err({ kind: "refused", reason: t("errorVaultConflict") });
        }
        const nextPin = manifestToPin(manifest);
        const nextState: VaultStateSnapshot = {
          counter: committed.value.counter,
          manifest: manifest.rawBytes,
          items: loaded.value.items,
        };
        if (!(await pins.write(pinKey, nextPin))) {
          const alert = storageErrorAlert(committed.value.counter, manifest.writtenAtMillis, nextPin);
          lastAlert = alert;
          return ok({ state: nextState, alert });
        }
        lastAlert = null;
        return ok({ state: nextState, alert: null });
      }
      case "alert":
        lastAlert = check.alert;
        return ok({ state: loaded.value, alert: check.alert });
    }
  };

  let inflightSync: Promise<Result<Readonly<{ state: VaultStateSnapshot; alert: VaultIntegrityAlert | null }>>> | null = null;

  const sharedSyncState = (
    connection: Connection,
    key: Uint8Array,
  ): Promise<Result<Readonly<{ state: VaultStateSnapshot; alert: VaultIntegrityAlert | null }>>> => {
    inflightSync ??= syncState(connection, key).finally(() => {
      inflightSync = null;
    });
    return inflightSync;
  };

  const commitMutation = async <T>(
    connection: Connection,
    key: Uint8Array,
    prepare: (
      state: VaultStateSnapshot,
      attempt: number,
    ) => Result<Readonly<{ put: CommitPutItem; result: T; conflictId?: number; baselineDigest?: Uint8Array | null }>>,
  ): Promise<Result<T>> => {
    const pinKey = pinKeyOf(connection);
    const loaded = await api.vaultState(connection);
    if (!loaded.ok) {
      return loaded;
    }
    const pinResult = await pins.read(pinKey);
    const check = verifyVaultIntegrity({ vaultKey: key, state: loaded.value, pinResult });
    if (check.status === "alert") {
      lastAlert = check.alert;
      decryptSnapshot(loaded.value.items, key);
      return err({ kind: "refused", reason: t("errorVaultWritesPaused") });
    }
    if (check.status === "verified") {
      const alreadySaved = pinResult.status === "present" && pinsEqual(pinResult.pin, check.nextPin);
      if (!alreadySaved && !(await pins.write(pinKey, check.nextPin))) {
        lastAlert = storageErrorAlert(check.manifest.counter, check.manifest.writtenAtMillis, check.nextPin);
        return err({ kind: "refused", reason: t("errorVaultPinStorageFailed") });
      }
    }

    let currentState = loaded.value;
    let baselineDigest: Uint8Array | null | undefined;
    let conflictId: number | undefined;
    let cachedPut: CommitPutItem | undefined;
    let cachedResult: T | undefined;

    for (let attempt = 0; attempt <= maxCommitRetries; attempt += 1) {
      if (cachedPut === undefined || (conflictId === undefined && currentState.items.some((i) => i.id === cachedPut?.id))) {
        const prepared = prepare(currentState, attempt);
        if (!prepared.ok) {
          return prepared;
        }
        cachedPut = prepared.value.put;
        cachedResult = prepared.value.result;
        conflictId = prepared.value.conflictId;
        baselineDigest = prepared.value.baselineDigest;
      }

      const putItem = cachedPut;
      const nextItems = [...currentState.items.filter((item) => item.id !== putItem.id), { ...putItem, updatedAt: "" }];
      const manifest = buildManifest({
        vaultKey: key,
        counter: currentState.counter + 1,
        writtenAtMillis: now(),
        items: nextItems,
      });

      const committed = await api.commitVault(connection, {
        expectedCounter: currentState.counter,
        manifest: toBase64(manifest.rawBytes),
        put: [putItem],
      });
      if (!committed.ok) {
        return committed;
      }
      if (committed.value.committed) {
        const nextPin = manifestToPin(manifest);
        if (!(await pins.write(pinKey, nextPin))) {
          lastAlert = storageErrorAlert(committed.value.counter, manifest.writtenAtMillis, nextPin);
          return err({ kind: "refused", reason: t("errorVaultPinStorageFailed") });
        }
        lastAlert = null;
        return ok(cachedResult as T);
      }

      if (attempt >= maxCommitRetries) {
        return err({ kind: "refused", reason: t("errorVaultConflict") });
      }

      const refreshed = await api.vaultState(connection);
      if (!refreshed.ok) {
        return refreshed;
      }
      const refreshedPin = await pins.read(pinKey);
      const recheck = verifyVaultIntegrity({ vaultKey: key, state: refreshed.value, pinResult: refreshedPin });
      if (recheck.status === "alert") {
        lastAlert = recheck.alert;
        decryptSnapshot(refreshed.value.items, key);
        return err({ kind: "refused", reason: t("errorVaultWritesPaused") });
      }
      if (recheck.status === "verified" && !(await pins.write(pinKey, recheck.nextPin))) {
        lastAlert = storageErrorAlert(recheck.manifest.counter, recheck.manifest.writtenAtMillis, recheck.nextPin);
        return err({ kind: "refused", reason: t("errorVaultPinStorageFailed") });
      }

      if (conflictId !== undefined) {
        const currentTarget = refreshed.value.items.find((item) => item.id === conflictId);
        const currentDigest = currentTarget === undefined ? null : wireItemDigest(currentTarget);
        if (
          baselineDigest === null ||
          baselineDigest === undefined ||
          currentDigest === null ||
          !constantTimeEquals(baselineDigest, currentDigest)
        ) {
          decryptSnapshot(refreshed.value.items, key);
          return err({ kind: "refused", reason: t("errorVaultConflict") });
        }
      }

      currentState = refreshed.value;
    }

    return err({ kind: "refused", reason: t("errorVaultConflict") });
  };

  return {
    isOpen: async (server: string, touch = false): Promise<boolean> => (await openKey(server, touch)) !== null,

    hasAlert: (): boolean => lastAlert !== null,

    health: (): VaultHealth => ({
      alert: lastAlert === null ? null : summarizeAlert(lastAlert),
      unopenableCount: lastUnopenableCount,
    }),

    resetHealth,

    // Opens the vault with the login password. A sign-in that just derived the vault wrap key over the same salt
    // and cost hands it over in `signedIn`, so connecting costs one Argon2id run, not two.
    unlock: async (connection: Connection, password: string, signedIn?: SignedIn): Promise<Result<null>> => {
      const wrapped = await api.vaultKey(connection);
      if (!wrapped.ok) {
        return wrapped;
      }
      const { salt, cost } = wrapped.value;
      const reuse =
        signedIn !== undefined &&
        sameBytes(signedIn.salt, salt) &&
        cost.opsLimit === standardCost.opsLimit &&
        cost.memLimit === standardCost.memLimit;
      const wrapKey = reuse ? signedIn.vaultWrapKey : (await derive(password, salt, cost)).vaultWrapKey;
      const key = unwrapVaultKey(wrapped.value.wrapped, wrapKey);
      wrapKey.fill(0);
      if (key === null) {
        return err({ kind: "wrongPassword" });
      }
      resetHealth();
      await saveOpenVault({ server: connection.server, key: toBase64(key), usedAt: now() });
      key.fill(0);
      return ok(null);
    },

    lock: async (): Promise<void> => {
      resetHealth();
      await clearOpenVault();
    },

    // Every readable entry, decrypted, without its secrets. Items that fail to decrypt or use a newer layout are
    // counted in health().unopenableCount rather than silently dropped.
    entries: (connection: Connection, touch: boolean): Promise<Result<readonly EntrySummary[]>> =>
      withKey(connection, touch, async (key) => {
        const synced = await sharedSyncState(connection, key);
        if (!synced.ok) {
          return synced;
        }
        return ok(decryptSnapshot(synced.value.state.items, key));
      }),

    // One entry with its secrets, fetched from a verified /vault/state snapshot and never cached. Autofill callers
    // pass allowWhenAlerted = false (default) to fail closed; popup copy passes allowWhenAlerted = true.
    entry: (
      connection: Connection,
      id: number,
      options: Readonly<{ allowWhenAlerted?: boolean }> = {},
    ): Promise<Result<EntryDetail>> =>
      withKey(connection, true, async (key) => {
        const synced = await sharedSyncState(connection, key);
        if (!synced.ok) {
          return synced;
        }
        decryptSnapshot(synced.value.state.items, key);
        if (synced.value.alert !== null && !options.allowWhenAlerted) {
          return err({ kind: "refused", reason: t("errorVaultAutofillPaused") });
        }
        const stored = synced.value.state.items.find((candidate) => candidate.id === id);
        const item = stored === undefined ? null : openEntry(stored, key);
        return item === null ? err({ kind: "notFound" }) : ok(detailOf(id, item));
      }),

    create: (connection: Connection, entry: NewEntry): Promise<Result<number>> =>
      withKey(connection, true, (key) =>
        commitMutation(connection, key, (state) => {
          const taken = new Set(state.items.map((item) => item.id));
          const id = drawItemId(taken);
          return ok({ put: { id, ...sealItem(newItem(entry), key) }, result: id });
        }),
      ),

    // Rewrites the whole item with only the password changed, so its notes, custom fields, folder, androidApps and
    // any field a newer app adds stay.
    replacePassword: (connection: Connection, id: number, password: string): Promise<Result<null>> =>
      withKey(connection, true, (key) =>
        commitMutation(connection, key, (state) => {
          const target = state.items.find((candidate) => candidate.id === id);
          const item = target === undefined ? null : openEntry(target, key);
          if (target === undefined || item === null) {
            return err({ kind: "notFound" });
          }
          return ok({
            put: { id, ...sealItem({ ...item, password }, key) },
            result: null,
            conflictId: id,
            baselineDigest: wireItemDigest(target),
          });
        }),
      ),

    confirmIntegrity: (connection: Connection, expectedToken: string): Promise<Result<null>> =>
      withKey(connection, true, async (key) => {
        const pinKey = pinKeyOf(connection);
        const loaded = await api.vaultState(connection);
        if (!loaded.ok) {
          return loaded;
        }
        const pinResult = await pins.read(pinKey);
        const check = verifyVaultIntegrity({ vaultKey: key, state: loaded.value, pinResult });
        if (check.status === "verified") {
          if (!(await pins.write(pinKey, check.nextPin))) {
            return err({ kind: "refused", reason: t("errorVaultPinStorageFailed") });
          }
          lastAlert = null;
          decryptSnapshot(loaded.value.items, key);
          return ok(null);
        }
        if (check.status === "needsBootstrap") {
          const bootstrapped = await syncState(connection, key);
          return bootstrapped.ok ? ok(null) : bootstrapped;
        }
        const { alert } = check;
        lastAlert = alert;
        decryptSnapshot(loaded.value.items, key);
        if (summarizeAlert(alert).token !== expectedToken) {
          return err({ kind: "refused", reason: t("errorVaultIntegrityChanged") });
        }
        if (alert.kind === "pinStorageError") {
          return err({ kind: "refused", reason: t("errorVaultPinStorageFailed") });
        }
        if (alert.candidatePin !== null) {
          if (!(await pins.write(pinKey, alert.candidatePin))) {
            return err({ kind: "refused", reason: t("errorVaultPinStorageFailed") });
          }
          lastAlert = null;
          return ok(null);
        }
        const expectedCounter = Math.max(0, loaded.value.counter);
        const cleanItems = deduplicateValidItems(loaded.value.items);
        const manifest = buildManifest({
          vaultKey: key,
          counter: expectedCounter + 1,
          writtenAtMillis: now(),
          items: cleanItems,
        });
        const committed = await api.commitVault(connection, {
          expectedCounter,
          manifest: toBase64(manifest.rawBytes),
        });
        if (!committed.ok) {
          return committed;
        }
        if (!committed.value.committed) {
          return err({ kind: "refused", reason: t("errorVaultIntegrityChanged") });
        }
        if (!(await pins.write(pinKey, manifestToPin(manifest)))) {
          return err({ kind: "refused", reason: t("errorVaultPinStorageFailed") });
        }
        lastAlert = null;
        return ok(null);
      }),
  };
};

export type Vault = ReturnType<typeof createVault>;
