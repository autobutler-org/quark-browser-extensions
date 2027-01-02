# Store listing

Text for the Chrome Web Store and Firefox Add-ons (AMO) listing pages. The
name, short description and icon come from the build. Everything else is pasted
into the store dashboards by hand on the first submission (see
[.github/RELEASING.md](../../.github/RELEASING.md)).

| Field | Value |
| --- | --- |
| Name | Quark Vault (`extName` in `static/_locales/en/messages.json`) |
| Version | From `package.json` (currently 0.1.0) |
| Icon | `static/icons/icon-128.png` (128×128) |
| Licence | MIT-0 (`LICENSE`) |
| Homepage | https://github.com/autobutler-org/quark-browser-extensions |
| Support | https://github.com/autobutler-org/quark-browser-extensions/issues |
| Privacy policy | [privacy-policy.md](privacy-policy.md), at a public URL (see below) |
| Firefox add-on id | `vault@autobutler.org` |
| Minimum versions | Chrome 116, Firefox 140 (desktop only; Firefox for Android is not offered on AMO) |

`package.json` supplies the homepage and support (`bugs`) URLs above. It has no
`repository` field; `.github/amo-metadata.json` names the same repository.

Both stores want the privacy policy as a URL, not text. Once this file is on
`main`, use
`https://github.com/autobutler-org/quark-browser-extensions/blob/main/docs/store/privacy-policy.md`.

## Short description

Chrome takes it from the manifest's `description` (132 characters at most) and
doesn't let you edit it in the dashboard. AMO's summary (250 at most) starts out
as the same text and can be edited.

> Fill logins from the password vault on your Quark.

## Long description

> Quark Vault fills website logins from the password vault on your own Quark server. It is a companion to Quark, not a cloud service: the extension talks only to your Quark (and checks whether your current tab is a Quark when you open the popup to connect), and nothing goes to us or anyone else.
>
> **What it does**
>
> • Fill: on a sign-in page, a Quark button appears in the password field when your vault has a login for that site, and the toolbar icon shows how many. Pick one, press Fill in the popup, or use Ctrl+Shift+L (⌘⇧L on macOS): one match fills directly and several open the picker. From the keyboard, Tab reaches the button and Alt+↓ opens its picker from the field.
> • One-time codes: verification-code fields get the same button when the login has a TOTP secret. Only the code reaches the page.
> • Save and update: after you sign in somewhere new, a bar offers to save the login, or to update the password when it changed.
> • Strong passwords: sign-up forms get "Suggest strong password", which fills the field and its confirmation while honoring the field's length, pattern and character rules. The right-click menu can generate one for the password field you're on, in that frame only.
> • Search and copy: the popup lists every entry, with search, and copies usernames, passwords and one-time codes.
> • One manager at a time: the options page can turn off the browser's own password saving, and in Chrome other password-manager extensions, so they don't fight over the same form.
>
> **How it keeps your logins safe**
>
> • Sign-in normally sends only a key derived from your account password with Argon2id, as the Quark app does. An account made before auth keys can send the password beside the key for its upgrade, but only after you confirm that one attempt; never over non-loopback plain HTTP, and never after the extension has seen that account sign in with a key.
> • Your vault is end-to-end encrypted, as in the Quark app: the extension decrypts it on your device with the password you sign in with, and your Quark only ever stores ciphertext.
> • A login's password is decrypted when you fill it, and never stored or cached.
> • A login fills directly only with the scheme and port where it was saved, on that host or a safe subdomain, checked in both the page and the extension. Another scheme or port is labelled as a fallback; filling any other location takes a popup confirmation that names both places and never auto-submits.
> • Optional auto-submit runs only when the form sends to the page's own site and does not downgrade HTTPS to HTTP. Otherwise you press the site's submit button yourself.
> • The session token is kept in memory. "Stay signed in" stores it encrypted, never in plain text. The session shows up in your Quark under Settings › Sessions, and you can revoke it there.
> • The vault locks after 15 minutes unused. On Chrome it also locks when the screen locks; optional idle locking can also lock it after 5, 15 or 30 minutes. Firefox cannot detect the screen lock, so it always locks after the chosen idle time.
> • No analytics, no telemetry, no remote code.
>
> **You need** a Quark account with its end-to-end encrypted vault set up in the Quark app.
>
> Open source under MIT-0: https://github.com/autobutler-org/quark-browser-extensions

"In Chrome" is there on purpose: Firefox doesn't let one add-on turn off
another, so on Firefox the options page lists them and points to `about:addons`.

## Category

| Store | Category |
| --- | --- |
| Chrome Web Store | Make Chrome Yours › Privacy & security. If that doesn't fit what the dashboard offers, Productivity › Tools. |
| AMO | Privacy & Security (the one category it needs). Add "Other" only if AMO insists on a second. |

## Single purpose (Chrome)

> Quark Vault fills, saves and updates website logins using the password vault on the user's own Quark server.

Every feature serves that one purpose: the in-field button, popup, shortcut and
right-click menu fill logins; the save bar stores new or changed ones; the
password generator fills sign-up forms; the options page configures filling and
locking and can switch off competing password managers so only one fills each
form.

## Keywords and tags

Chrome has no keyword field: the long description is what search reads, so the
words below are already in it. AMO takes up to 20 tags; use these:

`password manager`, `passwords`, `autofill`, `login`, `self-hosted`, `vault`,
`totp`, `2fa`, `password generator`, `privacy`, `security`, `quark`

## Screenshots and promo tile

`scripts/screenshots.spec.js` makes the four 1280×800 PNGs both stores accept,
plus the 440×280 small promo tile for the Chrome Web Store, from the real
extension against the e2e mock Quark:

```sh
npx playwright install chromium   # once
npm run build:chrome && npx playwright test -c scripts/screenshots.config.js
```

They land in `.output/store-screenshots/`, which is gitignored and left out of
the AMO sources zip (WXT zips untracked files too, so a folder in `docs/` would
end up in it):

| File | Caption |
| --- | --- |
| `1-popup.png` | Your vault in the toolbar: the site's login first, then every entry. |
| `2-fill-picker.png` | Pick a login straight from the password field. |
| `3-save-offer.png` | Save a new login, or update a changed password, after you sign in. |
| `4-options.png` | Choose how filling and locking work. |
| `promo-440x280.png` | Chrome Web Store 440×280 small promo tile. |

`E2E_TARGET=quark` runs it against a real Quark instead, as for the e2e tests.
