import { describe, expect, it } from "vitest";
import { editorThemeFor, parsePref, resolveTheme } from "./themeLogic";

describe("theme", () => {
  it("defaults to light for missing or invalid stored values", () => {
    expect(parsePref(null)).toBe("light");
    expect(parsePref("purple")).toBe("light");
    expect(parsePref("dark")).toBe("dark");
    expect(parsePref("system")).toBe("system");
  });
  it("resolves system preference from the OS", () => {
    expect(resolveTheme("system", true)).toBe("dark");
    expect(resolveTheme("system", false)).toBe("light");
    expect(resolveTheme("light", true)).toBe("light");
    expect(resolveTheme("dark", false)).toBe("dark");
  });
  it("maps to monaco theme names", () => {
    expect(editorThemeFor("light")).toBe("intellij-light");
    expect(editorThemeFor("dark")).toBe("intellij-dark");
  });
});
