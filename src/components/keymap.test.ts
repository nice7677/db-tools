import { describe, expect, it } from "vitest";
import { KeyLike, shortcutAction } from "./keymap";

const key = (code: string, mods: string = "", k?: string): KeyLike => ({
  code, key: k ?? (code.startsWith("Key") ? code.slice(3).toLowerCase() : code.startsWith("Digit") ? code.slice(5) : code),
  metaKey: mods.includes("meta"), ctrlKey: mods.includes("ctrl"), altKey: mods.includes("alt"), shiftKey: mods.includes("shift"),
});

describe("shortcutAction (macOS)", () => {
  const mac = (code: string, mods?: string, k?: string) => shortcutAction(key(code, mods, k), true);

  it("maps the IntelliJ chords", () => {
    expect(mac("Digit1", "meta")).toBe("toggleDatabase");
    expect(mac("KeyL", "meta shift")).toBe("newConsole");
    expect(mac("KeyO", "meta")).toBe("gotoTable");
    expect(mac("KeyW", "meta")).toBe("closeTab");
    expect(mac("Semicolon", "meta")).toBe("dataSources");
    expect(mac("Tab", "ctrl")).toBe("nextTab");
    expect(mac("Tab", "ctrl shift")).toBe("prevTab");
  });
  it("never fires for plain typing", () => {
    for (const code of ["KeyO", "KeyW", "KeyL", "KeyN", "Digit1", "Semicolon", "Tab", "F4"]) {
      expect(mac(code), code).toBeNull();
      expect(mac(code, "shift"), `shift ${code}`).toBeNull();
    }
  });
  it("leaves other chords alone", () => {
    expect(mac("KeyL", "meta")).toBeNull();            // ⌘L
    expect(mac("KeyO", "meta shift")).toBeNull();      // ⇧⌘O
    expect(mac("KeyN", "ctrl")).toBeNull();            // ⌃N moves the caret down in editors on macOS
    expect(mac("Enter", "meta")).toBeNull();           // run statement — owned by the console
    expect(mac("KeyF", "meta")).toBeNull();            // find — owned by the grid
    expect(mac("KeyW", "meta alt")).toBeNull();
    expect(mac("Digit1", "alt")).toBeNull();
  });
  it("uses the physical key, so it works with a Korean input source", () => {
    expect(mac("KeyO", "meta", "ㅐ")).toBe("gotoTable");
    expect(mac("KeyL", "meta shift", "ㅣ")).toBe("newConsole");
  });
});

describe("shortcutAction (Windows / Linux)", () => {
  const win = (code: string, mods?: string, k?: string) => shortcutAction(key(code, mods, k), false);

  it("maps the IntelliJ chords", () => {
    expect(win("Digit1", "alt")).toBe("toggleDatabase");
    expect(win("KeyL", "ctrl shift")).toBe("newConsole");
    expect(win("KeyN", "ctrl")).toBe("gotoTable");
    expect(win("F4", "ctrl")).toBe("closeTab");
    expect(win("KeyS", "ctrl alt shift")).toBe("dataSources");
    expect(win("Tab", "ctrl")).toBe("nextTab");
    expect(win("Tab", "ctrl shift")).toBe("prevTab");
  });
  it("never fires for plain typing or unrelated chords", () => {
    for (const code of ["KeyN", "KeyL", "Digit1", "F4", "Tab", "KeyS"]) expect(win(code), code).toBeNull();
    expect(win("KeyO", "ctrl")).toBeNull();
    expect(win("KeyW", "ctrl")).toBeNull();
    expect(win("F4", "alt")).toBeNull();               // Alt+F4 closes the window
    expect(win("Digit1", "ctrl")).toBeNull();
    expect(win("Enter", "ctrl")).toBeNull();
  });
});
