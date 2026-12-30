import { parse } from "tldts/dist/index.esm.min.js";
import { byName, type MatchKind, type SiteMatch } from "./host";
import { t } from "./i18n";
import type { EntrySummary, MatchMode } from "./types";

// Matching that needs the public suffix list. It lives apart from host.ts so the popup and the options page, which
// only use host.ts's helpers, don't load the list.

export type EquivalentDomains = readonly (readonly string[])[];

export type MatchOptions = Readonly<{
  matchMode?: MatchMode | undefined;
  equivalentDomains?: EquivalentDomains | undefined;
}>;

// The host as the browser would see it: punycode, IPv4 in dotted-quad form, IPv6 in brackets, no port.
// Anything that isn't a bare host (a path, credentials, a backslash) comes back empty so it never matches.
const canonicalHost = (host: string): string => {
  const trimmed = host.trim();
  if (trimmed === "" || /[/?#@\\\s]/.test(trimmed)) {
    return "";
  }
  const bareIpv6 = !trimmed.startsWith("[") && trimmed.split(":").length > 2;
  try {
    return new URL(`http://${bareIpv6 ? `[${trimmed}]` : trimmed}`).hostname;
  } catch {
    return "";
  }
};

const exactHostOf = (host: string): string => canonicalHost(host).replace(/\.$/, "");

const isIpHost = (host: string): boolean => host.startsWith("[") || /^\d{1,3}(\.\d{1,3}){3}$/.test(host);

// Where the host sits in the public suffix list, private suffixes such as github.io included.
// `domain` is the registrable domain (eTLD+1), null when the host is itself a suffix.
type Registration = Readonly<{ domain: string | null; listedSuffix: boolean }>;

const registrationOf = (host: string): Registration => {
  const { domain, isIcann, isPrivate } = parse(host, { allowPrivateDomains: true, extractHostname: false });
  return { domain, listedSuffix: domain === null && (isIcann === true || isPrivate === true) };
};

// A leading "www." only goes when what's left is still a site: www.github.io is somebody's site, not github.io.
const siteHost = (host: string): string => {
  const named = exactHostOf(host);
  const stripped = named.replace(/^www\./, "");
  return stripped !== named && registrationOf(stripped).listedSuffix ? named : stripped;
};

// Whether a page on `page` may use an entry saved for `entry`, a strict parent of it.
// A suffix on the public suffix list (co.uk, github.io, netlify.app) is shared by unrelated owners, so it is
// never a parent, and a parent must sit inside the page's registrable domain. A single-label host that isn't
// on the list (localhost, an intranet name) has no registrable domain, so it stays a parent of its subdomains.
const isParentSite = (entry: string, page: string): boolean => {
  if (isIpHost(entry) || isIpHost(page) || !page.endsWith(`.${entry}`)) {
    return false;
  }
  const { domain, listedSuffix } = registrationOf(entry);
  if (listedSuffix) {
    return false;
  }
  return domain === null || registrationOf(page).domain === domain;
};

const directHostMatches = (entry: string, page: string): boolean => page === entry || isParentSite(entry, page);

// Whether `entry` and `page` belong to two members of the same user-configured equivalent-domain group.
// A suffix on the public suffix list (com, co.uk, github.io) is ignored so a group can never act as a wildcard.
const validMembers = (group: readonly string[]): readonly string[] =>
  group.map(siteHost).filter((member) => member !== "" && !registrationOf(member).listedSuffix);

const equivalentHostMatches = (entry: string, page: string, groups: EquivalentDomains): boolean =>
  groups.some((group) => {
    const members = validMembers(group);
    return members.some((member) => directHostMatches(member, entry)) && members.some((member) => directHostMatches(member, page));
  });

// Only the equivalent-domain groups that include `entryHost`, so a broadcast fill command never exposes the user's
// other configured domains to unrelated tabs.
export const equivalentGroupsFor = (entryHost: string, groups: EquivalentDomains): EquivalentDomains => {
  const entry = siteHost(entryHost);
  if (entry === "") {
    return [];
  }
  return groups.filter((group) => validMembers(group).some((member) => directHostMatches(member, entry)));
};

// Host-level match, which the worker's and the page's fill checks both rely on: the same host, a subdomain of it
// within the same registrable domain, or a pair in the user's equivalent-domains list. An IP address only ever
// matches itself (unless explicitly paired in equivalentDomains).
export const hostMatches = (entryHost: string, pageHost: string, equivalentDomains: EquivalentDomains = []): boolean => {
  const entry = siteHost(entryHost);
  const page = siteHost(pageHost);
  if (entry === "" || page === "") {
    return false;
  }
  return directHostMatches(entry, page) || equivalentHostMatches(entry, page, equivalentDomains);
};

const rankOf: Readonly<Record<MatchKind, number>> = { exact: 0, site: 1, otherPort: 2, otherScheme: 3 };

const defaultPort = (protocol: string): string => (protocol === "https:" ? "443" : protocol === "http:" ? "80" : "");

type Origin = Readonly<{
  protocol: string;
  host: string;
  exactHost: string;
  port: string;
  display: string;
  path: string;
  pathAndSearch: string;
}>;

const originOf = (url: URL): Origin => ({
  protocol: url.protocol,
  host: siteHost(url.hostname),
  exactHost: exactHostOf(url.hostname),
  port: url.port === "" ? defaultPort(url.protocol) : url.port,
  display: url.host,
  path: url.pathname === "/" ? "" : url.pathname,
  pathAndSearch: `${url.pathname}${url.search}`,
});

// Quark reads a URL typed without a scheme as https, so this does too.
const entryOrigin = (entryUrl: string): Origin | null => {
  const trimmed = entryUrl.trim();
  if (trimmed === "") {
    return null;
  }
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
    return url.protocol === "https:" || url.protocol === "http:" ? originOf(url) : null;
  } catch {
    return null;
  }
};

const pageOrigin = (pageUrl: string): Origin | null => {
  try {
    return originOf(new URL(pageUrl));
  } catch {
    return null;
  }
};

const savedOrigin = (entryUrl: string, entryHost: string): Origin =>
  entryOrigin(entryUrl) ?? {
    protocol: "https:",
    host: siteHost(entryHost),
    exactHost: exactHostOf(entryHost),
    port: "443",
    display: entryHost,
    path: "",
    pathAndSearch: "/",
  };

const kindOf = (page: Origin, entry: Origin): MatchKind => {
  if (entry.protocol !== page.protocol) {
    return "otherScheme";
  }
  if (entry.port !== page.port) {
    return "otherPort";
  }
  return entry.host === page.host ? "exact" : "site";
};

const noteFor = (kind: MatchKind, entry: Origin): string => {
  switch (kind) {
    case "otherScheme":
      return t("matchSavedForScheme", entry.protocol.replace(":", ""));
    case "otherPort":
      return t("matchDifferentPort");
    default:
      return "";
  }
};

const sameOrigin = (page: Origin, entry: Origin): boolean =>
  entry.exactHost !== "" &&
  page.exactHost === entry.exactHost &&
  page.protocol === entry.protocol &&
  page.port === entry.port;

// Decides whether an entry matches `page` under its matchMode and equivalentDomains, returning the match kind or
// null when it does not match. Both worker and content script go through this function.
const matchKindFor = (
  page: Origin,
  entryUrl: string,
  entryHost: string,
  options: MatchOptions = {},
): MatchKind | null => {
  const mode: MatchMode = options.matchMode ?? "baseDomain";
  if (mode === "never") {
    return null;
  }
  const origin = savedOrigin(entryUrl, entryHost);
  switch (mode) {
    case "baseDomain":
      return hostMatches(entryHost, page.host, options.equivalentDomains) ? kindOf(page, origin) : null;
    case "host": {
      const targetHost = exactHostOf(entryHost);
      return targetHost !== "" && page.exactHost === targetHost ? kindOf(page, origin) : null;
    }
    case "origin":
      return sameOrigin(page, origin) ? "exact" : null;
    case "startsWith": {
      const parsed = entryOrigin(entryUrl);
      if (parsed === null || !sameOrigin(page, parsed)) {
        return null;
      }
      return page.pathAndSearch.startsWith(parsed.pathAndSearch) ? "exact" : null;
    }
  }
};

// The list from Quark only carries each entry's host, so `urlOf` supplies the full URL where it's known.
// An entry whose URL isn't known is taken as https on the default port, which is how Quark reads a bare host.
export const matchEntries = (
  entries: readonly EntrySummary[],
  pageUrl: string,
  urlOf: (entry: EntrySummary) => string | undefined = () => undefined,
  equivalentDomains: EquivalentDomains = [],
): readonly SiteMatch[] => {
  const page = pageOrigin(pageUrl);
  if (page === null) {
    return [];
  }
  return entries
    .flatMap((entry): readonly SiteMatch[] => {
      const url = urlOf(entry) ?? entry.url;
      const kind = matchKindFor(page, url, entry.urlHost, { matchMode: entry.matchMode, equivalentDomains });
      if (kind === null) {
        return [];
      }
      const origin = savedOrigin(url, entry.urlHost);
      const scheme = kind === "otherScheme" ? `${origin.protocol}//` : "";
      return [{ ...entry, kind, where: `${scheme}${origin.display}${origin.path}`, note: noteFor(kind, origin) }];
    })
    .toSorted((a, b) => rankOf[a.kind] - rankOf[b.kind] || byName(a, b));
};

export const mayFill = (
  pageUrl: string,
  entryUrl: string,
  entryHost: string,
  options: MatchOptions = {},
): boolean => {
  const page = pageOrigin(pageUrl);
  if (page === null) {
    return false;
  }
  const kind = matchKindFor(page, entryUrl, entryHost, options);
  return kind === "exact" || kind === "site";
};

export const frameMayFill = (
  frameUrl: string,
  topUrl: string,
  entryUrl: string,
  entryHost: string,
  options: MatchOptions = {},
): boolean => mayFill(frameUrl, entryUrl, entryHost, options) && mayFill(topUrl, entryUrl, entryHost, options);

// The site a host belongs to: its registrable domain, or the host itself when it has none (an IP address, a
// suffix on the list, a single-label name).
const siteOf = (hostname: string): string => {
  const host = exactHostOf(hostname);
  return host === "" || isIpHost(host) ? host : (registrationOf(host).domain ?? host);
};

// Whether a form on `pageUrl` may be submitted to `actionUrl` without the user pressing the button: http or https
// on the page's own site, and never from https down to http. Another site, or a downgrade, gets the login only
// when the user sends it.
export const sameSiteAction = (actionUrl: string, pageUrl: string): boolean => {
  try {
    const action = new URL(actionUrl);
    const page = new URL(pageUrl);
    const site = siteOf(page.hostname);
    return (
      (action.protocol === "https:" || action.protocol === page.protocol) &&
      (action.protocol === "https:" || action.protocol === "http:") &&
      site !== "" &&
      siteOf(action.hostname) === site
    );
  } catch {
    return false;
  }
};
