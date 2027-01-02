import { accountKeys } from "./authKey.ts";
import { client, type Client } from "./client.ts";
import { base32Encode, totpAt } from "./totp.ts";
import { newVault, vaultItems } from "./vault.ts";

// What every test can rely on, on the real Quark and the mock alike.
export type Seeded = Readonly<{
  owner: Readonly<{ username: string; password: string }>;
  // An admin account from before auth keys: GET /auth/salt calls it legacy
  // until its first sign-in sends the password beside the key.
  legacy: Readonly<{ username: string; password: string }>;
  // An account with two-factor sign-in turned on and a vault of its own (#235).
  twoFactor: Readonly<{ username: string; password: string; totpSecret: string }>;
  // The owner's vault key, base64, so a test can read and write items as the app would.
  vaultKey: string;
  folderId: number;
  // "Local Test" matches the test site, with a TOTP secret, notes and a custom
  // field the update test checks survive; "GitHub" is another site's login.
  local: number;
  github: number;
}>;

export const owner = { username: "admin", password: "correct horse battery" };
export const legacy = { username: "oldadmin", password: "legacy-pw" };
export const twoFactorAccount = { username: "twofactor", password: "two-factor horse" };
// The RFC 6238 test vectors' shared secret, "12345678901234567890", in the
// base32 a TOTP secret is stored as.
export const totpSecret = base32Encode(new TextEncoder().encode("12345678901234567890"));

// Enrolls twoFactorAccount with its own vault and TOTP second factor. Setup is
// verified against the previous 30s step (which Quark's +/-1 skew window accepts),
// so the current step remains unconsumed for the test's own sign-in without waiting.
const seedTwoFactor = async (api: Client, adminToken: string, site: string): Promise<string> => {
  const { salt } = await api.salt(twoFactorAccount.username);
  const keys = accountKeys(twoFactorAccount.password, salt);
  await api.expectOk(
    api.call("POST", "/admin/users", { username: twoFactorAccount.username, authKey: keys.authKey, apps: ["vault"] }, adminToken),
    "POST /admin/users",
  );
  const login = await api.expectOk<{ token: string }>(
    api.call("POST", "/auth/login", { username: twoFactorAccount.username, authKey: keys.authKey }),
    "POST /auth/login (twofactor)",
  );
  const vault = newVault(keys.authKey, keys.vaultWrapKey, salt);
  await api.expectOk(api.call("PUT", "/vault/key", vault.body, login.token), "PUT /vault/key (twofactor)");
  await vaultItems(api, login.token, vault.vaultKey).add({
    kind: "entry",
    name: "Two-Factor Entry",
    url: site,
    username: "bob",
    password: "2fa-vault-secret",
  });

  const leftMs = 30_000 - (Date.now() % 30_000);
  if (leftMs < 2_500) {
    await new Promise((resolve) => setTimeout(resolve, leftMs + 100));
  }
  let setup = await api.expectOk<{ secret: string }>(
    api.call("POST", "/auth/totp/setup", { password: keys.authKey }, login.token),
    "POST /auth/totp/setup",
  );
  let now = Date.now();
  while (
    totpAt(setup.secret, now - 30_000) === totpAt(setup.secret, now) ||
    totpAt(setup.secret, now - 30_000) === totpAt(setup.secret, now + 30_000)
  ) {
    setup = await api.expectOk<{ secret: string }>(
      api.call("POST", "/auth/totp/setup", { password: keys.authKey }, login.token),
      "POST /auth/totp/setup",
    );
    now = Date.now();
  }
  await api.expectOk(
    api.call("POST", "/auth/totp/verify", { code: totpAt(setup.secret, now - 30_000) }, login.token),
    "POST /auth/totp/verify",
  );
  await api.expectOk(api.call("POST", "/auth/logout", undefined, login.token), "POST /auth/logout (twofactor)");
  return setup.secret;
};

// Seeds a fresh Quark through its public API, as the Quark app would: first-boot
// setup with an auth key, then the owner's vault, wrapped under the vault key
// the same password derives, with a folder and two entries sealed on the
// client. addLegacy puts the legacy account in, which the API can't do, since
// every way to make an account through it takes an auth key.
export const seed = async (server: string, site: string, addLegacy: () => Promise<void>): Promise<Seeded> => {
  const api = client(server);
  const { salt } = await api.salt(owner.username);
  const keys = accountKeys(owner.password, salt);
  const setup = await api.expectOk<{ token: string }>(
    api.call("POST", "/auth/setup", { username: owner.username, authKey: keys.authKey }),
    "POST /auth/setup",
  );
  const token = setup.token;
  const vault = newVault(keys.authKey, keys.vaultWrapKey, salt);
  await api.expectOk(api.call("PUT", "/vault/key", vault.body, token), "PUT /vault/key");
  const items = vaultItems(api, token, vault.vaultKey);
  const folderId = await items.add({ kind: "folder", name: "Work" });
  const local = await items.add({
    kind: "entry",
    name: "Local Test",
    url: site,
    username: "alice",
    password: "s3cret",
    notes: "keep me",
    totpSecret,
    customFields: [{ label: "pin", value: "1234", hidden: true }],
    folderId,
  });
  const github = await items.add({ kind: "entry", name: "GitHub", url: "https://github.com", username: "gh", password: "ghpw" });
  const twoFactorSecret = await seedTwoFactor(api, token, site);
  await api.expectOk(api.call("POST", "/auth/logout", undefined, token), "POST /auth/logout");
  await addLegacy();
  const legacySalt = await api.salt(legacy.username);
  if (!legacySalt.legacy) throw new Error(`${legacy.username} should read as legacy: ${JSON.stringify(legacySalt)}`);
  return {
    owner,
    legacy,
    twoFactor: { ...twoFactorAccount, totpSecret: twoFactorSecret },
    vaultKey: Buffer.from(vault.vaultKey).toString("base64"),
    folderId,
    local,
    github,
  };
};
