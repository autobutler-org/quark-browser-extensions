# Permissions and data use

Answers for the Chrome Web Store's Privacy tab and AMO's review questions. They
match the built manifests (`npm run build`, then `.output/chrome-mv3/manifest.json`
and `.output/firefox-mv3/manifest.json`), which come from `wxt.config.ts` and
`entrypoints/`. If a permission changes there, change it here too.

## What the manifests ask for

| | Chrome | Firefox |
| --- | --- | --- |
| `permissions` | `storage`, `activeTab`, `idle`, `contextMenus` | the same |
| `optional_permissions` | `privacy`, `management` | the same |
| `host_permissions` | none | `https://*/*`, `http://*/*` |
| Content script | `http://*/*`, `https://*/*`, all frames, at `document_idle` | the same |
| `commands` | `fill-login` (Ctrl+Shift+L, ⌘⇧L on macOS) | the same |
| Remote code | none: `script-src 'self'; object-src 'none'; base-uri 'none'` | the same |

There is no `tabs`, `scripting`, `cookies`, `webRequest`, `history`,
`clipboardRead` or `clipboardWrite` permission.

## Justifications

Paste each into the matching box. Chrome asks for one per permission plus one
for host access; AMO asks in the reviewer notes ([amo-notes.md](amo-notes.md)
repeats these).

**storage**
> Stores the user's settings (inline button, badge, auto-submit, idle locking), the list of sites the user chose never to save logins for, the connected Quark's theme color (keyed by a SHA-256 hash of the Quark address so the UI paints immediately without flashing), and the signed-in session. The session token lives in storage.session, which is memory only and closed to content scripts. A single-use consent to upgrade an older account also lives there and is valid for five minutes. While the vault is unlocked, its key is kept in storage.session too, and dropped when the vault locks. If the user ticks "Stay signed in", an AES-GCM encrypted copy of the token is kept in storage.local; its key is non-extractable and lives in the extension's IndexedDB. The vault key is never put in storage.local. No password or decrypted vault entry is ever stored.

**activeTab**
> Lets the popup, the keyboard shortcut and the right-click menu work on the page the user is on: they read that tab's address to find its logins and send the fill to it, and when the popup is opened while not signed in on an http or https tab, to check whether that tab's origin is a Quark so the connect form can offer its address. The extension has no tabs permission and cannot see other tabs' addresses.

**idle**
> On Chrome, locks the vault whenever the screen locks and, if the user turns on idle locking, after 5, 15 or 30 minutes idle. Firefox cannot report a screen lock, so there idle locking is always on and locks the vault after the selected 5, 15 or 30 minutes.

**contextMenus**
> Adds a "Quark Vault" item to the right-click menu on editable fields, with "Fill <login>" for the site's logins and "Generate password" for the password field the user clicked. A generated password goes only to that frame and field (and its confirmation when it is a new-password field) and is adjusted to the field's rules.

**privacy (optional)**
> Requested only when the user clicks "Check" for the browser's built-in password manager in the options page. It reads and, if the user clicks "Turn off", disables the browser's own password saving, so two password managers don't offer to save the same login.

**management (optional)**
> Requested only when the user clicks "Check" for other password-manager extensions in the options page. It lists installed extensions whose names match known password managers, and in Chrome turns one off when the user clicks "Turn off" next to it. Firefox doesn't allow that, so there the page only lists them and points to about:addons.

**Host access: content script on all http and https pages** (Chrome's "host permission" box; Firefox's `host_permissions`)
> A password manager has to work on whatever site the user signs in to, so the content script runs on every http and https page and frame. It looks for login, sign-up and one-time-code fields, draws the Quark button, fills a login or generated password the user picks, and notices a submitted sign-in so it can offer to save it. It inspects only the form fields, labels and controls needed for those jobs. It never receives a saved password until the background has checked the frame's browser-reported address against the login's site and its saved scheme and port. Auto-submit is limited to a form action on the page's own site and never downgrades HTTPS to HTTP. Submitted credentials go only to the background, where they are held briefly for the save offer.
>
> Firefox only: Firefox lets the user withhold access to websites. When it is withheld, the popup offers an "Allow" button that asks for these host permissions. Chrome grants the content script's access at install and needs no host_permissions.

**Remote code (Chrome: "Are you using remote code?")**
> No. All JavaScript is in the package. The extension pages' content security policy is script-src 'self'; object-src 'none'; base-uri 'none'. Network requests go only to the Quark server address the user connects to — plus, when opening the popup while not signed in on an http or https tab, one unauthenticated GET <origin>/api/v1/auth/status check on that tab's origin carrying no credentials or cookies — and they carry JSON, never code.

## Data use

### What is stored, and where

All of it stays in the browser profile. Nothing is stored on any server we run.

| Data | Where | How long |
| --- | --- | --- |
| Session token for the user's Quark | `storage.session` (memory) | Until the browser quits, sign-out or a 401 |
| The unlocked vault key, with its server and when it was last used | `storage.session` (memory) | Until the vault locks: the user locks it, 15 minutes unused, an idle or screen lock, sign-out, a 401, or the browser quits |
| Same token, encrypted (only with "Stay signed in") | `storage.local` as AES-GCM ciphertext; the non-extractable key in the extension's IndexedDB | Until sign-out, a 401 or tampering |
| Last Quark address signed in to | Extension IndexedDB | Until replaced |
| Settings | `storage.local` | Until changed |
| Connected Quark's theme color (preset name or `#rrggbb`, keyed by a SHA-256 hash of the server address) | `storage.local` | Until refreshed, sign-out or a 401 |
| Sites the user chose "Never for this site" on | `storage.local` (hosts only) | Until removed in the options |
| One-time consent to upgrade a legacy account | `storage.session`, as a SHA-256 hash of server and username plus its time | Valid for five minutes; removed by the next legacy-upgrade check or when the browser quits |
| Which accounts already sign in with an auth key | Extension IndexedDB, as SHA-256 hashes of server and username | Until the extension or its site data is removed |
| Per-account vault integrity head pins (65 bytes: key fingerprint, counter, manifest hash and timestamp; no secrets or entry data) | Extension IndexedDB, keyed by SHA-256 hash of normalized server and username | Survives sign-out and 401 so a revoked session cannot hide a rolled-back vault; removed when the extension or its site data is removed |
| A sign-in captured on submit (username and password) | Background memory, per tab | Two minutes at most, or until the user answers the save bar, the tab navigates on, or closes |
| A generated password shown in the popup | Popup memory | Until dismissed, the vault locks, or the popup closes |

Never stored: the account password, the key it derives to open the vault, decrypted
entries, one-time code secrets.

### What leaves the device

Requests go only to the Quark address the user chooses and connects to, at
`<address>/api/v1/…` — plus, when the popup is opened while not signed in on an
http or https page, one unauthenticated `GET <origin>/api/v1/auth/status` check
to see whether that active tab is a Quark — always with `credentials: "omit"`
(no cookies):

| Request | Sends |
| --- | --- |
| `GET /auth/status` | Only when the popup opens while not signed in on an http(s) tab whose origin differs from any saved Quark address: nothing (no username, password, token or cookies). Checks whether the active tab answers JSON `{ setup: boolean }` so the connect form can offer its origin |
| `GET /auth/salt`, `POST /auth/login` | Username and an Argon2id + HKDF auth key derived from the account password. For an account the Quark marks legacy, the password accompanies the key only after a single-use consent; never over non-loopback plain http, and never after that account has signed in with a key |
| `POST /auth/logout` | The session token |
| `GET /settings/public` | Nothing (reads the connected Quark's household theme color while signed in) |
| `GET /settings/me` | The session token (reads the signed-in account's theme color override, if set) |
| `GET /vault/key` | The session token. Returns the vault key wrapped under a key only the account password derives; the extension unwraps it on the device |
| `GET /vault/state` | The session token. Returns the vault's compare-and-swap counter, authenticated integrity manifest and encrypted items, which the extension verifies and decrypts on the device |
| `POST /vault/commit` | When bootstrapping an initial manifest, confirming a recovery check, or clicking Save or Update: the expected counter, updated keyed-BLAKE2b integrity manifest, and any new or updated login encrypted on the device (XChaCha20-Poly1305) with its random item ID, nonce and format version. Nothing in the clear |

There is no analytics, telemetry, crash reporting, advertising or update check of
our own, and no request to any third-party service. Beyond the unauthenticated
`GET /api/v1/auth/status` check on the active tab when opening the popup while
not signed in, the page addresses the extension sees are used in the browser to
match logins and are not sent anywhere, except the origin of a login the user
chooses to save.

### Chrome Web Store data usage form

The form asks what the item "collects or uses". The extension handles
credentials, so tick:

- **Authentication information**: usernames, passwords, one-time codes, the
  Quark session token.

Leave the rest unticked: it doesn't collect personally identifiable information
beyond the usernames above, health, financial, communications, location, web
history, user activity or website content. Page addresses are matched locally
and not kept or sent (see above). If a reviewer counts a username that is an email
address as PII, tick **Personally identifiable information** too; nothing else
changes.

Then certify all three:

- I do not sell or transfer user data to third parties, outside of the approved use cases.
- I do not use or transfer user data for purposes that are unrelated to my item's single purpose.
- I do not use or transfer user data to determine creditworthiness or for lending purposes.

All three are true: the only recipient is the user's own Quark.

### Firefox data collection

The Firefox manifest declares
`browser_specific_settings.gecko.data_collection_permissions: { required: ["none"] }`,
so the install prompt says the developer says it doesn't require data collection.
Firefox reads that key from version 140, so gecko `strict_min_version` is 140.0
(an older Firefox would install the add-on without the consent prompt). The AMO
listing targets Firefox desktop (140+) only — do not select Firefox for Android
on AMO. `gecko_android.strict_min_version` is set to `142.0` in `wxt.config.ts`
only so AMO's linter (`web-ext lint`) does not fall back to `140.0` and warn
`KEY_FIREFOX_ANDROID_UNSUPPORTED_BY_MIN_VERSION` when
`data_collection_permissions` is declared.

**Owner decision before the first AMO submission.** Mozilla's
[definition](https://extensionworkshop.com/documentation/develop/firefox-builtin-data-consent/)
counts data "handled outside the add-on or the local browser", and doesn't say
whether a server the user runs and enters themselves is outside that. The
extension sends passwords and usernames to that server. Two honest options:

1. Keep `"none"`, and explain in the reviewer notes that the only recipient is
   the user's own self-hosted Quark, which the user enters and which is the
   add-on's whole purpose; no data reaches the developer or any third party.
   [amo-notes.md](amo-notes.md) has that paragraph.
2. Declare `required: ["authenticationInfo"]` in `wxt.config.ts`. Firefox
   then names authentication info on the install prompt.

If a reviewer asks for option 2, it is a one-line change in `wxt.config.ts`.
