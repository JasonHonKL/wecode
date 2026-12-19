import { afterEach, describe, expect, it, vi } from "vitest";
import { applyUiSettings, mergeSettings } from "../appSettings";

function stubDocument() {
  const attrs = new Map<string, string>();
  const documentElement = {
    lang: "en",
    dataset: {} as Record<string, string>,
    setAttribute: (name: string, value: string) => {
      attrs.set(name, value);
    },
    getAttribute: (name: string) => attrs.get(name) ?? null,
  };
  vi.stubGlobal("document", { documentElement });
  return { attrs, documentElement };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("appSettings calm mode (ADHD-friendly)", () => {
  it("applies calm and reduced-motion attributes to the document root", () => {
    const { attrs } = stubDocument();
    applyUiSettings({ calmMode: true });
    expect(attrs.get("data-calm")).toBe("true");
    expect(attrs.get("data-reduce-motion")).toBe("true");

    // Explicitly turning reduceMotion off does not override calm mode's quiet motion.
    applyUiSettings({ calmMode: true, reduceMotion: false });
    expect(attrs.get("data-reduce-motion")).toBe("true");

    applyUiSettings({ calmMode: false, reduceMotion: false });
    expect(attrs.get("data-calm")).toBe("false");
    expect(attrs.get("data-reduce-motion")).toBe("false");
  });

  it("honors OS prefers-reduced-motion until the user overrides it", () => {
    const { attrs } = stubDocument();
    vi.stubGlobal("window", {
      matchMedia: () => ({ matches: true }),
    });
    applyUiSettings({});
    expect(attrs.get("data-reduce-motion")).toBe("true");
    applyUiSettings({ reduceMotion: false });
    expect(attrs.get("data-reduce-motion")).toBe("false");
  });

  it("merges calmMode into ui settings without dropping other preferences", () => {
    const merged = mergeSettings(
      { ui: { textSize: "large", reduceMotion: false, theme: "light" } },
      { ui: { calmMode: true } },
    );
    expect(merged.ui).toEqual({
      textSize: "large",
      reduceMotion: false,
      theme: "light",
      calmMode: true,
    });
  });
});
