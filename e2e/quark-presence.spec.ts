import type { Page } from "@playwright/test";
import { expect, signInAndUnlock, storedConnection, test } from "./fixtures.ts";
import { framedPath, pagePath } from "./support/proxy.ts";

const markerOn = (page: Page) =>
  page.evaluate(() => ({
    has: document.documentElement.hasAttribute("data-quark-extension"),
    value: document.documentElement.getAttribute("data-quark-extension"),
    attrs: document.documentElement.getAttributeNames(),
    messages: (window as unknown as { __messages?: unknown[] }).__messages ?? [],
  }));

const routedHtml =
  '<!doctype html><html><head><meta charset="utf-8"><script>window.__messages = []; window.addEventListener("message", (e) => window.__messages.push(e.data));</script></head><body><p>Other</p></body></html>';

test("sets data-quark-extension only on the connected Quark's top frame, updates open tabs live, and ignores vault lock", async ({
  context,
  extensionId,
  popup,
  quark,
  site,
  worker,
}) => {
  const quarkPageUrl = `${quark.server}${pagePath}`;
  const sameHostDifferentPort = `http://127.0.0.1:${new URL(site).port}/`;
  const lookalikes = [
    "http://quark.local.example.com/",
    "http://evilquark.local/",
    "http://sub.quark.local/",
  ];
  for (const url of lookalikes) {
    await context.route(url, (route) => route.fulfill({ status: 200, contentType: "text/html", body: routedHtml }));
  }

  // Open the Quark tab and another origin before connecting: neither gets the marker.
  const openQuark = await context.newPage();
  await openQuark.goto(quarkPageUrl);
  const otherSite = await context.newPage();
  await otherSite.goto(`${site}/signup`);
  const beforeOtherHtml = await otherSite.evaluate(() => document.documentElement.outerHTML);

  expect(await markerOn(openQuark)).toEqual({ has: false, value: null, attrs: [], messages: [] });
  expect(await openSiteMarker(otherSite)).toEqual({ has: false, value: null, attrs: [] });

  // Connecting sets the marker on the already-open Quark tab without a reload or focus.
  await signInAndUnlock(popup, quark);
  await expect.poll(() => markerOn(openQuark)).toEqual({
    has: true,
    value: "",
    attrs: ["data-quark-extension"],
    messages: [],
  });
  expect(await otherSite.evaluate(() => document.documentElement.outerHTML)).toBe(beforeOtherHtml);

  // Subframes never get it, including a same-origin iframe on the connected Quark.
  const framedQuark = await context.newPage();
  await framedQuark.goto(`${quark.server}${framedPath}`);
  await expect.poll(() => markerOn(framedQuark)).toMatchObject({ has: true, value: "", attrs: ["data-quark-extension"] });
  const subFrame = framedQuark.frameLocator("#sub");
  await expect(subFrame.locator("h1")).toHaveText("Quark");
  expect(
    await framedQuark.evaluate(() => {
      const doc = (document.getElementById("sub") as HTMLIFrameElement).contentDocument!;
      return doc.documentElement.hasAttribute("data-quark-extension");
    }),
  ).toBe(false);

  // Other origins (localhost vs 127.0.0.1 on the same machine, different port on 127.0.0.1, look-alikes) stay untouched.
  for (const url of [sameHostDifferentPort, ...lookalikes]) {
    const page = await context.newPage();
    await page.goto(url);
    await page.waitForTimeout(300);
    expect(await markerOn(page), url).toEqual({ has: false, value: null, attrs: [], messages: [] });
    await page.close();
  }

  // Locking the vault does not change the marker on open tabs or newly opened Quark tabs.
  await popup.getByRole("button", { name: "Lock vault" }).click();
  await expect(popup.getByRole("heading", { name: "Vault is locked" })).toBeVisible();
  expect(await markerOn(openQuark)).toMatchObject({ has: true, value: "" });
  const lockedQuark = await context.newPage();
  await lockedQuark.goto(quarkPageUrl);
  await expect.poll(() => markerOn(lockedQuark)).toMatchObject({ has: true, value: "" });

  // Signing out removes the marker from already-open Quark tabs without a reload.
  const options = await context.newPage();
  await options.goto(`chrome-extension://${extensionId}/options.html`);
  await options.getByRole("button", { name: "Sign out" }).click();
  await expect.poll(() => markerOn(openQuark)).toMatchObject({ has: false, value: null, attrs: [] });
  await expect.poll(() => markerOn(lockedQuark)).toMatchObject({ has: false, value: null, attrs: [] });

  // A page opened at the previously connected Quark address while signed out still gets nothing.
  const afterSignOut = await context.newPage();
  await afterSignOut.goto(quarkPageUrl);
  await afterSignOut.waitForTimeout(300);
  expect(await markerOn(afterSignOut)).toEqual({ has: false, value: null, attrs: [], messages: [] });

  // A session that ends with a 401 also removes the marker from already-open Quark tabs without a reload.
  await popup.reload();
  await signInAndUnlock(popup, quark);
  await expect.poll(() => markerOn(openQuark)).toMatchObject({ has: true, value: "" });
  const { token } = (await storedConnection(worker)).session!;
  expect((await quark.api.call("POST", "/auth/logout", undefined, token)).status).toBe(200);
  // Force a fresh request to Quark (bypassing the 30s entries cache by locking then reading state).
  await popup.evaluate(() => chrome.runtime.sendMessage({ type: "lock" }));
  await popup.evaluate(() => chrome.runtime.sendMessage({ type: "state" }));
  await expect.poll(() => markerOn(openQuark)).toMatchObject({ has: false, value: null, attrs: [] });
});

const openSiteMarker = (page: Page) =>
  page.evaluate(() => ({
    has: document.documentElement.hasAttribute("data-quark-extension"),
    value: document.documentElement.getAttribute("data-quark-extension"),
    attrs: document.documentElement.getAttributeNames(),
  }));
