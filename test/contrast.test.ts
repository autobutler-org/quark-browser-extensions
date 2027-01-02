import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { contrast } from "../src/content/styles";

const root = join(import.meta.dirname, "..");
const read = (relative: string): string => readFileSync(join(root, relative), "utf8");

// The popup and options page take their colours from static/theme.css: dark tokens on :root, light overrides
// under prefers-color-scheme: light, and high-contrast overrides under prefers-contrast: more.
const css = read("static/theme.css");

const tokens = (block: string): Record<string, string> =>
  Object.fromEntries([...block.matchAll(/--([\w-]+):\s*(#[0-9a-f]{6});/gi)].map((found): [string, string] => [found[1] ?? "", (found[2] ?? "").toLowerCase()]));

const rootBlock = (after: string): Record<string, string> => {
  const mediaStart = css.indexOf(after);
  expect(mediaStart, after).toBeGreaterThanOrEqual(0);
  const rootStart = css.indexOf(":root", mediaStart);
  expect(rootStart, `${after} :root`).toBeGreaterThanOrEqual(0);
  const open = css.indexOf("{", rootStart);
  return tokens(css.slice(open, css.indexOf("}", open)));
};

const firstMedia = css.indexOf("@media");
const dark = tokens(css.slice(css.indexOf(":root"), firstMedia));
const light = { ...dark, ...rootBlock("@media (prefers-color-scheme: light)") };
const highContrastDark = { ...dark, ...rootBlock("@media (prefers-contrast: more)") };
const highContrastLight = {
  ...light,
  ...rootBlock("@media (prefers-contrast: more)"),
  ...rootBlock("@media (prefers-color-scheme: light) and (prefers-contrast: more)"),
};

describe("QuarkTokens Classic palette", () => {
  it("matches QuarkTokens.dark and QuarkTokens.light, including chrome tokens", () => {
    expect(dark).toMatchObject({
      bg: "#161615",
      card: "#1d1d1b",
      sidebar: "#252523",
      input: "#252523",
      border: "#2d2c29",
      control: "#73726f",
      fg: "#f2f1ee",
      secondary: "#d6d5d0",
      muted: "#9c9a94",
      primary: "#f2f1ee",
      "primary-fg": "#161615",
      focus: "#8cc7ee",
      chrome: "#161615",
      "chrome-border": "#2d2c29",
      "chrome-control": "#73726f",
      "chrome-fg": "#f2f1ee",
      "chrome-secondary": "#d6d5d0",
      "chrome-muted": "#9c9a94",
      "chrome-primary": "#f2f1ee",
      error: "#f15656",
      warning: "#f59e0b",
      success: "#10b981",
    });
    expect(light).toMatchObject({
      bg: "#f7f6f3",
      card: "#ffffff",
      sidebar: "#efeee9",
      input: "#ffffff",
      border: "#e6e4de",
      control: "#86847f",
      fg: "#111111",
      secondary: "#2f3437",
      muted: "#6a6964",
      primary: "#111111",
      "primary-fg": "#ffffff",
      focus: "#1f6c9f",
      chrome: "#f7f6f3",
      "chrome-border": "#e6e4de",
      "chrome-control": "#86847f",
      "chrome-fg": "#111111",
      "chrome-secondary": "#2f3437",
      "chrome-muted": "#6a6964",
      "chrome-primary": "#111111",
      error: "#b91c1c",
      warning: "#944707",
      success: "#047857",
    });
  });

  it("matches QuarkTokens.highContrastDark and QuarkTokens.highContrastLight", () => {
    expect(highContrastDark).toMatchObject({
      border: "#a3a3a3",
      control: "#a3a3a3",
      fg: "#ffffff",
      secondary: "#e5e5e5",
      muted: "#cccccc",
      primary: "#7dd3fc",
      "primary-fg": "#000000",
      focus: "#8cc7ee",
      error: "#ff9c9c",
      warning: "#ffd54f",
      success: "#6ee7b7",
    });
    expect(highContrastLight).toMatchObject({
      border: "#595959",
      control: "#595959",
      fg: "#000000",
      secondary: "#262626",
      muted: "#404040",
      primary: "#00436e",
      "primary-fg": "#ffffff",
      focus: "#1f6c9f",
      error: "#9f0000",
      warning: "#7a4a00",
      success: "#00603a",
    });
  });

  it("leaves no legacy Tailwind Slate, Sky Blue, or IBM Plex references in extension styles", () => {
    const files = [
      "static/theme.css",
      "static/popup.css",
      "static/options.css",
      "src/content/styles.ts",
      "src/content/picker.ts",
      "src/content/savebar.ts",
      "src/background/index.ts",
    ];
    for (const file of files) {
      expect(read(file), file).not.toMatch(/#070d19|#0f172a|#0369a1|#38bdf8|IBM Plex/i);
    }
  });
});

describe.each([
  ["dark", dark],
  ["light", light],
  ["high-contrast dark", highContrastDark],
  ["high-contrast light", highContrastLight],
] as const)("the %s popup theme", (name, theme) => {
  const surfaces = ["bg", "card", "sidebar", "input"] as const;

  it("keeps text at 4.5:1 or more on every surface", () => {
    for (const surface of surfaces) {
      for (const text of ["fg", "secondary", "muted", "primary", "error", "error-fg", "warning", "success"]) {
        expect(contrast(theme[text]!, theme[surface]!), `${text} on ${surface}`).toBeGreaterThanOrEqual(4.5);
      }
      if (name.startsWith("high-contrast")) {
        for (const text of ["fg", "secondary", "muted", "primary"]) {
          expect(contrast(theme[text]!, theme[surface]!), `${text} AAA on ${surface}`).toBeGreaterThanOrEqual(7);
        }
      }
    }
    expect(contrast(theme["error-fg"]!, theme["error-bg"]!)).toBeGreaterThanOrEqual(4.5);
  });

  it("keeps button text on the primary colour at 4.5:1 or more", () => {
    expect(contrast(theme["primary-fg"]!, theme.primary!)).toBeGreaterThanOrEqual(4.5);
  });

  it("keeps control edges and the focus ring at 3:1 or more on every surface", () => {
    for (const surface of surfaces) {
      expect(contrast(theme.control!, theme[surface]!), `control on ${surface}`).toBeGreaterThanOrEqual(3);
      expect(contrast(theme.focus!, theme[surface]!), `focus on ${surface}`).toBeGreaterThanOrEqual(3);
    }
  });
});

describe("theme.css, typography, and geometry", () => {
  it("draws the focus ring and input edges with the checked tokens, and widens the ring to 3px in high contrast", () => {
    expect(css).toMatch(/:focus-visible[^}]*outline: 2px solid var\(--focus\)/);
    expect(css).toMatch(/input\[type="search"\] \{[^}]*border: 1px solid var\(--control\)/);
    const hc = css.slice(css.indexOf("@media (prefers-contrast: more)"));
    expect(hc).toMatch(/:focus-visible[^}]*outline-width:\s*3px/);
  });

  it("bundles offline Geist font weights 400, 500, 600, and 700 alongside the OFL license", () => {
    expect(css).toMatch(/body \{[^}]*font:[^;]*["']Geist["']/);
    const faces = [...css.matchAll(/@font-face\s*\{([^}]*)\}/g)].map(([, body = ""]) => body);
    const weights = faces
      .filter((face) => /font-family:\s*["']Geist["']/.test(face))
      .map((face) => Number(/font-weight:\s*(\d+)/.exec(face)?.[1]));
    expect(weights.sort((a, b) => a - b)).toEqual([400, 500, 600, 700]);
    const urls = [...css.matchAll(/url\(["']([^"']+)["']\)/g)].map(([, url = ""]) => url);
    expect(urls.length).toBeGreaterThanOrEqual(4);
    for (const url of urls) {
      expect(url).not.toMatch(/^https?:/i);
      expect(existsSync(join(root, "static", url.replace(/^\//, ""))), url).toBe(true);
    }
    expect(existsSync(join(root, "static/fonts/OFL-Geist.txt"))).toBe(true);
  });

  it("keeps every border-radius on Quark's 4px / 6px / 12px scale", () => {
    for (const file of ["static/theme.css", "static/popup.css", "static/options.css"]) {
      const radii = [...read(file).matchAll(/border-radius:\s*([^;]+);/g)].map(([, value = ""]) => value.trim());
      expect(radii.length, file).toBeGreaterThan(0);
      for (const radius of radii) {
        expect(["4px", "6px", "12px"], `${file}: border-radius: ${radius}`).toContain(radius);
      }
    }
  });
});

describe("the toolbar badge", () => {
  it("drives setBadgeBackgroundColor through badgeColor() so white counts stay at 4.5:1 or more", async () => {
    const source = read("src/background/index.ts");
    expect(source).toContain("badgeColor(");
    const { badgeColor, presetThemeColors } = await import("../src/shared/themeColor");
    for (const preset of presetThemeColors) {
      expect(contrast("#ffffff", badgeColor(preset)), preset.storageValue).toBeGreaterThanOrEqual(4.5);
    }
  });
});
