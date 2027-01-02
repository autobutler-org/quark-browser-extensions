import { createHmac, randomBytes } from "node:crypto";
import http from "node:http";
import { listen } from "./listen.ts";
import type { Target } from "./quark.ts";
import { legacy } from "./seed.ts";
import { generateTotpSecret, verifyTotp } from "./totp.ts";

// An offline stand-in for `quark serve --insecure`, covering the /api/v1 routes
// the extension and the seed call. It follows the real server where the
// extension's behaviour depends on it, and the e2e contract tests run against
// both: a raw password with no auth key is refused with 426 at setup and login,
// a legacy account upgrades once with the password beside the key, an account
// with two-factor sign-in challenges for a 6-digit TOTP code with replay
// checks (#235), each account has its own vault of ciphertext (quark#3459), and
// /vault/state + /vault/commit store and compare-and-swap the opaque manifest
// (quark#5355).

type Totp = { secret: string; enabled: boolean; lastUsedStep: number };
type Account = {
  salt: string;
  authKey: string | null;
  password: string | null;
  isAdmin: boolean;
  totp: Totp | null;
  themeColor: string;
};
type Item = {
  id: number;
  ciphertext: unknown;
  nonce: unknown;
  formatVersion: unknown;
  createdAt: string;
  updatedAt: string;
};
type ManifestState = { counter: number; manifest: string | null };

const maxManifestBytes = 1 << 20;
const maxCommitOps = 250;
const maxSafeItemId = Number.MAX_SAFE_INTEGER;

const validThemeColorShape = (value: string): boolean =>
  value === "" || /^[a-z][a-z0-9-]{0,31}$/.test(value) || /^#[0-9a-f]{6}$/.test(value);

const json = (res: http.ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
  res.end(JSON.stringify(body));
};

type Body = Record<string, unknown> &
  Readonly<{ username: string; authKey?: unknown; password?: unknown }>;

const readBody = (req: http.IncomingMessage): Promise<Body | null> =>
  new Promise((resolve) => {
    let data = "";
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => {
      try {
        resolve(data ? (JSON.parse(data) as Body) : ({} as Body));
      } catch {
        resolve(null);
      }
    });
  });

const tooOld = { error: "This version of the app is too old for this Quark. Update the app to continue." };

const validItemId = (id: unknown): id is number =>
  typeof id === "number" && Number.isSafeInteger(id) && id >= 1 && id <= maxSafeItemId;

const randomItemId = (taken: ReadonlyMap<number, Item>): number => {
  for (;;) {
    const bytes = randomBytes(7);
    const high21 = ((bytes[0]! & 0x1f) << 16) | (bytes[1]! << 8) | bytes[2]!;
    const low32 = ((bytes[3]! << 24) | (bytes[4]! << 16) | (bytes[5]! << 8) | bytes[6]!) >>> 0;
    const id = high21 * 0x100000000 + low32;
    if (id >= 1 && id <= maxSafeItemId && !taken.has(id)) {
      return id;
    }
  }
};

const validBase64Bytes = (value: unknown): Buffer | null => {
  if (typeof value !== "string" || value === "" || !/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length % 4 !== 0) {
    return null;
  }
  return Buffer.from(value, "base64");
};

const validSealedFields = (fields: Record<string, unknown>): boolean => {
  const ciphertext = validBase64Bytes(fields.ciphertext);
  const nonce = validBase64Bytes(fields.nonce);
  return (
    ciphertext !== null &&
    ciphertext.length > 0 &&
    nonce !== null &&
    nonce.length > 0 &&
    nonce.length <= 64 &&
    typeof fields.formatVersion === "number" &&
    Number.isSafeInteger(fields.formatVersion) &&
    fields.formatVersion >= 1
  );
};

export const startMockQuark = async (port?: number): Promise<Target> => {
  const saltSecret = randomBytes(32);
  const accounts = new Map<string, Account>();
  const tokens = new Map<string, string>();
  const keys = new Map<string, Record<string, unknown>>();
  const manifests = new Map<string, ManifestState>();
  const itemsByUser = new Map<string, Map<number, Item>>();
  let publicThemeColor = "";

  const userItems = (username: string): Map<number, Item> => {
    let map = itemsByUser.get(username);
    if (map === undefined) {
      map = new Map();
      itemsByUser.set(username, map);
    }
    return map;
  };

  const saltFor = (name: string): string =>
    accounts.get(name)?.salt ?? createHmac("sha256", saltSecret).update(name).digest().subarray(0, 16).toString("base64");

  const issue = (username: string) => {
    const token = randomBytes(32).toString("hex");
    tokens.set(token, username);
    return token;
  };

  const route = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://mock");
    if (!url.pathname.startsWith("/api/v1/")) {
      return json(res, 404, { error: "not found" });
    }
    const path = url.pathname.slice("/api/v1".length);
    const method = req.method ?? "GET";
    const body = method === "GET" ? ({} as Body) : await readBody(req);
    if (body === null) return json(res, 400, { error: "invalid request body" });

    if (path === "/auth/status") return json(res, 200, { setup: accounts.size > 0 });
    if (path === "/settings/public" && method === "GET") {
      return json(res, 200, { themeColor: publicThemeColor, sharedScreens: false });
    }
    if (path === "/auth/salt" && method === "GET") {
      const requested = url.searchParams.get("username") ?? "";
      const account = accounts.get(requested);
      return json(res, 200, {
        salt: saltFor(requested),
        legacy: account !== undefined && account.authKey === null,
        legacyRecovery: account !== undefined,
      });
    }
    if (path === "/auth/setup" && method === "POST") {
      if (typeof body.authKey !== "string") return json(res, 426, tooOld);
      if (accounts.size > 0) return json(res, 400, { error: "setup already completed" });
      accounts.set(body.username, {
        salt: saltFor(body.username),
        authKey: body.authKey,
        password: null,
        isAdmin: true,
        totp: null,
        themeColor: "",
      });
      return json(res, 200, { message: "Setup complete.", token: issue(body.username) });
    }
    if (path === "/auth/login" && method === "POST") {
      if (typeof body.authKey !== "string") return json(res, 426, tooOld);
      const account = accounts.get(body.username);
      if (account === undefined) return json(res, 401, { error: "invalid credentials" });
      if (account.authKey === null) {
        if (body.password !== account.password) return json(res, 401, { error: "invalid credentials" });
        account.authKey = body.authKey;
        account.password = null;
      } else if (body.authKey !== account.authKey) {
        return json(res, 401, { error: "invalid credentials" });
      }
      if (account.totp?.enabled) {
        const totpCode = typeof body.totpCode === "string" ? body.totpCode.trim() : "";
        if (totpCode === "") {
          return json(res, 401, { error: "authenticator code required", code: "totp_required", totpRequired: true });
        }
        const step = verifyTotp(account.totp.secret, totpCode);
        if (step === null || step <= account.totp.lastUsedStep) {
          return json(res, 401, { error: "invalid authenticator code", code: "invalid_totp_code" });
        }
        account.totp.lastUsedStep = step;
      }
      return json(res, 200, { token: issue(body.username), legacyRecovery: true });
    }

    const token = (req.headers.authorization ?? "").replace(/^Bearer /, "");
    if (!tokens.has(token)) return json(res, 401, { error: "authentication required" });

    if (path === "/auth/logout" && method === "POST") {
      tokens.delete(token);
      return json(res, 200, { message: "Logged out" });
    }
    const username = tokens.get(token)!;
    const now = new Date().toISOString();
    if (path === "/settings/me" && method === "GET") {
      return json(res, 200, { themeColor: accounts.get(username)?.themeColor ?? "" });
    }
    if (path === "/settings/me" && method === "PUT") {
      const account = accounts.get(username)!;
      const nextTheme = body.themeColor === undefined ? "" : body.themeColor;
      if (typeof nextTheme !== "string" || !validThemeColorShape(nextTheme)) {
        return json(res, 400, { error: "invalid settings" });
      }
      account.themeColor = nextTheme;
      return json(res, 200, { themeColor: account.themeColor });
    }
    if (path === "/settings/theme-color" && method === "PUT") {
      if (!accounts.get(username)?.isAdmin) return json(res, 403, { error: "admin access required" });
      if (typeof body.themeColor !== "string" || !validThemeColorShape(body.themeColor)) {
        return json(res, 400, { error: "invalid themeColor" });
      }
      publicThemeColor = body.themeColor;
      return json(res, 200, { themeColor: publicThemeColor, sharedScreens: false });
    }
    if (path === "/admin/users" && method === "POST") {
      if (!accounts.get(username)?.isAdmin) return json(res, 403, { error: "admin access required" });
      if (typeof body.authKey !== "string") return json(res, 426, tooOld);
      if (accounts.has(body.username)) return json(res, 409, { error: "username already taken" });
      accounts.set(body.username, {
        salt: saltFor(body.username),
        authKey: body.authKey,
        password: null,
        isAdmin: false,
        totp: null,
        themeColor: "",
      });
      return json(res, 201, { username: body.username });
    }
    if (path === "/auth/totp" && method === "GET") {
      return json(res, 200, { enabled: accounts.get(username)?.totp?.enabled === true });
    }
    if (path === "/auth/totp/setup" && method === "POST") {
      const account = accounts.get(username)!;
      if (body.password !== account.authKey) return json(res, 403, { error: "incorrect password" });
      if (account.totp?.enabled) return json(res, 409, { error: "two-factor authentication is already enabled" });
      const secret = generateTotpSecret();
      account.totp = { secret, enabled: false, lastUsedStep: -1 };
      return json(res, 200, { secret, issuer: "Quark", accountName: username });
    }
    if (path === "/auth/totp/verify" && method === "POST") {
      const account = accounts.get(username)!;
      if (account.totp === null) return json(res, 400, { error: "no pending two-factor setup found" });
      if (account.totp.enabled) return json(res, 409, { error: "two-factor authentication is already enabled" });
      const step = typeof body.code === "string" ? verifyTotp(account.totp.secret, body.code) : null;
      if (step === null) return json(res, 400, { error: "invalid authenticator code" });
      account.totp.enabled = true;
      account.totp.lastUsedStep = step;
      return json(res, 200, { enabled: true, enabledAt: now });
    }
    if (path === "/vault" && method === "DELETE") {
      if (body.password !== accounts.get(username)?.authKey) return json(res, 403, { error: "not the login password" });
      keys.delete(username);
      manifests.delete(username);
      itemsByUser.delete(username);
      res.writeHead(204, { "Access-Control-Allow-Origin": "*" });
      return res.end();
    }
    if (path === "/vault/key" && method === "GET") {
      const key = keys.get(username);
      return key === undefined ? json(res, 404, { error: "this account has no vault yet" }) : json(res, 200, key);
    }
    if (path === "/vault/key" && method === "PUT") {
      if (body.password !== accounts.get(username)?.authKey) return json(res, 403, { error: "not the login password" });
      if (keys.has(username)) return json(res, 409, { error: "this account already has a vault" });
      const { password: _, ...key } = body;
      keys.set(username, { ...key, createdAt: now, updatedAt: now });
      manifests.set(username, { counter: 0, manifest: null });
      itemsByUser.set(username, new Map());
      return json(res, 201, keys.get(username));
    }
    if (path === "/vault/state" && method === "GET") {
      if (!keys.has(username)) return json(res, 404, { error: "this account has no vault yet" });
      const state = manifests.get(username) ?? { counter: 0, manifest: null };
      return json(res, 200, {
        counter: state.counter,
        manifest: state.manifest,
        items: [...userItems(username).values()],
      });
    }
    if (path === "/vault/commit" && method === "POST") {
      const expectedCounter = body.expectedCounter;
      const manifestBytes = validBase64Bytes(body.manifest);
      if (
        typeof expectedCounter !== "number" ||
        !Number.isSafeInteger(expectedCounter) ||
        expectedCounter < 0 ||
        manifestBytes === null ||
        manifestBytes.length === 0 ||
        manifestBytes.length > maxManifestBytes
      ) {
        return json(res, 400, { error: "vault manifest has the wrong size or shape" });
      }
      const puts = body.put === undefined ? [] : Array.isArray(body.put) ? (body.put as Record<string, unknown>[]) : null;
      const deletes = body.delete === undefined ? [] : Array.isArray(body.delete) ? (body.delete as unknown[]) : null;
      if (puts === null || deletes === null || puts.length + deletes.length > maxCommitOps) {
        return json(res, 400, { error: "vault commit has too many changes" });
      }
      const seen = new Set<number>();
      for (const put of puts) {
        if (!validItemId(put.id)) return json(res, 400, { error: "vault item id is out of range" });
        if (!validSealedFields(put)) return json(res, 400, { error: "vault item has the wrong size or shape" });
        if (seen.has(put.id)) return json(res, 400, { error: "vault commit names the same item more than once" });
        seen.add(put.id);
      }
      for (const delId of deletes) {
        if (!validItemId(delId)) return json(res, 400, { error: "vault item id is out of range" });
        if (seen.has(delId)) return json(res, 400, { error: "vault commit names the same item more than once" });
        seen.add(delId);
      }
      if (!keys.has(username)) return json(res, 409, { error: "this account has no vault yet" });
      const currentManifest = manifests.get(username) ?? { counter: 0, manifest: null };
      if (currentManifest.counter !== expectedCounter) {
        return json(res, 409, { error: "vault changed on another device", counter: currentManifest.counter });
      }
      const accountItems = userItems(username);
      for (const put of puts) {
        const id = put.id as number;
        const existing = accountItems.get(id);
        accountItems.set(id, {
          id,
          ciphertext: put.ciphertext,
          nonce: put.nonce,
          formatVersion: put.formatVersion,
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
        });
      }
      for (const delId of deletes as number[]) {
        accountItems.delete(delId);
      }
      const nextCounter = expectedCounter + 1;
      manifests.set(username, { counter: nextCounter, manifest: body.manifest as string });
      return json(res, 200, { counter: nextCounter });
    }

    const sealed = (fields: Body) => ({ ciphertext: fields.ciphertext, nonce: fields.nonce, formatVersion: fields.formatVersion });
    const accountItems = userItems(username);
    if (path === "/vault/items" && method === "GET") {
      return json(res, 200, [...accountItems.values()]);
    }
    if (path === "/vault/items" && method === "POST") {
      if (!keys.has(username)) return json(res, 409, { error: "this account has no vault yet" });
      if (!validSealedFields(body)) return json(res, 400, { error: "vault item has the wrong size or shape" });
      let id: number;
      if (body.id !== undefined && body.id !== null) {
        if (!validItemId(body.id)) return json(res, 400, { error: "vault item id is out of range" });
        if (accountItems.has(body.id)) return json(res, 409, { error: "vault item id already exists" });
        id = body.id;
      } else {
        id = randomItemId(accountItems);
      }
      const item: Item = { id, ...sealed(body), createdAt: now, updatedAt: now };
      accountItems.set(item.id, item);
      manifests.set(username, { counter: 0, manifest: null });
      return json(res, 201, item);
    }
    const match = path.match(/^\/vault\/items\/(\d+)$/);
    const current = match ? accountItems.get(Number(match[1])) : undefined;
    // Another account's item is as missing as one that never was.
    if (match && current === undefined) return json(res, 404, { error: "vault item not found" });
    if (current && method === "GET") return json(res, 200, current);
    if (current && method === "PUT") {
      if (!validSealedFields(body)) return json(res, 400, { error: "vault item has the wrong size or shape" });
      const item: Item = { ...current, ...sealed(body), updatedAt: now };
      accountItems.set(item.id, item);
      manifests.set(username, { counter: 0, manifest: null });
      return json(res, 200, item);
    }
    if (current && method === "DELETE") {
      accountItems.delete(current.id);
      manifests.set(username, { counter: 0, manifest: null });
      res.writeHead(204, { "Access-Control-Allow-Origin": "*" });
      return res.end();
    }
    json(res, 404, { error: "not found" });
  };

  const server = http.createServer((req, res) => {
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers": "Authorization, Content-Type, Origin, Accept, X-Requested-With",
        "Access-Control-Allow-Methods": "POST, GET, PUT, PATCH, DELETE, OPTIONS",
      });
      res.end();
      return;
    }
    route(req, res).catch((error) => json(res, 500, { error: String(error) }));
  });
  const bound = await listen(server, port);

  return {
    server: `http://127.0.0.1:${bound}`,
    addLegacy: () => {
      accounts.set(legacy.username, {
        salt: randomBytes(16).toString("base64"),
        authKey: null,
        password: legacy.password,
        isAdmin: true,
        totp: null,
        themeColor: "",
      });
      return Promise.resolve();
    },
    stop: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
};
