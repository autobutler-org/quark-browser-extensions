import {
  alphaBlend,
  applyPageTheme,
  badgeColor,
  classicDark,
  classicHighContrastDark,
  classicHighContrastLight,
  classicLight,
  classicThemeColor,
  contrast,
  hslToHex,
  pageThemeCss,
  parseThemeColor,
  presetThemeColors,
  resolveThemeColor,
  rgbToHsl,
  themeColorFromSeed,
  tokensFor,
  watchPageTheme,
  type Brightness,
  type QuarkThemeColor,
  type ThemeTokens,
} from "../src/shared/themeColor";

const aa = 4.5;
const boundary = 3;
const margin = 0.1;
const selectionTint = 0.12;

// 24 hues * 4 saturations * 5 lightnesses + white, black, gray = 483 custom seeds,
// mirroring packages/quark_widgets/test/theme/quark_theme_color_test.dart.
const customSeeds: readonly string[] = [
  ...Array.from({ length: 24 }, (_, h) => h * 15).flatMap((hue) =>
    [0.15, 0.5, 0.75, 1.0].flatMap((saturation) =>
      [0.1, 0.3, 0.5, 0.7, 0.9].map((lightness) => hslToHex(hue, saturation, lightness)),
    ),
  ),
  "#ffffff",
  "#000000",
  "#808080",
];

const derived: readonly QuarkThemeColor[] = [
  ...presetThemeColors.filter((preset) => preset.seed !== null),
  ...customSeeds.map((seed) => themeColorFromSeed(seed)),
];

const chromatic: readonly QuarkThemeColor[] = derived.filter(
  (themeColor) => themeColor.seed !== null && rgbToHsl(themeColor.seed).saturation >= 0.5,
);

const hueOf = (hex: string): number => rgbToHsl(hex).hue;

const hueDistance = (a: number, b: number): number => {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
};

const chromaOf = (hex: string): number => {
  const n = Number.parseInt(hex.slice(1), 16);
  const channels = [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
  return Math.max(...channels) - Math.min(...channels);
};

const contentSurfaces = (tokens: ThemeTokens) => ({
  background: tokens.background,
  card: tokens.card,
  input: tokens.input,
  sidebar: tokens.sidebar,
});

const chromeSurfaces = (tokens: ThemeTokens) => ({
  chrome: tokens.chrome,
  "bar button": tokens.input,
});

const chromaFloor: Record<Brightness, number> = {
  light: 0.12,
  dark: 0.07,
};

describe("QuarkThemeColor presets and parsing", () => {
  it("lists all 8 presets in Quark's order with exact seeds", () => {
    expect(presetThemeColors.map((preset) => [preset.name, preset.seed])).toEqual([
      ["classic", null],
      ["blue", "#0ea5e9"],
      ["indigo", "#4f63e6"],
      ["violet", "#8b5cf6"],
      ["magenta", "#d946ef"],
      ["pink", "#ec4899"],
      ["lime", "#84cc16"],
      ["graphite", "#64748b"],
    ]);
    for (const preset of presetThemeColors) {
      expect(preset.isCustom).toBe(false);
      expect(preset.storageValue).toBe(preset.name);
      expect(preset.storageValue).toMatch(/^[a-z][a-z0-9-]{0,31}$/);
      expect(parseThemeColor(preset.storageValue)).toBe(preset);
    }
  });

  it("parses custom #rrggbb seeds in any hex case and stores them lowercase", () => {
    const custom = themeColorFromSeed("#AB12EF");
    expect(custom.isCustom).toBe(true);
    expect(custom.name).toBeNull();
    expect(custom.seed).toBe("#ab12ef");
    expect(custom.storageValue).toBe("#ab12ef");
    expect(parseThemeColor("#ab12ef")).toEqual(custom);
    expect(parseThemeColor("#AB12EF")).toEqual(custom);
    expect(themeColorFromSeed("#00000A").storageValue).toBe("#00000a");
  });

  it("falls back silently to classic on null, empty, unknown preset names, and malformed inputs", () => {
    for (const bad of [
      null,
      undefined,
      "",
      " ",
      "teal-from-a-newer-client",
      "Blue",
      "Classic",
      "#abc",
      "#ab12ef0",
      "#ab12eg",
      "ab12ef",
      "#ab12ef ",
      "rgb(1, 2, 3)",
      42,
      {},
    ]) {
      expect(parseThemeColor(bad), JSON.stringify(bad)).toBe(classicThemeColor);
    }
  });

  it("returns shipped Classic tokens untouched for classic", () => {
    expect(tokensFor(classicThemeColor, "dark")).toBe(classicDark);
    expect(tokensFor(classicThemeColor, "light")).toBe(classicLight);
    expect(tokensFor(classicThemeColor, "dark", { highContrast: true })).toBe(classicHighContrastDark);
    expect(tokensFor(classicThemeColor, "light", { highContrast: true })).toBe(classicHighContrastLight);
  });

  it("resolves per-account override ahead of household default, falling back cleanly", () => {
    expect(resolveThemeColor("violet", "blue").storageValue).toBe("violet");
    expect(resolveThemeColor("#12ab34", "blue").storageValue).toBe("#12ab34");
    expect(resolveThemeColor("classic", "blue")).toBe(classicThemeColor);
    expect(resolveThemeColor("", "blue").storageValue).toBe("blue");
    expect(resolveThemeColor(undefined, "#0ea5e9").storageValue).toBe("#0ea5e9");
    expect(resolveThemeColor("", "")).toBe(classicThemeColor);
    expect(resolveThemeColor("unknown-preset", "blue")).toBe(classicThemeColor);
    expect(resolveThemeColor("", "unknown-preset")).toBe(classicThemeColor);
  });
});

describe.each(["light", "dark"] as const)("WCAG AA contrast in %s mode", (brightness) => {
  const classic = tokensFor(classicThemeColor, brightness);

  const expectRatio = (label: string, color: string, surfaces: Record<string, string>, ratio: number, extra = 0) => {
    for (const [name, surface] of Object.entries(surfaces)) {
      expect(contrast(color, surface), `${label} on ${name}`).toBeGreaterThanOrEqual(ratio + extra);
    }
  };

  const expectAccent = (label: string, accent: string, surfaces: Record<string, string>) => {
    const withTint: Record<string, string> = { ...surfaces };
    for (const [name, surface] of Object.entries(surfaces)) {
      withTint[`selected ${name}`] = alphaBlend(accent, surface, selectionTint);
    }
    expectRatio(label, accent, withTint, aa, margin);
  };

  const classicWorst = (status: string): number =>
    Math.min(...Object.values(contentSurfaces(classic)).map((surface) => contrast(status, surface)));

  const expectLegible = (themeColor: QuarkThemeColor) => {
    const tokens = tokensFor(themeColor, brightness);
    const id = `${themeColor.storageValue} in ${brightness}`;
    const content = contentSurfaces(tokens);
    const chrome = chromeSurfaces(tokens);

    for (const [name, color] of [
      ["foreground", tokens.foreground],
      ["cardForeground", tokens.cardForeground],
      ["secondaryForeground", tokens.secondaryForeground],
      ["mutedForeground", tokens.mutedForeground],
    ] as const) {
      expectRatio(`${id}: ${name}`, color, content, aa, margin);
    }
    expectRatio(`${id}: secondaryForeground >= 6`, tokens.secondaryForeground, content, 6);

    for (const [name, color] of [
      ["chromeForeground", tokens.chromeForeground],
      ["chromeSecondaryForeground", tokens.chromeSecondaryForeground],
      ["chromeMutedForeground", tokens.chromeMutedForeground],
    ] as const) {
      expectRatio(`${id}: ${name}`, color, chrome, aa, margin);
    }
    expectRatio(`${id}: chromeSecondaryForeground >= 6`, tokens.chromeSecondaryForeground, chrome, 6);

    expectAccent(`${id}: primary`, tokens.primary, content);
    expectRatio(`${id}: primary`, tokens.primary, { chrome: tokens.chrome }, boundary, margin);
    expectAccent(`${id}: chromePrimary`, tokens.chromePrimary, { ...content, ...chrome });
    expectRatio(
      `${id}: primaryForeground`,
      tokens.primaryForeground,
      { primary: tokens.primary, chromePrimary: tokens.chromePrimary },
      aa,
    );

    expectRatio(`${id}: border`, tokens.border, content, boundary, margin);
    expectRatio(`${id}: outline`, tokens.outline, content, boundary, margin);
    expectRatio(`${id}: chromeBorder`, tokens.chromeBorder, { chrome: tokens.chrome }, boundary, margin);
    expectRatio(`${id}: chromeBorder on bar button`, tokens.chromeBorder, { input: tokens.input }, boundary);
    expectRatio(`${id}: focus`, tokens.focus, content, boundary);

    expectRatio(`${id}: errorText on content`, tokens.errorText, content, aa);
    expect(contrast(tokens.errorText, tokens.errorBackground), `${id}: errorText on errorBackground`).toBeGreaterThanOrEqual(aa);

    for (const [name, status] of [
      ["error", tokens.error],
      ["warning", tokens.warning],
      ["success", tokens.success],
    ] as const) {
      expectRatio(`${id}: ${name}`, status, content, Math.min(boundary, classicWorst(status)));
    }
  };

  it("keeps every derived preset legible", () => {
    const presets = derived.filter((tc) => !tc.isCustom);
    expect(presets).toHaveLength(presetThemeColors.length - 1);
    presets.forEach(expectLegible);
  });

  it("keeps all 483 custom seeds legible", () => {
    expect(customSeeds).toHaveLength(483);
    for (const seed of customSeeds) {
      expectLegible(themeColorFromSeed(seed));
    }
  });

  it("keeps chromatic presets at least 25 degrees from status colors and each other", () => {
    const presetHues = new Map<string, number>();
    for (const preset of chromatic) {
      if (!preset.isCustom && preset.name !== null) {
        presetHues.set(preset.name, hueOf(tokensFor(preset, brightness).primary));
      }
    }
    expect(presetHues.has("graphite")).toBe(false);
    expect(presetHues.size).toBe(presetThemeColors.length - 2);

    const statusHues = {
      error: hueOf(classic.error),
      warning: hueOf(classic.warning),
      success: hueOf(classic.success),
    };
    for (const [name, hue] of presetHues) {
      for (const [token, taken] of Object.entries(statusHues)) {
        expect(hueDistance(hue, taken), `${name} vs ${token}`).toBeGreaterThanOrEqual(25);
      }
      for (const [other, otherHue] of presetHues) {
        if (other !== name) {
          expect(hueDistance(hue, otherHue), `${name} vs ${other}`).toBeGreaterThanOrEqual(25);
        }
      }
    }
  });
});

describe("design intent", () => {
  describe.each(["light", "dark"] as const)("%s mode", (brightness) => {
    const classic = tokensFor(classicThemeColor, brightness);

    it("keeps the picked hue in chrome, primary, and chromePrimary", () => {
      for (const themeColor of chromatic) {
        const tokens = tokensFor(themeColor, brightness);
        const seedHue = hueOf(themeColor.seed!);
        for (const [name, color] of [
          ["chrome", tokens.chrome],
          ["primary", tokens.primary],
          ["chromePrimary", tokens.chromePrimary],
        ] as const) {
          expect(hueDistance(hueOf(color), seedHue), `${themeColor.storageValue} ${name}`).toBeLessThan(3);
        }
      }
    });

    it("keeps chrome visibly colored and set off from content", () => {
      for (const themeColor of chromatic) {
        const tokens = tokensFor(themeColor, brightness);
        const id = `${themeColor.storageValue} in ${brightness}`;
        expect(chromaOf(tokens.chrome), id).toBeGreaterThanOrEqual(chromaFloor[brightness]);
        expect(chromaOf(tokens.chrome), id).toBeGreaterThan(2 * chromaOf(tokens.background));
        expect(contrast(tokens.chrome, tokens.background), id).toBeGreaterThanOrEqual(1.2);
      }
    });

    it("keeps content surfaces gently tinted near classic lightness", () => {
      for (const themeColor of derived) {
        const tokens = tokensFor(themeColor, brightness);
        const shipped = contentSurfaces(classic);
        for (const [name, surface] of Object.entries(contentSurfaces(tokens)) as [keyof ReturnType<typeof contentSurfaces>, string][]) {
          expect(Math.abs(rgbToHsl(surface).lightness - rgbToHsl(shipped[name]).lightness), `${themeColor.storageValue} ${name}`).toBeLessThanOrEqual(0.03);
          expect(chromaOf(surface), `${themeColor.storageValue} ${name}`).toBeLessThanOrEqual(0.12);
        }
      }
      for (const themeColor of chromatic) {
        expect(chromaOf(tokensFor(themeColor, brightness).background), themeColor.storageValue).toBeGreaterThan(0);
      }
    });
  });

  it("shares hue between light and dark sets and yields a gray theme for an achromatic seed", () => {
    for (const themeColor of chromatic) {
      const light = tokensFor(themeColor, "light");
      const dark = tokensFor(themeColor, "dark");
      expect(hueDistance(hueOf(light.chrome), hueOf(dark.chrome)), themeColor.storageValue).toBeLessThan(4);
      expect(hueDistance(hueOf(light.primary), hueOf(dark.primary)), themeColor.storageValue).toBeLessThan(4);
    }
    for (const brightness of ["light", "dark"] as const) {
      const gray = tokensFor(themeColorFromSeed("#808080"), brightness);
      expect(chromaOf(gray.chrome)).toBe(0);
      expect(chromaOf(gray.primary)).toBe(0);
      expect(chromaOf(gray.background)).toBe(0);
    }
  });
});

describe.each(["dark", "light"] as const)("high contrast (%s)", (brightness) => {
  const shipped = tokensFor(classicThemeColor, brightness, { highContrast: true });
  const hcTokens = (tc: QuarkThemeColor) => tokensFor(tc, brightness, { highContrast: true });

  it("holds every preset and custom seed to 7.1:1 on all surfaces and >= 7:1 primaryForeground", () => {
    for (const themeColor of derived) {
      const tokens = hcTokens(themeColor);
      const surfaces = { ...contentSurfaces(tokens), ...chromeSurfaces(tokens) };
      for (const accent of [tokens.primary, tokens.chromePrimary]) {
        for (const [name, surface] of Object.entries(surfaces)) {
          expect(contrast(accent, surface), `${themeColor.storageValue} on ${name}`).toBeGreaterThanOrEqual(7 + margin);
          expect(
            contrast(accent, alphaBlend(accent, surface, selectionTint)),
            `${themeColor.storageValue} on tinted ${name}`,
          ).toBeGreaterThanOrEqual(aa);
        }
        expect(contrast(tokens.primaryForeground, accent), `${themeColor.storageValue} fg`).toBeGreaterThanOrEqual(7);
      }
    }
  });

  it("keeps surfaces, text, outlines, and focus neutral while recoloring only the accent", () => {
    for (const themeColor of derived) {
      const tokens = hcTokens(themeColor);
      expect({
        ...tokens,
        primary: shipped.primary,
        chromePrimary: shipped.chromePrimary,
        primaryForeground: shipped.primaryForeground,
      }).toEqual(shipped);
    }
    for (const themeColor of chromatic) {
      const accent = hcTokens(themeColor).primary;
      expect(hueDistance(hueOf(accent), hueOf(themeColor.seed!))).toBeLessThanOrEqual(3);
      expect(chromaOf(accent)).toBeGreaterThan(0.1);
    }
    const distinct = new Set(presetThemeColors.map((preset) => hcTokens(preset).primary));
    expect(distinct.size).toBe(presetThemeColors.length);
  });
});

describe("toolbar badge background contrast", () => {
  it("guarantees >= 4.5:1 with white count text across all 8 presets and all 483 custom seeds", () => {
    expect(badgeColor(classicThemeColor)).toBe("#111111");
    for (const preset of presetThemeColors) {
      const color = badgeColor(preset);
      expect(contrast("#ffffff", color), preset.storageValue).toBeGreaterThanOrEqual(4.5);
    }
    for (const seed of customSeeds) {
      const tc = themeColorFromSeed(seed);
      const color = badgeColor(tc);
      expect(contrast("#ffffff", color), seed).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("falls back to a compliant >= 4.5:1 color if a light primary candidate would drop below 4.5:1", () => {
    for (const preset of presetThemeColors) {
      const darkPrimary = tokensFor(preset, "dark").primary;
      const resolved = badgeColor(preset, darkPrimary);
      expect(contrast("#ffffff", resolved), `${preset.storageValue} from ${darkPrimary}`).toBeGreaterThanOrEqual(4.5);
    }
    expect(contrast("#ffffff", badgeColor(classicThemeColor, "#f2f1ee"))).toBeGreaterThanOrEqual(4.5);
    expect(badgeColor(classicThemeColor, "#f2f1ee")).toBe("#111111");
  });
});

describe("pageThemeCss, applyPageTheme, and watchPageTheme", () => {
  afterEach(() => {
    document.adoptedStyleSheets = [];
    document.querySelectorAll("style[data-quark-theme]").forEach((el) => el.remove());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("emits empty CSS for classic and all four media blocks for derived theme colors", () => {
    expect(pageThemeCss(classicThemeColor)).toBe("");
    const blue = parseThemeColor("blue");
    const css = pageThemeCss(blue);
    expect(css).toContain(`--primary: ${tokensFor(blue, "dark").primary};`);
    expect(css).toContain(`--chrome: ${tokensFor(blue, "dark").chrome};`);
    expect(css).toContain("@media (prefers-color-scheme: light)");
    expect(css).toContain(`--primary: ${tokensFor(blue, "light").primary};`);
    expect(css).toContain("@media (prefers-contrast: more)");
    expect(css).toContain(`--primary: ${tokensFor(blue, "dark", { highContrast: true }).primary};`);
    expect(css).toContain("@media (prefers-color-scheme: light) and (prefers-contrast: more)");
    expect(css).toContain(`--primary: ${tokensFor(blue, "light", { highContrast: true }).primary};`);
  });

  it("adopts derived styles on the document and clears them back to classic", () => {
    applyPageTheme(document, "magenta");
    expect(document.adoptedStyleSheets).toHaveLength(1);
    const rulesText = [...document.adoptedStyleSheets[0]!.cssRules].map((rule) => rule.cssText).join("\n");
    expect(rulesText).toContain(tokensFor(parseThemeColor("magenta"), "dark").primary);

    applyPageTheme(document, "classic");
    expect(document.adoptedStyleSheets).toHaveLength(0);
  });

  it("falls back to a <style data-quark-theme> element when CSSStyleSheet is unavailable", () => {
    vi.spyOn(window, "CSSStyleSheet").mockImplementation(function () {
      throw new Error("no constructable sheets");
    });
    applyPageTheme(document, "indigo");
    expect(document.querySelector("style[data-quark-theme]")?.textContent).toContain(
      tokensFor(parseThemeColor("indigo"), "dark").primary,
    );
    applyPageTheme(document, "classic");
    expect(document.querySelector("style[data-quark-theme]")).toBeNull();
  });

  it("paints immediately from cached storage.local, updates from refresh(), reacts to storage.onChanged, and tolerates errors", async () => {
    type ChangeListener = (changes: Record<string, chrome.storage.StorageChange>, areaName: string) => void;
    const listeners: ChangeListener[] = [];
    vi.stubGlobal("chrome", {
      storage: {
        local: {
          get: () => Promise.resolve({ themeColor: { serverId: "hash", themeColor: "blue" } }),
        },
        onChanged: {
          addListener: (fn: ChangeListener) => listeners.push(fn),
          removeListener: (fn: ChangeListener) => {
            const idx = listeners.indexOf(fn);
            if (idx >= 0) listeners.splice(idx, 1);
          },
        },
      },
    });

    let cleared = 0;
    let resolveRefresh: (value: string) => void = () => undefined;
    const stop = watchPageTheme(
      document,
      () =>
        new Promise<string>((resolve) => {
          resolveRefresh = resolve;
        }),
      () => {
        cleared += 1;
      },
    );

    await vi.waitFor(() => expect(document.adoptedStyleSheets).toHaveLength(1));
    expect([...document.adoptedStyleSheets[0]!.cssRules].map((r) => r.cssText).join("\n")).toContain(
      tokensFor(parseThemeColor("blue"), "dark").primary,
    );

    resolveRefresh("violet");
    await vi.waitFor(() =>
      expect([...document.adoptedStyleSheets[0]!.cssRules].map((r) => r.cssText).join("\n")).toContain(
        tokensFor(parseThemeColor("violet"), "dark").primary,
      ),
    );

    listeners[0]?.({ themeColor: { newValue: { serverId: "hash", themeColor: "lime" } } }, "local");
    expect([...document.adoptedStyleSheets[0]!.cssRules].map((r) => r.cssText).join("\n")).toContain(
      tokensFor(parseThemeColor("lime"), "dark").primary,
    );

    // Non-local area changes are ignored.
    listeners[0]?.({ themeColor: { newValue: { serverId: "hash", themeColor: "pink" } } }, "session");
    expect([...document.adoptedStyleSheets[0]!.cssRules].map((r) => r.cssText).join("\n")).toContain(
      tokensFor(parseThemeColor("lime"), "dark").primary,
    );

    // Clearing storage.local.themeColor (sign-out or 401) resets to classic and notifies onCleared.
    listeners[0]?.({ themeColor: { oldValue: { serverId: "hash", themeColor: "lime" } } }, "local");
    expect(document.adoptedStyleSheets).toHaveLength(0);
    expect(cleared).toBe(1);

    stop();
    expect(listeners).toHaveLength(0);

    // Tolerates missing chrome.storage and rejected refresh().
    vi.unstubAllGlobals();
    const stopFallback = watchPageTheme(document, () => Promise.reject(new Error("offline")));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(document.adoptedStyleSheets).toHaveLength(0);
    stopFallback();
  });
});
