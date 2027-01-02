import { extensionId, extensionUrl, fakeChrome, fakeI18n } from "./fakeChrome";
import type { PageCommand, Request } from "../src/shared/messages";
import { defaultSettings, type Settings } from "../src/shared/types";
import { loginPassword, openVault, vaultRoutes, wrappedVaultKey } from "./fakeVault";

// Telling the connected Quark, and only it, that the extension is installed and connected (#237).

const popup: chrome.runtime.MessageSender = { id: extensionId, url: `${extensionUrl}popup.html` };
const quarkTabId = 11;
const otherTabId = 12;

const json = (status: number, body: unknown = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const createFakeQuark = (token = "secret-token") => {
  const server = { signedIn: true };
  const vault = vaultRoutes([
    { id: 1, name: "Example", url: "https://example.com/login", username: "alice", password: "secret", totpSecret: "" },
  ]);
  const fetchFn = (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    const path = url.pathname.replace(/^\/api\/v1/, "");
    const method = init?.method ?? "GET";
    const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    if (method === "GET" && path === "/auth/salt") {
      return Promise.resolve(json(200, { salt: wrappedVaultKey.saltPw, legacy: false, legacyRecovery: false }));
    }
    if (method === "POST" && path === "/auth/login") {
      server.signedIn = true;
      return Promise.resolve(json(200, { token }));
    }
    const auth = (init?.headers as Record<string, string> | undefined)?.["Authorization"];
    if (!server.signedIn || auth !== `Bearer ${token}`) {
      return Promise.resolve(json(401, { error: "authentication required" }));
    }
    if (method === "POST" && path === "/auth/logout") {
      server.signedIn = false;
      return Promise.resolve(json(200));
    }
    return Promise.resolve(vault.handle(method, path, body) ?? json(404, { error: "no route" }));
  };
  return { server, fetchFn };
};

const settle = async (): Promise<void> => {
  for (let tick = 0; tick < 10; tick += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
};

describe("service worker connectedQuark check and tab notifications", () => {
  let fake: ReturnType<typeof fakeChrome>;
  let serverState: { signedIn: boolean };
  let sentToTabs: { tab: number; message: PageCommand; options: { frameId?: number } | undefined }[];

  const senderAt = (url: string, frameId = 0, tabId = quarkTabId): chrome.runtime.MessageSender => ({
    id: extensionId,
    url,
    tab: { id: tabId, url } as chrome.tabs.Tab,
    frameId,
  });

  const startWorker = async ({
    server = "https://quark.local",
    signedIn = true,
    rememberedServer,
    settings = defaultSettings,
  }: {
    server?: string;
    signedIn?: boolean;
    rememberedServer?: string;
    settings?: Settings;
  } = {}) => {
    vi.resetModules();
    fake = fakeChrome();
    vi.stubGlobal("chrome", fake.chrome);
    vi.stubGlobal("indexedDB", fake.idb.indexedDB);
    sentToTabs = [];
    fake.chrome.tabs.query = () =>
      Promise.resolve([{ id: quarkTabId } as chrome.tabs.Tab, { id: otherTabId } as chrome.tabs.Tab]);
    fake.chrome.tabs.sendMessage = ((tab: number, message: PageCommand, options?: { frameId?: number }) => {
      sentToTabs.push({ tab, message, options });
      return Promise.resolve(undefined);
    }) as typeof fake.chrome.tabs.sendMessage;

    const fakeQuark = createFakeQuark();
    serverState = fakeQuark.server;
    vi.stubGlobal("fetch", vi.fn(fakeQuark.fetchFn));

    const { clearConnection, saveConnection, saveSettings } = await import("../src/background/storage");
    if (rememberedServer !== undefined) {
      await saveConnection({ server: rememberedServer, token: "old-token" }, false);
      await clearConnection();
    }
    if (signedIn) {
      await saveConnection({ server, token: "secret-token" }, false);
      await openVault(fake.chrome.storage.session, server);
    }
    await saveSettings(settings);
    const { main } = await import("../src/background/index");
    main();
    await settle();
  };

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("answers true only on the connected Quark's top frame, and false on every other origin or subframe", async () => {
    await startWorker({
      server: "https://quark.example.com",
      settings: { ...defaultSettings, equivalentDomains: [["quark.example.com", "mirror.example.org"]] },
    });

    expect(await fake.send({ type: "connectedQuark" }, senderAt("https://quark.example.com/vault", 0))).toBe(true);
    expect(await fake.send({ type: "connectedQuark" }, senderAt("https://quark.example.com:443/", 0))).toBe(true);

    // Every mismatch required by #237, plus equivalentDomains and subframes:
    const mismatches: readonly [string, string][] = [
      ["different scheme", "http://quark.example.com/"],
      ["different port", "https://quark.example.com:8443/"],
      ["subdomain", "https://sub.quark.example.com/"],
      ["www subdomain", "https://www.quark.example.com/"],
      ["parent domain", "https://example.com/"],
      ["suffix look-alike", "https://quark.example.com.attacker.test/"],
      ["prefix look-alike", "https://evilquark.example.com/"],
      ["IP address", "https://127.0.0.1/"],
      ["configured equivalent domain", "https://mirror.example.org/"],
    ];
    for (const [, url] of mismatches) {
      expect(await fake.send({ type: "connectedQuark" }, senderAt(url, 0))).toBe(false);
    }

    // Same-origin subframe is dropped at the gate.
    expect(fake.send({ type: "connectedQuark" }, senderAt("https://quark.example.com/vault", 2))).toBeUndefined();
  });

  it("refuses an IP address for the same machine when connected to localhost", async () => {
    await startWorker({ server: "http://localhost:8080" });
    expect(await fake.send({ type: "connectedQuark" }, senderAt("http://localhost:8080/login", 0))).toBe(true);
    expect(await fake.send({ type: "connectedQuark" }, senderAt("http://127.0.0.1:8080/login", 0))).toBe(false);
    expect(await fake.send({ type: "connectedQuark" }, senderAt("http://[::1]:8080/login", 0))).toBe(false);
  });

  it("answers false before connecting, even on an address that was connected earlier", async () => {
    await startWorker({ signedIn: false, rememberedServer: "https://quark.local" });
    expect(await fake.send({ type: "state" }, popup)).toEqual({ kind: "signedOut", server: "https://quark.local" });
    expect(await fake.send({ type: "connectedQuark" }, senderAt("https://quark.local/", 0))).toBe(false);
  });

  it("keeps answering true when the vault is locked", async () => {
    await startWorker({ server: "https://quark.local" });
    expect(await fake.send({ type: "lock" }, popup)).toEqual({
      ok: true,
      value: { kind: "locked", server: "https://quark.local" },
    });
    expect(sentToTabs).toEqual([]);
    expect(await fake.send({ type: "connectedQuark" }, senderAt("https://quark.local/", 0))).toBe(true);
  });

  it("notifies open tabs' top frames on connect, signOut, and a 401 session expiry", async () => {
    await startWorker({ signedIn: false });
    expect(await fake.send({ type: "connectedQuark" }, senderAt("https://quark.local/", 0))).toBe(false);

    await fake.send(
      {
        type: "connect",
        server: "https://quark.local",
        username: "member",
        password: loginPassword,
        persist: false,
        allowInsecure: false,
      },
      popup,
    );
    expect(sentToTabs).toEqual([
      { tab: quarkTabId, message: { type: "connectionChanged" }, options: { frameId: 0 } },
      { tab: otherTabId, message: { type: "connectionChanged" }, options: { frameId: 0 } },
    ]);
    expect(await fake.send({ type: "connectedQuark" }, senderAt("https://quark.local/", 0))).toBe(true);

    sentToTabs.length = 0;
    await fake.send({ type: "signOut" }, popup);
    expect(sentToTabs).toEqual([
      { tab: quarkTabId, message: { type: "connectionChanged" }, options: { frameId: 0 } },
      { tab: otherTabId, message: { type: "connectionChanged" }, options: { frameId: 0 } },
    ]);
    expect(await fake.send({ type: "connectedQuark" }, senderAt("https://quark.local/", 0))).toBe(false);

    // Connect again, then expire the session on the server so the next API request returns 401.
    await fake.send(
      {
        type: "connect",
        server: "https://quark.local",
        username: "member",
        password: loginPassword,
        persist: false,
        allowInsecure: false,
      },
      popup,
    );
    sentToTabs.length = 0;
    serverState.signedIn = false;
    expect(await fake.send({ type: "entries" }, popup)).toEqual({ ok: false, error: { kind: "signedOut" } });
    expect(sentToTabs).toEqual([
      { tab: quarkTabId, message: { type: "connectionChanged" }, options: { frameId: 0 } },
      { tab: otherTabId, message: { type: "connectionChanged" }, options: { frameId: 0 } },
    ]);
    expect(await fake.send({ type: "connectedQuark" }, senderAt("https://quark.local/", 0))).toBe(false);
  }, 60_000);
});

describe("content script data-quark-extension marker", () => {
  type Listener = (message: PageCommand, sender: { id: string }, reply: (value: unknown) => void) => boolean;

  const observers: MutationObserver[] = [];
  class TrackedObserver extends MutationObserver {
    constructor(callback: MutationCallback) {
      super(callback);
      observers.push(this);
    }
  }

  const docListeners: [string, EventListenerOrEventListenerObject, boolean | AddEventListenerOptions | undefined][] = [];
  const winListeners: [string, EventListenerOrEventListenerObject, boolean | AddEventListenerOptions | undefined][] = [];
  const origDocAdd = document.addEventListener.bind(document);
  const origWinAdd = window.addEventListener.bind(window);
  const topDescriptor = Object.getOwnPropertyDescriptor(window, "top");

  let listener: Listener | undefined;
  let sent: Request[];

  const mount = async (
    worker: (request: Request) => unknown,
    { framed = false, body = "<main>App</main>", beforeMain = (): void => undefined } = {},
  ) => {
    document.body.innerHTML = body;
    beforeMain();
    if (framed) {
      const parent = {};
      Object.defineProperty(window, "top", { get: () => parent, configurable: true });
    }
    sent = [];
    listener = undefined;
    vi.spyOn(document, "addEventListener").mockImplementation(
      (type: string, handler: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
        docListeners.push([type, handler, options]);
        origDocAdd(type, handler, options);
      },
    );
    vi.spyOn(window, "addEventListener").mockImplementation(
      (type: string, handler: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
        winListeners.push([type, handler, options]);
        origWinAdd(type, handler, options);
      },
    );
    vi.stubGlobal("MutationObserver", TrackedObserver);
    vi.stubGlobal("chrome", {
      i18n: fakeI18n(),
      runtime: {
        id: "quark",
        sendMessage: (request: Request) => {
          sent.push(request);
          return Promise.resolve().then(() => worker(request));
        },
        onMessage: { addListener: (added: Listener) => (listener = added) },
      },
    });
    vi.resetModules();
    const { main } = await import("../src/content/index");
    main();
    await settle();
  };

  const sendCommand = (message: PageCommand): Promise<unknown> =>
    new Promise((resolve) => {
      const async = listener?.(message, { id: "quark" }, resolve);
      if (async === false) {
        setTimeout(() => resolve(undefined), 0);
      }
    });

  afterEach(() => {
    observers.splice(0).forEach((observer) => observer.disconnect());
    docListeners.splice(0).forEach(([type, handler, options]) => document.removeEventListener(type, handler, options));
    winListeners.splice(0).forEach(([type, handler, options]) => window.removeEventListener(type, handler, options));
    document.documentElement.removeAttribute("data-quark-extension");
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    if (topDescriptor !== undefined) {
      Object.defineProperty(window, "top", topDescriptor);
    }
  });

  it("sets only data-quark-extension='' on documentElement when the worker confirms the connected Quark's origin", async () => {
    const postMessage = vi.spyOn(window, "postMessage");
    await mount((request) => (request.type === "connectedQuark" ? true : null));

    expect(document.documentElement.hasAttribute("data-quark-extension")).toBe(true);
    expect(document.documentElement.getAttribute("data-quark-extension")).toBe("");
    expect(document.documentElement.getAttributeNames()).toEqual(["data-quark-extension"]);
    expect(postMessage).not.toHaveBeenCalled();
    // On a page with no login inputs (like Quark's Flutter Vault view), hello is never sent.
    expect(sent).toEqual([{ type: "connectedQuark" }]);
  });

  it("leaves the DOM completely untouched and posts no message on any other origin, even if the page set the attribute itself", async () => {
    const mutations: MutationRecord[] = [];
    const pageObserver = new MutationObserver((records) => mutations.push(...records));
    const postMessage = vi.spyOn(window, "postMessage");

    try {
      await mount((request) => (request.type === "connectedQuark" ? false : null), {
        beforeMain: () => {
          document.documentElement.setAttribute("data-quark-extension", "page-probe");
          pageObserver.observe(document.documentElement, { attributes: true, childList: true, subtree: true });
        },
      });
      await sendCommand({ type: "connectionChanged" });
      await settle();

      expect(document.documentElement.getAttribute("data-quark-extension")).toBe("page-probe");
      expect(mutations).toEqual([]);
      expect(postMessage).not.toHaveBeenCalled();
    } finally {
      pageObserver.disconnect();
    }
  });

  it("never asks or sets the attribute in a subframe, even if the worker would say true", async () => {
    await mount(() => true, { framed: true });
    await sendCommand({ type: "connectionChanged" });
    await settle();

    expect(document.documentElement.hasAttribute("data-quark-extension")).toBe(false);
    expect(sent.filter((request) => request.type === "connectedQuark")).toEqual([]);
  });

  it("sets the attribute on connectionChanged without a reload, and removes it when the connection ends", async () => {
    let isPaired = false;
    await mount((request) => (request.type === "connectedQuark" ? isPaired : null));
    expect(document.documentElement.hasAttribute("data-quark-extension")).toBe(false);

    isPaired = true;
    await expect(sendCommand({ type: "connectionChanged" })).resolves.toEqual({ ok: true, value: null });
    expect(document.documentElement.getAttribute("data-quark-extension")).toBe("");

    isPaired = false;
    await expect(sendCommand({ type: "connectionChanged" })).resolves.toEqual({ ok: true, value: null });
    expect(document.documentElement.hasAttribute("data-quark-extension")).toBe(false);
  });

  it("ignores an out-of-order initial true reply after a newer connectionChanged says false", async () => {
    let resolveFirst: (value: boolean) => void = () => undefined;
    let calls = 0;
    await mount((request) => {
      if (request.type !== "connectedQuark") {
        return null;
      }
      calls += 1;
      if (calls === 1) {
        return new Promise<boolean>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return false;
    });

    await sendCommand({ type: "connectionChanged" });
    resolveFirst(true);
    await settle();

    expect(document.documentElement.hasAttribute("data-quark-extension")).toBe(false);
  });

  it("re-syncs the attribute when a page returns from the back-forward cache", async () => {
    let isPaired = true;
    await mount((request) => (request.type === "connectedQuark" ? isPaired : null));
    expect(document.documentElement.getAttribute("data-quark-extension")).toBe("");

    isPaired = false;
    const restored = new Event("pageshow");
    Object.defineProperty(restored, "persisted", { value: true });
    window.dispatchEvent(restored);
    await settle();

    expect(document.documentElement.hasAttribute("data-quark-extension")).toBe(false);
  });
});
