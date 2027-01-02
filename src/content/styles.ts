import {
  classicThemeColor,
  contrast,
  parseThemeColor,
  tokensFor,
  type Brightness,
  type QuarkThemeColor,
  type ThemeTokens,
} from "../shared/themeColor";

// QuarkTokens palette for the in-page UI, matching static/theme.css and synced Quark theme colors so the
// picker and save bar share the same tokens as the popup inside their closed Shadow DOM. Every text pair
// is at least 4.5:1 (7:1 in high contrast) and every control edge or focus ring at least 3:1.
export type Theme = Readonly<{
  card: string;
  hover: string;
  border: string;
  control: string;
  fg: string;
  secondary: string;
  muted: string;
  primary: string;
  "primary-fg": string;
  focus: string;
  warn: string;
  "error-fg": string;
}>;

const toTheme = (tokens: ThemeTokens): Theme => ({
  card: tokens.card,
  hover: tokens.sidebar,
  border: tokens.border,
  control: tokens.outline,
  fg: tokens.foreground,
  secondary: tokens.secondaryForeground,
  muted: tokens.mutedForeground,
  primary: tokens.primary,
  "primary-fg": tokens.primaryForeground,
  focus: tokens.focus,
  warn: tokens.warning,
  "error-fg": tokens.errorText,
});

export const themeFor = (
  themeColor: QuarkThemeColor,
  brightness: Brightness,
  highContrast = false,
): Theme => toTheme(tokensFor(themeColor, brightness, { highContrast }));

export const dark: Theme = themeFor(classicThemeColor, "dark");
export const light: Theme = themeFor(classicThemeColor, "light");
export const highContrastDark: Theme = themeFor(classicThemeColor, "dark", true);
export const highContrastLight: Theme = themeFor(classicThemeColor, "light", true);

export { contrast };

const vars = (theme: Theme): string =>
  Object.entries(theme)
    .map(([name, value]) => `--${name}: ${value};`)
    .join(" ");

// Scoped to `:host > *` rather than `:host` so the light-DOM shadow host element never exposes
// derived `--*` custom properties to page scripts via `getComputedStyle(host)`.
export const themeCssFor = (input: QuarkThemeColor | string = classicThemeColor): string => {
  const themeColor = typeof input === "string" ? parseThemeColor(input) : input;
  const d = themeFor(themeColor, "dark");
  const l = themeFor(themeColor, "light");
  const hcD = themeFor(themeColor, "dark", true);
  const hcL = themeFor(themeColor, "light", true);
  return `
:host > * { ${vars(d)} --focus-width: 2px; color-scheme: dark; }
@media (prefers-color-scheme: light) {
  :host > * { ${vars(l)} color-scheme: light; }
}
@media (prefers-contrast: more) {
  :host > * { ${vars(hcD)} --focus-width: 3px; }
}
@media (prefers-color-scheme: light) and (prefers-contrast: more) {
  :host > * { ${vars(hcL)} --focus-width: 3px; }
}
`;
};

export const themeCss = themeCssFor(classicThemeColor);

type AdoptedEntry = {
  shadow: WeakRef<ShadowRoot>;
  css: string;
  sheet: CSSStyleSheet | null;
  style: HTMLStyleElement | null;
};

let activeThemeColor: QuarkThemeColor = classicThemeColor;
const liveRoots = new Set<AdoptedEntry>();

const applyToEntry = (entry: AdoptedEntry): boolean => {
  const shadow = entry.shadow.deref();
  if (shadow === undefined) {
    return false;
  }
  const text = themeCssFor(activeThemeColor) + entry.css;
  if (entry.sheet !== null) {
    entry.sheet.replaceSync(text);
  } else if (entry.style !== null) {
    entry.style.textContent = text;
  }
  return true;
};

export const setContentThemeColor = (stored: unknown): void => {
  const next = parseThemeColor(stored);
  activeThemeColor = next;
  for (const entry of liveRoots) {
    if (!applyToEntry(entry)) {
      liveRoots.delete(entry);
    }
  }
};

export const adoptStyles = (shadow: ShadowRoot, css: string): void => {
  const text = themeCssFor(activeThemeColor) + css;
  const view = shadow.ownerDocument.defaultView;
  try {
    if (view === null) {
      throw new Error("no window");
    }
    const sheet = new view.CSSStyleSheet();
    sheet.replaceSync(text);
    shadow.adoptedStyleSheets = [sheet];
    liveRoots.add({ shadow: new WeakRef(shadow), css, sheet, style: null });
  } catch {
    const style = shadow.ownerDocument.createElement("style");
    style.textContent = text;
    shadow.append(style);
    liveRoots.add({ shadow: new WeakRef(shadow), css, sheet: null, style });
  }
};
