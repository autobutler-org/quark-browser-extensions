import {
  adoptStyles,
  contrast,
  dark,
  highContrastDark,
  highContrastLight,
  light,
  setContentThemeColor,
  themeCss,
  themeCssFor,
  type Theme,
} from "../src/content/styles";
import { parseThemeColor, presetThemeColors, tokensFor } from "../src/shared/themeColor";

describe("contrast", () => {
  it("matches the WCAG formula at the extremes and for a known pair", () => {
    expect(contrast("#000000", "#ffffff")).toBeCloseTo(21, 5);
    expect(contrast("#ffffff", "#ffffff")).toBeCloseTo(1, 5);
    // The old primary that #27 reported at 4.10:1.
    expect(contrast("#ffffff", "#0284c7")).toBeCloseTo(4.1, 1);
  });
});

describe.each([
  ["dark", dark],
  ["light", light],
  ["high-contrast dark", highContrastDark],
  ["high-contrast light", highContrastLight],
] as const)("the %s theme", (name, theme: Theme) => {
  const text = ["fg", "secondary", "muted", "primary", "warn", "error-fg"] as const;

  it.each(["card", "hover"] as const)("keeps every text colour at 4.5:1 or more on %s", (background) => {
    text.forEach((token) => expect(contrast(theme[token], theme[background]), token).toBeGreaterThanOrEqual(4.5));
    if (name.startsWith("high-contrast")) {
      for (const token of ["fg", "secondary", "muted", "primary"] as const) {
        expect(contrast(theme[token], theme[background]), `${token} AAA`).toBeGreaterThanOrEqual(7);
      }
    }
  });

  it("keeps button text, control edges and the focus ring readable", () => {
    expect(contrast(theme["primary-fg"], theme.primary)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(theme.control, theme.card)).toBeGreaterThanOrEqual(3);
    expect(contrast(theme.control, theme.hover)).toBeGreaterThanOrEqual(3);
    expect(contrast(theme.focus, theme.card)).toBeGreaterThanOrEqual(3);
    expect(contrast(theme.focus, theme.hover)).toBeGreaterThanOrEqual(3);
  });
});

describe("themeCss", () => {
  it("defines every token for dark, light, and high-contrast modes, with a 3px focus ring in high contrast", () => {
    Object.entries(dark).forEach(([name, value]) => expect(themeCss).toContain(`--${name}: ${value};`));
    expect(themeCss).toContain("--focus-width: 2px;");

    const lightStart = themeCss.indexOf("@media (prefers-color-scheme: light)");
    const hcDarkStart = themeCss.indexOf("@media (prefers-contrast: more)");
    const hcLightStart = themeCss.indexOf("@media (prefers-color-scheme: light) and (prefers-contrast: more)");
    expect(lightStart).toBeGreaterThan(0);
    expect(hcDarkStart).toBeGreaterThan(lightStart);
    expect(hcLightStart).toBeGreaterThan(hcDarkStart);

    const lightBlock = themeCss.slice(lightStart, hcDarkStart);
    Object.entries(light).forEach(([name, value]) => expect(lightBlock).toContain(`--${name}: ${value};`));

    const hcDarkBlock = themeCss.slice(hcDarkStart, hcLightStart);
    Object.entries(highContrastDark).forEach(([name, value]) => expect(hcDarkBlock).toContain(`--${name}: ${value};`));
    expect(hcDarkBlock).toContain("--focus-width: 3px;");

    const hcLightBlock = themeCss.slice(hcLightStart);
    Object.entries(highContrastLight).forEach(([name, value]) => expect(hcLightBlock).toContain(`--${name}: ${value};`));
    expect(hcLightBlock).toContain("--focus-width: 3px;");
  });
});

describe("adoptStyles", () => {
  it("adopts the theme ahead of the component's own rules", () => {
    const shadow = document.createElement("div").attachShadow({ mode: "open" });
    adoptStyles(shadow, ".x { color: var(--fg); }");
    const css = [...shadow.adoptedStyleSheets].flatMap((sheet) => [...sheet.cssRules].map((rule) => rule.cssText)).join("\n");
    expect(css.indexOf("--fg")).toBeLessThan(css.indexOf(".x"));
  });

  it("falls back to a style element where constructable sheets are missing", () => {
    const shadow = document.createElement("div").attachShadow({ mode: "open" });
    vi.spyOn(window, "CSSStyleSheet").mockImplementation(function () {
      throw new Error("unsupported");
    });
    adoptStyles(shadow, ".x { color: var(--fg); }");
    expect(shadow.querySelector("style")?.textContent).toBe(themeCss + ".x { color: var(--fg); }");
    vi.restoreAllMocks();
  });

  it("scopes theme variables inside the shadow root (:host > *) and updates live adopted roots on theme changes", () => {
    try {
      for (const preset of presetThemeColors) {
        const css = themeCssFor(preset);
        expect(css).not.toMatch(/:host\s*\{/);
        expect(css).toContain(":host > *");
      }
      const host = document.createElement("div");
      const shadow = host.attachShadow({ mode: "open" });
      const inner = document.createElement("div");
      shadow.append(inner);
      document.body.append(host);

      adoptStyles(shadow, ":host { all: initial; } .inner { color: var(--primary); }");
      setContentThemeColor("blue");

      const adopted = [...shadow.adoptedStyleSheets].flatMap((s) => [...s.cssRules].map((r) => r.cssText)).join("\n");
      expect(adopted).toContain(`--primary: ${tokensFor(parseThemeColor("blue"), "dark").primary};`);
      expect(getComputedStyle(host).getPropertyValue("--primary")).toBe("");

      host.remove();
    } finally {
      setContentThemeColor("classic");
    }
  });
});
