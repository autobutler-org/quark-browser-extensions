import { createApi } from "../shared/api";
import { formatNumber, t } from "../shared/i18n";
import {
  hostOf,
  httpOrigin,
  insecureServerRefusal,
  normalizeHost,
  normalizeServer,
  primaryMatches,
  serverTransport,
  type SiteMatch,
} from "../shared/host";
import { equivalentGroupsFor, frameMayFill, matchEntries } from "../shared/hostMatch";
import type { Hello, PageCommand, PageReply, Request, Responses } from "../shared/messages";
import { err, ok, type Connection, type EntrySummary, type Result, type Settings, type VaultState } from "../shared/types";
import { defaultPlan, drawPassword, generateFor, sanePlan, type PasswordPlan } from "../shared/password";
import { badgeColor, classicThemeColor, parseThemeColor, resolveThemeColor, type QuarkThemeColor } from "../shared/themeColor";
import { parseOtpSecret, totp } from "../shared/totp";
import { entryIdFromMenu, generateMenuId, menuItems, menuRoot, shortcutPlan } from "../shared/menu";
import { vaultAccountKey } from "../shared/vaultIntegrity";
import { detectionIntervalSeconds, idleAction, type IdleState } from "./idle";
import {
  afterNavigation,
  capturedNow,
  decideOffer,
  isFresh,
  isNeverSaved,
  newEntryFor,
  relatedHosts,
  type Pending,
  type SaveAction,
  type SaveOffer,
} from "./save";
import { isConnectedQuark, isTopFrame, route, type ContentScriptHandlers, type ExtensionPageHandlers, type Sender } from "./gate";
import { frameIsShown, frameReport } from "./frames";
import { grantAllows, grantFor, manualFillCommand, manualFillRefusal, type ManualGrant } from "./manual";
import { upgradeLedger } from "./keyedAccounts";
import { createCache, deriveState } from "./state";
import { createVault } from "./vault";
import {
  clearConnection,
  loadConnection,
  loadServer,
  loadNeverSave,
  loadSettings,
  loadThemeColor,
  restrictSessionStorage,
  saveConnection,
  saveNeverSave,
  saveSettings,
  saveThemeColor,
} from "./storage";

const api = createApi((input, init) => fetch(input, init), upgradeLedger);
const vault = createVault(api);
// The decrypted entries without their secrets, in memory only, for matching pages and the popup's list.
const entriesCache = createCache<readonly EntrySummary[]>(30_000);

// Manual fills the user confirmed in the popup, by tab; see manual.ts.
const manualGrants = new Map<number, ManualGrant>();

const forgetEntries = (): void => {
  entriesCache.clear();
  manualGrants.clear();
};

const sendToFrame = (tabId: number, message: PageCommand, options: { frameId: number }): Promise<unknown> =>
  chrome.tabs.sendMessage(tabId, message, options);

const notifyConnectionChanged = async (): Promise<void> => {
  const tabs = await chrome.tabs.query({}).catch(() => []);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, 1_000);
  });
  try {
    await Promise.race([
      Promise.all(
        tabs.map((tab) =>
          tab.id === undefined
            ? Promise.resolve()
            : chrome.tabs.sendMessage(tab.id, { type: "connectionChanged" }, { frameId: 0 }).catch(() => undefined),
        ),
      ),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
};

const tabTopUrl = async (tabId: number): Promise<string> => {
  const reply: unknown = await chrome.tabs.sendMessage(tabId, { type: "whereAmI" }, { frameId: 0 }).catch(() => undefined);
  return typeof reply === "string" ? reply : "";
};

const topFrameUrl = async (sender: Sender): Promise<string> => {
  if (isTopFrame(sender)) {
    return sender.url ?? "";
  }
  const tabId = sender.tab?.id;
  return tabId === undefined ? "" : tabTopUrl(tabId);
};

const embeddedRefusal = (topUrl: string): string => {
  const host = hostOf(topUrl);
  return host === "" ? t("refuseEmbeddedInPage") : t("refuseEmbeddedIn", host);
};

const withConnection = async <T>(run: (connection: Connection) => Promise<Result<T>>): Promise<Result<T>> => {
  const connection = await loadConnection();
  if (connection === null) {
    return err({ kind: "signedOut" });
  }
  const result = await run(connection);
  if (!result.ok && result.error.kind === "signedOut") {
    forgetEntries();
    vault.resetHealth();
    await clearConnection();
    await syncBadges(classicThemeColor, true);
    await notifyConnectionChanged();
  }
  // The vault was deleted from the app since it was opened here.
  if (!result.ok && result.error.kind === "notInitialized") {
    forgetEntries();
    await vault.lock();
  }
  return result;
};

// Drawn on the device; generateFor keeps a draw only when it has every class asked for (#131).
const generated = (plan: PasswordPlan): Promise<Result<string>> => generateFor(plan, drawPassword);

// Open when this browser holds the vault key. Otherwise the Quark says whether there is a vault to unlock, and
// whether the session still holds.
const currentState = async (): Promise<VaultState> => {
  const [server, connection] = await Promise.all([loadServer(), loadConnection()]);
  if (connection === null) {
    return deriveState(server, false, null);
  }
  if (await vault.isOpen(connection.server)) {
    return deriveState(server, true, ok(true));
  }
  const wrapped = await withConnection((conn) => api.vaultKey(conn));
  const stillSignedIn = (await loadConnection()) !== null;
  return deriveState(server, stillSignedIn, wrapped.ok ? ok(false) : wrapped);
};

const stateAfter = async (result: Result<unknown>): Promise<Result<VaultState>> => {
  forgetEntries();
  menuOrigin = null;
  return result.ok ? ok(await currentState()) : err(result.error);
};

// `touch`: a user opened the list, which keeps the vault from auto-locking; a page asking for matches doesn't.
const entries = (touch = false, fresh = false): Promise<Result<readonly EntrySummary[]>> =>
  withConnection(async (conn) => {
    if (!(await vault.isOpen(conn.server, touch))) {
      entriesCache.clear();
      return err({ kind: "locked" });
    }
    if (fresh) {
      entriesCache.clear();
    }
    const cached = !vault.hasAlert() ? entriesCache.get() : undefined;
    if (cached !== undefined) {
      return ok(cached);
    }
    const result = await vault.entries(conn, false);
    if (result.ok && !vault.hasAlert()) {
      entriesCache.set(result.value);
    } else {
      entriesCache.clear();
    }
    return result;
  });

const matchesFor = async (pageUrl: string): Promise<Result<readonly SiteMatch[]>> => {
  const [result, settings] = await Promise.all([entries(), loadSettings()]);
  if (!result.ok) {
    return result;
  }
  if (vault.hasAlert()) {
    return ok([]);
  }
  return ok(matchEntries(result.value, pageUrl, (found) => found.url, settings.equivalentDomains));
};

const entryDetail = (entryId: number, allowWhenAlerted = false) =>
  withConnection((conn) => vault.entry(conn, entryId, { allowWhenAlerted }));

const refused = (reason: string) => err({ kind: "refused", reason } as const);

const fillFromPage = async (
  sender: Sender,
  entryId: number,
): Promise<Responses["fillFromPage"]> => {
  const pageUrl = sender.url ?? "";
  const [settings, entry, topUrl] = await Promise.all([
    loadSettings(),
    entryDetail(entryId, false),
    topFrameUrl(sender),
  ]);
  if (!entry.ok) {
    return entry;
  }
  // A fill the user confirmed for a site the entry isn't saved for is used once and never submits the form.
  const grant = sender.tab?.id === undefined ? undefined : manualGrants.get(sender.tab.id);
  if (grant !== undefined && grantAllows(grant, sender, entryId, Date.now())) {
    manualGrants.delete(grant.tabId);
    return ok({ username: entry.value.username, password: entry.value.password, autoSubmit: false });
  }
  const matchOptions = { matchMode: entry.value.matchMode, equivalentDomains: settings.equivalentDomains };
  if (!frameMayFill(pageUrl, pageUrl, entry.value.url, entry.value.urlHost, matchOptions)) {
    return refused(t("refuseWrongSite"));
  }
  if (!frameMayFill(pageUrl, topUrl, entry.value.url, entry.value.urlHost, matchOptions)) {
    return refused(embeddedRefusal(topUrl));
  }
  // A subframe gets the login only if its <iframe>, and each one above it, is shown in its parent (#141).
  const tabId = sender.tab?.id;
  if (!isTopFrame(sender) && (tabId === undefined || !(await frameIsShown(sendToFrame, tabId, sender.frameId ?? -1)))) {
    return refused(t("refuseHiddenFrame"));
  }
  return ok({ username: entry.value.username, password: entry.value.password, autoSubmit: settings.autoSubmit });
};

const otpFor = async (entryId: number, sender: Sender | null): Promise<Responses["otp"]> => {
  const [settings, entry, topUrl] = await Promise.all([
    loadSettings(),
    entryDetail(entryId, sender === null),
    sender === null ? Promise.resolve("") : topFrameUrl(sender),
  ]);
  if (!entry.ok) {
    return entry;
  }
  const pageUrl = sender?.url ?? "";
  const matchOptions = { matchMode: entry.value.matchMode, equivalentDomains: settings.equivalentDomains };
  if (sender !== null && !frameMayFill(pageUrl, pageUrl, entry.value.url, entry.value.urlHost, matchOptions)) {
    return refused(t("refuseWrongSite"));
  }
  if (sender !== null && !frameMayFill(pageUrl, topUrl, entry.value.url, entry.value.urlHost, matchOptions)) {
    return refused(embeddedRefusal(topUrl));
  }
  const params = parseOtpSecret(entry.value.totpSecret);
  return params === null ? refused(t("refuseNoOtp")) : ok(await totp(params, Date.now()));
};

// Credentials never ride on this message, because it reaches every frame in the tab. The frame that has the
// login form asks for them with fillFromPage, which checks that frame's own URL in the worker.
const fillInTab = async (tabId: number, entryId: number): Promise<Responses["fillInTab"]> => {
  const [settings, entry, topUrl] = await Promise.all([
    loadSettings(),
    entryDetail(entryId, false),
    tabTopUrl(tabId),
  ]);
  if (!entry.ok) {
    return entry;
  }
  const equivalent = equivalentGroupsFor(entry.value.urlHost, settings.equivalentDomains);
  const command: PageCommand = {
    type: "fill",
    entryId,
    entryUrl: entry.value.url,
    entryHost: entry.value.urlHost,
    ...(entry.value.matchMode !== undefined && entry.value.matchMode !== "baseDomain" ? { matchMode: entry.value.matchMode } : {}),
    ...(equivalent.length > 0 ? { equivalentDomains: equivalent } : {}),
    topUrl,
  };
  try {
    const reply = await chrome.tabs.sendMessage<PageCommand, PageReply | undefined>(tabId, command);
    if (reply === undefined) {
      return refused(t("refuseNoFieldsReload"));
    }
    return reply;
  } catch {
    return refused(t("refuseReload"));
  }
};

// The popup's "Fill anyway", after the user confirmed filling an entry into a page on another site. The tab's URL
// comes from the browser, and must still be on the host the user confirmed. Only frame 0 hears about it, and it
// collects the credentials with fillFromPage under a one-time grant.
const fillAnyway = async (tabId: number, entryId: number, pageHost: string): Promise<Responses["fillAnyway"]> => {
  const [settings, entry, tab] = await Promise.all([
    loadSettings(),
    entryDetail(entryId, false),
    chrome.tabs.get(tabId).catch(() => undefined),
  ]);
  if (!entry.ok) {
    return entry;
  }
  const tabUrl = tab?.url ?? "";
  const refusal = manualFillRefusal(tabUrl, pageHost);
  if (refusal !== null) {
    return refused(refusal);
  }
  if (
    frameMayFill(tabUrl, tabUrl, entry.value.url, entry.value.urlHost, {
      matchMode: entry.value.matchMode,
      equivalentDomains: settings.equivalentDomains,
    })
  ) {
    return fillInTab(tabId, entryId);
  }
  const grant = grantFor(tabId, entryId, tabUrl, Date.now());
  if (grant === null) {
    return refused(t("refuseCantFill"));
  }
  manualGrants.set(tabId, grant);
  try {
    const reply = await chrome.tabs.sendMessage<PageCommand, PageReply | undefined>(tabId, manualFillCommand(entryId, tabUrl), {
      frameId: 0,
    });
    return reply ?? refused(t("refuseNoFieldsReload"));
  } catch {
    return refused(t("refuseReload"));
  } finally {
    if (manualGrants.get(tabId) === grant) {
      manualGrants.delete(tabId);
    }
  }
};

const syncBadges = async (themeColor: QuarkThemeColor, clearText = false): Promise<void> => {
  const color = badgeColor(themeColor);
  await chrome.action.setBadgeBackgroundColor({ color }).catch(() => undefined);
  const tabs = await chrome.tabs.query({}).catch(() => []);
  await Promise.all(
    tabs.flatMap((tab) =>
      tab.id === undefined
        ? []
        : [
            chrome.action.setBadgeBackgroundColor({ tabId: tab.id, color }).catch(() => undefined),
            ...(clearText ? [chrome.action.setBadgeText({ tabId: tab.id, text: "" }).catch(() => undefined)] : []),
          ],
    ),
  );
};

const setBadge = async (
  tabId: number,
  count: number,
  enabled: boolean,
  themeColor: QuarkThemeColor = classicThemeColor,
): Promise<void> => {
  await chrome.action.setBadgeBackgroundColor({ tabId, color: badgeColor(themeColor) });
  await chrome.action.setBadgeText({ tabId, text: enabled && count > 0 ? formatNumber(count) : "" });
};

const themeFetchTimeoutMs = 1_500;

const refreshTheme = async (allowSignOut = true): Promise<string> => {
  const connection = await loadConnection();
  if (connection === null) {
    await syncBadges(classicThemeColor);
    return classicThemeColor.storageValue;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), themeFetchTimeoutMs);
  });
  try {
    const fetched = await Promise.race([
      Promise.all([api.mySettings(connection), api.publicSettings(connection.server)]),
      timedOut,
    ]);
    if (fetched === null) {
      const cached = parseThemeColor(await loadThemeColor(connection.server));
      await syncBadges(cached);
      return cached.storageValue;
    }
    const [me, pub] = fetched;
    if (!me.ok && me.error.kind === "signedOut") {
      if (allowSignOut) {
        forgetEntries();
        pendings.clear();
        menuOrigin = null;
        await chrome.contextMenus.removeAll().catch(() => undefined);
        await vault.lock();
        await clearConnection();
        await syncBadges(classicThemeColor, true);
        await notifyConnectionChanged();
      } else {
        await saveThemeColor(connection.server, classicThemeColor.storageValue);
        await syncBadges(classicThemeColor);
      }
      return classicThemeColor.storageValue;
    }
    const failed = (!me.ok && me.error.kind !== "notFound") || (!pub.ok && pub.error.kind !== "notFound");
    const resolved = failed
      ? classicThemeColor
      : resolveThemeColor(me.ok ? me.value.themeColor : "", pub.ok ? pub.value.themeColor : "");
    if ((await loadConnection())?.server !== connection.server) {
      return classicThemeColor.storageValue;
    }
    await saveThemeColor(connection.server, resolved.storageValue);
    await syncBadges(resolved);
    return resolved.storageValue;
  } finally {
    clearTimeout(timer);
  }
};

// The origin the context menu was last built for; the menu differs between ports on one host.
let menuOrigin: string | null = null;

const originOf = (url: string): string => {
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
};

const pendings = new Map<number, Pending>();

const freshPending = (tabId: number): Pending | null => {
  const pending = pendings.get(tabId);
  if (pending === undefined || !isFresh(pending, Date.now())) {
    pendings.delete(tabId);
    return null;
  }
  return pending;
};

const offerFor = async (tabId: number): Promise<SaveOffer | null> => {
  const pending = freshPending(tabId);
  const connection = await loadConnection();
  if (pending === null || connection === null) {
    return null;
  }
  const [open, matches] = await Promise.all([vault.isOpen(connection.server), matchesFor(pending.pageUrl)]);
  if (open && vault.hasAlert()) {
    return null;
  }
  return decideOffer({
    pageUrl: pending.pageUrl,
    credentials: pending.credentials,
    matches: matches.ok ? matches.value : [],
    locked: !open,
    loadDetail: (id) => vault.entry(connection, id, { allowWhenAlerted: false }),
  });
};

const captured = async (sender: Sender, username: string, password: string): Promise<SaveOffer | null> => {
  const tabId = sender.tab?.id;
  const pageUrl = sender.url ?? "";
  if (tabId === undefined || (await loadConnection()) === null || isNeverSaved(await loadNeverSave(), pageUrl)) {
    return null;
  }
  pendings.set(tabId, capturedNow(pageUrl, { username, password }, Date.now()));
  return offerFor(tabId);
};

const myOffer = async (sender: Sender): Promise<SaveOffer | null> => {
  const tabId = sender.tab?.id;
  const pending = tabId === undefined ? null : freshPending(tabId);
  if (tabId === undefined || pending === null) {
    return null;
  }
  if ((await loadConnection()) === null) {
    pendings.delete(tabId);
    return null;
  }
  if (!relatedHosts(hostOf(pending.pageUrl), hostOf(sender.url ?? ""))) {
    // The tab has left the site the login was typed on.
    pendings.delete(tabId);
    return null;
  }
  return offerFor(tabId);
};

const resolveSave = async (tabId: number, action: SaveAction): Promise<Result<null>> => {
  const pending = freshPending(tabId);
  if (pending === null) {
    // Nothing left to dismiss is still dismissed: refusing would leave the page's bar with no way to close.
    return action === "dismiss" ? ok(null) : refused(t("refuseSaveGone"));
  }
  const finish = <T>(result: Result<T>): Result<null> => {
    if (result.ok) {
      pendings.delete(tabId);
      forgetEntries();
      menuOrigin = null;
      return ok(null);
    }
    return result;
  };
  switch (action) {
    case "dismiss":
      return finish(ok(null));
    case "never":
      return finish(ok(await saveNeverSave([...(await loadNeverSave()), normalizeHost(hostOf(pending.pageUrl))])));
    case "unlock":
      await openPopup();
      return ok(null);
    case "save":
      return finish(await withConnection((conn) => vault.create(conn, newEntryFor(pending.pageUrl, pending.credentials))));
    case "update": {
      if (vault.hasAlert()) {
        return refused(t("errorVaultWritesPaused"));
      }
      const offer = await offerFor(tabId);
      if (vault.hasAlert()) {
        return refused(t("errorVaultWritesPaused"));
      }
      if (offer?.kind !== "update") {
        return refused(t("refuseNothingToUpdate"));
      }
      return finish(await withConnection((conn) => vault.replacePassword(conn, offer.entryId, pending.credentials.password)));
    }
  }
};

const confirmVaultIntegrity = async (token: string): Promise<Result<null>> => {
  const result = await withConnection((conn) => vault.confirmIntegrity(conn, token));
  if (result.ok) {
    forgetEntries();
    menuOrigin = null;
  }
  return result;
};

const rebuildMenu = async (pageUrl: string): Promise<void> => {
  if ((await loadConnection()) === null) {
    if (menuOrigin !== null) {
      menuOrigin = null;
      await chrome.contextMenus.removeAll();
    }
    return;
  }
  const origin = originOf(pageUrl);
  if (origin === menuOrigin && !vault.hasAlert()) {
    return;
  }
  menuOrigin = vault.hasAlert() ? null : origin;
  const result = await matchesFor(pageUrl);
  if (vault.hasAlert()) {
    menuOrigin = null;
  }
  await chrome.contextMenus.removeAll();
  chrome.contextMenus.create({ id: menuRoot, title: t("extName"), contexts: ["editable"] });
  menuItems(result.ok ? result.value : []).forEach((item) =>
    chrome.contextMenus.create({ id: item.id, parentId: menuRoot, title: item.title, enabled: item.enabled, contexts: ["editable"] }),
  );
  chrome.contextMenus.create({ id: "sep", parentId: menuRoot, type: "separator", contexts: ["editable"] });
  chrome.contextMenus.create({ id: generateMenuId, parentId: menuRoot, title: t("generatePassword"), contexts: ["editable"] });
};

const openPopup = async (): Promise<void> => {
  try {
    await chrome.action.openPopup();
  } catch {
    return;
  }
};

const onShortcut = async (tab: chrome.tabs.Tab | undefined): Promise<void> => {
  if (tab?.id === undefined || tab.url === undefined || (await loadConnection()) === null) {
    await openPopup();
    return;
  }
  const result = await matchesFor(tab.url);
  const plan = shortcutPlan(result.ok ? result.value : []);
  switch (plan.kind) {
    case "fill": {
      const filled = await fillInTab(tab.id, plan.entryId);
      if (!filled.ok) {
        await openPopup();
      }
      return;
    }
    case "picker": {
      const reply = (await chrome.tabs.sendMessage(tab.id, { type: "openPicker" }).catch(() => undefined)) as
        | PageReply
        | undefined;
      if (reply === undefined || !reply.ok) {
        await openPopup();
      }
      return;
    }
    case "popup":
      await openPopup();
  }
};

const hello = async (sender: Sender): Promise<Hello> => {
  const [settings, connection] = await Promise.all([loadSettings(), loadConnection()]);
  if (connection === null) {
    if (sender.tab?.id !== undefined && isTopFrame(sender)) {
      await setBadge(sender.tab.id, 0, false, classicThemeColor);
    }
    return { settings, matches: [], connected: false };
  }
  const [result, themeColor] = await Promise.all([matchesFor(sender.url ?? ""), loadThemeColor(connection.server)]);
  const matches = result.ok ? result.value : [];
  if (sender.tab?.id !== undefined && isTopFrame(sender)) {
    await setBadge(sender.tab.id, primaryMatches(matches).length, settings.badge, parseThemeColor(themeColor));
  }
  return { settings, matches, connected: true, themeColor };
};

const connect = async (
  request: Extract<Request, { type: "connect" }>,
): Promise<Responses["connect"]> => {
  const server = normalizeServer(request.server);
  if (server === "") {
    return err({ kind: "network", message: "invalid address" });
  }
  if (serverTransport(server) === "insecure" && !request.allowInsecure) {
    return refused(insecureServerRefusal());
  }
  const signedIn = await api.login(server, request.username, request.password, request.totpCode);
  if (!signedIn.ok) {
    return signedIn;
  }
  const account = vaultAccountKey(server, request.username.trim().toLowerCase()) ?? undefined;
  const connection: Connection = { server, token: signedIn.value.token, ...(account === undefined ? {} : { account }) };
  await saveConnection(connection, request.persist);
  // The password that just signed in opens the vault too. If it doesn't (no vault yet, or one wrapped under an
  // older password), the state says so and the popup asks.
  await vault.unlock(connection, request.password, signedIn.value);
  await refreshTheme(false);
  const state = await currentState();
  await notifyConnectionChanged();
  return ok(state);
};

const signOut = async (): Promise<Responses["signOut"]> => {
  const connection = await loadConnection();
  if (connection !== null) {
    await api.logout(connection);
  }
  forgetEntries();
  pendings.clear();
  menuOrigin = null;
  await chrome.contextMenus.removeAll();
  await vault.lock();
  await clearConnection();
  await syncBadges(classicThemeColor, true);
  await notifyConnectionChanged();
  return ok(await currentState());
};

const probeQuark = async (url: string): Promise<boolean> => {
  const origin = httpOrigin(url);
  if (origin === "" || (await loadConnection()) !== null) {
    return false;
  }
  return api.isQuark(origin);
};

const forExtensionPages: ExtensionPageHandlers = {
  state: () => currentState(),
  connect: (request) => connect(request),
  signOut: () => signOut(),
  unlock: (request) => withConnection((conn) => vault.unlock(conn, request.password)).then(stateAfter),
  lock: () => vault.lock().then(() => stateAfter(ok(null))),
  entries: (request) => entries(true, request.fresh === true),
  vaultHealth: () => Promise.resolve(vault.health()),
  confirmVaultIntegrity: (request) => confirmVaultIntegrity(request.token),
  matches: (request) => matchesFor(request.pageUrl ?? ""),
  fillInTab: (request) => fillInTab(request.tabId, request.entryId),
  fillAnyway: (request) => fillAnyway(request.tabId, request.entryId, request.pageHost),
  reveal: (request) =>
    entryDetail(request.entryId, true).then((entry) =>
      entry.ok ? ok({ username: entry.value.username, password: entry.value.password }) : entry,
    ),
  generate: () => generated(defaultPlan),
  otp: (request) => otpFor(request.entryId, null),
  pendingOffer: (request) => offerFor(request.tabId),
  resolveSave: (request) =>
    request.tabId === undefined ? Promise.resolve(refused(t("refuseNoTab"))) : resolveSave(request.tabId, request.action),
  neverSaveList: () => loadNeverSave(),
  removeNeverSave: (request) => loadNeverSave().then((hosts) => saveNeverSave(hosts.filter((host) => host !== request.host))),
  settings: () => loadSettings(),
  saveSettings: (request) => {
    menuOrigin = null;
    return saveSettings(request.settings).then(applyIdleInterval);
  },
  probeQuark: (request) => probeQuark(request.url),
  refreshTheme: () => refreshTheme(),
};

const forContentScripts: ContentScriptHandlers = {
  hello: (sender) => hello(sender),
  connectedQuark: async (sender) => isConnectedQuark(sender, (await loadConnection())?.server),
  fieldFocused: (sender) => rebuildMenu(sender.url ?? "").then(() => null),
  otpFromPage: (request, sender) => otpFor(request.entryId, sender),
  generateForPage: (request) => generated(sanePlan(request.length, request.classes)),
  captured: (request, sender) => captured(sender, request.username, request.password),
  myOffer: (sender) => myOffer(sender),
  resolveSave: (request, tabId) => resolveSave(tabId, request.action),
  matches: (sender) => matchesFor(sender.url ?? ""),
  fillFromPage: (request, sender) => fillFromPage(sender, request.entryId),
  frameReport: (request, sender) => {
    frameReport(sender, request.nonce, request.shown);
    return Promise.resolve(null);
  },
};

const applyIdleInterval = (settings: Settings): Settings => {
  chrome.idle.setDetectionInterval(detectionIntervalSeconds(settings));
  return settings;
};

const onIdleState = async (state: IdleState): Promise<void> => {
  const settings = await loadSettings();
  if (idleAction(state, settings) === "lock") {
    forgetEntries();
    await vault.lock();
  }
};

// Only the frame the user right-clicked gets the password: a broadcast would reach the embedding page and
// every other iframe in the tab.
const fillGenerated = async (tabId: number, frameId: number): Promise<void> => {
  const password = await generated(defaultPlan);
  if (password.ok) {
    await chrome.tabs.sendMessage(tabId, { type: "fillGenerated", password: password.value }, { frameId }).catch(() => undefined);
  }
};

export const main = (): void => {
  void restrictSessionStorage();

  chrome.commands.onCommand.addListener((command, tab) => {
    if (command === "fill-login") {
      void onShortcut(tab);
    }
  });

  chrome.contextMenus.onClicked.addListener((info, tab) => {
    if (info.menuItemId === generateMenuId && tab?.id !== undefined) {
      void fillGenerated(tab.id, info.frameId ?? 0);
      return;
    }
    const entryId = entryIdFromMenu(info.menuItemId);
    if (entryId !== null && tab?.id !== undefined) {
      void fillInTab(tab.id, entryId);
    }
  });

  chrome.tabs.onUpdated.addListener((tabId, info) => {
    const pending = info.status === "loading" ? freshPending(tabId) : null;
    if (pending !== null) {
      const kept = afterNavigation(pending, Date.now());
      if (kept === null) {
        pendings.delete(tabId);
      } else {
        pendings.set(tabId, kept);
      }
    }
    if (info.status === "complete" && freshPending(tabId) !== null) {
      void chrome.tabs.sendMessage(tabId, { type: "offerCheck" }, { frameId: 0 }).catch(() => undefined);
    }
  });

  chrome.tabs.onRemoved.addListener((tabId) => {
    pendings.delete(tabId);
    manualGrants.delete(tabId);
  });

  chrome.idle.onStateChanged.addListener((state) => void onIdleState(state));
  void loadSettings()
    .then(applyIdleInterval)
    .catch(() => undefined);
  void loadConnection()
    .then(async (connection) => {
      const stored = connection === null ? "classic" : await loadThemeColor(connection.server);
      await syncBadges(parseThemeColor(stored));
    })
    .catch(() => undefined);

  chrome.runtime.onMessage.addListener((request: Request, sender, sendResponse) => {
    const self = { id: chrome.runtime.id, pagesUrl: chrome.runtime.getURL("") };
    const pending = route(request, sender, self, { pages: forExtensionPages, content: forContentScripts });
    if (pending === null) {
      return false;
    }
    pending.then(sendResponse, (cause: unknown) =>
      sendResponse(err({ kind: "network", message: cause instanceof Error ? cause.message : String(cause) })),
    );
    return true;
  });
};
