import { fromBase64, type DeriveKeys, type KdfCost, type UpgradeLedger } from "./authKey";
import { deriveKeys, standardCost } from "./deriveAuthKey";
import { extensionTooOld, legacyAgain, legacyInsecure, legacyUpgradeNeeded, quarkTooOld } from "./errors";
import { httpOrigin, serverTransport } from "./host";
import { err, ok, type ApiError, type Connection, type Result } from "./types";
import type { SealedItem } from "./vaultCrypto";

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

type Method = "GET" | "POST";

type Request = Readonly<{
  method: Method;
  path: string;
  body?: unknown;
}>;

type Failure = Readonly<{ status: number; message: string; state: string; code?: string; counter?: unknown }>;

const readJson = async (response: Response): Promise<unknown> => {
  const text = await response.text();
  if (text === "") {
    return null;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
};

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;

const stringField = (value: unknown, key: string): string => {
  const found = field(value, key);
  return typeof found === "string" ? found : "";
};

export const toApiError = ({ status, message }: Failure): ApiError => {
  switch (status) {
    case 401:
      return { kind: "signedOut" };
    case 404:
      return { kind: "notFound" };
    case 426:
      return { kind: "refused", reason: extensionTooOld() };
    case 429:
      return { kind: "rateLimited" };
    default:
      return { kind: "server", status, message };
  }
};

// The answer has to come from the origin that was asked. A redirect is never followed, even to the same origin:
// fetch would resend the method and body (a 307 or 308 keeps both) to wherever Location points, so a password
// could reach another server before any check here ran (#144). The origin check catches a fetch that followed
// one anyway. A Response built in memory has no url, so it has no origin to compare.
const answeredFrom = (requested: string, response: Response): string | null => {
  if (response.url === "") {
    return response.redirected ? "" : null;
  }
  const origin = new URL(response.url).origin;
  return !response.redirected && origin === new URL(requested).origin ? null : origin;
};

const send =
  (fetchFn: FetchFn) =>
  async (server: string, token: string | null, request: Request): Promise<Result<unknown, Failure | ApiError>> => {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (token !== null) {
      headers["Authorization"] = `Bearer ${token}`;
    }
    if (request.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    try {
      const url = `${server}/api/v1${request.path}`;
      const response = await fetchFn(url, {
        method: request.method,
        headers,
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
        ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
      });
      const elsewhere = answeredFrom(url, response);
      if (elsewhere !== null) {
        return err({ kind: "network", message: `the answer came from ${elsewhere || "a redirect"}, not ${new URL(url).origin}` });
      }
      const payload = await readJson(response);
      return response.ok
        ? ok(payload)
        : err({
            status: response.status,
            message: stringField(payload, "error"),
            state: stringField(payload, "status"),
            code: stringField(payload, "code"),
            counter: field(payload, "counter"),
          });
    } catch (cause) {
      return err({ kind: "network", message: cause instanceof Error ? cause.message : String(cause) });
    }
  };

const isFailure = (error: Failure | ApiError): error is Failure => "status" in error && !("kind" in error);

const normalizeError = (error: Failure | ApiError): ApiError => (isFailure(error) ? toApiError(error) : error);

const mapResult = <T>(result: Result<unknown, Failure | ApiError>, decode: (payload: unknown) => T): Result<T> =>
  result.ok ? ok(decode(result.value)) : err(normalizeError(result.error));

// GET /vault/key: the account's vault key, wrapped under its login password's vaultWrapKey. The phrase wrap beside
// it is for the app's account recovery and isn't read here.
export type WrappedKey = Readonly<{ wrapped: Uint8Array; salt: Uint8Array; cost: KdfCost }>;

export type StoredItem = SealedItem & Readonly<{ id: number; updatedAt: string }>;

export type VaultStateSnapshot = Readonly<{
  counter: number;
  manifest: Uint8Array | "invalid" | null;
  items: readonly StoredItem[];
}>;

export type CommitPutItem = SealedItem & Readonly<{ id: number }>;

export type VaultCommitRequest = Readonly<{
  expectedCounter: number;
  manifest: string;
  put?: readonly CommitPutItem[];
  delete?: readonly number[];
}>;

export type VaultCommitOutcome =
  | Readonly<{ committed: true; counter: number }>
  | Readonly<{ committed: false; currentCounter: number }>;

// The Argon2id cost a wrap may ask for, the bounds the Quark's vaultutil.ValidateKey enforces (autobutler-org/quark#3648).
// The floor is the app's KdfParams.standard: a tampered Quark that lowered it would have the password guessed
// cheaply offline. The ceiling keeps an unlock from hanging the worker or running it out of memory.
export const kdfCostBounds = {
  opsLimit: { min: standardCost.opsLimit, max: 10 },
  memLimit: { min: standardCost.memLimit, max: 1 << 30 },
} as const;

const within = (value: unknown, bounds: Readonly<{ min: number; max: number }>): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= bounds.min && value <= bounds.max;

type ReadKey = Readonly<{ key: WrappedKey }> | Readonly<{ problem: string }>;

const asWrappedKey = (value: unknown): ReadKey => {
  const wrapped = fromBase64(stringField(value, "wrappedByPassword"));
  const salt = fromBase64(stringField(value, "saltPw"));
  const params = field(value, "kdfParams");
  const [opsLimit, memLimit] = [field(params, "opsLimit"), field(params, "memLimit")];
  if (wrapped === null || salt === null || typeof opsLimit !== "number" || typeof memLimit !== "number") {
    return { problem: "unreadable vault key" };
  }
  // Refused, never derived with (quark-project #233).
  if (!within(opsLimit, kdfCostBounds.opsLimit) || !within(memLimit, kdfCostBounds.memLimit)) {
    return { problem: "vault key cost out of bounds" };
  }
  return { key: { wrapped, salt, cost: { opsLimit, memLimit } } };
};

const asStoredItem = (value: unknown): StoredItem => ({
  id: Number(field(value, "id")),
  ciphertext: stringField(value, "ciphertext"),
  nonce: stringField(value, "nonce"),
  formatVersion: Number(field(value, "formatVersion")),
  updatedAt: stringField(value, "updatedAt"),
});

const asVaultState = (payload: unknown): VaultStateSnapshot | null => {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    return null;
  }
  const rawCounter = field(payload, "counter");
  const counter =
    typeof rawCounter === "number" && Number.isSafeInteger(rawCounter) && rawCounter >= 0 ? rawCounter : -1;
  const rawManifest = field(payload, "manifest");
  const rawItems = field(payload, "items");
  const itemsValid = rawItems === null || rawItems === undefined || Array.isArray(rawItems);
  const manifest: Uint8Array | "invalid" | null = !itemsValid
    ? "invalid"
    : rawManifest === null
      ? null
      : typeof rawManifest === "string" && rawManifest.length > 0
        ? (fromBase64(rawManifest) ?? "invalid")
        : "invalid";
  return {
    counter,
    manifest,
    items: Array.isArray(rawItems) ? rawItems.map(asStoredItem) : [],
  };
};

export type ThemeSettings = Readonly<{ themeColor: string }>;

const asThemeSettings = (payload: unknown): Result<ThemeSettings> =>
  typeof payload === "object" && payload !== null && !Array.isArray(payload)
    ? ok({ themeColor: stringField(payload, "themeColor") })
    : err({ kind: "server", status: 200, message: "unreadable settings" });

// What a sign-in leaves the worker: the session token, and the vault wrap key the same Argon2id run derived, which
// opens the vault right away when it was wrapped over the same salt and cost (src/background/vault.ts).
export type SignedIn = Readonly<{ token: string; salt: Uint8Array; vaultWrapKey: Uint8Array }>;

type AuthSalt = Readonly<{ salt: Uint8Array; legacy: boolean }>;

export const probeTimeoutMs = 3_000;

const isAuthStatus = (payload: unknown): boolean => typeof field(payload, "setup") === "boolean";

// GET /auth/salt answers 401 or 404 on a Quark from before auth keys, or 200
// with its web app's index.html before setup, so anything without a salt in it
// means the Quark is too old to take an auth key.
const asAuthSalt = (payload: unknown): AuthSalt | null => {
  const salt = field(payload, "salt");
  const bytes = typeof salt === "string" ? fromBase64(salt) : null;
  return bytes === null ? null : { salt: bytes, legacy: field(payload, "legacy") === true };
};

// The worker passes the ledger in src/background/keyedAccounts.ts.
export const createApi = (fetchFn: FetchFn, ledger: UpgradeLedger, derive: DeriveKeys = deriveKeys) => {
  const request = send(fetchFn);
  const authed = (connection: Connection, req: Request) => request(connection.server, connection.token, req);

  // One legacy sign-in at a time, from the record check to recording the key. Otherwise a second sign-in, with a
  // consent of its own from a second submit, passes the check before the first records the account, and the
  // password goes out twice (#140).
  let upgrading: Promise<unknown> = Promise.resolve();
  const oneUpgrade = <T>(run: () => Promise<T>): Promise<T> => {
    const next = upgrading.then(run);
    upgrading = next.catch(() => undefined);
    return next;
  };

  const signIn = async (
    server: string,
    username: string,
    password: string,
    salt: AuthSalt,
    totpCode?: string,
  ): Promise<Result<SignedIn>> => {
    const { authKey, vaultWrapKey } = await derive(password, salt.salt);
    const code = totpCode?.trim() ?? "";
    const result = await request(server, null, {
      method: "POST",
      path: "/auth/login",
      body: {
        username,
        ...(salt.legacy ? { password } : {}),
        authKey,
        ...(code === "" ? {} : { totpCode: code }),
      },
    });
    if (result.ok) {
      const token = stringField(result.value, "token");
      if (token === "") {
        return err({ kind: "server", status: 200, message: "no token in response" });
      }
      await ledger.markKeyed(server, username);
      return ok({ token, salt: salt.salt, vaultWrapKey });
    }
    if (isFailure(result.error) && result.error.status === 401) {
      if (result.error.code === "totp_required") {
        return err({ kind: "totpRequired" });
      }
      if (result.error.code === "invalid_totp_code") {
        return err({ kind: "invalidTotpCode" });
      }
      return err({ kind: "badCredentials" });
    }
    if (isFailure(result.error) && result.error.status === 403) {
      return err({ kind: "accountRefused", status: result.error.state });
    }
    return err(normalizeError(result.error));
  };

  const upgrade = async (
    server: string,
    username: string,
    password: string,
    salt: AuthSalt,
    totpCode?: string,
  ): Promise<Result<SignedIn>> => {
    if (await ledger.hasKey(server, username)) {
      return err({ kind: "refused", reason: legacyAgain(server) });
    }
    if (!(await ledger.takeConsent(server, username))) {
      return err({ kind: "refused", reason: legacyUpgradeNeeded(server), legacyUpgrade: { server, username } });
    }
    return signIn(server, username, password, salt, totpCode);
  };

  return {
    // GET /auth/status needs no session and answers JSON with a boolean `setup` on a Quark. Used only
    // while not connected to see whether the active tab's origin can be offered on the connect form (#236).
    isQuark: async (origin: string, timeoutMs = probeTimeoutMs): Promise<boolean> => {
      const server = httpOrigin(origin);
      if (server === "") {
        return false;
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const url = `${server}/api/v1/auth/status`;
        const response = await fetchFn(url, {
          method: "GET",
          headers: { Accept: "application/json" },
          credentials: "omit",
          cache: "no-store",
          redirect: "error",
          signal: controller.signal,
        });
        if (response.status !== 200 || answeredFrom(url, response) !== null) {
          return false;
        }
        return isAuthStatus(await readJson(response));
      } catch {
        return false;
      } finally {
        clearTimeout(timer);
      }
    },

    // Quark v0.47.0+ takes an auth key derived from the password, never the
    // password alone (autobutler-org/quark#2430). An account the Quark marks
    // legacy has no auth key yet, so it is sent the password beside the key
    // once, which moves it to the key. Only the server says an account is
    // legacy, so that password goes out only over https or loopback, only on
    // the user's consent from the connect form, and never for an account this
    // extension has seen sign in with a key (docs/legacy-upgrade.md).
    login: async (server: string, username: string, password: string, totpCode?: string): Promise<Result<SignedIn>> => {
      const saltReply = await request(server, null, {
        method: "GET",
        path: `/auth/salt?${new URLSearchParams({ username })}`,
      });
      if (!saltReply.ok && !(isFailure(saltReply.error) && [401, 404].includes(saltReply.error.status))) {
        return err(normalizeError(saltReply.error));
      }
      const salt = saltReply.ok ? asAuthSalt(saltReply.value) : null;
      if (salt === null) {
        return err({ kind: "refused", reason: quarkTooOld() });
      }
      if (!salt.legacy) {
        return signIn(server, username, password, salt, totpCode);
      }
      if (serverTransport(server) === "insecure") {
        return err({ kind: "refused", reason: legacyInsecure(server) });
      }
      return oneUpgrade(() => upgrade(server, username, password, salt, totpCode));
    },

    logout: async (connection: Connection): Promise<Result<null>> =>
      mapResult(await authed(connection, { method: "POST", path: "/auth/logout" }), () => null),

    // The per-account vault (autobutler-org/quark#3459). The Quark holds only the wrapped key and ciphertext; every
    // route answers for the signed-in account alone, and another account's item is a 404 like a missing one.
    vaultKey: async (connection: Connection): Promise<Result<WrappedKey>> => {
      const result = await authed(connection, { method: "GET", path: "/vault/key" });
      if (!result.ok) {
        return isFailure(result.error) && result.error.status === 404 ? err({ kind: "notInitialized" }) : err(normalizeError(result.error));
      }
      const read = asWrappedKey(result.value);
      return "key" in read ? ok(read.key) : err({ kind: "server", status: 200, message: read.problem });
    },

    // Atomic vault snapshot (autobutler-org/quark#5355): compare-and-swap counter, authenticated manifest, and items.
    vaultState: async (connection: Connection): Promise<Result<VaultStateSnapshot>> => {
      const result = await authed(connection, { method: "GET", path: "/vault/state" });
      if (!result.ok) {
        return isFailure(result.error) && result.error.status === 404 ? err({ kind: "notInitialized" }) : err(normalizeError(result.error));
      }
      const snapshot = asVaultState(result.value);
      return snapshot === null ? err({ kind: "server", status: 200, message: "unreadable vault state" }) : ok(snapshot);
    },

    // Atomic vault commit (autobutler-org/quark#5355): applies puts/deletes and advances the manifest counter under CAS.
    commitVault: async (connection: Connection, commit: VaultCommitRequest): Promise<Result<VaultCommitOutcome>> => {
      const result = await authed(connection, { method: "POST", path: "/vault/commit", body: commit });
      if (!result.ok) {
        if (isFailure(result.error) && result.error.status === 409) {
          const currentCounter = result.error.counter;
          return typeof currentCounter === "number" && Number.isSafeInteger(currentCounter) && currentCounter >= 0
            ? ok({ committed: false, currentCounter })
            : err({ kind: "notInitialized" });
        }
        return err(normalizeError(result.error));
      }
      const committedCounter = field(result.value, "counter");
      return typeof committedCounter === "number" && Number.isSafeInteger(committedCounter) && committedCounter >= 1
        ? ok({ committed: true, counter: committedCounter })
        : err({ kind: "server", status: 200, message: "invalid commit counter" });
    },

    publicSettings: async (server: string): Promise<Result<ThemeSettings>> => {
      const result = await request(server, null, { method: "GET", path: "/settings/public" });
      return result.ok ? asThemeSettings(result.value) : err(normalizeError(result.error));
    },

    mySettings: async (connection: Connection): Promise<Result<ThemeSettings>> => {
      const result = await authed(connection, { method: "GET", path: "/settings/me" });
      return result.ok ? asThemeSettings(result.value) : err(normalizeError(result.error));
    },
  };
};

export type Api = ReturnType<typeof createApi>;
