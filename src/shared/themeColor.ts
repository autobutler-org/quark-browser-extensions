// QuarkThemeColor preset seeds and HSL contrast-bisection derivation, ported from
// autobutler-org/quark (packages/quark_widgets/lib/src/theme/quark_theme_color.dart
// and docs/architecture/styling.md).

export type Brightness = "dark" | "light";

export type QuarkThemeColor = Readonly<{
  name: string | null;
  label: string;
  seed: string | null;
  isCustom: boolean;
  storageValue: string;
}>;

export type ThemeTokens = Readonly<{
  background: string;
  card: string;
  sidebar: string;
  input: string;
  border: string;
  outline: string;
  foreground: string;
  cardForeground: string;
  secondaryForeground: string;
  mutedForeground: string;
  primary: string;
  primaryForeground: string;
  focus: string;
  chrome: string;
  chromeBorder: string;
  chromeForeground: string;
  chromeSecondaryForeground: string;
  chromeMutedForeground: string;
  chromePrimary: string;
  error: string;
  errorBackground: string;
  errorBorder: string;
  errorForeground: string;
  errorText: string;
  warning: string;
  success: string;
}>;

export const classicDark: ThemeTokens = {
  background: "#161615",
  card: "#1d1d1b",
  sidebar: "#252523",
  input: "#252523",
  border: "#2d2c29",
  outline: "#73726f",
  foreground: "#f2f1ee",
  cardForeground: "#f2f1ee",
  secondaryForeground: "#d6d5d0",
  mutedForeground: "#9c9a94",
  primary: "#f2f1ee",
  primaryForeground: "#161615",
  focus: "#8cc7ee",
  chrome: "#161615",
  chromeBorder: "#2d2c29",
  chromeForeground: "#f2f1ee",
  chromeSecondaryForeground: "#d6d5d0",
  chromeMutedForeground: "#9c9a94",
  chromePrimary: "#f2f1ee",
  error: "#f15656",
  errorBackground: "#291818",
  errorBorder: "#6e2c2c",
  errorForeground: "#161615",
  errorText: "#fca5a5",
  warning: "#f59e0b",
  success: "#10b981",
};

export const classicLight: ThemeTokens = {
  background: "#f7f6f3",
  card: "#ffffff",
  sidebar: "#efeee9",
  input: "#ffffff",
  border: "#e6e4de",
  outline: "#86847f",
  foreground: "#111111",
  cardForeground: "#111111",
  secondaryForeground: "#2f3437",
  mutedForeground: "#6a6964",
  primary: "#111111",
  primaryForeground: "#ffffff",
  focus: "#1f6c9f",
  chrome: "#f7f6f3",
  chromeBorder: "#e6e4de",
  chromeForeground: "#111111",
  chromeSecondaryForeground: "#2f3437",
  chromeMutedForeground: "#6a6964",
  chromePrimary: "#111111",
  error: "#b91c1c",
  errorBackground: "#fcf0ef",
  errorBorder: "#e5b8b8",
  errorForeground: "#ffffff",
  errorText: "#b91c1c",
  warning: "#944707",
  success: "#047857",
};

export const classicHighContrastDark: ThemeTokens = {
  background: "#161615",
  card: "#1d1d1b",
  sidebar: "#252523",
  input: "#252523",
  border: "#a3a3a3",
  outline: "#a3a3a3",
  foreground: "#ffffff",
  cardForeground: "#ffffff",
  secondaryForeground: "#e5e5e5",
  mutedForeground: "#cccccc",
  primary: "#7dd3fc",
  primaryForeground: "#000000",
  focus: "#8cc7ee",
  chrome: "#161615",
  chromeBorder: "#a3a3a3",
  chromeForeground: "#ffffff",
  chromeSecondaryForeground: "#e5e5e5",
  chromeMutedForeground: "#cccccc",
  chromePrimary: "#7dd3fc",
  error: "#ff9c9c",
  errorBackground: "#261515",
  errorBorder: "#ff9c9c",
  errorForeground: "#000000",
  errorText: "#ff9c9c",
  warning: "#ffd54f",
  success: "#6ee7b7",
};

export const classicHighContrastLight: ThemeTokens = {
  background: "#f7f6f3",
  card: "#ffffff",
  sidebar: "#efeee9",
  input: "#ffffff",
  border: "#595959",
  outline: "#595959",
  foreground: "#000000",
  cardForeground: "#000000",
  secondaryForeground: "#262626",
  mutedForeground: "#404040",
  primary: "#00436e",
  primaryForeground: "#ffffff",
  focus: "#1f6c9f",
  chrome: "#f7f6f3",
  chromeBorder: "#595959",
  chromeForeground: "#000000",
  chromeSecondaryForeground: "#262626",
  chromeMutedForeground: "#404040",
  chromePrimary: "#00436e",
  error: "#9f0000",
  errorBackground: "#fff5f5",
  errorBorder: "#9f0000",
  errorForeground: "#ffffff",
  errorText: "#9f0000",
  warning: "#7a4a00",
  success: "#00603a",
};

const makePreset = (name: string, label: string, seed: string | null): QuarkThemeColor => ({
  name,
  label,
  seed,
  isCustom: false,
  storageValue: name,
});

export const classicThemeColor = makePreset("classic", "Classic", null);

export const presetThemeColors: readonly QuarkThemeColor[] = [
  classicThemeColor,
  makePreset("blue", "Blue", "#0ea5e9"),
  makePreset("indigo", "Indigo", "#4f63e6"),
  makePreset("violet", "Violet", "#8b5cf6"),
  makePreset("magenta", "Magenta", "#d946ef"),
  makePreset("pink", "Pink", "#ec4899"),
  makePreset("lime", "Lime", "#84cc16"),
  makePreset("graphite", "Graphite", "#64748b"),
];

const hexSeedPattern = /^#([0-9a-f]{6})$/i;

export const themeColorFromSeed = (seedHex: string): QuarkThemeColor => {
  const match = hexSeedPattern.exec(seedHex);
  const normalized = `#${(match?.[1] ?? "000000").toLowerCase()}`;
  return {
    name: null,
    label: "Custom",
    seed: normalized,
    isCustom: true,
    storageValue: normalized,
  };
};

export const parseThemeColor = (stored: unknown): QuarkThemeColor => {
  if (typeof stored !== "string" || stored === "") {
    return classicThemeColor;
  }
  const preset = presetThemeColors.find((candidate) => candidate.name === stored);
  if (preset !== undefined) {
    return preset;
  }
  const hex = hexSeedPattern.exec(stored)?.[1];
  return hex === undefined ? classicThemeColor : themeColorFromSeed(`#${hex.toLowerCase()}`);
};

export const resolveThemeColor = (meThemeColor: unknown, publicThemeColor: unknown): QuarkThemeColor => {
  const me = typeof meThemeColor === "string" ? meThemeColor : "";
  const household = typeof publicThemeColor === "string" ? publicThemeColor : "";
  return parseThemeColor(me !== "" ? me : household);
};

// Constants matching QuarkThemeColor in quark_theme_color.dart.
const _maxStrength = 0.45;
const _margin = 0.1;
const _text = 4.5 + _margin;
const _highContrastText = 7 + _margin;
const _secondaryText = 6;
const _selectionTint = 0.12;
const _boundary = 3 + _margin;
const _lightChromeLuminance = 0.45;
const _lightSurfaceLuminance = 0.86;
const _darkChromeLuminance = 0.03;
const _onDark = "#ffffff";
const _onLight = "#0f172a";

const clamp = (value: number, min: number, max: number): number => Math.min(Math.max(value, min), max);

const toRgb = (hex: string): readonly [number, number, number] => {
  const n = Number.parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};

const toHexByte = (channelValue: number): string =>
  clamp(Math.round(channelValue), 0, 255)
    .toString(16)
    .padStart(2, "0");

const rgbBytesToHex = (r: number, g: number, b: number): string => `#${toHexByte(r)}${toHexByte(g)}${toHexByte(b)}`;

const linearChannel = (byteValue: number): number => {
  const c = byteValue / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
};

export const luminance = (hex: string): number => {
  const [r, g, b] = toRgb(hex);
  return 0.2126 * linearChannel(r) + 0.7152 * linearChannel(g) + 0.0722 * linearChannel(b);
};

export const contrast = (a: string, b: string): number => {
  const la = luminance(a);
  const lb = luminance(b);
  const hi = Math.max(la, lb);
  const lo = Math.min(la, lb);
  return (hi + 0.05) / (lo + 0.05);
};

export const moreLegibleOn = (background: string, a: string, b: string): string =>
  contrast(a, background) >= contrast(b, background) ? a : b;

export const alphaBlend = (foreground: string, background: string, alpha: number): string => {
  const [fr, fg, fb] = toRgb(foreground);
  const [br, bg, bb] = toRgb(background);
  const inv = 1 - alpha;
  return rgbBytesToHex(fr * alpha + br * inv, fg * alpha + bg * inv, fb * alpha + bb * inv);
};

export type Hsl = Readonly<{ hue: number; saturation: number; lightness: number }>;

export const rgbToHsl = (hex: string): Hsl => {
  const [rByte, gByte, bByte] = toRgb(hex);
  const r = rByte / 255;
  const g = gByte / 255;
  const b = bByte / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  const lightness = (max + min) / 2;
  if (delta === 0) {
    return { hue: 0, saturation: 0, lightness };
  }
  let hue: number;
  if (max === r) {
    hue = ((60 * ((g - b) / delta)) % 360 + 360) % 360;
  } else if (max === g) {
    hue = ((60 * ((b - r) / delta) + 120) % 360 + 360) % 360;
  } else {
    hue = ((60 * ((r - g) / delta) + 240) % 360 + 360) % 360;
  }
  const saturation = clamp(delta / (1 - Math.abs(2 * lightness - 1)), 0, 1);
  return { hue, saturation, lightness };
};

export const hslToHex = (hue: number, saturation: number, lightness: number): string => {
  const h = ((hue % 360) + 360) % 360;
  const s = clamp(saturation, 0, 1);
  const l = clamp(lightness, 0, 1);
  const chroma = (1 - Math.abs(2 * l - 1)) * s;
  const secondary = chroma * (1 - Math.abs(((h / 60) % 2) - 1));
  const match = l - chroma / 2;
  let r = 0;
  let g = 0;
  let b = 0;
  if (h < 60) {
    r = chroma;
    g = secondary;
  } else if (h < 120) {
    r = secondary;
    g = chroma;
  } else if (h < 180) {
    g = chroma;
    b = secondary;
  } else if (h < 240) {
    g = secondary;
    b = chroma;
  } else if (h < 300) {
    r = secondary;
    b = chroma;
  } else {
    r = chroma;
    b = secondary;
  }
  return rgbBytesToHex((r + match) * 255, (g + match) * 255, (b + match) * 255);
};

const paint = (hsl: Hsl): string => hslToHex(hsl.hue, hsl.saturation, hsl.lightness);

const moveLightness = (start: Hsl, toward: number, until: (color: string) => boolean): string => {
  const atLightness = (lightness: number): string => hslToHex(start.hue, start.saturation, lightness);
  const initial = paint(start);
  if (until(initial)) {
    return initial;
  }
  let failing = start.lightness;
  let holding = toward;
  for (let i = 0; i < 16; i += 1) {
    const mid = (failing + holding) / 2;
    if (until(atLightness(mid))) {
      holding = mid;
    } else {
      failing = mid;
    }
  }
  return atLightness(holding);
};

export const tokensFor = (
  themeColor: QuarkThemeColor,
  brightness: Brightness,
  options: Readonly<{ highContrast?: boolean }> = {},
): ThemeTokens => {
  const isDark = brightness === "dark";
  const { seed } = themeColor;
  if (options.highContrast === true) {
    const base = isDark ? classicHighContrastDark : classicHighContrastLight;
    if (seed === null) {
      return base;
    }
    const hsl = rgbToHsl(seed);
    const strength = clamp(hsl.saturation / 0.5, 0, 1);
    const surfaces = [base.background, base.card, base.input, base.sidebar, base.chrome];
    const primary = moveLightness(
      { hue: hsl.hue, saturation: 0.9 * strength, lightness: isDark ? 0.7 : 0.3 },
      isDark ? 1 : 0,
      (color) => surfaces.every((surface) => contrast(color, surface) >= _highContrastText),
    );
    return {
      ...base,
      primary,
      chromePrimary: primary,
      primaryForeground: moreLegibleOn(primary, "#ffffff", "#000000"),
    };
  }

  const base = isDark ? classicDark : classicLight;
  if (seed === null) {
    return base;
  }

  const hsl = rgbToHsl(seed);
  const hue = hsl.hue;
  const k = clamp(hsl.saturation / 0.5, 0, _maxStrength);
  const at = (saturation: number, lightness: number): Hsl => ({
    hue,
    saturation: saturation * k,
    lightness,
  });
  const away = isDark ? 1 : 0;

  const surface = (start: Hsl): string =>
    isDark ? paint(start) : moveLightness(start, 1, (color) => luminance(color) >= _lightSurfaceLuminance);

  const background = surface(isDark ? at(0.5, 0.063) : at(0.45, 0.968));
  const card = surface(isDark ? at(0.45, 0.112) : at(0.6, 0.99));
  const input = surface(isDark ? at(0.42, 0.127) : at(0.6, 0.99));
  const sidebar = surface(isDark ? at(0.45, 0.141) : at(0.4, 0.925));
  const content = [background, card, input, sidebar];
  const onContent = (color: string, ratio: number): boolean =>
    content.every((contentSurface) => contrast(color, contentSurface) >= ratio);

  const chrome = moveLightness(isDark ? at(0.7, 0.1) : at(0.8, 0.62), 1, (color) =>
    luminance(color) >= (isDark ? _darkChromeLuminance : _lightChromeLuminance),
  );
  const onChrome = (color: string, ratio: number): boolean =>
    contrast(color, chrome) >= ratio && contrast(color, input) >= ratio;

  const accentOn = (color: string, surfaces: readonly string[]): boolean =>
    surfaces.every(
      (target) =>
        contrast(color, target) >= _text &&
        contrast(color, alphaBlend(color, target, _selectionTint)) >= _text,
    );

  const primaryStart = isDark ? at(0.85, 0.6) : at(0.85, 0.45);
  const primary = moveLightness(
    primaryStart,
    away,
    (color) => accentOn(color, content) && contrast(color, chrome) >= _boundary,
  );
  const chromePrimary = moveLightness(primaryStart, away, (color) => accentOn(color, [...content, chrome]));
  const foreground = paint(isDark ? at(0.3, 0.91) : at(0.45, 0.11));
  const outline = moveLightness(isDark ? at(0.25, 0.4) : at(0.25, 0.62), away, (color) =>
    onContent(color, _boundary),
  );

  return {
    ...base,
    background,
    card,
    input,
    sidebar,
    border: outline,
    outline,
    foreground,
    cardForeground: foreground,
    secondaryForeground: moveLightness(isDark ? at(0.2, 0.65) : at(0.22, 0.34), away, (color) =>
      onContent(color, _secondaryText),
    ),
    mutedForeground: moveLightness(isDark ? at(0.16, 0.47) : at(0.18, 0.46), away, (color) =>
      onContent(color, _text),
    ),
    primary,
    primaryForeground: moreLegibleOn(primary, _onDark, _onLight),
    chromePrimary,
    chrome,
    chromeBorder: moveLightness(isDark ? at(0.4, 0.5) : at(0.5, 0.4), away, (color) =>
      contrast(color, chrome) >= _boundary,
    ),
    chromeForeground: paint(isDark ? at(0.3, 0.94) : at(0.5, 0.09)),
    chromeSecondaryForeground: moveLightness(isDark ? at(0.3, 0.8) : at(0.45, 0.2), away, (color) =>
      onChrome(color, _secondaryText),
    ),
    chromeMutedForeground: moveLightness(isDark ? at(0.25, 0.7) : at(0.4, 0.3), away, (color) =>
      onChrome(color, _text),
    ),
  };
};

// Toolbar badge background color: uses the theme's dark-accent light-mode primary (#111111 for classic)
// and guarantees >= 4.5:1 contrast with white (#ffffff) badge count text.
export const badgeColor = (
  themeColor: QuarkThemeColor,
  candidate = tokensFor(themeColor, "light").primary,
): string => {
  if (contrast("#ffffff", candidate) >= 4.5) {
    return candidate;
  }
  const lightPrimary = tokensFor(themeColor, "light").primary;
  return contrast("#ffffff", lightPrimary) >= 4.5 ? lightPrimary : classicLight.primary;
};

const pageVars = (tokens: ThemeTokens, isClassic: boolean): string =>
  Object.entries({
    bg: tokens.background,
    card: tokens.card,
    sidebar: tokens.sidebar,
    input: tokens.input,
    border: tokens.border,
    control: tokens.outline,
    fg: tokens.foreground,
    secondary: tokens.secondaryForeground,
    muted: tokens.mutedForeground,
    primary: tokens.primary,
    "primary-fg": tokens.primaryForeground,
    focus: tokens.focus,
    chrome: tokens.chrome,
    "chrome-border": tokens.chromeBorder,
    "chrome-control": isClassic ? tokens.outline : tokens.chromeBorder,
    "chrome-fg": tokens.chromeForeground,
    "chrome-secondary": tokens.chromeSecondaryForeground,
    "chrome-muted": tokens.chromeMutedForeground,
    "chrome-primary": tokens.chromePrimary,
    error: tokens.error,
    "error-bg": tokens.errorBackground,
    "error-border": tokens.errorBorder,
    "error-fg": tokens.errorText,
    warning: tokens.warning,
    success: tokens.success,
  })
    .map(([name, value]) => `--${name}: ${value};`)
    .join(" ");

export const pageThemeCss = (themeColor: QuarkThemeColor): string => {
  if (themeColor.seed === null) {
    return "";
  }
  const dark = tokensFor(themeColor, "dark");
  const light = tokensFor(themeColor, "light");
  const hcDark = tokensFor(themeColor, "dark", { highContrast: true });
  const hcLight = tokensFor(themeColor, "light", { highContrast: true });
  return `
:root { ${pageVars(dark, false)} color-scheme: dark; }
@media (prefers-color-scheme: light) {
  :root { ${pageVars(light, false)} color-scheme: light; }
}
@media (prefers-contrast: more) {
  :root { ${pageVars(hcDark, false)} }
}
@media (prefers-color-scheme: light) and (prefers-contrast: more) {
  :root { ${pageVars(hcLight, false)} }
}
`;
};

export const extractStoredThemeValue = (raw: unknown): string => {
  if (typeof raw === "string") {
    return raw;
  }
  if (typeof raw === "object" && raw !== null && "themeColor" in raw) {
    const value = (raw as { themeColor?: unknown }).themeColor;
    return typeof value === "string" ? value : "classic";
  }
  return "classic";
};

export const applyPageTheme = (doc: Document, stored: unknown): void => {
  const css = pageThemeCss(parseThemeColor(stored));
  const fallbackSelector = "style[data-quark-theme]";
  if (css === "") {
    try {
      doc.adoptedStyleSheets = [];
    } catch {
      // Ignore where constructable stylesheets are unavailable.
    }
    doc.querySelectorAll(fallbackSelector).forEach((el) => el.remove());
    return;
  }
  const view = doc.defaultView;
  try {
    if (view === null) {
      throw new Error("no window");
    }
    const sheet = new view.CSSStyleSheet();
    sheet.replaceSync(css);
    doc.adoptedStyleSheets = [sheet];
    doc.querySelectorAll(fallbackSelector).forEach((el) => el.remove());
  } catch {
    let style = doc.querySelector<HTMLStyleElement>(fallbackSelector);
    if (style === null) {
      style = doc.createElement("style");
      style.setAttribute("data-quark-theme", "");
      (doc.head ?? doc.documentElement).append(style);
    }
    style.textContent = css;
  }
};

export const watchPageTheme = (
  doc: Document,
  refresh: () => Promise<unknown>,
  onCleared?: () => unknown,
): (() => void) => {
  let refreshed = false;
  const storage = (globalThis as Partial<{ chrome: Partial<typeof chrome> }>).chrome?.storage;

  void storage?.local
    ?.get("themeColor")
    .then((items) => {
      if (!refreshed) {
        applyPageTheme(doc, extractStoredThemeValue(items?.["themeColor"]));
      }
    })
    .catch(() => undefined);

  const onChanged = (changes: Record<string, chrome.storage.StorageChange>, areaName: string): void => {
    if (areaName === "local" && "themeColor" in changes) {
      refreshed = true;
      const next = changes["themeColor"]?.newValue;
      applyPageTheme(doc, extractStoredThemeValue(next));
      if (next === undefined) {
        void onCleared?.();
      }
    }
  };
  storage?.onChanged?.addListener?.(onChanged);

  void refresh()
    .then((value) => {
      if (typeof value === "string") {
        refreshed = true;
        applyPageTheme(doc, value);
      }
    })
    .catch(() => undefined);

  return () => {
    storage?.onChanged?.removeListener?.(onChanged);
  };
};
