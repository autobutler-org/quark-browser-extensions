import { h, icon, icons } from "../shared/dom";
import { errorText, legacyUpgradeNeeded, stateText } from "../shared/errors";
import {
  hostOf,
  httpOrigin,
  insecureServerWarning,
  isFallback,
  mayHaveOtp,
  needsInsecureConfirmation,
  normalizeServer,
  searchEntries,
  serverTransport,
  type SiteMatch,
} from "../shared/host";
import { formatDuration, formatNumber, t } from "../shared/i18n";
import { giveConsent } from "../shared/authKey";
import { ask } from "../shared/messages";
import type { SaveAction, SaveOffer } from "../background/save";
import { currentBrowser, siteOrigins } from "../shared/platform";
import { unreachableHint } from "./address";
import { focusFallback, replaceKeepingFocus } from "./focus";
import { showWelcome, welcomeSections } from "./welcome";
import { saveBarCopy } from "../shared/saveCopy";
import { fillShortcut, shortcutHelp } from "../shared/shortcut";
import { applyPageTheme, watchPageTheme } from "../shared/themeColor";
import type {
  ApiError,
  EntrySummary,
  LegacyUpgrade,
  Result,
  VaultHealth,
  VaultIntegritySummary,
  VaultState,
} from "../shared/types";

type Tab = Readonly<{ id: number | null; url: string }>;

// What the connect form held when it was last sent, so a failed attempt doesn't make the user type it again.
type Draft = Readonly<{
  server: string;
  username: string;
  password: string;
  totpCode: string;
  persist: boolean;
  allowInsecure: boolean;
}>;

type ConnectField = "server" | "username" | "password" | "totp-code" | "legacy-upgrade";

type TotpChallenge = Readonly<{ server: string; username: string }>;

type Model = Readonly<{
  state: VaultState | null;
  tab: Tab;
  error: string;
  // A second line under the error, such as which address the connect form tried.
  hint: string;
  busy: boolean;
  entries: readonly EntrySummary[];
  matches: readonly SiteMatch[];
  health: VaultHealth;
  confirmingIntegrity: boolean;
  query: string;
  // The last generated password, in this popup's memory only; shown masked until the user reveals it, and
  // forgotten when the vault locks, the user dismisses it, or the popup closes.
  generated: string;
  revealGenerated: boolean;
  notice: string;
  showOthers: boolean;
  shortcut: string;
  saveOffer: SaveOffer | null;
  needsSiteAccess: boolean;
  // The connect form is open over an unreachable Quark, so the address can be fixed without signing out.
  editingAddress: boolean;
  // offered: the first-run banner shows on the connect form; reading: the welcome itself is open.
  welcome: "hidden" | "offered" | "reading";
  // The entry whose "Fill anyway" warning is open: one saved for another site than this page.
  confirming: number | null;
  // The Quark called this account legacy and wants its password once; the connect form asks before sending it.
  legacyUpgrade: LegacyUpgrade | null;
  // The Quark accepted the password and asked for this account's 6-digit authenticator code (#235).
  totpChallenge: TotpChallenge | null;
  draft: Draft | null;
  // An active http(s) tab confirmed to answer as a Quark while not connected (#236).
  tabQuark: string;
  serverInput: string | null;
  serverFromTab: boolean;
}>;

const cleanHealth: VaultHealth = { alert: null, unopenableCount: 0 };

document.title = t("extName");
const root = document.getElementById("app") as HTMLElement;
// Lives outside the re-rendered tree, so a screen reader hears each notice once, however often the view is rebuilt.
const announcer = h("div", { className: "visually-hidden", role: "status" });
document.body.append(announcer);

let model: Model = {
  state: null,
  tab: { id: null, url: "" },
  error: "",
  hint: "",
  busy: false,
  entries: [],
  matches: [],
  health: cleanHealth,
  confirmingIntegrity: false,
  query: "",
  generated: "",
  revealGenerated: false,
  notice: "",
  showOthers: false,
  shortcut: "",
  saveOffer: null,
  needsSiteAccess: false,
  editingAddress: false,
  welcome: "hidden",
  confirming: null,
  legacyUpgrade: null,
  totpChallenge: null,
  draft: null,
  tabQuark: "",
  serverInput: null,
  serverFromTab: false,
};

// A new error replaces the hint that went with the last one, and any success notice, so the two never sit together.
const update = (patch: Partial<Model>): void => {
  const newError = patch.error !== undefined;
  model = {
    ...model,
    ...(newError ? { hint: "" } : {}),
    ...(newError && patch.error !== "" ? { notice: "" } : {}),
    ...patch,
  };
  render();
};

// A notice is a passing confirmation, so it goes after a few seconds, or sooner when it stops being true.
const noticeMs = 5000;
let noticeTimer: ReturnType<typeof setTimeout> | undefined;

const showNotice = (notice: string, ms = noticeMs): void => {
  clearTimeout(noticeTimer);
  update({ notice, error: "" });
  noticeTimer = setTimeout(() => update({ notice: "" }), Math.min(ms, noticeMs));
};

const text = (result: Result<unknown>): string => (result.ok ? "" : errorText(result.error));

const iconButton = (label: string, paths: readonly string[], onclick: () => void): HTMLButtonElement => {
  const button = h("button", { className: "icon-button", type: "button", "aria-label": label, title: label, onclick: onclick as EventListener });
  button.append(icon(document, paths, 18));
  return button;
};

const header = (actions: readonly HTMLElement[] = [], subtitle = ""): HTMLElement =>
  h(
    "header",
    { className: "bar" },
    h("img", { className: "brand-mark", src: "/icons/icon-128.png", alt: "" }),
    h("div", { className: "brand" }, h("div", { className: "brand-name" }, t("extName")), subtitle === "" ? null : h("div", { className: "mono muted small" }, subtitle)),
    ...actions,
  );

const field = (id: string, label: string, input: HTMLInputElement, ...rest: readonly (HTMLElement | null)[]): HTMLElement =>
  h("div", { className: "field" }, h("label", { for: id }, label), input, ...rest);

const errorBox = (): HTMLElement | null =>
  model.error === "" ? null : h("div", { className: "error-box", role: "alert" }, h("div", {}, model.error), model.hint === "" ? null : h("div", {}, model.hint));

const serverOf = (state: VaultState | null): string => (state !== null && "server" in state ? state.server : "");

// Stays on screen for as long as the extension talks to a non-loopback Quark over plain http.
const insecureBanner = (state: VaultState): HTMLElement | null =>
  serverTransport(serverOf(state)) === "insecure" ? h("div", { className: "error-box", role: "status" }, insecureServerWarning()) : null;

const loadEntries = async (fresh = false): Promise<void> => {
  const entries = await ask(fresh ? { type: "entries", fresh: true } : { type: "entries" });
  const [matches, settings, saveOffer, health] = await Promise.all([
    ask({ type: "matches", pageUrl: model.tab.url }),
    ask({ type: "settings" }),
    model.tab.id === null ? Promise.resolve(null) : ask({ type: "pendingOffer", tabId: model.tab.id }),
    ask({ type: "vaultHealth" }),
  ]);
  const resolvedHealth = health ?? cleanHealth;
  update({
    busy: false,
    entries: entries.ok ? entries.value : [],
    matches: matches.ok ? matches.value : [],
    health: resolvedHealth,
    confirmingIntegrity: false,
    ...(resolvedHealth.alert !== null ? { confirming: null } : {}),
    error: text(entries),
    showOthers: !settings.othersReviewed,
    saveOffer: resolvedHealth.alert === null ? saveOffer : null,
  });
};

// The field to fix after a failed connect: the password after bad credentials, the authenticator code when
// two-factor sign-in asks for one or rejects it, the address when the Quark couldn't be reached, and the
// consent when the Quark asks for a legacy account's password.
const fieldFor = (error: ApiError, legacyUpgrade: LegacyUpgrade | null): ConnectField | null => {
  if (legacyUpgrade !== null) {
    return "legacy-upgrade";
  }
  if (error.kind === "totpRequired" || error.kind === "invalidTotpCode") {
    return "totp-code";
  }
  return error.kind === "badCredentials" ? "password" : error.kind === "network" ? "server" : null;
};

const connectFailed = (error: ApiError): void => {
  const legacyUpgrade = (error.kind === "refused" ? error.legacyUpgrade : undefined) ?? null;
  const clearPassword = error.kind === "badCredentials";
  const clearTotp = clearPassword || error.kind === "totpRequired" || error.kind === "invalidTotpCode";
  const draft =
    model.draft === null
      ? null
      : {
          ...model.draft,
          ...(clearPassword ? { password: "" } : {}),
          ...(clearTotp ? { totpCode: "" } : {}),
        };
  const sameTotpAccount =
    model.totpChallenge !== null &&
    draft !== null &&
    normalizeServer(draft.server) === model.totpChallenge.server &&
    draft.username === model.totpChallenge.username;
  const totpChallenge = clearPassword
    ? null
    : error.kind === "totpRequired" && draft !== null
      ? { server: normalizeServer(draft.server), username: draft.username }
      : sameTotpAccount
        ? model.totpChallenge
        : null;
  const unreachable = error.kind === "network" && draft !== null;
  update({
    busy: false,
    error: legacyUpgrade !== null || error.kind === "totpRequired" ? "" : unreachable ? t("popupUnreachable") : errorText(error),
    hint: unreachable ? unreachableHint(normalizeServer(draft.server)) : "",
    legacyUpgrade,
    totpChallenge,
    draft,
  });
  const field = fieldFor(error, legacyUpgrade);
  if (field !== null) {
    root.querySelector<HTMLElement>(`#${field}`)?.focus();
  }
};

const forgetGenerated = (state: VaultState): Partial<Model> =>
  state.kind === "unlocked" ? {} : { generated: "", revealGenerated: false, health: cleanHealth, confirmingIntegrity: false };

const notConnected = (state: VaultState | null): boolean =>
  state !== null && (state.kind === "disconnected" || state.kind === "signedOut");

let probeSeq = 0;

const checkTabQuark = async (state: VaultState): Promise<void> => {
  const seq = ++probeSeq;
  const origin = httpOrigin(model.tab.url);
  if (!notConnected(state) || origin === "" || normalizeServer(serverOf(state)) === origin) {
    return;
  }
  const found = await ask({ type: "probeQuark", url: origin });
  if (found !== true || seq !== probeSeq || !notConnected(model.state)) {
    return;
  }
  const prefill =
    !model.busy &&
    model.legacyUpgrade === null &&
    model.totpChallenge === null &&
    model.draft === null &&
    model.serverInput === null &&
    serverOf(model.state) === "";
  update(prefill ? { tabQuark: origin, serverInput: origin, serverFromTab: true } : { tabQuark: origin });
};

const applyState = async (result: Result<VaultState>): Promise<void> => {
  if (!result.ok) {
    if (model.draft === null) {
      update({ busy: false, error: errorText(result.error) });
    } else {
      connectFailed(result.error);
    }
    return;
  }
  probeSeq += 1;
  update({
    busy: false,
    error: "",
    state: result.value,
    editingAddress: false,
    legacyUpgrade: null,
    totpChallenge: null,
    draft: null,
    tabQuark: "",
    serverInput: null,
    serverFromTab: false,
    ...forgetGenerated(result.value),
  });
  if (result.value.kind === "disconnected" || result.value.kind === "signedOut") {
    applyPageTheme(document, "classic");
  }
  if (result.value.kind === "unlocked") {
    await loadEntries();
  } else {
    void checkTabQuark(result.value);
  }
};

const connectView = (): HTMLElement => {
  const legacy = model.legacyUpgrade;
  const totp = model.totpChallenge;
  const draft = model.draft;
  const liveValue = (id: string): string | undefined => root.querySelector<HTMLInputElement>(`#${id}`)?.value;
  const liveChecked = (id: string): boolean | undefined => root.querySelector<HTMLInputElement>(`#${id}`)?.checked;
  // A text field, not type="url", so an address without a scheme gets to normalizeServer instead of the browser's
  // "Please enter a URL."
  const server = h("input", {
    id: "server",
    type: "text",
    inputmode: "url",
    spellcheck: "false",
    placeholder: "https://quark.local",
    value: legacy?.server ?? draft?.server ?? model.serverInput ?? serverOf(model.state),
    autocomplete: "url",
    required: true,
  });
  const username = h("input", {
    id: "username",
    type: "text",
    autocomplete: "username",
    value: legacy?.username ?? draft?.username ?? liveValue("username") ?? "",
    required: true,
  });
  const password = h("input", {
    id: "password",
    type: "password",
    autocomplete: "current-password",
    value: draft?.password ?? liveValue("password") ?? "",
    required: true,
  });
  const totpCode = h("input", {
    id: "totp-code",
    type: "text",
    inputmode: "numeric",
    spellcheck: "false",
    autocomplete: "one-time-code",
    "aria-describedby": "totp-code-hint",
    value: draft?.totpCode ?? liveValue("totp-code") ?? "",
  });
  const totpField =
    totp === null
      ? null
      : h(
          "div",
          { className: "field" },
          h("label", { for: "totp-code" }, t("popupTotpCode")),
          totpCode,
          h("div", { className: "muted small", id: "totp-code-hint" }, t("popupTotpCodeHint")),
        );
  const syncTotp = (): void => {
    if (totp !== null && totpField !== null) {
      totpField.hidden = normalizeServer(server.value) !== totp.server || username.value !== totp.username;
      totpCode.required = !totpField.hidden;
    }
  };
  username.addEventListener("input", syncTotp);
  syncTotp();
  const persist = h("input", { id: "persist", type: "checkbox", checked: draft?.persist ?? liveChecked("persist") ?? false });
  // Focus starts on the first field still to fill.
  [server, username, password, ...(totpField !== null && !totpField.hidden ? [totpCode] : [])]
    .find((input) => input.value === "")
    ?.setAttribute("data-autofocus", "");
  const allowInsecure = h("input", {
    id: "allow-insecure",
    type: "checkbox",
    checked: draft?.allowInsecure ?? liveChecked("allow-insecure") ?? false,
  });
  const insecure = h(
    "div",
    { className: "error-box", role: "alert" },
    h("div", {}, t("popupInsecureAddress")),
    h("label", { className: "check" }, allowInsecure, t("popupInsecureConfirm")),
  );
  const syncInsecure = (): void => {
    insecure.hidden = !needsInsecureConfirmation(server.value);
    allowInsecure.required = !insecure.hidden;
  };
  const tabQuarkUi =
    model.tabQuark === ""
      ? null
      : {
          note: h("p", { className: "muted small field-note", id: "server-tab-note" }, t("popupTabQuarkNote", model.tabQuark)),
          offer: h(
            "div",
            { className: "banner", id: "tab-quark-offer" },
            h("div", { className: "grow field-note" }, t("popupTabQuarkOffer", model.tabQuark)),
            h(
              "button",
              {
                className: "link",
                type: "button",
                "aria-label": t("popupUseAddress", model.tabQuark),
                onclick: (() =>
                  update({
                    error: "",
                    serverInput: model.tabQuark,
                    serverFromTab: true,
                    draft: model.draft === null ? null : { ...model.draft, server: model.tabQuark },
                  })) as EventListener,
              },
              t("popupUse"),
            ),
          ),
        };
  const syncTabQuark = (): void => {
    if (tabQuarkUi === null) {
      return;
    }
    const normalized = normalizeServer(server.value);
    const usingTab = model.serverFromTab && normalized === model.tabQuark;
    tabQuarkUi.note.hidden = !usingTab;
    tabQuarkUi.offer.hidden = normalized === model.tabQuark;
    if (usingTab) {
      server.setAttribute("aria-describedby", "server-tab-note");
    } else {
      server.removeAttribute("aria-describedby");
    }
  };
  // Shown only while the form still names the server and account that asked, so the consent can't go elsewhere.
  const allowUpgrade = h("input", { id: "legacy-upgrade", type: "checkbox" });
  const upgrade =
    legacy === null
      ? null
      : h(
          "div",
          { className: "error-box", role: "alert" },
          h("div", {}, legacyUpgradeNeeded(legacy.server)),
          h("label", { className: "check" }, allowUpgrade, t("popupLegacyUpgradeConfirm", hostOf(legacy.server))),
        );
  const syncUpgrade = (): void => {
    if (legacy !== null && upgrade !== null) {
      upgrade.hidden = normalizeServer(server.value) !== legacy.server || username.value !== legacy.username;
      allowUpgrade.required = !upgrade.hidden;
    }
  };
  server.addEventListener("input", () => {
    model = { ...model, serverInput: server.value, serverFromTab: false };
    syncInsecure();
    syncUpgrade();
    syncTotp();
    syncTabQuark();
  });
  username.addEventListener("input", syncUpgrade);
  syncInsecure();
  syncUpgrade();
  syncTabQuark();
  const submit = async (event: Event): Promise<void> => {
    event.preventDefault();
    // A second submit could record a second legacy-upgrade consent while the first connect is still out (#140).
    if (model.busy) {
      return;
    }
    const sentCode = totpField !== null && !totpField.hidden ? totpCode.value.trim() : "";
    const confirmedInsecure = !insecure.hidden && allowInsecure.checked;
    update({
      busy: true,
      error: "",
      draft: {
        server: server.value,
        username: username.value,
        password: password.value,
        totpCode: sentCode,
        persist: persist.checked,
        allowInsecure: confirmedInsecure,
      },
    });
    if (legacy !== null && upgrade?.hidden === false && allowUpgrade.checked) {
      await giveConsent(legacy.server, legacy.username);
    }
    await applyState(
      await ask({
        type: "connect",
        server: server.value,
        username: username.value,
        password: password.value,
        ...(sentCode === "" ? {} : { totpCode: sentCode }),
        persist: persist.checked,
        allowInsecure: confirmedInsecure,
      }),
    );
  };
  return h(
    "div",
    { className: "screen" },
    header(),
    // The fields scroll; the error and the buttons stay put below them, so neither scrolls out of the popup (#160).
    h(
      "form",
      { className: "form", onsubmit: ((event: Event) => void submit(event)) as EventListener },
      h(
        "div",
        { className: "body" },
        h(
          "div",
          { className: "intro" },
          h("h1", {}, t("popupConnectTitle")),
          // The first-run banner takes the revoke line's room; the welcome says it instead.
          h(
            "p",
            { className: "muted" },
            model.welcome === "offered" ? t("popupConnectIntro") : t("popupConnectIntroRevoke"),
          ),
        ),
        welcomeBanner(),
        field("server", t("popupServer"), server, tabQuarkUi?.note ?? null),
        tabQuarkUi?.offer ?? null,
        insecure,
        field("username", t("popupUsername"), username),
        field("password", t("popupPassword"), password),
        totpField,
        upgrade,
        h("label", { className: "check" }, persist, t("popupPersist")),
      ),
      h(
        "div",
        { className: "actions" },
        errorBox(),
        h("button", { className: "primary", type: "submit", disabled: model.busy }, model.busy ? t("popupConnecting") : t("popupConnect")),
        model.editingAddress
          ? h(
              "button",
              {
                className: "secondary",
                type: "button",
                onclick: (() =>
                  update({
                    editingAddress: false,
                    error: "",
                    legacyUpgrade: null,
                    totpChallenge: null,
                    draft: null,
                    serverInput: null,
                    serverFromTab: false,
                  })) as EventListener,
              },
              t("cancel"),
            )
          : null,
      ),
    ),
  );
};

const finishWelcome = async (): Promise<void> => {
  const settings = await ask({ type: "settings" });
  await ask({ type: "saveSettings", settings: { ...settings, welcomeSeen: true } });
  update({ welcome: "hidden" });
};

const welcomeBanner = (): HTMLElement | null =>
  model.welcome === "offered"
    ? h(
        "div",
        { className: "banner", role: "status" },
        h("div", { className: "grow" }, t("popupWelcomeBanner")),
        h("button", { className: "link", type: "button", onclick: (() => update({ welcome: "reading" })) as EventListener }, t("popupWelcomeRead")),
        h("button", { className: "link muted", type: "button", onclick: (() => void finishWelcome()) as EventListener }, t("dismiss")),
      )
    : null;

const welcomeView = (): HTMLElement =>
  h(
    "div",
    { className: "screen" },
    header(),
    h(
      "div",
      { className: "scroll" },
      h(
        "div",
        { className: "body" },
        h("div", { className: "intro" }, h("h1", {}, t("popupWelcomeTitle")), h("p", { className: "muted" }, t("popupWelcomeIntro"))),
        ...welcomeSections(currentBrowser()).map((section) =>
          h("div", { className: "intro" }, h("div", { className: "section-label" }, section.title), ...section.lines.map((line) => h("p", { className: "muted" }, line))),
        ),
        h("button", { className: "primary", type: "button", onclick: (() => void finishWelcome()) as EventListener }, t("popupWelcomeDone")),
      ),
    ),
  );

const unlockView = (): HTMLElement => {
  const password = h("input", { id: "unlock-password", type: "password", autocomplete: "current-password", required: true, "data-autofocus": true });
  const submit = async (event: Event): Promise<void> => {
    event.preventDefault();
    update({ busy: true, error: "" });
    await applyState(await ask({ type: "unlock", password: password.value }));
  };
  return h(
    "div",
    { className: "screen" },
    header([iconButton(t("popupOptions"), icons.settings, () => void chrome.runtime.openOptionsPage())], hostOf(serverOf(model.state))),
    model.state === null ? null : insecureBanner(model.state),
    h(
      "form",
      { className: "body", onsubmit: ((event: Event) => void submit(event)) as EventListener },
      h("div", { className: "lock-mark" }, icon(document, icons.lock, 28)),
      h(
        "div",
        { className: "intro center" },
        h("h1", {}, t("popupLockedTitle")),
        h("p", { className: "muted" }, t("popupLockedIntro")),
      ),
      field("unlock-password", t("popupAccountPassword"), password),
      errorBox(),
      h("div", { className: "spacer" }),
      h("button", { className: "primary", type: "submit", disabled: model.busy }, model.busy ? t("popupUnlocking") : t("unlock")),
    ),
  );
};

const copy = async (entry: EntrySummary, what: "username" | "password" = "password"): Promise<void> => {
  const result = await ask({ type: "reveal", entryId: entry.id });
  if (!result.ok) {
    update({ error: errorText(result.error) });
    return;
  }
  await navigator.clipboard.writeText(result.value[what]);
  showNotice(what === "username" ? t("popupCopiedUsername", entry.name) : t("popupCopiedPassword", entry.name));
};

const copyCode = async (entry: EntrySummary): Promise<void> => {
  const result = await ask({ type: "otp", entryId: entry.id });
  if (!result.ok) {
    handleError(result.error);
    return;
  }
  await navigator.clipboard.writeText(result.value.code);
  // The countdown would go stale, so the notice goes when the code changes.
  showNotice(t("popupCopiedCode", entry.name, formatDuration(result.value.secondsLeft, "second", "narrow")), result.value.secondsLeft * 1000);
};

const fillEntry = async (entry: EntrySummary): Promise<void> => {
  if (model.tab.id === null) {
    return;
  }
  const result = await ask({ type: "fillInTab", tabId: model.tab.id, entryId: entry.id });
  if (result.ok) {
    window.close();
    return;
  }
  handleError(result.error);
};

// Only after the user confirmed the warning that names both hosts; see fillAnywayBox.
const fillAnyway = async (entry: EntrySummary): Promise<void> => {
  const pageHost = pageSite(model.tab.url);
  if (model.tab.id === null || pageHost === "") {
    return;
  }
  const result = await ask({ type: "fillAnyway", tabId: model.tab.id, entryId: entry.id, pageHost });
  if (result.ok) {
    window.close();
    return;
  }
  model = { ...model, confirming: null };
  handleError(result.error);
};

const handleError = (error: ApiError): void => {
  if (error.kind === "locked" || error.kind === "signedOut") {
    void refresh();
    return;
  }
  update({ error: errorText(error) });
};

const generate = async (): Promise<void> => {
  const result = await ask({ type: "generate" });
  if (!result.ok) {
    handleError(result.error);
    return;
  }
  await navigator.clipboard.writeText(result.value);
  model = { ...model, generated: result.value, revealGenerated: false };
  showNotice(t("popupGenerated"));
};

const copyGenerated = async (): Promise<void> => {
  await navigator.clipboard.writeText(model.generated);
  showNotice(t("popupCopiedGenerated"));
};

// Hidden until the user asks to see it, so it isn't on screen for someone looking over their shoulder.
const generatedPanel = (): HTMLElement | null => {
  if (model.generated === "") {
    return null;
  }
  const link = (label: string, visible: string, onclick: () => void, muted = false): HTMLElement =>
    h("button", { className: muted ? "link muted" : "link", type: "button", "aria-label": label, onclick: onclick as EventListener }, visible);
  // One id for Show and Hide, so focus stays on the toggle when it flips.
  const toggle = (label: string, visible: string, reveal: boolean): HTMLElement =>
    h("button", { className: "link", type: "button", id: "generated-reveal", "aria-label": label, onclick: (() => update({ revealGenerated: reveal })) as EventListener }, visible);
  const shown = model.revealGenerated;
  return h(
    "section",
    { className: "banner generated", "aria-label": t("popupGeneratedTitle") },
    h("div", { className: "section-label" }, t("popupGeneratedTitle")),
    h(
      "div",
      { className: "generated-value" },
      shown
        ? h("div", { className: "mono grow" }, model.generated)
        : h("div", { className: "grow" }, h("span", { className: "mono", "aria-hidden": "true" }, "•".repeat(12)), h("span", { className: "visually-hidden" }, t("popupGeneratedHidden"))),
      shown ? toggle(t("popupHideGenerated"), t("popupHide"), false) : toggle(t("popupShowGenerated"), t("popupShow"), true),
    ),
    h(
      "div",
      { className: "confirm-actions" },
      link(t("popupCopyGenerated"), t("popupCopy"), () => void copyGenerated()),
      link(t("popupGenerateAnother"), t("popupGenerateAnother"), () => void generate()),
      link(t("popupDismissGenerated"), t("dismiss"), () => update({ generated: "", revealGenerated: false }), true),
    ),
  );
};

const lock = async (): Promise<void> => {
  update({ busy: true });
  await applyState(await ask({ type: "lock" }));
};

const reviewOthers = (): void => {
  void chrome.tabs.create({ url: `${chrome.runtime.getURL("options.html")}#others` });
  window.close();
};

const dismissOthers = async (): Promise<void> => {
  const settings = await ask({ type: "settings" });
  await ask({ type: "saveSettings", settings: { ...settings, othersReviewed: true } });
  update({ showOthers: false });
};

const resolveSave = async (action: SaveAction): Promise<void> => {
  if (model.tab.id === null) {
    return;
  }
  const result = await ask({ type: "resolveSave", action, tabId: model.tab.id });
  if (!result.ok) {
    handleError(result.error);
    return;
  }
  if (action === "save" || action === "update") {
    model = { ...model, saveOffer: null };
    showNotice(action === "save" ? t("popupSaved") : t("popupUpdated"));
  } else {
    update({ saveOffer: null });
  }
  await loadEntries();
};

const saveBanner = (): HTMLElement | null => {
  if (model.health.alert !== null || model.saveOffer === null || model.saveOffer.kind === "unlock") {
    return null;
  }
  const copy = saveBarCopy(model.saveOffer);
  return h(
    "div",
    { className: "banner save", role: "status" },
    h("div", { className: "grow" }, h("div", { className: "name" }, copy.title), h("div", { className: "muted small" }, copy.sub)),
    ...copy.actions
      .filter(([action]) => action !== "never")
      .map(([action, label]) =>
        h("button", { className: action === "dismiss" ? "link muted" : "link", type: "button", onclick: (() => void resolveSave(action)) as EventListener }, label),
      ),
  );
};

const formatUtcDate = (millis: number | null): string | null => {
  if (millis === null || !Number.isFinite(millis)) {
    return null;
  }
  const date = new Date(millis);
  const year = String(date.getUTCFullYear()).padStart(4, "0");
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
};

const tamperedDetail = (alert: VaultIntegritySummary): string => {
  const parts: string[] = [];
  if (alert.missingCount === 1) {
    parts.push(t("popupIntegrityMissingOne"));
  } else if (alert.missingCount > 1) {
    parts.push(t("popupIntegrityMissingMany", formatNumber(alert.missingCount)));
  }
  const changedCount = alert.alteredItemIds.length + alert.unexpectedItemIds.length;
  if (changedCount === 1) {
    parts.push(t("popupIntegrityChangedOne"));
  } else if (changedCount > 1) {
    parts.push(t("popupIntegrityChangedMany", formatNumber(changedCount)));
  }
  if (parts.length > 0) {
    const joined = parts.join(" and ");
    const sentence = `${joined[0]!.toUpperCase()}${joined.slice(1)}`;
    return t("popupIntegrityCountsDetail", sentence);
  }
  return alert.badManifest ? t("popupIntegrityBadManifestDetail") : t("popupIntegrityTamperedDetail");
};

const integrityCopy = (
  alert: VaultIntegritySummary,
): Readonly<{ headline: string; detail: string; action: string | null; confirmPrompt: string }> => {
  switch (alert.kind) {
    case "rollback": {
      const formattedDate = formatUtcDate(alert.servedWrittenAtMillis);
      const detail = alert.manifestStripped
        ? t("popupIntegrityRollbackStripped")
        : formattedDate !== null
          ? t("popupIntegrityRollbackDated", formattedDate)
          : t("popupIntegrityRollbackDetail");
      return {
        headline: t("popupIntegrityRollbackHeadline"),
        detail,
        action: t("popupKeepVersion"),
        confirmPrompt: t("popupIntegrityConfirmKeepRestore"),
      };
    }
    case "tampered":
      return {
        headline: t("popupIntegrityTamperedHeadline"),
        detail: tamperedDetail(alert),
        action: t("popupKeepVersion"),
        confirmPrompt: t("popupIntegrityConfirmKeepCurrent"),
      };
    case "fork":
      return {
        headline: t("popupIntegrityForkHeadline"),
        detail: t("popupIntegrityForkDetail"),
        action: t("popupKeepVersion"),
        confirmPrompt: t("popupIntegrityConfirmKeepRestore"),
      };
    case "replaced":
      return {
        headline: t("popupIntegrityReplacedHeadline"),
        detail: t("popupIntegrityReplacedDetail"),
        action: t("popupUseVault"),
        confirmPrompt: t("popupIntegrityConfirmUseVault"),
      };
    case "pinCorrupt":
      return {
        headline: t("popupIntegrityPinCorruptHeadline"),
        detail: t("popupIntegrityPinCorruptDetail"),
        action: t("popupKeepVersion"),
        confirmPrompt: t("popupIntegrityConfirmKeepCurrent"),
      };
    case "pinStorageError":
      return {
        headline: t("popupIntegrityPinStorageHeadline"),
        detail: t("popupIntegrityPinStorageDetail"),
        action: null,
        confirmPrompt: "",
      };
  }
};

const confirmIntegrity = async (token: string): Promise<void> => {
  if (model.busy) {
    return;
  }
  update({ busy: true, error: "" });
  const result = await ask({ type: "confirmVaultIntegrity", token });
  if (!result.ok) {
    update({ busy: false, confirmingIntegrity: false });
    handleError(result.error);
    return;
  }
  await loadEntries(true);
};

const integrityBanner = (): HTMLElement | null => {
  const { alert } = model.health;
  if (alert === null) {
    return null;
  }
  const copy = integrityCopy(alert);
  const actions =
    model.confirmingIntegrity && copy.action !== null
      ? [
          h("p", {}, copy.confirmPrompt),
          h(
            "div",
            { className: "confirm-actions" },
            h(
              "button",
              {
                className: "primary",
                type: "button",
                disabled: model.busy,
                onclick: (() => void confirmIntegrity(alert.token)) as EventListener,
              },
              copy.action,
            ),
            h(
              "button",
              {
                className: "secondary",
                type: "button",
                disabled: model.busy,
                onclick: (() => update({ confirmingIntegrity: false })) as EventListener,
              },
              t("cancel"),
            ),
          ),
        ]
      : [
          h(
            "div",
            { className: "confirm-actions" },
            copy.action === null
              ? null
              : h(
                  "button",
                  {
                    className: "primary",
                    type: "button",
                    disabled: model.busy,
                    onclick: (() => update({ confirmingIntegrity: true, error: "" })) as EventListener,
                  },
                  copy.action,
                ),
            h(
              "button",
              {
                className: "secondary",
                type: "button",
                disabled: model.busy,
                onclick: (() => void loadEntries(true)) as EventListener,
              },
              t("popupRefresh"),
            ),
          ),
        ];

  return h(
    "div",
    { className: "error-box confirm integrity", role: "alert" },
    h("div", { className: "name" }, copy.headline),
    h("p", {}, copy.detail),
    ...actions,
  );
};

const unopenableBanner = (): HTMLElement | null => {
  const count = model.health.unopenableCount;
  if (count <= 0) {
    return null;
  }
  const headline = count === 1 ? t("popupUnopenableOne") : t("popupUnopenableMany", formatNumber(count));
  return h(
    "div",
    { className: "banner unopenable", role: "status" },
    h("div", { className: "name" }, headline),
    h("div", { className: "muted small" }, t("popupUnopenableDetail")),
  );
};

const allowSites = async (): Promise<void> => {
  const granted = await chrome.permissions.request({ origins: [...siteOrigins] });
  update({ needsSiteAccess: !granted });
};

const siteAccessBanner = (): HTMLElement | null =>
  model.needsSiteAccess
    ? h(
        "div",
        { className: "banner save", role: "status" },
        h("div", { className: "grow" }, t("popupSiteAccess")),
        h("button", { className: "link", type: "button", onclick: (() => void allowSites()) as EventListener }, t("popupAllow")),
      )
    : null;

const othersBanner = (): HTMLElement | null =>
  model.showOthers
    ? h(
        "div",
        { className: "banner", role: "status" },
        h("div", { className: "grow" }, t("popupOthers")),
        h("button", { className: "link", type: "button", onclick: reviewOthers as EventListener }, t("popupReview")),
        h("button", { className: "link muted", type: "button", onclick: (() => void dismissOthers()) as EventListener }, t("dismiss")),
      )
    : null;

// Chrome pages and Firefox's about:addons can't be linked from an extension page, so open them with tabs.create;
// Firefox doesn't allow even that, so it gets the steps on the options page.
const openShortcutSettings = (): void => {
  const { url } = shortcutHelp(currentBrowser(), model.shortcut);
  void chrome.tabs.create({ url: url ?? `${chrome.runtime.getURL("options.html")}#shortcut` });
  window.close();
};

const shortcutBadge = (): HTMLElement =>
  model.shortcut === ""
    ? h("button", { className: "link small", type: "button", title: shortcutHelp(currentBrowser(), "").steps, onclick: openShortcutSettings as EventListener }, t("popupShortcutNotSet"))
    : h("span", { className: "mono", title: t("popupShortcut") }, model.shortcut);

const entryTile = (): HTMLElement => h("div", { className: "entry-tile", "aria-hidden": "true" }, icon(document, icons.key, 18));

// The first exact or same-site match is the one to fill; a fallback is never highlighted, and filling one takes the
// same confirmation as an entry for another site.
const matchCard = (entry: SiteMatch, index: number): readonly HTMLElement[] => {
  const first = index === 0 && !isFallback(entry);
  const card = h(
    "div",
    { className: first ? "match first" : "match" },
    entryTile(),
    h(
      "div",
      { className: "grow" },
      h("div", { className: "name", title: entry.name }, entry.name),
      h("div", { className: "mono muted small" }, entry.note === "" ? entry.where : `${entry.where} · ${entry.note}`),
    ),
    mayHaveOtp(entry) ? iconButton(t("popupCopyCode", entry.name), icons.clock, () => void copyCode(entry)) : null,
    isFallback(entry)
      ? fillAnywayToggle(entry)
      : h(
          "button",
          { className: first ? "fill primary" : "fill", type: "button", "aria-label": t("fillName", entry.name), onclick: (() => void fillEntry(entry)) as EventListener },
          t("fill"),
        ),
  );
  return [card, ...(isFallback(entry) && model.confirming === entry.id && isWebPage(model.tab.url) ? [fillAnywayBox(entry, entry.where)] : [])];
};

const pageSite = (url: string): string => {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
};

const matchSections = (): readonly HTMLElement[] => {
  if (model.health.alert !== null) {
    return [];
  }
  const pageHost = pageSite(model.tab.url);
  const primary = model.matches.filter((entry) => !isFallback(entry));
  const fallbacks = model.matches.filter(isFallback);
  const section = (label: string, matches: readonly SiteMatch[]): HTMLElement =>
    h(
      "section",
      { className: "matches" },
      h("div", { className: "section-head" }, h("div", { className: "section-label grow" }, label), h("div", { className: "mono accent small" }, pageHost)),
      ...matches.flatMap(matchCard),
    );
  return [
    ...(primary.length === 0 ? [] : [section(t("popupOnThisSite"), primary)]),
    ...(fallbacks.length === 0 ? [] : [section(t("popupOtherPort"), fallbacks)]),
  ];
};

const isWebPage = (url: string): boolean => /^https?:\/\//i.test(url) && pageSite(url) !== "";

// An entry that matches this page fills with one click, as on its match card. A fallback or any other entry needs "Fill anyway"
// and then a second click on a warning that names both hosts. While an integrity alert is active, autofill is paused (copy-only).
const fillButton = (entry: EntrySummary): HTMLElement | null => {
  if (model.health.alert !== null || model.tab.id === null || !isWebPage(model.tab.url)) {
    return null;
  }
  const match = model.matches.find((found) => found.id === entry.id);
  if (match !== undefined && !isFallback(match)) {
    return h("button", { className: "fill", type: "button", "aria-label": t("fillName", entry.name), onclick: (() => void fillEntry(match)) as EventListener }, t("fill"));
  }
  return fillAnywayToggle(entry);
};

const fillAnywayToggle = (entry: EntrySummary): HTMLElement =>
  h(
    "button",
    {
      className: "fill",
      type: "button",
      "aria-label": t("popupFillAnywayName", entry.name),
      "aria-expanded": String(model.confirming === entry.id),
      onclick: (() => toggleFillAnyway(entry)) as EventListener,
    },
    t("popupFillAnyway"),
  );

// Opens below its row, which may be at the bottom of the list, so it's brought into view.
const toggleFillAnyway = (entry: EntrySummary): void => {
  const opening = model.confirming !== entry.id;
  update({ confirming: opening ? entry.id : null, error: "" });
  if (opening) {
    document.getElementById(`fill-anyway-${entry.id}`)?.scrollIntoView?.({ block: "nearest" });
  }
};

const fillAnywayBox = (entry: EntrySummary, savedFor: string): HTMLElement => {
  const pageHost = pageSite(model.tab.url);
  return h(
    "div",
    { className: "error-box confirm", role: "alert", id: `fill-anyway-${entry.id}` },
    h("p", {}, savedFor === "" ? t("popupFillAnywayNoSite", entry.name, pageHost) : t("popupFillAnywaySavedFor", entry.name, savedFor, pageHost)),
    /^http:/i.test(model.tab.url) ? h("p", {}, t("popupFillAnywayHttp", pageHost)) : null,
    h("p", {}, t("popupFillAnywayTrust", pageHost)),
    h(
      "div",
      { className: "confirm-actions" },
      h("button", { className: "primary", type: "button", onclick: (() => void fillAnyway(entry)) as EventListener }, t("popupFillOn", pageHost)),
      h("button", { className: "secondary", type: "button", onclick: (() => update({ confirming: null })) as EventListener }, t("cancel")),
    ),
  );
};

const isAffectedEntry = (entryId: number): boolean => {
  const { alert } = model.health;
  return alert !== null && (alert.alteredItemIds.includes(entryId) || alert.unexpectedItemIds.includes(entryId));
};

const entryRow = (entry: EntrySummary): readonly HTMLElement[] => [
  h(
    "div",
    { className: "row" },
    entryTile(),
    h(
      "div",
      { className: "grow" },
      h("div", { className: "name", title: entry.name }, entry.name),
      entry.urlHost === ""
        ? h("div", { className: "muted small" }, t("popupNoSite"))
        : h("div", { className: "mono muted small host", title: entry.urlHost }, entry.urlHost),
      isAffectedEntry(entry.id) ? h("div", { className: "muted small" }, t("popupIntegrityRowMismatch")) : null,
    ),
    iconButton(t("popupCopyUsername", entry.name), icons.user, () => void copy(entry, "username")),
    iconButton(t("popupCopyPassword", entry.name), icons.copy, () => void copy(entry)),
    mayHaveOtp(entry) ? iconButton(t("popupCopyCode", entry.name), icons.clock, () => void copyCode(entry)) : null,
    fillButton(entry),
  ),
  ...(model.health.alert === null &&
  model.confirming === entry.id &&
  isWebPage(model.tab.url) &&
  !model.matches.some((found) => found.id === entry.id)
    ? [fillAnywayBox(entry, entry.urlHost)]
    : []),
];

const autoLockText = (state: VaultState): string =>
  state.kind === "unlocked" && state.autoLockSeconds > 0
    ? t("popupAutoLock", formatDuration(Math.round(state.autoLockSeconds / 60), "minute", "short"))
    : t("stateUnlocked");

const entriesView = (state: VaultState): HTMLElement => {
  const search = h("input", { id: "search", type: "search", placeholder: t("popupSearch"), value: model.query, autocomplete: "off", "data-autofocus": true });
  const list = h("div", { className: "list" });
  const renderList = (): void => {
    const found = searchEntries(model.entries, search.value);
    const query = search.value.trim();
    list.replaceChildren(
      h("div", { className: "section-label" }, t("popupAllEntries", formatNumber(found.length))),
      ...found.flatMap(entryRow),
      ...(found.length > 0
        ? []
        : [
            h(
              "div",
              { className: "empty" },
              h("p", {}, query === "" ? t("popupNoEntries") : t("popupNoMatches", query)),
              h("p", { className: "muted small" }, t("popupEntriesHint")),
            ),
          ]),
    );
  };
  search.addEventListener("input", () => {
    model = { ...model, query: search.value };
    renderList();
  });
  renderList();

  return h(
    "div",
    { className: "screen" },
    header([iconButton(t("generatePassword"), icons.key, () => void generate()), iconButton(t("popupLock"), icons.lock, () => void lock())]),
    h("div", { className: "search" }, icon(document, icons.search, 16), h("label", { for: "search", className: "visually-hidden" }, t("popupSearch")), search),
    insecureBanner(state),
    siteAccessBanner(),
    saveBanner(),
    othersBanner(),
    generatedPanel(),
    model.notice === "" ? null : h("div", { className: "notice" }, model.notice),
    errorBox(),
    h(
      "div",
      { className: "scroll" },
      integrityBanner(),
      unopenableBanner(),
      ...(model.query === "" ? matchSections() : []),
      list,
    ),
    h("footer", { className: "status" }, h("span", { className: "dot" }), h("span", { className: "grow" }, autoLockText(state)), shortcutBadge()),
  );
};

const messageView = (state: VaultState): HTMLElement =>
  h(
    "div",
    { className: "screen" },
    header([], hostOf(serverOf(state))),
    insecureBanner(state),
    h(
      "div",
      { className: "body" },
      h(
        "div",
        { className: "intro" },
        // The hint says what to check, so the heading stays short.
        h("h1", {}, state.kind === "unreachable" ? t("popupUnreachable") : stateText(state)),
        state.kind === "unreachable" ? h("p", { className: "muted" }, unreachableHint(state.server)) : null,
      ),
      h("div", { className: "spacer" }),
      h("button", { className: "primary", type: "button", onclick: (() => void refresh()) as EventListener }, t("popupTryAgain")),
      state.kind === "unreachable"
        ? h("button", { className: "secondary", type: "button", onclick: (() => update({ editingAddress: true, error: "" })) as EventListener }, t("popupEditAddress"))
        : null,
      h("button", { className: "secondary", type: "button", onclick: (() => void ask({ type: "signOut" }).then(applyState)) as EventListener }, t("signOut")),
    ),
  );

const loadingView = (): HTMLElement => h("div", { className: "screen" }, header(), h("div", { className: "body center muted" }, t("popupChecking")));

const view = (): HTMLElement => {
  const { state } = model;
  if (state === null) {
    return loadingView();
  }
  switch (state.kind) {
    case "disconnected":
      return model.welcome === "reading" ? welcomeView() : connectView();
    case "signedOut":
      return connectView();
    case "locked":
      return unlockView();
    case "unlocked":
      return entriesView(state);
    case "unreachable":
      return model.editingAddress ? connectView() : messageView(state);
    case "notInitialized":
      return messageView(state);
  }
};

let announced = "";

const render = (): void => {
  const focus = replaceKeepingFocus(root, view());
  if (focus === "lost") {
    focusFallback(root);
  } else if (focus === "none") {
    root.querySelector<HTMLElement>("[data-autofocus]")?.focus();
  }
  if (model.notice !== announced) {
    announced = model.notice;
    announcer.textContent = model.notice;
  }
};

const currentTab = async (): Promise<Tab> => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return { id: tab?.id ?? null, url: tab?.url ?? "" };
};

const refresh = async (): Promise<void> => {
  const [state, settings] = await Promise.all([ask({ type: "state" }), ask({ type: "settings" })]);
  if (state.kind === "disconnected" || state.kind === "signedOut") {
    applyPageTheme(document, "classic");
  }
  update({
    state,
    error: "",
    welcome: showWelcome(state, settings) ? "offered" : "hidden",
    ...(notConnected(state) ? {} : { tabQuark: "", serverInput: null, serverFromTab: false }),
    ...forgetGenerated(state),
  });
  if (state.kind === "unlocked") {
    await loadEntries();
  } else {
    void checkTabQuark(state);
  }
};

watchPageTheme(document, () => ask({ type: "refreshTheme" }), refresh);
render();

// popup.css lets the page fit a narrow tab, but never the toolbar popup, which sizes itself from its content (#135).
void chrome.tabs.getCurrent().then((tab) => {
  if (tab !== undefined) {
    document.documentElement.dataset.inTab = "";
  }
});

const needsSiteAccess = async (): Promise<boolean> =>
  currentBrowser() === "firefox" && !(await chrome.permissions.contains({ origins: [...siteOrigins] }));

void Promise.all([currentTab(), chrome.commands.getAll().then(fillShortcut), needsSiteAccess()]).then(([tab, shortcut, siteAccess]) => {
  model = { ...model, tab, shortcut, needsSiteAccess: siteAccess };
  return refresh();
});
