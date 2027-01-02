import { connect, expect, signInAndUnlock, storedConnection, test } from "./fixtures.ts";
import type { Logged } from "./support/proxy.ts";
import { totpAt, wrongTotp } from "./support/totp.ts";

const logins = (wire: Logged[]) =>
  wire
    .filter((request) => request.method === "POST" && request.path === "/api/v1/auth/login")
    .map((request) => request.body as Record<string, unknown>);

test("the Quark refuses a password-only sign-in with 426", async ({ quark }) => {
  // The contract the mock has to keep with the real server (quark#2430).
  const { owner } = quark.seed;
  const login = await quark.api.call("POST", "/auth/login", { username: owner.username, password: owner.password });
  expect(login.status).toBe(426);
  const setup = await quark.api.call("POST", "/auth/setup", { username: "someone", password: "pw" });
  expect(setup.status).toBe(426);
});

test("signs in with the auth key, never the password, and keeps the token in session storage", async ({ popup, quark, worker }) => {
  await quark.clearWire();
  await connect(popup, quark, { username: quark.seed.owner.username, password: "wrong" });
  await expect(popup.getByText("Invalid username or password.")).toBeVisible({ timeout: 30_000 });

  await connect(popup, quark, quark.seed.owner);
  await expect(popup.getByText("All entries · 2")).toBeVisible({ timeout: 30_000 });

  const wire = await quark.wire();
  expect(wire.map((request) => `${request.method} ${request.path}`)).toContain(
    `GET /api/v1/auth/salt?username=${quark.seed.owner.username}`,
  );
  const sent = logins(wire);
  expect(sent).toHaveLength(2);
  for (const body of sent) {
    expect(Object.keys(body).sort()).toEqual(["authKey", "username"]);
  }

  const stored = await storedConnection(worker);
  expect(stored.local).toBeUndefined();
  expect(stored.session?.server).toBe(quark.server);
  const key = await quark.api.call("GET", "/vault/key", undefined, stored.session!.token);
  expect(key.status).toBe(200);
});

test("a legacy account sends its password beside the key once, after the user confirms, which moves it to keys", async ({ popup, quark }) => {
  const { legacy } = quark.seed;
  expect((await quark.api.salt(legacy.username)).legacy).toBe(true);
  await quark.clearWire();

  // Nothing goes out until the connect form's one-time confirmation is ticked (#76).
  await connect(popup, quark, legacy);
  const confirm = popup.locator("#legacy-upgrade");
  await expect(confirm).toBeVisible({ timeout: 30_000 });
  expect(logins(await quark.wire())).toEqual([]);
  await confirm.check();
  await popup.fill("#password", legacy.password);
  await popup.click("button[type=submit]");
  // A fresh account has no vault until the Quark app sets one up.
  await expect(popup.getByRole("heading", { name: /has no vault yet/ })).toBeVisible({ timeout: 30_000 });

  const sent = logins(await quark.wire());
  expect(sent).toHaveLength(1);
  expect(Object.keys(sent[0] ?? {}).sort()).toEqual(["authKey", "password", "username"]);
  expect((await quark.api.salt(legacy.username)).legacy).toBe(false);
  // The key alone signs it in from now on, and the password alone is refused.
  await quark.api.login(legacy.username, legacy.password);
  expect((await quark.api.call("POST", "/auth/login", legacy)).status).toBe(426);
});

test("a two-factor account asks for the 6-digit code, reports a wrong code, and connects and unlocks when right (#235)", async ({
  popup,
  quark,
  worker,
}) => {
  const { twoFactor } = quark.seed;
  await quark.clearWire();

  // A wrong password still reports bad credentials and never asks for a code.
  await connect(popup, quark, { username: twoFactor.username, password: "wrong-password" });
  await expect(popup.getByText("Invalid username or password.")).toBeVisible({ timeout: 30_000 });
  await expect(popup.locator("#totp-code")).toHaveCount(0);

  // Accepted credentials prompt for the authenticator code, keeping the form and focusing the code input.
  await popup.fill("#password", twoFactor.password);
  await popup.click("button[type=submit]");
  const codeField = popup.getByLabel("Authenticator code");
  await expect(codeField).toBeVisible({ timeout: 30_000 });
  await expect(codeField).toBeFocused();
  await expect(codeField).toHaveAttribute("autocomplete", "one-time-code");
  await expect(codeField).toHaveAttribute("inputmode", "numeric");
  await expect(popup.getByText("Invalid username or password.")).toHaveCount(0);
  await expect(popup.locator("#server")).toHaveValue(quark.server);
  await expect(popup.locator("#username")).toHaveValue(twoFactor.username);
  await expect(popup.locator("#password")).toHaveValue(twoFactor.password);

  // A wrong code gets its own message, keeps the credentials, and lets the user enter another code.
  const badCode = wrongTotp(twoFactor.totpSecret);
  await codeField.fill(badCode);
  await popup.click("button[type=submit]");
  await expect(popup.getByText("That authenticator code is invalid or expired. Try the next code.")).toBeVisible({
    timeout: 30_000,
  });
  await expect(popup.getByText("Invalid username or password.")).toHaveCount(0);
  await expect(popup.locator("#password")).toHaveValue(twoFactor.password);
  await expect(codeField).toBeFocused();

  // The right code completes sign-in and unlocks the account's vault.
  const validCode = totpAt(twoFactor.totpSecret);
  await codeField.fill(validCode);
  await popup.click("button[type=submit]");
  await expect(popup.getByText("All entries · 1")).toBeVisible({ timeout: 30_000 });
  await expect(popup.getByText("Two-Factor Entry", { exact: true })).toBeVisible();

  const sent = logins(await quark.wire());
  expect(sent).toHaveLength(4);
  expect(Object.keys(sent[0] ?? {}).sort()).toEqual(["authKey", "username"]);
  expect(Object.keys(sent[1] ?? {}).sort()).toEqual(["authKey", "username"]);
  expect(sent[2]).toMatchObject({ username: twoFactor.username, totpCode: badCode });
  expect(Object.keys(sent[2] ?? {}).sort()).toEqual(["authKey", "totpCode", "username"]);
  expect(sent[3]).toMatchObject({ username: twoFactor.username, totpCode: validCode });
  expect(Object.keys(sent[3] ?? {}).sort()).toEqual(["authKey", "totpCode", "username"]);

  const everything = JSON.stringify(
    await worker.evaluate(async () => ({
      session: await chrome.storage.session.get(null),
      local: await chrome.storage.local.get(null),
    })),
  );
  expect(everything).not.toContain(twoFactor.password);
  expect(everything).not.toContain(validCode);
  expect(everything).not.toContain(badCode);
});

test("opens the vault on the device with the Quark password, which never leaves it, nor the vault key", async ({ popup, quark, worker }) => {
  await quark.clearWire();
  await connect(popup, quark, quark.seed.owner);
  await expect(popup.getByText("All entries · 2")).toBeVisible({ timeout: 30_000 });
  await popup.getByRole("button", { name: "Lock vault" }).click();
  await expect(popup.getByRole("heading", { name: "Vault is locked" })).toBeVisible();

  await popup.fill("#unlock-password", "not the password");
  await popup.click("button[type=submit]");
  await expect(popup.getByText("That isn't this account's Quark password, so it didn't open the vault.")).toBeVisible({ timeout: 30_000 });

  await popup.fill("#unlock-password", quark.seed.owner.password);
  await popup.click("button[type=submit]");
  await expect(popup.getByText("All entries · 2")).toBeVisible({ timeout: 30_000 });
  await expect(popup.getByText("Local Test", { exact: true })).toBeVisible();
  await expect(popup.getByText("GitHub", { exact: true })).toBeVisible();
  await expect(popup.getByText("may also try to fill logins")).toBeVisible();

  // Only ciphertext and the auth key cross the wire: no password, no vault key, no entry in the clear.
  const wire = JSON.stringify(await quark.wire());
  for (const secret of [quark.seed.owner.password, quark.seed.vaultKey, "s3cret", "Local Test"]) {
    expect(wire).not.toContain(secret);
  }
  const everything = await worker.evaluate(async () => ({
    session: await chrome.storage.session.get(null),
    local: await chrome.storage.local.get(null),
  }));
  expect(JSON.stringify(everything)).not.toContain(quark.seed.owner.password);
  // The vault key is held in session storage only, never in local storage.
  expect(JSON.stringify(everything.local)).not.toContain(quark.seed.vaultKey);
});

test("signing out ends the session on the Quark and forgets the token", async ({ context, extensionId, popup, quark, worker }) => {
  await signInAndUnlock(popup, quark);
  const { token } = (await storedConnection(worker)).session!;
  await quark.clearWire();

  const options = await context.newPage();
  await options.goto(`chrome-extension://${extensionId}/options.html`);
  await options.getByRole("button", { name: "Sign out" }).click();

  await expect.poll(async () => (await quark.wire()).map((request) => `${request.method} ${request.path}`)).toContain(
    "POST /api/v1/auth/logout",
  );
  await expect.poll(() => storedConnection(worker)).toEqual({ session: undefined, local: undefined });
  expect((await quark.api.call("GET", "/vault/key", undefined, token)).status).toBe(401);
  await popup.reload();
  await expect(popup.getByRole("heading", { name: "Connect to your Quark" })).toBeVisible();
});
