import type { BrowserContext, Page, Worker } from "@playwright/test";
import { badgeColor, classicThemeColor, parseThemeColor, tokensFor } from "../src/shared/themeColor.ts";
import { clickInlineButton, expect, openLoginPage, signInAndUnlock, storedConnection, test } from "./fixtures.ts";

const hexToRgb = (hex: string): string => {
  const n = Number.parseInt(hex.slice(1), 16);
  return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
};

const badgeBgHex = async (worker: Worker, tabId?: number): Promise<string> => {
  const [r, g, b] = await worker.evaluate(
    (id) => chrome.action.getBadgeBackgroundColor(id === undefined ? {} : { tabId: id }),
    tabId,
  );
  return `#${[r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("")}`;
};

// Reads computed styles inside a closed Shadow DOM on `page` via CDP (pierce: true),
// so the extension's closed shadow mode stays intact while tests verify exact rendered colors.
const closedShadowColors = async (context: BrowserContext, page: Page, selector: string): Promise<string[]> => {
  const cdp = await context.newCDPSession(page);
  try {
    await cdp.send("DOM.enable");
    await cdp.send("CSS.enable");
    const { root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true });
    type CdpNode = {
      nodeId: number;
      localName?: string;
      attributes?: string[];
      children?: CdpNode[];
      shadowRoots?: CdpNode[];
    };
    const matches: number[] = [];
    const wantClass = selector.startsWith(".") ? selector.slice(1) : "";
    const visit = (node: CdpNode, inShadow: boolean) => {
      if (inShadow && wantClass !== "" && node.attributes !== undefined) {
        for (let i = 0; i < node.attributes.length; i += 2) {
          if (node.attributes[i] === "class" && (node.attributes[i + 1] ?? "").split(/\s+/).includes(wantClass)) {
            matches.push(node.nodeId);
          }
        }
      }
      node.children?.forEach((child) => visit(child, inShadow));
      node.shadowRoots?.forEach((sr) => visit(sr, true));
    };
    visit(root, false);

    const results: string[] = [];
    for (const nodeId of matches) {
      const { computedStyle } = await cdp.send("CSS.getComputedStyleForNode", { nodeId });
      const bg = computedStyle.find((entry) => entry.name === "background-color")?.value;
      if (bg !== undefined) {
        results.push(bg);
      }
    }
    return results;
  } finally {
    await cdp.detach();
  }
};

const resetQuarkThemes = async (quark: Parameters<typeof signInAndUnlock>[1]) => {
  const adminToken = await quark.api.login(quark.seed.owner.username, quark.seed.owner.password);
  await quark.api.expectOk(
    quark.api.call("PUT", "/settings/theme-color", { themeColor: "" }, adminToken),
    "reset PUT /settings/theme-color",
  );
  await quark.api.expectOk(quark.api.call("PUT", "/settings/me", {}, adminToken), "reset PUT /settings/me");
  await quark.api.expectOk(quark.api.call("POST", "/auth/logout", undefined, adminToken), "logout admin helper");
};

test.afterEach(async ({ quark }) => {
  await resetQuarkThemes(quark);
});

test("syncs household and per-account themeColor across popup, options, badge, and closed-shadow picker/savebar in dark, light, and high-contrast modes, and resets on sign-out and 401", async ({
  context,
  extensionId,
  popup,
  quark,
  site,
  worker,
}) => {
  // Set household themeColor to "blue" before signing in.
  const adminToken = await quark.api.login(quark.seed.owner.username, quark.seed.owner.password);
  const pubBefore = await quark.api.expectOk<{ themeColor: string }>(
    quark.api.call("GET", "/settings/public"),
    "GET /settings/public",
  );
  expect(pubBefore.themeColor).toBe("");
  await quark.api.expectOk(
    quark.api.call("PUT", "/settings/theme-color", { themeColor: "blue" }, adminToken),
    "PUT /settings/theme-color (blue)",
  );
  expect(
    (await quark.api.expectOk<{ themeColor: string }>(quark.api.call("GET", "/settings/public"), "GET /settings/public")).themeColor,
  ).toBe("blue");

  // While disconnected, popup stays on Classic and makes no settings requests.
  await quark.clearWire();
  await popup.emulateMedia({ colorScheme: "dark", contrast: "no-preference" });
  expect(await popup.locator("body").evaluate((el) => getComputedStyle(el).backgroundColor)).toBe(
    hexToRgb(tokensFor(classicThemeColor, "dark").background),
  );
  expect((await quark.wire()).filter((req) => req.path.includes("/settings/"))).toEqual([]);

  // Sign in: popup, options, toolbar badge, and in-page UI reflect "blue" across dark, light, and high-contrast modes.
  await signInAndUnlock(popup, quark);
  const blue = parseThemeColor("blue");

  await expect
    .poll(() => popup.locator("header.bar").evaluate((el) => getComputedStyle(el).backgroundColor))
    .toBe(hexToRgb(tokensFor(blue, "dark").chrome));
  expect(await popup.locator("body").evaluate((el) => getComputedStyle(el).backgroundColor)).toBe(
    hexToRgb(tokensFor(blue, "dark").background),
  );
  expect(await popup.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--primary").trim())).toBe(
    tokensFor(blue, "dark").primary,
  );

  // Light mode and high-contrast mode in popup.
  await popup.emulateMedia({ colorScheme: "light", contrast: "no-preference" });
  await expect
    .poll(() => popup.locator("header.bar").evaluate((el) => getComputedStyle(el).backgroundColor))
    .toBe(hexToRgb(tokensFor(blue, "light").chrome));
  expect(await popup.locator("body").evaluate((el) => getComputedStyle(el).backgroundColor)).toBe(
    hexToRgb(tokensFor(blue, "light").background),
  );

  await popup.emulateMedia({ colorScheme: "dark", contrast: "more" });
  await expect
    .poll(() => popup.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--primary").trim()))
    .toBe(tokensFor(blue, "dark", { highContrast: true }).primary);
  expect(await popup.locator("body").evaluate((el) => getComputedStyle(el).backgroundColor)).toBe(
    hexToRgb(tokensFor(blue, "dark", { highContrast: true }).background),
  );
  await popup.emulateMedia({ colorScheme: "dark", contrast: "no-preference" });

  // Options page paints immediately from cached storage.local and reflects derived theme tokens.
  const options = await context.newPage();
  await options.emulateMedia({ colorScheme: "light", contrast: "no-preference" });
  await options.goto(`chrome-extension://${extensionId}/options.html`);
  await expect(options.getByRole("heading", { name: "Quark Vault options" })).toBeVisible();
  expect(await options.locator("body").evaluate((el) => getComputedStyle(el).backgroundColor)).toBe(
    hexToRgb(tokensFor(blue, "light").background),
  );
  expect(await options.locator("#connection").evaluate((el) => getComputedStyle(el).backgroundColor)).toBe(
    hexToRgb(tokensFor(blue, "light").card),
  );

  // Open login page: toolbar badge, closed-shadow inline picker, and closed-shadow save bar reflect "blue"
  // while leaving the page's light DOM completely untouched.
  const { page: loginPage, tabId } = await openLoginPage(context, worker, `${site}/`);
  await loginPage.emulateMedia({ colorScheme: "dark", contrast: "no-preference" });
  expect(await badgeBgHex(worker, tabId)).toBe(badgeColor(blue));

  await expect.poll(() => loginPage.locator("body > div").count()).toBeGreaterThan(0);
  await clickInlineButton(loginPage, await loginPage.locator("#pw").boundingBox());
  await expect
    .poll(() => closedShadowColors(context, loginPage, ".trigger"))
    .toContain(hexToRgb(tokensFor(blue, "dark").primary));
  await expect
    .poll(() => closedShadowColors(context, loginPage, ".panel"))
    .toContain(hexToRgb(tokensFor(blue, "dark").card));

  await loginPage.emulateMedia({ colorScheme: "light", contrast: "more" });
  await expect
    .poll(() => closedShadowColors(context, loginPage, ".trigger"))
    .toContain(hexToRgb(tokensFor(blue, "light", { highContrast: true }).primary));
  await loginPage.keyboard.press("Escape");

  // Verify zero theme tokens or attributes leaked to the page's light DOM.
  const lightDomCheck = await loginPage.evaluate(() => ({
    docAttrs: document.documentElement.getAttributeNames(),
    docPrimary: getComputedStyle(document.documentElement).getPropertyValue("--primary"),
    hostPrimaries: [...document.body.querySelectorAll("div")]
      .map((el) => getComputedStyle(el).getPropertyValue("--primary"))
      .filter((v) => v !== ""),
  }));
  expect(lightDomCheck).toEqual({ docAttrs: [], docPrimary: "", hostPrimaries: [] });

  // Trigger the in-page save bar with a new login and verify its closed Shadow DOM primary button color.
  await loginPage.emulateMedia({ colorScheme: "dark", contrast: "no-preference" });
  await loginPage.locator("#user").fill("new-person");
  await loginPage.locator("#pw").fill("brand-new-secret");
  await loginPage.locator("button[type=submit]").click();
  await expect
    .poll(() => closedShadowColors(context, loginPage, ".mark"))
    .toContain(hexToRgb(tokensFor(blue, "dark").primary));

  // Per-account custom #rrggbb in PUT /settings/me overrides household "blue" when opening popup/options.
  const customSeed = "#d946ef";
  await quark.api.expectOk(
    quark.api.call("PUT", "/settings/me", { themeColor: customSeed }, adminToken),
    "PUT /settings/me (#d946ef)",
  );
  await popup.reload();
  const customTheme = parseThemeColor(customSeed);
  await expect
    .poll(() => popup.locator("header.bar").evaluate((el) => getComputedStyle(el).backgroundColor))
    .toBe(hexToRgb(tokensFor(customTheme, "dark").chrome));
  await expect.poll(() => badgeBgHex(worker, tabId)).toBe(badgeColor(customTheme));

  // Empty themeColor in PUT /settings/me falls back to household "blue".
  await quark.api.expectOk(
    quark.api.call("PUT", "/settings/me", { themeColor: "" }, adminToken),
    "PUT /settings/me (empty)",
  );
  await popup.reload();
  await expect
    .poll(() => popup.locator("header.bar").evaluate((el) => getComputedStyle(el).backgroundColor))
    .toBe(hexToRgb(tokensFor(blue, "dark").chrome));

  // Signing out resets popup, options, storage.local, and toolbar badge back to Classic (#111111).
  await options.getByRole("button", { name: "Sign out" }).click();
  await expect
    .poll(() => options.locator("body").evaluate((el) => getComputedStyle(el).backgroundColor))
    .toBe(hexToRgb(tokensFor(classicThemeColor, "light").background));
  await expect
    .poll(() => popup.locator("header.bar").evaluate((el) => getComputedStyle(el).backgroundColor))
    .toBe(hexToRgb(tokensFor(classicThemeColor, "dark").chrome));
  await expect.poll(() => badgeBgHex(worker, tabId)).toBe("#111111");
  expect(await worker.evaluate(async () => (await chrome.storage.local.get("themeColor")).themeColor)).toBeUndefined();

  await quark.api.expectOk(quark.api.call("POST", "/auth/logout", undefined, adminToken), "cleanup admin session");
});

test("resets popup, cached storage.local, and toolbar badge back to classic when a session expires with 401", async ({
  popup,
  quark,
  worker,
}) => {
  const adminToken = await quark.api.login(quark.seed.owner.username, quark.seed.owner.password);
  await quark.api.expectOk(
    quark.api.call("PUT", "/settings/theme-color", { themeColor: "violet" }, adminToken),
    "PUT /settings/theme-color (violet)",
  );
  const violet = parseThemeColor("violet");

  await popup.emulateMedia({ colorScheme: "dark", contrast: "no-preference" });
  await signInAndUnlock(popup, quark);
  await expect
    .poll(() => popup.locator("header.bar").evaluate((el) => getComputedStyle(el).backgroundColor))
    .toBe(hexToRgb(tokensFor(violet, "dark").chrome));
  await expect.poll(() => badgeBgHex(worker)).toBe(badgeColor(violet));

  const { token: extToken } = (await storedConnection(worker)).session!;
  await quark.api.expectOk(quark.api.call("POST", "/auth/logout", undefined, extToken), "revoke ext session");

  await popup.reload();
  await expect(popup.getByRole("heading", { name: "Connect to your Quark" })).toBeVisible();
  await expect
    .poll(() => popup.locator("header.bar").evaluate((el) => getComputedStyle(el).backgroundColor))
    .toBe(hexToRgb(tokensFor(classicThemeColor, "dark").chrome));
  await expect.poll(() => badgeBgHex(worker)).toBe("#111111");
  expect(await worker.evaluate(async () => (await chrome.storage.local.get("themeColor")).themeColor)).toBeUndefined();

  await quark.api.expectOk(quark.api.call("POST", "/auth/logout", undefined, adminToken), "cleanup admin session");
});
