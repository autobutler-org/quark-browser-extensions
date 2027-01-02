// The four 1280x800 screenshots the Chrome Web Store and AMO listings use,
// plus the 440x280 Chrome Web Store small promo tile. Run it through
// scripts/screenshots.config.js, which explains the setup. Each shot is the
// real extension against the e2e Quark; only the test site's sign-in page is
// restyled, and the popup, which tests open as a tab, is told which tab it is
// over and drawn onto that page the way the toolbar would show it.
/* global Buffer, chrome, document, window, URL */
import { mkdir, readFile, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { clickInlineButton, expect, openLoginPage, signInAndUnlock, test } from "../e2e/fixtures.ts";
import { vaultItems } from "../e2e/support/vault.ts";

// Under .output/, which git ignores and the AMO sources zip leaves out.
const out = fileURLToPath(new URL("../.output/store-screenshots/", import.meta.url));
const staticDir = fileURLToPath(new URL("../static/", import.meta.url));
const size = { width: 1280, height: 800 };
const promoSize = { width: 440, height: 280 };

// More logins than the seed's two, so the popup's list looks lived in.
const extraEntries = [
  { kind: "entry", name: "Webmail", url: "https://mail.example.com", username: "alice@example.com", password: "Correct-Horse-7" },
  { kind: "entry", name: "Router", url: "http://192.168.1.1", username: "admin", password: "router-pass-1" },
  { kind: "entry", name: "Bank", url: "https://bank.example", username: "alice.smith", password: "Battery-Staple-9" },
];

// The test site's sign-in form, with the same field ids and submit handling,
// dressed up for a store listing.
const signInPage = `<!doctype html>
<html><head><title>Sign in · Northwind</title><style>
  :root { color-scheme: light; }
  body { margin: 0; font: 15px/1.4 system-ui, sans-serif; background: linear-gradient(135deg, #e0f2fe, #f8fafc 60%); color: #0f172a; }
  main { min-height: 100vh; display: grid; place-items: center; }
  .card { width: 360px; padding: 32px; background: #fff; border-radius: 14px; box-shadow: 0 10px 40px rgb(15 23 42 / 0.12); }
  h1 { margin: 0 0 4px; font-size: 22px; }
  p { margin: 0 0 20px; color: #475569; }
  form { display: flex; flex-direction: column; gap: 14px; }
  label { display: flex; flex-direction: column; gap: 6px; font-weight: 600; font-size: 13px; }
  input { height: 40px; padding: 0 12px; border: 1px solid #cbd5e1; border-radius: 8px; background: #fff; color: #0f172a; font: inherit; }
  button { height: 42px; border: 0; border-radius: 8px; background: #0f172a; color: #fff; font: inherit; font-weight: 600; }
</style></head><body>
<main><div class="card">
  <h1>Northwind</h1>
  <p>Sign in to your account</p>
  <form id="f">
    <label>Username <input id="user" type="text" autocomplete="username"></label>
    <label>Password <input id="pw" type="password" autocomplete="current-password"></label>
    <button type="submit">Sign in</button>
  </form>
</div></main>
<script>document.getElementById("f").addEventListener("submit", (e) => e.preventDefault());</script>
</body></html>`;

/** @param {Buffer} data @param {string} mime */
const dataUri = (data, mime) => `data:${mime};base64,${data.toString("base64")}`;

/** @param {Buffer} data */
const pngDimensions = (data) => {
  if (data.length < 24 || data.readUInt32BE(0) !== 0x89504e47) return undefined;
  return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
};

// Draws a popup screenshot over a page screenshot, hanging from the toolbar's
// top right corner.
/**
 * @param {import("@playwright/test").BrowserContext} context
 * @param {Buffer} background
 * @param {Buffer} popupImage
 */
const overlay = async (context, background, popupImage) => {
  const canvas = await context.newPage();
  await canvas.setViewportSize(size);
  await canvas.setContent(`<!doctype html><body style="margin:0;position:relative;width:1280px;height:800px;overflow:hidden">
<img src="${dataUri(background, "image/png")}" style="position:absolute;inset:0">
<img src="${dataUri(popupImage, "image/png")}" style="position:absolute;top:8px;right:16px;border-radius:12px;border:1px solid #2d2c29;box-shadow:0 12px 40px rgb(0 0 0 / 0.34)">
</body>`);
  await canvas.waitForFunction(() => [...document.images].every((img) => img.complete));
  await canvas.screenshot({ path: `${out}1-popup.png` });
  await canvas.close();
};

// Renders the 440x280 Chrome Web Store small promo tile using the bundled
// Geist WOFF2 fonts, Quark Classic warm-dark palette, and 3-lobe Quark mark.
/** @param {import("@playwright/test").BrowserContext} context */
const renderPromoTile = async (context) => {
  const [geistRegular, geistMedium, geistSemiBold, markPng] = await Promise.all([
    readFile(`${staticDir}fonts/Geist-Regular.woff2`),
    readFile(`${staticDir}fonts/Geist-Medium.woff2`),
    readFile(`${staticDir}fonts/Geist-SemiBold.woff2`),
    readFile(`${staticDir}icons/icon-128.png`),
  ]);
  const tile = await context.newPage();
  await tile.setViewportSize(promoSize);
  await tile.setContent(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><style>
  @font-face { font-family: "Geist"; src: url("${dataUri(geistRegular, "font/woff2")}") format("woff2"); font-weight: 400; font-style: normal; }
  @font-face { font-family: "Geist"; src: url("${dataUri(geistMedium, "font/woff2")}") format("woff2"); font-weight: 500; font-style: normal; }
  @font-face { font-family: "Geist"; src: url("${dataUri(geistSemiBold, "font/woff2")}") format("woff2"); font-weight: 600; font-style: normal; }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    width: 440px;
    height: 280px;
    overflow: hidden;
    background: #161615;
    color: #f2f1ee;
    font-family: "Geist", system-ui, -apple-system, sans-serif;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px;
  }
  .frame {
    width: 100%;
    height: 100%;
    border-radius: 12px;
    background: #1d1d1b;
    border: 1px solid #2d2c29;
    padding: 28px 32px;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
  }
  .brand-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  .mark-box {
    width: 56px;
    height: 56px;
    border-radius: 12px;
    background: #252523;
    border: 1px solid #2d2c29;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .mark-box img {
    width: 38px;
    height: 38px;
    display: block;
  }
  .pill {
    height: 28px;
    padding: 0 10px;
    border-radius: 6px;
    background: #252523;
    border: 1px solid #2d2c29;
    color: #9c9a94;
    font-size: 12px;
    font-weight: 500;
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  .pill svg {
    width: 14px;
    height: 14px;
    color: #d6d5d0;
  }
  .copy {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  h1 {
    margin: 0;
    font-size: 30px;
    line-height: 1.15;
    font-weight: 600;
    letter-spacing: -0.02em;
    color: #f2f1ee;
  }
  p {
    margin: 0;
    font-size: 15px;
    line-height: 1.45;
    font-weight: 400;
    color: #d6d5d0;
  }
</style></head><body>
  <div class="frame">
    <div class="brand-row">
      <div class="mark-box"><img src="${dataUri(markPng, "image/png")}" alt=""></div>
      <div class="pill">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M6 11h12a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-6a2 2 0 0 1 2-2z"></path>
          <path d="M8 11V7a4 4 0 0 1 8 0v4"></path>
        </svg>
        End-to-end encrypted
      </div>
    </div>
    <div class="copy">
      <h1>Quark Vault</h1>
      <p>Fill logins from the password vault on your Quark.</p>
    </div>
  </div>
</body></html>`);
  await tile.waitForFunction(() => [...document.images].every((img) => img.complete));
  await tile.evaluate(() => document.fonts.ready);
  await tile.screenshot({ path: `${out}promo-440x280.png` });
  await tile.close();
};

test("store screenshots", async ({ context, extensionId, popup, quark, site, worker }) => {
  await rm(out, { recursive: true, force: true });
  await mkdir(out, { recursive: true });
  await context.route(`${site}/`, (route) => route.fulfill({ contentType: "text/html", body: signInPage }));
  await popup.emulateMedia({ colorScheme: "dark" });

  // Add the extra logins before the popup lists, and caches, the vault.
  const token = await quark.api.login(quark.seed.owner.username, quark.seed.owner.password);
  const vault = vaultItems(quark.api, token, Buffer.from(quark.seed.vaultKey, "base64"));
  /** @type {number[]} */
  const added = [];
  // The seed's login for the test site, named after the restyled page for now.
  const local = await vault.get(quark.seed.local);
  try {
    await vault.put(quark.seed.local, { ...local, name: "Northwind" });
    for (const entry of extraEntries) {
      added.push(await vault.add(entry));
    }
    await signInAndUnlock(popup, quark);
    // Skip the first-run notices, which would cover the entry list.
    const settings = /** @type {Record<string, unknown>} */ (
      await popup.evaluate(() => chrome.runtime.sendMessage({ type: "settings" }))
    );
    await popup.evaluate(
      (/** @type {Record<string, unknown>} */ current) =>
        chrome.runtime.sendMessage({ type: "saveSettings", settings: { ...current, othersReviewed: true, welcomeSeen: true } }),
      settings,
    );
    const { page, tabId } = await openLoginPage(context, worker, site);
    await page.emulateMedia({ colorScheme: "dark" });
    await page.setViewportSize(size);

    // 1. The popup over the sign-in page: the site's match first, then every entry.
    // Without the tabs permission the browser hides the URL, which activeTab
    // would reveal when the toolbar button is clicked; say it here instead.
    await popup.addInitScript(
      (/** @type {[number, string]} */ [id, url]) => {
        const query = chrome.tabs.query.bind(chrome.tabs);
        Object.defineProperty(chrome.tabs, "query", {
          value: (/** @type {chrome.tabs.QueryInfo} */ info) =>
            info.active && info.currentWindow ? Promise.resolve([{ id, url }]) : query(info),
        });
      },
      /** @type {[number, string]} */ ([tabId, page.url()]),
    );
    await popup.reload();
    await expect(popup.getByText(/^All entries · \d+$/)).toBeVisible();
    await expect(popup.locator("button.fill.primary")).toBeVisible();
    await popup.evaluate(() => document.fonts.ready);
    const popupHeight = await popup.evaluate(() => document.documentElement.scrollHeight);
    const popupImage = await popup.screenshot({ clip: { x: 0, y: 0, width: 360, height: Math.min(popupHeight, 580) } });
    await page.bringToFront();
    await overlay(context, await page.screenshot(), popupImage);

    // 2. The inline picker, from the Quark button in the password field.
    await clickInlineButton(page, await page.locator("#pw").boundingBox());
    await page.waitForTimeout(500);
    await page.screenshot({ path: `${out}2-fill-picker.png` });
    await page.keyboard.press("Escape");

    // 3. The save bar after signing in with a login the vault doesn't have.
    await page.fill("#user", "alice@northwind.example");
    await page.fill("#pw", "a-new-password");
    await page.click("button[type=submit]");
    await expect
      .poll(() => popup.evaluate((/** @type {number} */ id) => chrome.runtime.sendMessage({ type: "pendingOffer", tabId: id }), tabId))
      .toMatchObject({ kind: "save" });
    await page.waitForTimeout(500);
    await page.screenshot({ path: `${out}3-save-offer.png` });
    await popup.evaluate(
      (/** @type {number} */ id) => chrome.runtime.sendMessage({ type: "resolveSave", action: "dismiss", tabId: id }),
      tabId,
    );

    // 4. The options page.
    const options = await context.newPage();
    await options.emulateMedia({ colorScheme: "dark" });
    await options.setViewportSize(size);
    await options.goto(`chrome-extension://${extensionId}/options.html`);
    await expect(options.getByRole("heading", { name: "Other password managers" })).toBeVisible();
    await options.evaluate(() => document.fonts.ready);
    await options.evaluate(() => window.scrollTo(0, 0));
    await options.screenshot({ path: `${out}4-options.png` });

    // 5. The 440x280 Chrome Web Store small promo tile.
    await renderPromoTile(context);

    // Verify all output PNGs exist at their required store dimensions.
    for (const file of ["1-popup.png", "2-fill-picker.png", "3-save-offer.png", "4-options.png"]) {
      const png = pngDimensions(await readFile(`${out}${file}`));
      expect(png, `${file} dimensions`).toEqual(size);
    }
    expect(pngDimensions(await readFile(`${out}promo-440x280.png`)), "promo-440x280.png dimensions").toEqual(promoSize);
  } finally {
    for (const id of added) await vault.remove(id);
    await vault.put(quark.seed.local, local);
    await quark.api.call("POST", "/auth/logout", undefined, token);
  }
});
