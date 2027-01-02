import type { SaveOffer } from "../src/background/save";
import type { SiteMatch } from "../src/shared/host";
import type { Request } from "../src/shared/messages";
import {
  defaultSettings,
  err,
  ok,
  type EntrySummary,
  type Result,
  type Settings,
  type VaultHealth,
  type VaultIntegritySummary,
  type VaultState,
} from "../src/shared/types";
import { fakeChrome, fakeI18n } from "./fakeChrome";

const server = "https://quark.local";
const unlocked: VaultState = { kind: "unlocked", server, autoLockSeconds: 900 };

const sampleEntries: EntrySummary[] = [
  { id: 1, name: "Example Mail", url: "https://example.com/login", urlHost: "example.com", folderId: null, updatedAt: "", hasTotp: true },
  { id: 2, name: "Bank", url: "https://bank.test", urlHost: "bank.test", folderId: null, updatedAt: "", hasTotp: false },
];

const sampleMatch: SiteMatch = {
  ...sampleEntries[0]!,
  kind: "exact",
  where: "example.com/login",
  note: "",
};

const worker = {
  state: unlocked as VaultState,
  settings: { ...defaultSettings, othersReviewed: true, welcomeSeen: true } as Settings,
  entries: sampleEntries as readonly EntrySummary[],
  matches: [sampleMatch] as readonly SiteMatch[],
  offer: null as SaveOffer | null,
  health: { alert: null, unopenableCount: 0 } as VaultHealth,
  confirmResult: ok(null) as Result<null>,
  asked: [] as Request[],
};

const answer = (request: Request): unknown => {
  worker.asked.push(request);
  switch (request.type) {
    case "state":
      return worker.state;
    case "settings":
      return worker.settings;
    case "entries":
      return ok(worker.entries);
    case "matches":
      return ok(worker.health.alert === null ? worker.matches : []);
    case "pendingOffer":
      return worker.offer;
    case "vaultHealth":
      return worker.health;
    case "confirmVaultIntegrity":
      if (worker.confirmResult.ok) {
        worker.health = { ...worker.health, alert: null };
      }
      return worker.confirmResult;
    case "reveal":
      return ok({ username: "grace", password: "secret-password" });
    case "otp":
      return ok({ code: "654321", secondsLeft: 18 });
    default:
      return undefined;
  }
};

const clipboard: string[] = [];

beforeEach(() => {
  Object.assign(worker, {
    state: unlocked,
    settings: { ...defaultSettings, othersReviewed: true, welcomeSeen: true },
    entries: sampleEntries,
    matches: [sampleMatch],
    offer: null,
    health: { alert: null, unopenableCount: 0 },
    confirmResult: ok(null),
    asked: [],
  });
  clipboard.length = 0;
  const storage = fakeChrome().chrome.storage;
  vi.stubGlobal("chrome", {
    i18n: fakeI18n(),
    storage,
    runtime: {
      getURL: (path: string) => `chrome-extension://quark/${path}`,
      openOptionsPage: () => Promise.resolve(),
      sendMessage: (request: Request) => Promise.resolve(answer(request)),
    },
    tabs: {
      query: () => Promise.resolve([{ id: 7, url: "https://example.com/login" }]),
      create: () => Promise.resolve(),
      getCurrent: () => Promise.resolve(undefined),
    },
    commands: { getAll: () => Promise.resolve([{ name: "fill-login", shortcut: "Ctrl+Shift+L" }]) },
    permissions: { contains: () => Promise.resolve(true), request: () => Promise.resolve(true) },
  });
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText: (copied: string) => Promise.resolve(void clipboard.push(copied)) },
    configurable: true,
  });
  vi.stubGlobal("close", () => undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

const settle = async (): Promise<void> => {
  for (let tick = 0; tick < 6; tick += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
};

const openPopup = async (): Promise<HTMLElement> => {
  document.body.innerHTML = '<div id="app"></div>';
  vi.resetModules();
  await import("../src/popup/index");
  await vi.waitFor(() => expect(document.querySelector("#search")).not.toBeNull());
  await settle();
  return document.getElementById("app")!;
};

const makeAlert = (overrides: Partial<VaultIntegritySummary>): VaultIntegritySummary => ({
  kind: "rollback",
  manifestStripped: false,
  badManifest: false,
  missingCount: 0,
  alteredItemIds: [],
  unexpectedItemIds: [],
  servedCounter: 2,
  pinnedCounter: 5,
  servedWrittenAtMillis: Date.UTC(2026, 11, 20, 15, 0, 0),
  pinnedWrittenAtMillis: Date.UTC(2026, 11, 24, 15, 0, 0),
  token: "alert-token-1",
  ...overrides,
});

const clickButton = async (app: ParentNode, label: string): Promise<void> => {
  const found = [...app.querySelectorAll("button")].find(
    (btn) => (btn.getAttribute("aria-label") ?? btn.textContent) === label,
  );
  expect(found, label).toBeDefined();
  found!.click();
  await settle();
};

describe("vault integrity banners, copy-only fallback, and two-step confirmation", () => {
  it("renders rollback warning with date, blocks Fill and save banners, allows Copy, and confirms in two steps", async () => {
    worker.offer = { kind: "save", host: "example.com", username: "grace" };
    worker.health = { alert: makeAlert({ kind: "rollback" }), unopenableCount: 0 };

    const app = await openPopup();
    expect(app.textContent).toContain("Your vault looks older than it was");
    expect(app.textContent).toContain("2026-12-20");
    // Copy-only fallback: no match section, no Fill / Fill anyway buttons, no save banner.
    expect(app.querySelector(".matches")).toBeNull();
    expect(app.querySelectorAll(".fill")).toHaveLength(0);
    expect(app.querySelector(".banner.save")).toBeNull();

    // Copying username, password, and OTP still works!
    await clickButton(app, "Copy username for Example Mail");
    await clickButton(app, "Copy password for Example Mail");
    await clickButton(app, "Copy one-time code for Example Mail");
    expect(clipboard).toEqual(["grace", "secret-password", "654321"]);

    // Step 1: clicking "Keep this version" opens explicit confirmation without confirming yet.
    await clickButton(app, "Keep this version");
    expect(worker.asked.filter((r) => r.type === "confirmVaultIntegrity")).toEqual([]);
    expect(app.textContent).toContain("Keep this version? Only continue if you restored your vault yourself.");

    // Cancel returns to the banner without confirming.
    await clickButton(app, "Cancel");
    expect(worker.asked.filter((r) => r.type === "confirmVaultIntegrity")).toEqual([]);

    // Step 2: confirming sends confirmVaultIntegrity and restores Fill buttons!
    await clickButton(app, "Keep this version");
    await clickButton(app, "Keep this version");
    expect(worker.asked.filter((r) => r.type === "confirmVaultIntegrity")).toEqual([
      { type: "confirmVaultIntegrity", token: "alert-token-1" },
    ]);
    expect(app.textContent).not.toContain("Your vault looks older than it was");
    expect(app.querySelector(".matches")).not.toBeNull();
    expect(app.querySelectorAll(".fill").length).toBeGreaterThan(0);
  });

  it("renders tampering counts, marks affected rows, and supports Refresh and error display", async () => {
    worker.health = {
      alert: makeAlert({
        kind: "tampered",
        missingCount: 2,
        alteredItemIds: [2],
        unexpectedItemIds: [],
        token: "tampered-token",
      }),
      unopenableCount: 0,
    };
    const app = await openPopup();
    expect(app.textContent).toContain("Some entries in your vault don't match what was saved");
    expect(app.textContent).toContain("2 saved entries are missing and 1 looks different from what was saved.");
    expect(app.textContent).toContain("Doesn't match what was saved");

    await clickButton(app, "Refresh");
    expect(worker.asked.some((r) => r.type === "entries" && r.fresh === true)).toBe(true);

    worker.confirmResult = err({ kind: "refused", reason: "Browser storage couldn't save your vault's check." });
    await clickButton(app, "Keep this version");
    await clickButton(app, "Keep this version");
    expect(app.textContent).toContain("Browser storage couldn't save your vault's check.");
  });

  it.each([
    [
      "stripped rollback",
      makeAlert({ kind: "rollback", manifestStripped: true, servedWrittenAtMillis: null }),
      "Your Quark sent a vault without its history check",
      "Keep this version",
    ],
    [
      "undated rollback",
      makeAlert({ kind: "rollback", manifestStripped: false, servedWrittenAtMillis: null }),
      "If your Quark was restored from a backup, that explains it.",
      "Keep this version",
    ],
    [
      "bad-manifest tampering",
      makeAlert({ kind: "tampered", badManifest: true }),
      "Your Quark sent vault data that didn't pass its check.",
      "Keep this version",
    ],
    [
      "singular tampering",
      makeAlert({ kind: "tampered", missingCount: 1, alteredItemIds: [1, 2] }),
      "1 saved entry is missing and 2 look different from what was saved.",
      "Keep this version",
    ],
    [
      "same-version fork",
      makeAlert({ kind: "fork" }),
      "Your vault doesn't match what this device last saved",
      "Keep this version",
    ],
    [
      "replaced vault",
      makeAlert({ kind: "replaced" }),
      "Your vault was replaced with a different one",
      "Use this vault",
    ],
    [
      "corrupt pin",
      makeAlert({ kind: "pinCorrupt" }),
      "This device's saved vault check couldn't be verified",
      "Keep this version",
    ],
  ] as const)("renders %s copy and action label", async (_label, alert, expectedCopy, actionLabel) => {
    worker.health = { alert, unopenableCount: 0 };
    const app = await openPopup();
    expect(app.textContent).toContain(expectedCopy);
    await clickButton(app, actionLabel);
    await clickButton(app, actionLabel);
    expect(worker.asked.some((r) => r.type === "confirmVaultIntegrity")).toBe(true);
  });

  it("renders pinStorageError with Refresh only (no unsafe pin-override button)", async () => {
    worker.health = { alert: makeAlert({ kind: "pinStorageError" }), unopenableCount: 0 };
    const app = await openPopup();
    expect(app.textContent).toContain("This device couldn't access your vault's saved check");
    const buttons = [...app.querySelectorAll(".integrity button")].map((b) => b.textContent);
    expect(buttons).toEqual(["Refresh"]);
  });

  it("surfaces unopenable item counts (singular and plural) without blocking normal fill", async () => {
    worker.health = { alert: null, unopenableCount: 1 };
    const one = await openPopup();
    expect(one.textContent).toContain("1 item couldn't be opened");
    expect(one.textContent).toContain("Your other entries are still available to view and copy.");
    expect(one.querySelectorAll(".fill").length).toBeGreaterThan(0);

    worker.health = { alert: null, unopenableCount: 3 };
    const many = await openPopup();
    expect(many.textContent).toContain("3 items couldn't be opened");
  });
});
