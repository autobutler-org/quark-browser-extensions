import { h } from "../shared/dom";
import { stateText } from "../shared/errors";
import { formatDuration, t } from "../shared/i18n";
import { ask } from "../shared/messages";
import { formatEquivalentDomains, parseEquivalentDomains } from "../shared/settings";
import { idleMinuteChoices, type BooleanSetting, type IdleMinutes, type Settings, type VaultState } from "../shared/types";
import { currentBrowser } from "../shared/platform";
import { fillShortcut, shortcutHelp } from "../shared/shortcut";
import { applyPageTheme, watchPageTheme } from "../shared/themeColor";
import { replaceKeepingFocus } from "../popup/focus";
import { othersSection } from "./others";

document.title = t("optionsTitle");
const root = document.getElementById("app") as HTMLElement;
const others = othersSection();

// `fixed` shows a setting the browser decides, on and greyed out, instead of the user's choice.
const toggle = (
  settings: Settings,
  key: BooleanSetting,
  title: string,
  hint: string,
  fixed = false,
): HTMLElement => {
  // The setting key names the checkbox, so focus finds it again after the page re-renders; the hint is
  // read as its description rather than run into its name.
  const input = h("input", {
    id: key,
    type: "checkbox",
    checked: fixed || settings[key],
    disabled: fixed,
    "aria-labelledby": `${key}-title`,
    "aria-describedby": hint === "" ? undefined : `${key}-hint`,
  });
  input.addEventListener("change", () => {
    void ask({ type: "saveSettings", settings: { ...settings, [key]: input.checked } }).then(render);
  });
  return h(
    "label",
    { className: "toggle" },
    h("div", { className: "grow" }, h("div", { id: `${key}-title` }, title), hint === "" ? null : h("div", { className: "muted small", id: `${key}-hint` }, hint)),
    input,
  );
};

const save = (settings: Settings): void => {
  void ask({ type: "saveSettings", settings }).then(render);
};

const idleMinutesSelect = (settings: Settings, idleLocks: boolean): HTMLElement => {
  const select = h(
    "select",
    { id: "idle-minutes", disabled: !idleLocks },
    ...idleMinuteChoices.map((minutes) =>
      h("option", { value: String(minutes), selected: minutes === settings.idleMinutes }, t("optionsIdleAfter", formatDuration(minutes, "minute", "long"))),
    ),
  );
  select.addEventListener("change", () => save({ ...settings, idleMinutes: Number(select.value) as IdleMinutes }));
  return h(
    "div",
    { className: "toggle" },
    h("label", { className: "grow", for: "idle-minutes" }, t("optionsIdleTime")),
    select,
  );
};

// Chrome locks the vault when the screen locks, and after the idle time only with lock-on-idle. Firefox can't see
// a screen lock, so the worker always locks it after the idle time (src/background/idle.ts), and the page says so.
const lockingSection = (settings: Settings): HTMLElement => {
  const firefox = currentBrowser() === "firefox";
  return h(
    "section",
    { className: "card", id: "locking" },
    h("h2", {}, t("optionsLocking")),
    h("p", { className: "muted small" }, firefox ? t("optionsLockingIntroFirefox") : t("optionsLockingIntroChrome")),
    firefox
      ? toggle(settings, "lockOnIdle", t("optionsLockOnIdle"), t("optionsLockOnIdleHintFirefox"), true)
      : toggle(settings, "lockOnIdle", t("optionsLockOnIdle"), t("optionsLockOnIdleHint")),
    idleMinutesSelect(settings, firefox || settings.lockOnIdle),
  );
};

const openShortcuts = (url: string): void => {
  void chrome.tabs.create({ url });
};

const shortcutSection = (shortcut: string): HTMLElement => {
  const help = shortcutHelp(currentBrowser(), shortcut);
  return h(
    "section",
    { className: "card", id: "shortcut" },
    h("h2", {}, t("optionsShortcut")),
    h(
      "div",
      { className: "toggle" },
      h(
        "div",
        { className: "grow" },
        h("div", {}, t("optionsFillLogin")),
        h("div", { className: "muted small" }, t("optionsShortcutHint", help.steps)),
      ),
      h("span", { className: "mono" }, help.label),
      help.url === null
        ? null
        : h("button", { className: "secondary", type: "button", onclick: (() => openShortcuts(help.url ?? "")) as EventListener }, help.bound ? t("optionsChangeShortcut") : t("optionsSetShortcut")),
    ),
  );
};

let equivalentSaved = false;

const equivalentDomainsSection = (settings: Settings): HTMLElement => {
  const input = h("textarea", {
    id: "equivalent-domains-input",
    className: "mono",
    rows: 4,
    placeholder: t("optionsEquivalentDomainsPlaceholder"),
    "aria-labelledby": "equivalent-domains-title",
    "aria-describedby": "equivalent-domains-hint",
  });
  input.value = formatEquivalentDomains(settings.equivalentDomains);
  const onSubmit = (event: Event): void => {
    event.preventDefault();
    equivalentSaved = true;
    save({ ...settings, equivalentDomains: parseEquivalentDomains(input.value) });
  };
  return h(
    "section",
    { className: "card", id: "equivalent-domains" },
    h("h2", { id: "equivalent-domains-title" }, t("optionsEquivalentDomains")),
    h("p", { className: "muted small", id: "equivalent-domains-hint" }, t("optionsEquivalentDomainsHint")),
    h(
      "form",
      { className: "stack", onsubmit: onSubmit },
      input,
      h(
        "div",
        { className: "row" },
        h("button", { id: "equivalent-domains-save", className: "secondary", type: "submit" }, t("saveSave")),
        equivalentSaved ? h("span", { className: "muted small", role: "status" }, t("optionsEquivalentDomainsSaved")) : null,
      ),
    ),
  );
};

const neverSaveSection = (hosts: readonly string[]): HTMLElement =>
  h(
    "section",
    { className: "card", id: "never-save" },
    h("h2", {}, t("optionsNeverSave")),
    ...(hosts.length === 0
      ? [h("p", { className: "muted small" }, t("optionsNeverSaveNone"))]
      : hosts.map((host) =>
          h(
            "div",
            { className: "toggle" },
            h("div", { className: "grow mono" }, host),
            h(
              "button",
              { className: "secondary", type: "button", "aria-label": t("removeName", host), onclick: (() => void ask({ type: "removeNeverSave", host }).then(render)) as EventListener },
              t("remove"),
            ),
          ),
        )),
  );

const connection = (state: VaultState): HTMLElement => {
  const signedIn = state.kind !== "disconnected" && state.kind !== "signedOut";
  return h(
    "section",
    { className: "card", id: "connection" },
    h("h2", {}, t("optionsConnection")),
    h(
      "div",
      { className: "row" },
      h(
        "div",
        { className: "grow" },
        h("div", { className: "mono" }, "server" in state ? state.server : t("optionsNoQuark")),
        h("div", { className: "muted small" }, signedIn ? t("optionsSignedIn", stateText(state)) : t("optionsConnectHint")),
      ),
      signedIn
        ? h("button", { className: "secondary", type: "button", onclick: (() => void ask({ type: "signOut" }).then(() => render())) as EventListener }, t("signOut"))
        : null,
    ),
  );
};

const render = async (): Promise<void> => {
  const [state, settings, commands, neverSave] = await Promise.all([
    ask({ type: "state" }),
    ask({ type: "settings" }),
    chrome.commands.getAll(),
    ask({ type: "neverSaveList" }),
  ]);
  if (state.kind === "disconnected" || state.kind === "signedOut") {
    applyPageTheme(document, "classic");
  }
  const shortcut = fillShortcut(commands);
  replaceKeepingFocus(
    root,
    h(
      "main",
      { className: "page" },
      h("div", { className: "title" }, h("img", { className: "brand-mark large", src: "/icons/icon-128.png", alt: "" }), h("h1", {}, t("optionsTitle"))),
      connection(state),
      h(
        "section",
        { className: "card", id: "autofill" },
        h("h2", {}, t("optionsAutofill")),
        toggle(settings, "inlineButton", t("optionsInlineButton"), t("optionsInlineButtonHint")),
        toggle(settings, "badge", t("optionsBadge"), ""),
        toggle(settings, "autoSubmit", t("optionsAutoSubmit"), t("optionsAutoSubmitHint")),
      ),
      lockingSection(settings),
      shortcutSection(shortcut),
      equivalentDomainsSection(settings),
      neverSaveSection(neverSave),
      others,
      h("p", { className: "muted small" }, t("optionsServerAutoLock")),
    ),
  );
};

// A link from the popup lands on its section with focus there too, so keyboard and screen-reader users start in the right place.
const showSection = (section: HTMLElement | null): void => {
  if (section === null) {
    return;
  }
  section.tabIndex = -1;
  section.scrollIntoView();
  section.focus({ preventScroll: true });
};

watchPageTheme(document, () => ask({ type: "refreshTheme" }), render);

void render().then(() => {
  if (location.hash === "#others") {
    showSection(others);
  } else if (location.hash === "#shortcut") {
    showSection(document.getElementById("shortcut"));
  }
  void ask({ type: "settings" }).then((settings) =>
    settings.othersReviewed ? settings : ask({ type: "saveSettings", settings: { ...settings, othersReviewed: true } }),
  );
});
