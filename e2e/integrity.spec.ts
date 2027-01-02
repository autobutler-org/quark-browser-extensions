import type { Page } from "@playwright/test";
import { expect, openLoginPage, signInAndUnlock, test } from "./fixtures.ts";
import { authKey } from "./support/authKey.ts";
import { ownerVault } from "./support/env.ts";

const submitLogin = async (page: Page, popup: Page, tabId: number, username: string, password: string): Promise<unknown> => {
  await page.evaluate(
    ([u, p]) => {
      (document.getElementById("user") as HTMLInputElement).value = u!;
      (document.getElementById("pw") as HTMLInputElement).value = p!;
    },
    [username, password],
  );
  await page.click("button[type=submit]");
  await page.waitForTimeout(800);
  return popup.evaluate((id) => chrome.runtime.sendMessage({ type: "pendingOffer", tabId: id }), tabId);
};

test("commits vault saves via /api/v1/vault/commit with random safe-integer IDs and retries 409 CAS conflicts", async ({
  context,
  popup,
  quark,
  site,
  worker,
}) => {
  await quark.clearWire();
  await signInAndUnlock(popup, quark);

  const initialWire = await quark.wire();
  expect(initialWire.some((r) => r.path.startsWith("/api/v0/"))).toBe(false);
  expect(initialWire.map((r) => `${r.method} ${r.path}`)).toContain("GET /api/v1/vault/state");

  const vault = await ownerVault(quark);
  const { page, tabId } = await openLoginPage(context, worker, site);
  const otherDeviceId = 42424242;
  let extensionSavedId: number | undefined;

  try {
    expect(await submitLogin(page, popup, tabId, "cas-user@example.com", "cas-secret")).toMatchObject({
      kind: "save",
      username: "cas-user@example.com",
    });

    // Pause the extension's first POST /api/v1/vault/commit after it read the current counter so another device can
    // commit first, triggering a real 409 Conflict from Quark.
    await worker.evaluate(() => {
      const w = globalThis as unknown as {
        __pausedCommit?: boolean;
        __releaseCommit?: () => void;
      };
      w.__pausedCommit = false;
      const realFetch = globalThis.fetch.bind(globalThis);
      globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (init?.method === "POST" && url.endsWith("/api/v1/vault/commit") && !w.__pausedCommit) {
          w.__pausedCommit = true;
          await new Promise<void>((resolve) => {
            w.__releaseCommit = resolve;
          });
          globalThis.fetch = realFetch;
        }
        return realFetch(input, init);
      };
    });

    await quark.clearWire();
    const saving = popup.evaluate((id) => chrome.runtime.sendMessage({ type: "resolveSave", action: "save", tabId: id }), tabId);

    await expect
      .poll(() => worker.evaluate(() => !!(globalThis as unknown as { __pausedCommit?: boolean }).__pausedCommit))
      .toBe(true);

    const beforeOther = await vault.state();
    const otherItem = vault.sealWithId(otherDeviceId, {
      kind: "entry",
      name: "Other Device",
      url: "https://other.example",
      username: "other",
      password: "other-password",
    });
    const mergedForOther = [...beforeOther.items.filter((i) => i.id !== otherDeviceId), otherItem];
    await vault.commit({
      expectedCounter: beforeOther.counter,
      manifest: vault.signManifest(beforeOther.counter + 1, mergedForOther),
      put: [otherItem],
    });

    await worker.evaluate(() => (globalThis as unknown as { __releaseCommit?: () => void }).__releaseCommit?.());
    expect(await saving).toEqual({ ok: true, value: null });

    const commitCalls = (await quark.wire()).filter((r) => r.method === "POST" && r.path === "/api/v1/vault/commit");
    expect(commitCalls).toHaveLength(2);

    const afterState = await vault.state();
    expect(afterState.counter).toBe(beforeOther.counter + 2);
    const knownIds = new Set([quark.seed.folderId, quark.seed.local, quark.seed.github, otherDeviceId]);
    const addedIds = afterState.items.map((i) => i.id).filter((id) => !knownIds.has(id));
    expect(addedIds).toHaveLength(1);
    extensionSavedId = addedIds[0]!;
    expect(Number.isSafeInteger(extensionSavedId)).toBe(true);
    expect(extensionSavedId).toBeGreaterThanOrEqual(1);
    expect(extensionSavedId).toBeLessThanOrEqual(Number.MAX_SAFE_INTEGER);
    expect(await vault.get(otherDeviceId)).toMatchObject({ name: "Other Device" });
    expect(await vault.get(extensionSavedId)).toMatchObject({ username: "cas-user@example.com", password: "cas-secret" });
  } finally {
    if (extensionSavedId !== undefined) await vault.remove(extensionSavedId);
    await vault.remove(otherDeviceId);
  }
});

test("detects rollback across sign-out and tampering, blocks autofill and writes with copy-only fallback, and updates pin on confirmation", async ({
  context,
  popup,
  quark,
  site,
  worker,
}) => {
  const vault = await ownerVault(quark);
  const { salt } = await quark.api.salt(quark.seed.owner.username);
  const ownerAuthKey = authKey(quark.seed.owner.password, salt);
  const storedKey = await quark.api.expectOk<Record<string, unknown>>(
    quark.api.call("GET", "/vault/key", undefined, vault.token),
    "GET /vault/key",
  );
  const initialState = await vault.state();

  try {
    await signInAndUnlock(popup, quark);
    const state1 = await vault.state();
    expect(state1.counter).toBeGreaterThanOrEqual(1);

    // Advance the vault to counter + 1 and force a fresh sync so the extension's IndexedDB head pin records it.
    const olderDate = Date.UTC(2026, 11, 15, 12, 0, 0);
    const olderManifest = vault.signManifest(1, state1.items, olderDate);
    const newerCounter = state1.counter + 1;
    await vault.commit({
      expectedCounter: state1.counter,
      manifest: vault.signManifest(newerCounter, state1.items, Date.UTC(2026, 11, 28, 12, 0, 0)),
    });
    expect(await popup.evaluate(() => chrome.runtime.sendMessage({ type: "entries", fresh: true }))).toMatchObject({
      ok: true,
    });
    await popup.reload();
    await expect(popup.getByText("All entries · 2")).toBeVisible({ timeout: 30_000 });

    // Sign out of the extension: the IndexedDB head pin must survive sign-out!
    await popup.evaluate(() => chrome.runtime.sendMessage({ type: "signOut" }));
    await popup.reload();
    await expect(popup.getByRole("heading", { name: "Connect to your Quark" })).toBeVisible();

    // Simulate a backup restore to counter 1 on the Quark using the same wrapped vault key.
    const { createdAt: _c, updatedAt: _u, ...keyFields } = storedKey;
    await quark.api.expectOk(quark.api.call("DELETE", "/vault", { password: ownerAuthKey }, vault.token), "DELETE /vault");
    await quark.api.expectOk(
      quark.api.call("PUT", "/vault/key", { ...keyFields, password: ownerAuthKey }, vault.token),
      "PUT /vault/key",
    );
    await vault.commit({
      expectedCounter: 0,
      manifest: olderManifest,
      put: state1.items,
    });

    // Sign back in: rollback banner appears, Fill buttons are absent, Copy still works!
    await signInAndUnlock(popup, quark);
    await expect(popup.getByText("Your vault looks older than it was")).toBeVisible();
    await expect(popup.getByText("2026-12-15")).toBeVisible();
    await expect(popup.locator(".fill")).toHaveCount(0);

    // Autofill and writes fail closed on the login page.
    const beforeTabIds = await worker.evaluate(async () => (await chrome.tabs.query({})).map((t) => t.id!));
    const loginPage = await context.newPage();
    await loginPage.goto(site);
    await loginPage.waitForTimeout(800);
    const tabId = await worker.evaluate(async (known) => {
      const tabs = await chrome.tabs.query({});
      return tabs.find((t) => t.id !== undefined && !known.includes(t.id))?.id ?? null;
    }, beforeTabIds);
    expect(tabId).not.toBeNull();
    expect(await worker.evaluate((id) => chrome.action.getBadgeText({ tabId: id }), tabId!)).toBe("");
    expect(await submitLogin(loginPage, popup, tabId!, "blocked@example.com", "blocked-pw")).toBeNull();

    expect(
      await popup.evaluate(([id, entryId]) => chrome.runtime.sendMessage({ type: "fillInTab", tabId: id, entryId }), [
        tabId!,
        quark.seed.local,
      ] as const),
    ).toEqual({
      ok: false,
      error: { kind: "refused", reason: "Autofill is paused until you review your vault in Quark Vault." },
    });

    // Copy fallback in popup works via reveal.
    expect(
      await popup.evaluate((entryId) => chrome.runtime.sendMessage({ type: "reveal", entryId }), quark.seed.local),
    ).toEqual({
      ok: true,
      value: { username: "alice", password: "s3cret" },
    });

    // Explicit two-step confirmation lowers the head pin and restores autofill.
    await popup.getByRole("button", { name: "Keep this version" }).click();
    await expect(popup.getByText(/Only continue if you restored your vault yourself/)).toBeVisible();
    await popup.getByRole("button", { name: "Keep this version" }).click();

    await expect(popup.getByText("Your vault looks older than it was")).toHaveCount(0);
    await loginPage.reload();
    await expect
      .poll(() => worker.evaluate((id) => chrome.action.getBadgeText({ tabId: id }), tabId!))
      .toBe("1");
    expect(
      await popup.evaluate(([id, entryId]) => chrome.runtime.sendMessage({ type: "fillInTab", tabId: id, entryId }), [
        tabId!,
        quark.seed.local,
      ] as const),
    ).toEqual({ ok: true, value: null });
    await expect(loginPage.locator("#user")).toHaveValue("alice");
    await expect(loginPage.locator("#pw")).toHaveValue("s3cret");

    // Now inject tampering: commit a manifest that omits the GitHub item while leaving it stored on the server.
    const current = await vault.state();
    const omittedManifest = vault.signManifest(
      current.counter + 1,
      current.items.filter((i) => i.id !== quark.seed.github),
    );
    await vault.commit({
      expectedCounter: current.counter,
      manifest: omittedManifest,
    });

    expect(await popup.evaluate(() => chrome.runtime.sendMessage({ type: "entries", fresh: true }))).toMatchObject({
      ok: true,
    });
    await popup.reload();
    await expect(popup.getByText("Some entries in your vault don't match what was saved")).toBeVisible({ timeout: 30_000 });
    await expect(popup.getByText(/1 looks different from what was saved/)).toBeVisible();
    await expect(popup.locator(".fill")).toHaveCount(0);
    expect(
      await popup.evaluate(([id, entryId]) => chrome.runtime.sendMessage({ type: "fillInTab", tabId: id, entryId }), [
        tabId!,
        quark.seed.local,
      ] as const),
    ).toMatchObject({ ok: false, error: { kind: "refused" } });

    // Confirming tampering commits a clean manifest over all entries and restores Fill.
    await popup.getByRole("button", { name: "Keep this version" }).click();
    await popup.getByRole("button", { name: "Keep this version" }).click();
    await expect(popup.getByText("Some entries in your vault don't match what was saved")).toHaveCount(0);
    await loginPage.reload();
    await expect
      .poll(() => worker.evaluate((id) => chrome.action.getBadgeText({ tabId: id }), tabId!))
      .toBe("1");
    expect(
      await popup.evaluate(([id, entryId]) => chrome.runtime.sendMessage({ type: "fillInTab", tabId: id, entryId }), [
        tabId!,
        quark.seed.local,
      ] as const),
    ).toEqual({ ok: true, value: null });
    await expect(loginPage.locator("#user")).toHaveValue("alice");
  } finally {
    // Restore the seeded vault with a valid manifest so subsequent tests start cleanly.
    const { createdAt: _c, updatedAt: _u, ...keyFields } = storedKey;
    await quark.api.call("DELETE", "/vault", { password: ownerAuthKey }, vault.token);
    await quark.api.call("PUT", "/vault/key", { ...keyFields, password: ownerAuthKey }, vault.token);
    await vault.commit({
      expectedCounter: 0,
      manifest: vault.signManifest(1, initialState.items),
      put: initialState.items,
    });
  }
});
