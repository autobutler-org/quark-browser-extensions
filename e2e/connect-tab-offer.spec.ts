import http from "node:http";
import type { BrowserContext, Page, Worker } from "@playwright/test";
import { expect, signInAndUnlock, storedConnection, test } from "./fixtures.ts";
import { listen } from "./support/listen.ts";
import { startMockQuark } from "./support/mock-quark.ts";

const tabIds = (worker: Worker) => worker.evaluate(async () => (await chrome.tabs.query({})).map((tab) => tab.id!));

// Opens `url` in a tab and opens the popup over it with the activeTab URL readable, as clicking the toolbar icon does.
const popupOver = async (context: BrowserContext, worker: Worker, extensionId: string, url: string) => {
  const before = await tabIds(worker);
  const page = await context.newPage();
  await page.goto(url);
  const tabId = (await tabIds(worker)).find((id) => !before.includes(id))!;
  const popup = await context.newPage();
  await popup.setViewportSize({ width: 360, height: 580 });
  const errors: string[] = [];
  popup.on("pageerror", (error) => errors.push(error.message));
  await popup.addInitScript(
    ([id, tabUrl]) => {
      chrome.tabs.query = (() => Promise.resolve([{ id, url: tabUrl, active: true }])) as unknown as typeof chrome.tabs.query;
    },
    [tabId, url] as const,
  );
  await popup.goto(`chrome-extension://${extensionId}/popup.html`);
  return { page, popup, errors };
};

const startServer = async (handler: http.RequestListener) => {
  const server = http.createServer(handler);
  const port = await listen(server);
  return {
    origin: `http://127.0.0.1:${port}`,
    stop: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
};

test("prefills the active tab's Quark address (http with port) without auto-submitting, and connects when confirmed (#236)", async ({
  context,
  extensionId,
  quark,
  worker,
}) => {
  await quark.clearWire();
  const { popup, errors } = await popupOver(context, worker, extensionId, `${quark.server}/login?next=/vault`);

  await expect(popup.locator("#server")).toHaveValue(quark.server);
  await expect(popup.locator("#server-tab-note")).toContainText(quark.server);
  await expect(popup.locator("#server-tab-note")).toContainText("current tab");

  // Only the unauthenticated status probe ran against the API: no credentials, no login submission.
  const apiCalls = (await quark.wire()).filter((request) => request.path.startsWith("/api/"));
  expect(apiCalls).toEqual([{ method: "GET", path: "/api/v1/auth/status", body: null }]);

  await popup.fill("#username", quark.seed.owner.username);
  await popup.fill("#password", quark.seed.owner.password);
  await popup.click("button[type=submit]");
  await expect(popup.getByText("All entries · 2")).toBeVisible({ timeout: 30_000 });
  expect(errors).toEqual([]);
});

test("leaves the connect form alone on a non-Quark tab and on an HTML 200 answer (#236)", async ({
  context,
  extensionId,
  worker,
}) => {
  const nonQuark = await startServer((_req, res) => {
    res.writeHead(404, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
    res.end(JSON.stringify({ error: "not found" }));
  });
  const html200 = await startServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html", "Access-Control-Allow-Origin": "*" });
    res.end("<!doctype html><html><body><h1>Not a Quark</h1></body></html>");
  });

  try {
    for (const origin of [nonQuark.origin, html200.origin]) {
      const { popup, errors } = await popupOver(context, worker, extensionId, `${origin}/`);
      await expect(popup.getByRole("heading", { name: "Connect to your Quark" })).toBeVisible();
      // Give any probe time to settle and confirm the form stays untouched.
      await popup.waitForTimeout(200);
      await expect(popup.locator("#server")).toHaveValue("");
      await expect(popup.locator("#server-tab-note")).toHaveCount(0);
      await expect(popup.locator("#tab-quark-offer")).toHaveCount(0);
      expect(errors).toEqual([]);
      await popup.close();
    }
  } finally {
    await Promise.all([nonQuark.stop(), html200.stop()]);
  }
});

test("keeps a different saved Quark address and offers the current tab's Quark as a choice (#236)", async ({
  context,
  extensionId,
  popup: initialPopup,
  quark,
  worker,
}) => {
  await signInAndUnlock(initialPopup, quark);
  const options: Page = await context.newPage();
  await options.goto(`chrome-extension://${extensionId}/options.html`);
  await options.getByRole("button", { name: "Sign out" }).click();
  await expect.poll(() => storedConnection(worker)).toEqual({ session: undefined, local: undefined });

  const otherQuark = await startMockQuark();
  try {
    const { popup, errors } = await popupOver(context, worker, extensionId, `${otherQuark.server}/`);
    await expect(popup.getByRole("heading", { name: "Connect to your Quark" })).toBeVisible();
    await expect(popup.locator("#server")).toHaveValue(quark.server);

    const offer = popup.locator("#tab-quark-offer");
    await expect(offer).toBeVisible();
    await expect(offer).toContainText(otherQuark.server);

    await popup.getByRole("button", { name: `Use ${otherQuark.server}` }).click();
    await expect(popup.locator("#server")).toHaveValue(otherQuark.server);
    await expect(popup.locator("#server-tab-note")).toBeVisible();
    await expect(popup.locator("#server-tab-note")).toContainText(otherQuark.server);
    await expect(offer).toBeHidden();
    expect(errors).toEqual([]);
  } finally {
    await otherQuark.stop();
  }
});
