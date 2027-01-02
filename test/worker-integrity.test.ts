import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { fromBase64, toBase64 } from "../src/shared/authKey";
import type { PageCommand } from "../src/shared/messages";
import type { EntrySummary, Result, VaultHealth } from "../src/shared/types";
import { decodePin, vaultAccountKey } from "../src/shared/vaultIntegrity";
import { extensionId, extensionUrl, fakeChrome } from "./fakeChrome";
import { loginPassword, openVault, sealedFor, vaultRoutes, wrappedVaultKey } from "./fakeVault";

const serverUrl = "https://quark.local";
const account = vaultAccountKey(serverUrl, "grace")!;
const connection = { server: serverUrl, token: "grace-token", account };
const popup: chrome.runtime.MessageSender = { id: extensionId, url: `${extensionUrl}popup.html` };
const tabId = 7;

const baseEntries = [
  { id: 10, name: "GitHub", url: "https://github.com/login", username: "grace", password: "gh-password", totpSecret: "JBSWY3DPEHPK3PXP" },
  { id: 20, name: "Bank", url: "https://bank.example/signin", username: "grace@bank", password: "bank-password", totpSecret: "" },
];

type Call = Readonly<{ method: string; path: string; body: unknown }>;

const json = (status: number, body: unknown = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

let fake: ReturnType<typeof fakeChrome>;
let calls: Call[];
let sent: Readonly<{ tab: number; message: PageCommand; options: { frameId?: number } | undefined }>[];
let badges: Readonly<{ tabId: number; text: string }>[];
let popupsOpened: number;
let menuItems: Record<string, unknown>[];

beforeEach(() => {
  vi.resetModules();
  fake = fakeChrome();
  calls = [];
  sent = [];
  badges = [];
  popupsOpened = 0;
  menuItems = [];
  vi.stubGlobal("chrome", fake.chrome);
  vi.stubGlobal("indexedDB", fake.idb.indexedDB);
  fake.chrome.tabs.get = (id: number) => Promise.resolve({ id, url: "https://github.com/login" } as chrome.tabs.Tab);
  fake.chrome.tabs.sendMessage = ((tab: number, message: PageCommand, options?: { frameId?: number }): Promise<unknown> => {
    sent.push({ tab, message, options });
    if (message.type === "whereAmI") {
      return Promise.resolve("https://github.com/login");
    }
    return Promise.resolve({ ok: true, value: null });
  }) as unknown as typeof fake.chrome.tabs.sendMessage;
  fake.chrome.action.setBadgeText = ((details: { tabId: number; text: string }) => {
    badges.push(details);
    return Promise.resolve(undefined);
  }) as typeof fake.chrome.action.setBadgeText;
  fake.chrome.action.openPopup = () => {
    popupsOpened += 1;
    return Promise.resolve(undefined);
  };
  fake.chrome.contextMenus.removeAll = () => {
    menuItems = [];
    return Promise.resolve(undefined);
  };
  fake.chrome.contextMenus.create = ((item: Record<string, unknown>) => void menuItems.push(item)) as typeof fake.chrome.contextMenus.create;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const frame = (url: string, frameId = 0): chrome.runtime.MessageSender => ({
  id: extensionId,
  url,
  tab: { id: tabId, url } as chrome.tabs.Tab,
  frameId,
});

const startWithRoutes = async (
  routes: ReturnType<typeof vaultRoutes>,
  options: Readonly<{ signedIn?: boolean; unlocked?: boolean; authOk?: () => boolean; onCommit?: () => Response | null }> = {},
) => {
  const { signedIn = true, unlocked = true, authOk = () => true, onCommit } = options;
  const { saveConnection } = await import("../src/background/storage");
  if (signedIn) {
    await saveConnection(connection, true);
    if (unlocked) {
      await openVault(fake.chrome.storage.session, connection.server);
    }
  }
  vi.stubGlobal(
    "fetch",
    vi.fn((input: string, init?: RequestInit) => {
      const url = new URL(input);
      const path = url.pathname.replace(/^\/api\/v1/, "");
      const method = init?.method ?? "GET";
      const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ method, path, body });
      if (method === "GET" && path === "/auth/salt") {
        return Promise.resolve(json(200, { salt: wrappedVaultKey.saltPw, legacy: false, legacyRecovery: false }));
      }
      if (method === "POST" && path === "/auth/login") {
        return Promise.resolve(json(200, { token: connection.token }));
      }
      if (!authOk()) {
        return Promise.resolve(json(401, { error: "authentication required" }));
      }
      if (method === "POST" && path === "/auth/logout") {
        return Promise.resolve(json(200, {}));
      }
      if (method === "POST" && path === "/vault/commit" && onCommit !== undefined) {
        const intercepted = onCommit();
        if (intercepted !== null) {
          return Promise.resolve(intercepted);
        }
      }
      return Promise.resolve(routes.handle(method, path, body) ?? json(404, { error: "no route" }));
    }),
  );
  const { main } = await import("../src/background/index");
  main();
};

const storedPins = (): Record<string, string> =>
  (fake.idb.stores.get("keys")?.get("vaultHeads") as Record<string, string> | undefined) ?? {};

describe("TOFU, pre-manifest bootstrap, and persistent head pins", () => {
  it("establishes the initial head pin silently on a clean first sync (TOFU)", async () => {
    const routes = vaultRoutes(baseEntries);
    await startWithRoutes(routes);

    const listed = (await fake.send({ type: "entries" }, popup)) as Result<readonly EntrySummary[]>;
    expect(listed.ok).toBe(true);
    const health = (await fake.send({ type: "vaultHealth" }, popup)) as VaultHealth;
    expect(health).toEqual({ alert: null, unopenableCount: 0 });

    const pinBytes = fromBase64(storedPins()[account] ?? "");
    expect(pinBytes).not.toBeNull();
    expect(decodePin(pinBytes!)?.counter).toBe(1);
    expect(fake.chrome.storage.local.items.has("vaultHeads")).toBe(false);
  });

  it("bootstraps counter 1 when a pre-manifest vault has counter 0 and null manifest", async () => {
    const routes = vaultRoutes(baseEntries, { preManifest: true });
    await startWithRoutes(routes);

    const listed = (await fake.send({ type: "entries" }, popup)) as Result<readonly EntrySummary[]>;
    expect(listed.ok && listed.value.map((e) => e.name)).toEqual(["GitHub", "Bank"]);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /vault/state", "POST /vault/commit"]);
    expect(routes.state.counter).toBe(1);
    expect(decodePin(fromBase64(storedPins()[account]!)!)?.counter).toBe(1);
  });

  it("recovers cleanly if another device bootstraps counter 1 concurrently (409 on bootstrap)", async () => {
    const routes = vaultRoutes(baseEntries, { preManifest: true });
    let firstCommit = true;
    await startWithRoutes(routes, {
      onCommit: () => {
        if (firstCommit) {
          firstCommit = false;
          routes.recomputeManifest(1);
          return json(409, { error: "vault changed on another device", counter: 1 });
        }
        return null;
      },
    });

    const listed = (await fake.send({ type: "entries" }, popup)) as Result<readonly EntrySummary[]>;
    expect(listed.ok).toBe(true);
    expect((await fake.send({ type: "vaultHealth" }, popup)) as VaultHealth).toEqual({ alert: null, unopenableCount: 0 });
    expect(decodePin(fromBase64(storedPins()[account]!)!)?.counter).toBe(1);
  });

  it("keeps the head pin across signOut, 401 session revocation, browser restarts, and storage.local wipes", async () => {
    let authed = true;
    const routes = vaultRoutes(baseEntries);
    routes.recomputeManifest(4, Date.UTC(2026, 11, 20));
    await startWithRoutes(routes, { authOk: () => authed });

    expect(await fake.send({ type: "entries" }, popup)).toMatchObject({ ok: true });
    expect(decodePin(fromBase64(storedPins()[account]!)!)?.counter).toBe(4);

    // Content script wiping storage.local cannot touch IndexedDB head pins.
    fake.chrome.storage.local.items.clear();

    // Explicit sign-out leaves the head pin intact.
    await fake.send({ type: "signOut" }, popup);
    expect(decodePin(fromBase64(storedPins()[account]!)!)?.counter).toBe(4);

    // Sign back in with differently cased username; then force a 401 Unauthorized.
    expect(
      await fake.send(
        { type: "connect", server: serverUrl, username: "  Grace ", password: loginPassword, persist: true, allowInsecure: false },
        popup,
      ),
    ).toMatchObject({ ok: true });
    authed = false;
    expect(await fake.send({ type: "entries", fresh: true }, popup)).toEqual({ ok: false, error: { kind: "signedOut" } });
    expect(decodePin(fromBase64(storedPins()[account]!)!)?.counter).toBe(4);

    // Now the malicious Quark rolls the vault back to counter 2 while the session was revoked!
    authed = true;
    routes.recomputeManifest(2, Date.UTC(2026, 10, 15));
    expect(
      await fake.send(
        { type: "connect", server: serverUrl, username: "grace", password: loginPassword, persist: false, allowInsecure: false },
        popup,
      ),
    ).toMatchObject({ ok: true });

    expect(await fake.send({ type: "entries" }, popup)).toMatchObject({ ok: true });
    const health = (await fake.send({ type: "vaultHealth" }, popup)) as VaultHealth;
    expect(health.alert).toMatchObject({ kind: "rollback", servedCounter: 2, pinnedCounter: 4 });
    // Stored pin was NOT lowered to 2!
    expect(decodePin(fromBase64(storedPins()[account]!)!)?.counter).toBe(4);
  }, 60_000);
});

describe("atomic commits, random safe-integer IDs, and 409 CAS retries", () => {
  it("retries POST /vault/commit transparently on 409 when another device edited a different entry", async () => {
    const routes = vaultRoutes(baseEntries);
    let injectedConcurrentEdit = false;
    await startWithRoutes(routes, {
      onCommit: () => {
        if (!injectedConcurrentEdit) {
          injectedConcurrentEdit = true;
          routes.state.items.set(
            999,
            sealedFor(999, { kind: "entry", name: "Phone Login", url: "https://phone.example", username: "p", password: "pw" }),
          );
          routes.recomputeManifest(2);
          return json(409, { error: "vault changed on another device", counter: 2 });
        }
        return null;
      },
    });

    await fake.send({ type: "captured", username: "grace", password: "new-gh-password" }, frame("https://github.com/login"));
    expect(await fake.send({ type: "resolveSave", action: "update", tabId }, popup)).toEqual({ ok: true, value: null });
    expect(routes.state.counter).toBe(3);
    expect(routes.state.items.has(999)).toBe(true);
    expect(decodePin(fromBase64(storedPins()[account]!)!)?.counter).toBe(3);
    expect(await fake.send({ type: "reveal", entryId: 10 }, popup)).toEqual({
      ok: true,
      value: { username: "grace", password: "new-gh-password" },
    });
  });

  it("refuses to overwrite when a 409 reveals another device modified the same entry", async () => {
    const routes = vaultRoutes(baseEntries);
    let injectedSameItemEdit = false;
    await startWithRoutes(routes, {
      onCommit: () => {
        if (!injectedSameItemEdit) {
          injectedSameItemEdit = true;
          routes.state.items.set(
            10,
            sealedFor(10, { kind: "entry", name: "GitHub", url: "https://github.com/login", username: "grace", password: "other-device-password" }),
          );
          routes.recomputeManifest(2);
          return json(409, { error: "vault changed on another device", counter: 2 });
        }
        return null;
      },
    });

    await fake.send({ type: "captured", username: "grace", password: "my-password" }, frame("https://github.com/login"));
    const result = await fake.send({ type: "resolveSave", action: "update", tabId }, popup);
    expect(result).toEqual({
      ok: false,
      error: { kind: "refused", reason: "This entry changed on another device. Refresh your vault and try again." },
    });
    expect(routes.state.counter).toBe(2);
    expect(await fake.send({ type: "reveal", entryId: 10 }, popup)).toEqual({
      ok: true,
      value: { username: "grace", password: "other-device-password" },
    });
  });

  it("surfaces 426 Upgrade Required cleanly on vault writes", async () => {
    const routes = vaultRoutes(baseEntries);
    routes.state.writeUpgradeRequired = true;
    await startWithRoutes(routes);

    await fake.send({ type: "captured", username: "alice", password: "pw" }, frame("https://new.example/login"));
    expect(await fake.send({ type: "resolveSave", action: "save", tabId }, popup)).toEqual({
      ok: false,
      error: { kind: "refused", reason: "This extension is too old for your Quark. Update the extension, then sign in again." },
    });
  });
});

describe("fail-closed autofill & writes, copy-only fallback, and explicit confirmation", () => {
  it("blocks inline, popup, shortcut, context menu, OTP autofill, and writes on rollback, while allowing popup copy until confirmed", async () => {
    const routes = vaultRoutes(baseEntries);
    routes.recomputeManifest(5, Date.UTC(2026, 11, 25));
    await startWithRoutes(routes);
    expect(await fake.send({ type: "entries" }, popup)).toMatchObject({ ok: true });

    // Roll back the server to counter 3!
    routes.recomputeManifest(3, Date.UTC(2026, 11, 10));

    // Refresh entries in popup: readable entries are still returned for copy-only fallback!
    const entries = (await fake.send({ type: "entries", fresh: true }, popup)) as Result<readonly EntrySummary[]>;
    expect(entries.ok && entries.value.map((e) => e.name)).toEqual(["GitHub", "Bank"]);
    const health = (await fake.send({ type: "vaultHealth" }, popup)) as VaultHealth;
    expect(health.alert).toMatchObject({ kind: "rollback", servedCounter: 3, pinnedCounter: 5 });

    // Popup copy (reveal + popup otp) STILL works!
    expect(await fake.send({ type: "reveal", entryId: 10 }, popup)).toEqual({
      ok: true,
      value: { username: "grace", password: "gh-password" },
    });
    expect(await fake.send({ type: "otp", entryId: 10 }, popup)).toMatchObject({ ok: true });

    // Autofill is blocked across every surface!
    expect(await fake.send({ type: "hello" }, frame("https://github.com/login"))).toMatchObject({ matches: [], connected: true });
    expect(badges.at(-1)).toEqual({ tabId, text: "" });
    expect(await fake.send({ type: "matches", pageUrl: "https://github.com/login" }, popup)).toEqual({ ok: true, value: [] });
    await fake.send({ type: "fieldFocused" }, frame("https://github.com/login"));
    expect(menuItems.some((item) => String(item.id).startsWith("fill:"))).toBe(false);

    // Keyboard shortcut opens popup instead of filling.
    (fake.chrome.commands.onCommand.listeners as ((cmd: string, tab: Partial<chrome.tabs.Tab>) => void)[]).forEach((fn) =>
      fn("fill-login", { id: tabId, url: "https://github.com/login" }),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(popupsOpened).toBe(1);

    const pausedAutofill = {
      ok: false,
      error: { kind: "refused", reason: "Autofill is paused until you review your vault in Quark Vault." },
    };
    expect(await fake.send({ type: "fillFromPage", entryId: 10 }, frame("https://github.com/login"))).toEqual(pausedAutofill);
    expect(await fake.send({ type: "otpFromPage", entryId: 10 }, frame("https://github.com/login"))).toEqual(pausedAutofill);
    expect(await fake.send({ type: "fillInTab", tabId, entryId: 10 }, popup)).toEqual(pausedAutofill);
    expect(await fake.send({ type: "fillAnyway", tabId, entryId: 20, pageHost: "github.com" }, popup)).toEqual(pausedAutofill);

    // Save offers and writes are blocked and never send POST /vault/commit!
    expect(await fake.send({ type: "captured", username: "new", password: "pw" }, frame("https://new.example/login"))).toBeNull();
    const commitsBefore = calls.filter((c) => c.method === "POST" && c.path === "/vault/commit").length;
    expect(await fake.send({ type: "resolveSave", action: "save", tabId }, popup)).toEqual({
      ok: false,
      error: { kind: "refused", reason: "Saving changes is paused until you review your vault." },
    });
    expect(calls.filter((c) => c.method === "POST" && c.path === "/vault/commit")).toHaveLength(commitsBefore);

    // Content scripts cannot call confirmVaultIntegrity.
    expect(fake.send({ type: "confirmVaultIntegrity", token: health.alert!.token }, frame("https://github.com/login"))).toBeUndefined();
    // Stale confirmation token is rejected.
    expect(await fake.send({ type: "confirmVaultIntegrity", token: "stale-token" }, popup)).toMatchObject({
      ok: false,
      error: { kind: "refused" },
    });
    expect(decodePin(fromBase64(storedPins()[account]!)!)?.counter).toBe(5);

    // Explicit confirmation from popup adopts counter 3 and resumes autofill!
    expect(await fake.send({ type: "confirmVaultIntegrity", token: health.alert!.token }, popup)).toEqual({
      ok: true,
      value: null,
    });
    expect(decodePin(fromBase64(storedPins()[account]!)!)?.counter).toBe(3);
    expect((await fake.send({ type: "vaultHealth" }, popup)) as VaultHealth).toEqual({ alert: null, unopenableCount: 0 });
    expect(await fake.send({ type: "fillFromPage", entryId: 10 }, frame("https://github.com/login"))).toMatchObject({
      ok: true,
      value: { password: "gh-password" },
    });
  });

  it("detects swapped/omitted items (tampering) and commits a fresh manifest only when explicitly confirmed", async () => {
    const routes = vaultRoutes(baseEntries);
    await startWithRoutes(routes);
    expect(await fake.send({ type: "entries" }, popup)).toMatchObject({ ok: true });

    // Server omits item 20 without updating the manifest!
    routes.state.items.delete(20);
    expect(await fake.send({ type: "entries", fresh: true }, popup)).toMatchObject({ ok: true });
    const health = (await fake.send({ type: "vaultHealth" }, popup)) as VaultHealth;
    expect(health.alert).toMatchObject({ kind: "tampered", missingCount: 1 });
    expect(await fake.send({ type: "fillFromPage", entryId: 10 }, frame("https://github.com/login"))).toMatchObject({
      ok: false,
      error: { kind: "refused" },
    });

    // Confirming tampering commits a clean manifest at counter 2 over the remaining items.
    expect(await fake.send({ type: "confirmVaultIntegrity", token: health.alert!.token }, popup)).toEqual({
      ok: true,
      value: null,
    });
    expect(routes.state.counter).toBe(2);
    expect(decodePin(fromBase64(storedPins()[account]!)!)?.counter).toBe(2);
    expect((await fake.send({ type: "vaultHealth" }, popup)) as VaultHealth).toEqual({ alert: null, unopenableCount: 0 });
  });

  it("detects a replaced vault key (Start over on another device) and adopts it after confirmation", async () => {
    const routes = vaultRoutes(baseEntries);
    await startWithRoutes(routes);
    expect(await fake.send({ type: "entries" }, popup)).toMatchObject({ ok: true });

    // Replace the vault with a new vaultKey wrapped under the same password!
    const replacementKey = Uint8Array.from({ length: 32 }, (_, i) => 200 - i);
    const wrapNonce = Uint8Array.from({ length: 24 }, (_, i) => 50 + i);
    const { deriveKeys: realDerive } = await import("../src/shared/deriveAuthKey");
    const derived = await realDerive(loginPassword, fromBase64(wrappedVaultKey.saltPw)!, wrappedVaultKey.kdfParams);
    routes.state.wrappedKey = {
      ...wrappedVaultKey,
      wrappedByPassword: toBase64(Uint8Array.from([...wrapNonce, ...xchacha20poly1305(derived.vaultWrapKey, wrapNonce).encrypt(replacementKey)])),
    };
    routes.state.items.clear();
    routes.state.items.set(
      77,
      sealedFor(77, { kind: "entry", name: "Fresh GitHub", url: "https://github.com/login", username: "grace2", password: "pw2" }, "2026-12-01", replacementKey),
    );
    routes.recomputeManifest(1, Date.UTC(2026, 11, 26), replacementKey);

    await openVault(fake.chrome.storage.session, connection.server, Date.now(), replacementKey);
    expect(await fake.send({ type: "entries", fresh: true }, popup)).toMatchObject({ ok: true });
    const health = (await fake.send({ type: "vaultHealth" }, popup)) as VaultHealth;
    expect(health.alert).toMatchObject({ kind: "replaced", servedCounter: 1 });
    expect(await fake.send({ type: "fillFromPage", entryId: 77 }, frame("https://github.com/login"))).toMatchObject({
      ok: false,
      error: { kind: "refused" },
    });

    expect(await fake.send({ type: "confirmVaultIntegrity", token: health.alert!.token }, popup)).toEqual({
      ok: true,
      value: null,
    });
    expect(await fake.send({ type: "fillFromPage", entryId: 77 }, frame("https://github.com/login"))).toMatchObject({
      ok: true,
      value: { password: "pw2" },
    });
  }, 60_000);

  it("counts unopenable items (e.g. future formatVersion 2) without dropping readable entries or blocking them", async () => {
    const routes = vaultRoutes(baseEntries);
    routes.state.items.set(30, {
      id: 30,
      ciphertext: toBase64(Uint8Array.from({ length: 32 }, (_, i) => i)),
      nonce: toBase64(Uint8Array.from({ length: 24 }, (_, i) => i)),
      formatVersion: 2,
      createdAt: "2026-01-01",
      updatedAt: "2026-01-01",
    });
    // Also add a folder item, which opens cleanly and must NOT count as unopenable.
    routes.state.items.set(40, sealedFor(40, { kind: "folder", name: "Work" }));
    routes.recomputeManifest(2);

    await startWithRoutes(routes);
    const listed = (await fake.send({ type: "entries" }, popup)) as Result<readonly EntrySummary[]>;
    expect(listed.ok && listed.value.map((e) => e.name)).toEqual(["GitHub", "Bank"]);
    const health = (await fake.send({ type: "vaultHealth" }, popup)) as VaultHealth;
    expect(health).toEqual({ alert: null, unopenableCount: 1 });
  });
});
