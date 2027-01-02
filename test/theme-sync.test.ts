import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createApi, type FetchFn } from "../src/shared/api";
import { createUpgradeLedger } from "../src/shared/authKey";
import type { PageCommand, Request } from "../src/shared/messages";
import { badgeColor, classicThemeColor, parseThemeColor, tokensFor } from "../src/shared/themeColor";
import { defaultSettings } from "../src/shared/types";
import { extensionId, extensionUrl, fakeChrome, fakeI18n } from "./fakeChrome";
import { loginPassword, openVault, vaultRoutes, wrappedVaultKey } from "./fakeVault";

const popup: chrome.runtime.MessageSender = { id: extensionId, url: `${extensionUrl}popup.html` };
const optionsSender: chrome.runtime.MessageSender = { id: extensionId, url: `${extensionUrl}options.html` };
const loginForm = readFileSync(join(import.meta.dirname, "fixtures", "forms", "login-basic.html"), "utf8");

const json = (status: number, body: unknown = {}) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const settle = async (): Promise<void> => {
  for (let tick = 0; tick < 12; tick += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
};

describe("api.publicSettings and api.mySettings", () => {
  const memoryLedger = () => {
    const { storage } = fakeChrome().chrome;
    let ids: readonly string[] = [];
    const keyed = { load: () => Promise.resolve(ids), save: (next: readonly string[]) => Promise.resolve(void (ids = next)) };
    return createUpgradeLedger(keyed, () => storage.session);
  };

  it("fetches GET /settings/public without auth and GET /settings/me with Bearer auth, redirect: error, and credentials: omit", async () => {
    const calls: { url: string; init: RequestInit | undefined }[] = [];
    const fetchFn: FetchFn = (url, init) => {
      calls.push({ url, init });
      if (url.endsWith("/api/v1/settings/public")) {
        return Promise.resolve(json(200, { themeColor: "blue", sharedScreens: false }));
      }
      return Promise.resolve(json(200, { themeColor: "violet" }));
    };
    const api = createApi(fetchFn, memoryLedger());

    expect(await api.publicSettings("https://quark.local")).toEqual({ ok: true, value: { themeColor: "blue" } });
    expect(await api.mySettings({ server: "https://quark.local", token: "tok-1" })).toEqual({
      ok: true,
      value: { themeColor: "violet" },
    });

    expect(calls).toHaveLength(2);
    expect(calls[0]?.init?.credentials).toBe("omit");
    expect(calls[0]?.init?.redirect).toBe("error");
    expect((calls[0]?.init?.headers as Record<string, string>)["Authorization"]).toBeUndefined();

    expect(calls[1]?.init?.credentials).toBe("omit");
    expect(calls[1]?.init?.redirect).toBe("error");
    expect((calls[1]?.init?.headers as Record<string, string>)["Authorization"]).toBe("Bearer tok-1");
  });

  it("treats omitted themeColor as empty string and rejects malformed JSON or non-object payloads", async () => {
    const apiOmitted = createApi(() => Promise.resolve(json(200, {})), memoryLedger());
    expect(await apiOmitted.mySettings({ server: "https://quark.local", token: "t" })).toEqual({
      ok: true,
      value: { themeColor: "" },
    });

    const apiMalformed = createApi(() => Promise.resolve(new Response("<<<not json>>>", { status: 200 })), memoryLedger());
    expect((await apiMalformed.publicSettings("https://quark.local")).ok).toBe(false);
    expect((await apiMalformed.mySettings({ server: "https://quark.local", token: "t" })).ok).toBe(false);
  });
});

describe("storage themeColor caching keyed to the connected server", () => {
  let fake: ReturnType<typeof fakeChrome>;

  beforeEach(() => {
    vi.resetModules();
    fake = fakeChrome();
    vi.stubGlobal("chrome", fake.chrome);
    vi.stubGlobal("indexedDB", fake.idb.indexedDB);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("hashes the server key in storage.local, isolates caches per server, and clears on clearConnection()", async () => {
    const { clearConnection, loadThemeColor, saveConnection, saveThemeColor } = await import("../src/background/storage");

    expect(await loadThemeColor("https://quark-a.local")).toBe("classic");
    expect(await saveThemeColor("https://quark-a.local", "blue")).toBe("blue");

    const rawStored = JSON.stringify([...fake.chrome.storage.local.items.entries()]);
    expect(rawStored).not.toContain("quark-a.local");
    expect(await loadThemeColor("https://quark-a.local")).toBe("blue");
    // Another server does not inherit quark-a's cached theme.
    expect(await loadThemeColor("https://quark-b.local")).toBe("classic");

    await saveConnection({ server: "https://quark-a.local", token: "tok" }, false);
    await clearConnection();
    expect(await loadThemeColor("https://quark-a.local")).toBe("classic");
    expect(fake.chrome.storage.local.items.has("themeColor")).toBe(false);
  });
});

describe("service worker theme color sync, precedence, badge updates, and fallbacks", () => {
  let fake: ReturnType<typeof fakeChrome>;
  let badgeColors: { tabId?: number; color: string }[];
  let badgeTexts: { tabId?: number; text: string }[];
  let serverConfig: {
    signedIn: boolean;
    publicStatus: number;
    publicBody: unknown;
    meStatus: number;
    meBody: unknown;
    networkFailSettings: boolean;
    calls: { method: string; path: string }[];
  };

  const tabSender = (url: string, tabId = 7): chrome.runtime.MessageSender => ({
    id: extensionId,
    url,
    tab: { id: tabId, url } as chrome.tabs.Tab,
    frameId: 0,
  });

  const startWorker = async ({ signedIn = false, server = "https://quark.local" } = {}) => {
    vi.resetModules();
    fake = fakeChrome();
    vi.stubGlobal("chrome", fake.chrome);
    vi.stubGlobal("indexedDB", fake.idb.indexedDB);
    badgeColors = [];
    badgeTexts = [];
    fake.chrome.tabs.query = () => Promise.resolve([{ id: 7 } as chrome.tabs.Tab]);
    fake.chrome.action.setBadgeBackgroundColor = ((details: { tabId?: number; color: string }) => {
      badgeColors.push(details);
      return Promise.resolve(undefined);
    }) as typeof fake.chrome.action.setBadgeBackgroundColor;
    fake.chrome.action.setBadgeText = ((details: { tabId?: number; text: string }) => {
      badgeTexts.push(details);
      return Promise.resolve(undefined);
    }) as typeof fake.chrome.action.setBadgeText;

    serverConfig = {
      signedIn: true,
      publicStatus: 200,
      publicBody: { themeColor: "" },
      meStatus: 200,
      meBody: { themeColor: "" },
      networkFailSettings: false,
      calls: [],
    };
    const vault = vaultRoutes([
      { id: 1, name: "Example", url: "https://example.com/login", username: "alice", password: "secret", totpSecret: "" },
    ]);

    vi.stubGlobal(
      "fetch",
      vi.fn((input: string, init?: RequestInit): Promise<Response> => {
        const url = new URL(input);
        const path = url.pathname.replace(/^\/api\/v1/, "");
        const method = init?.method ?? "GET";
        const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        serverConfig.calls.push({ method, path });

        if (path === "/settings/public" && method === "GET") {
          return serverConfig.networkFailSettings
            ? Promise.reject(new Error("settings offline"))
            : Promise.resolve(json(serverConfig.publicStatus, serverConfig.publicBody));
        }
        if (method === "GET" && path === "/auth/salt") {
          return Promise.resolve(json(200, { salt: wrappedVaultKey.saltPw, legacy: false, legacyRecovery: false }));
        }
        if (method === "POST" && path === "/auth/login") {
          serverConfig.signedIn = true;
          return Promise.resolve(json(200, { token: "secret-token" }));
        }
        const auth = (init?.headers as Record<string, string> | undefined)?.["Authorization"];
        if (!serverConfig.signedIn || auth !== "Bearer secret-token") {
          return Promise.resolve(json(401, { error: "authentication required" }));
        }
        if (path === "/settings/me" && method === "GET") {
          return serverConfig.networkFailSettings
            ? Promise.reject(new Error("settings offline"))
            : Promise.resolve(json(serverConfig.meStatus, serverConfig.meBody));
        }
        if (method === "POST" && path === "/auth/logout") {
          serverConfig.signedIn = false;
          return Promise.resolve(json(200));
        }
        return Promise.resolve(vault.handle(method, path, body) ?? json(404, { error: "no route" }));
      }),
    );

    const { saveConnection, saveSettings } = await import("../src/background/storage");
    if (signedIn) {
      await saveConnection({ server, token: "secret-token" }, false);
      await openVault(fake.chrome.storage.session, server);
    }
    await saveSettings(defaultSettings);
    const { main } = await import("../src/background/index");
    main();
    await settle();
  };

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("never fetches settings endpoints while disconnected", async () => {
    await startWorker({ signedIn: false });
    serverConfig.calls = [];
    expect(await fake.send({ type: "refreshTheme" }, popup)).toBe("classic");
    expect(await fake.send({ type: "hello" }, tabSender("https://example.com/login"))).toMatchObject({
      connected: false,
      matches: [],
    });
    expect(serverConfig.calls).toEqual([]);
  });

  it("syncs household themeColor, lets per-account /settings/me override it, and falls back when empty", async () => {
    await startWorker({ signedIn: false });
    serverConfig.publicBody = { themeColor: "blue" };
    serverConfig.meBody = { themeColor: "" };

    const connected = await fake.send(
      {
        type: "connect",
        server: "https://quark.local",
        username: "alice",
        password: loginPassword,
        persist: false,
        allowInsecure: false,
      },
      popup,
    );
    expect(connected).toEqual({ ok: true, value: { kind: "unlocked", server: "https://quark.local", autoLockSeconds: 900 } });

    const helloBlue = await fake.send({ type: "hello" }, tabSender("https://example.com/login"));
    expect(helloBlue).toMatchObject({ connected: true, themeColor: "blue" });
    expect(badgeColors.at(-1)).toEqual({ tabId: 7, color: badgeColor(parseThemeColor("blue")) });

    // Per-account override wins over household default.
    serverConfig.meBody = { themeColor: "#d946ef" };
    expect(await fake.send({ type: "refreshTheme" }, optionsSender)).toBe("#d946ef");
    expect(badgeColors.at(-1)?.color).toBe(badgeColor(parseThemeColor("#d946ef")));
    expect(await fake.send({ type: "hello" }, tabSender("https://example.com/login"))).toMatchObject({
      themeColor: "#d946ef",
    });

    // Clearing per-account override falls back to household default ("blue").
    serverConfig.meBody = { themeColor: "" };
    expect(await fake.send({ type: "refreshTheme" }, popup)).toBe("blue");

    // Both empty falls back to classic (#111111).
    serverConfig.publicBody = { themeColor: "" };
    expect(await fake.send({ type: "refreshTheme" }, popup)).toBe("classic");
    expect(badgeColors.at(-1)?.color).toBe("#111111");
  }, 60_000);

  it("resets cached theme and toolbar badge to classic on signOut and on 401", async () => {
    await startWorker({ signedIn: true });
    serverConfig.publicBody = { themeColor: "indigo" };
    expect(await fake.send({ type: "refreshTheme" }, popup)).toBe("indigo");
    expect(fake.chrome.storage.local.items.has("themeColor")).toBe(true);

    // Sign out resets cache and badge to classic (#111111) and clears tab badge text.
    await fake.send({ type: "signOut" }, popup);
    expect(fake.chrome.storage.local.items.has("themeColor")).toBe(false);
    expect(badgeColors.at(-1)?.color).toBe("#111111");
    expect(badgeTexts.some((entry) => entry.tabId === 7 && entry.text === "")).toBe(true);

    // Reconnect with violet, then expire session -> 401 on refreshTheme resets to classic.
    serverConfig.publicBody = { themeColor: "violet" };
    await fake.send(
      {
        type: "connect",
        server: "https://quark.local",
        username: "alice",
        password: loginPassword,
        persist: false,
        allowInsecure: false,
      },
      popup,
    );
    expect(fake.chrome.storage.local.items.has("themeColor")).toBe(true);

    serverConfig.signedIn = false;
    expect(await fake.send({ type: "refreshTheme" }, popup)).toBe("classic");
    expect(fake.chrome.storage.local.items.has("themeColor")).toBe(false);
    expect(badgeColors.at(-1)?.color).toBe("#111111");
    expect(await fake.send({ type: "state" }, popup)).toEqual({ kind: "signedOut", server: "https://quark.local" });
  }, 60_000);

  it("silently falls back to classic on 404, malformed JSON, unknown preset, or network errors without failing sign-in", async () => {
    await startWorker({ signedIn: false });
    serverConfig.networkFailSettings = true;
    const connected = await fake.send(
      {
        type: "connect",
        server: "https://quark.local",
        username: "alice",
        password: loginPassword,
        persist: false,
        allowInsecure: false,
      },
      popup,
    );
    expect(connected).toMatchObject({ ok: true });
    expect(await fake.send({ type: "hello" }, tabSender("https://example.com/login"))).toMatchObject({
      themeColor: "classic",
    });

    serverConfig.networkFailSettings = false;
    for (const scenario of [
      { publicStatus: 404, publicBody: { error: "not found" }, meStatus: 404, meBody: { error: "not found" } },
      { publicStatus: 200, publicBody: "<<<bad json>>>", meStatus: 200, meBody: { themeColor: "" } },
      { publicStatus: 200, publicBody: { themeColor: "blue" }, meStatus: 200, meBody: "<<<bad json>>>" },
      { publicStatus: 200, publicBody: { themeColor: "not-a-real-preset" }, meStatus: 200, meBody: { themeColor: "" } },
      { publicStatus: 500, publicBody: { error: "boom" }, meStatus: 500, meBody: { error: "boom" } },
    ]) {
      Object.assign(serverConfig, scenario);
      expect(await fake.send({ type: "refreshTheme" }, popup)).toBe("classic");
      expect(badgeColors.at(-1)?.color).toBe(badgeColor(classicThemeColor));
    }
  }, 60_000);
});

describe("in-page closed Shadow DOM theming and light-DOM isolation", () => {
  const observers: MutationObserver[] = [];
  class TrackedObserver extends MutationObserver {
    constructor(callback: MutationCallback) {
      super(callback);
      observers.push(this);
    }
  }

  afterEach(async () => {
    const { hideSaveBar } = await import("../src/content/savebar");
    hideSaveBar();
    observers.splice(0).forEach((observer) => observer.disconnect());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.documentElement.removeAttribute("style");
    document.body.replaceChildren();
  });

  it("styles picker and savebar inside closed Shadow DOM, updates live, resets on disconnect, and leaks nothing to light DOM", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
      DOMRect.fromRect({ x: 10, y: 10, width: 200, height: 30 }),
    );
    const roots: ShadowRoot[] = [];
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const originalAttach = Element.prototype.attachShadow;
    const modes: ShadowRootMode[] = [];
    vi.spyOn(Element.prototype, "attachShadow").mockImplementation(function (this: Element, init: ShadowRootInit) {
      modes.push(init.mode);
      const root = originalAttach.call(this, { ...init, mode: "open" });
      roots.push(root);
      return root;
    });

    type StorageListener = (changes: Record<string, chrome.storage.StorageChange>, area: string) => void;
    const storageListeners: StorageListener[] = [];
    let onMessageListener:
      | ((message: PageCommand, sender: { id: string }, reply: (value: unknown) => void) => boolean)
      | undefined;
    let connected = true;
    let themeColor = "blue";

    document.body.innerHTML = `<div id="app">${loginForm}</div>`;
    vi.stubGlobal("MutationObserver", TrackedObserver);
    vi.stubGlobal("chrome", {
      i18n: fakeI18n(),
      storage: {
        onChanged: {
          addListener: (fn: StorageListener) => storageListeners.push(fn),
        },
      },
      runtime: {
        id: "quark",
        sendMessage: (request: Request) => {
          if (request.type === "hello") {
            return Promise.resolve(
              connected
                ? {
                    settings: defaultSettings,
                    matches: [
                      {
                        id: 1,
                        name: "Example",
                        url: "https://localhost/login",
                        urlHost: "localhost",
                        folderId: null,
                        updatedAt: "",
                        kind: "exact",
                        where: "localhost",
                        note: "",
                      },
                    ],
                    connected: true,
                    themeColor,
                  }
                : { settings: defaultSettings, matches: [], connected: false },
            );
          }
          if (request.type === "myOffer") {
            return Promise.resolve({ kind: "save", host: "localhost", username: "alice" });
          }
          return Promise.resolve(false);
        },
        onMessage: { addListener: (fn: NonNullable<typeof onMessageListener>) => (onMessageListener = fn) },
      },
    });

    vi.resetModules();
    const { main } = await import("../src/content/index");
    main();
    await settle();

    expect(roots.length).toBeGreaterThan(0);
    expect(modes.every((mode) => mode === "closed")).toBe(true);

    const sheetText = (root: ShadowRoot) =>
      root.adoptedStyleSheets.flatMap((sheet) => [...sheet.cssRules].map((rule) => rule.cssText)).join("\n");

    const blueDarkPrimary = tokensFor(parseThemeColor("blue"), "dark").primary;
    expect(sheetText(roots[0]!)).toContain(`--primary: ${blueDarkPrimary};`);

    // Show the save bar as well and verify it shares the synced theme inside its closed Shadow DOM.
    onMessageListener?.({ type: "offerCheck" }, { id: "quark" }, () => undefined);
    await settle();
    const saveRoot = roots.at(-1)!;
    expect(sheetText(saveRoot)).toContain(`--primary: ${blueDarkPrimary};`);

    // Zero theme tokens or attributes exposed on documentElement, body, or light-DOM shadow hosts!
    expect(document.documentElement.getAttribute("style")).toBeNull();
    expect(document.documentElement.getAttributeNames()).toEqual([]);
    for (const root of roots) {
      const host = root.host as HTMLElement;
      expect(host.getAttribute("style")).toBeNull();
      expect(host.getAttributeNames()).toEqual([]);
      expect(getComputedStyle(host).getPropertyValue("--primary")).toBe("");
    }

    // Live storage update repaints both picker and save bar shadow stylesheets in place.
    themeColor = "lime";
    storageListeners[0]?.({ themeColor: { newValue: { serverId: "id", themeColor: "lime" } } }, "local");
    const limeDarkPrimary = tokensFor(parseThemeColor("lime"), "dark").primary;
    expect(sheetText(roots[0]!)).toContain(`--primary: ${limeDarkPrimary};`);
    expect(sheetText(saveRoot)).toContain(`--primary: ${limeDarkPrimary};`);

    // Sign-out resets open shadow roots back to classic.
    connected = false;
    onMessageListener?.({ type: "connectionChanged" }, { id: "quark" }, () => undefined);
    await settle();
    expect(sheetText(saveRoot)).toContain(`--primary: ${tokensFor(classicThemeColor, "dark").primary};`);
  });
});
