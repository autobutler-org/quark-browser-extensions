// QuarkTokens Classic palette for the in-page UI, matching static/theme.css so the picker and save bar
// share the same tokens as the popup. Every text pair is at least 4.5:1 (7:1 in high contrast) and every
// control edge or focus ring at least 3:1 (WCAG 1.4.3 / 1.4.11); test/styles.test.ts checks the ratios.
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

export const dark: Theme = {
  card: "#1d1d1b",
  hover: "#252523",
  border: "#2d2c29",
  control: "#73726f",
  fg: "#f2f1ee",
  secondary: "#d6d5d0",
  muted: "#9c9a94",
  primary: "#f2f1ee",
  "primary-fg": "#161615",
  focus: "#8cc7ee",
  warn: "#f59e0b",
  "error-fg": "#fca5a5",
};

export const light: Theme = {
  card: "#ffffff",
  hover: "#efeee9",
  border: "#e6e4de",
  control: "#86847f",
  fg: "#111111",
  secondary: "#2f3437",
  muted: "#6a6964",
  primary: "#111111",
  "primary-fg": "#ffffff",
  focus: "#1f6c9f",
  warn: "#944707",
  "error-fg": "#b91c1c",
};

export const highContrastDark: Theme = {
  card: "#1d1d1b",
  hover: "#252523",
  border: "#a3a3a3",
  control: "#a3a3a3",
  fg: "#ffffff",
  secondary: "#e5e5e5",
  muted: "#cccccc",
  primary: "#7dd3fc",
  "primary-fg": "#000000",
  focus: "#8cc7ee",
  warn: "#ffd54f",
  "error-fg": "#ff9c9c",
};

export const highContrastLight: Theme = {
  card: "#ffffff",
  hover: "#efeee9",
  border: "#595959",
  control: "#595959",
  fg: "#000000",
  secondary: "#262626",
  muted: "#404040",
  primary: "#00436e",
  "primary-fg": "#ffffff",
  focus: "#1f6c9f",
  warn: "#7a4a00",
  "error-fg": "#9f0000",
};

const channel = (value: number): number => {
  const c = value / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
};

const luminance = (hex: string): number => {
  const n = Number.parseInt(hex.slice(1), 16);
  return 0.2126 * channel((n >> 16) & 255) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255);
};

export const contrast = (a: string, b: string): number => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
};

const vars = (theme: Theme): string =>
  Object.entries(theme)
    .map(([name, value]) => `--${name}: ${value};`)
    .join(" ");

export const themeCss = `
:host { ${vars(dark)} --focus-width: 2px; color-scheme: dark; }
@media (prefers-color-scheme: light) {
  :host { ${vars(light)} color-scheme: light; }
}
@media (prefers-contrast: more) {
  :host { ${vars(highContrastDark)} --focus-width: 3px; }
}
@media (prefers-color-scheme: light) and (prefers-contrast: more) {
  :host { ${vars(highContrastLight)} --focus-width: 3px; }
}
`;

export const adoptStyles = (shadow: ShadowRoot, css: string): void => {
  const text = themeCss + css;
  const view = shadow.ownerDocument.defaultView;
  try {
    if (view === null) {
      throw new Error("no window");
    }
    const sheet = new view.CSSStyleSheet();
    sheet.replaceSync(text);
    shadow.adoptedStyleSheets = [sheet];
  } catch {
    const style = shadow.ownerDocument.createElement("style");
    style.textContent = text;
    shadow.append(style);
  }
};
