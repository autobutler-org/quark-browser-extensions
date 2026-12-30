import { defaultSettings, idleMinuteChoices, type IdleMinutes, type Settings } from "./types";

const isIdleMinutes = (value: unknown): value is IdleMinutes =>
  idleMinuteChoices.some((choice) => choice === value);

// A single bare host from a user's equivalent-domains entry: trimmed, lowercased, trailing dot gone.
// Anything with a path, scheme, credentials, port or whitespace is rejected so only hosts are stored.
const normalizeDomainToken = (token: string): string => {
  const trimmed = token.trim();
  if (trimmed === "" || /[/?#@\\\s]/.test(trimmed)) {
    return "";
  }
  const bareIpv6 = !trimmed.startsWith("[") && trimmed.split(":").length > 2;
  try {
    const parsed = new URL(`http://${bareIpv6 ? `[${trimmed}]` : trimmed}`);
    if (parsed.port !== "") {
      return "";
    }
    return parsed.hostname.replace(/\.$/, "");
  } catch {
    return "";
  }
};

const normalizeGroup = (group: readonly unknown[]): readonly string[] => {
  const seen = new Set<string>();
  const domains: string[] = [];
  for (const item of group) {
    if (typeof item !== "string") {
      continue;
    }
    const domain = normalizeDomainToken(item);
    if (domain !== "" && !seen.has(domain)) {
      seen.add(domain);
      domains.push(domain);
    }
  }
  return domains;
};

export const normalizeEquivalentDomains = (value: unknown): readonly (readonly string[])[] => {
  if (!Array.isArray(value)) {
    return defaultSettings.equivalentDomains;
  }
  return value
    .filter((entry): entry is unknown[] => Array.isArray(entry))
    .map(normalizeGroup)
    .filter((group) => group.length >= 2);
};

// One group per line, domains separated by commas or whitespace. Groups with fewer than two valid domains are ignored.
export const parseEquivalentDomains = (text: string): readonly (readonly string[])[] =>
  text
    .split(/\r?\n/)
    .map((line) => normalizeGroup(line.split(/[\s,]+/)))
    .filter((group) => group.length >= 2);

export const formatEquivalentDomains = (groups: readonly (readonly string[])[]): string =>
  groups.map((group) => group.join(", ")).join("\n");

const pick = <K extends keyof Settings>(stored: Record<string, unknown>, key: K): Settings[K] => {
  const value = stored[key];
  if (key === "idleMinutes") {
    return (isIdleMinutes(value) ? value : defaultSettings.idleMinutes) as Settings[K];
  }
  if (key === "equivalentDomains") {
    return normalizeEquivalentDomains(value) as Settings[K];
  }
  return (typeof value === typeof defaultSettings[key] ? value : defaultSettings[key]) as Settings[K];
};

export const decodeSettings = (value: unknown): Settings => {
  const stored = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  return Object.fromEntries(
    (Object.keys(defaultSettings) as (keyof Settings)[]).map((key) => [key, pick(stored, key)]),
  ) as Settings;
};
