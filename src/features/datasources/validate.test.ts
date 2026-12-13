import { describe, expect, it } from "vitest";
import type { DataSource } from "../../api/types";
import {
  draftOf, duplicateDraft, isModified, isValid, needsReconnect, newDraft, parsePort, toSaveInput, toTestInput, uniqueName, validateDataSource,
} from "./validate";

const saved: DataSource = {
  id: "ds-1", name: "prod", kind: "mariadb", host: "db.example.com", port: 3307, user: "reader",
  database: "shop", readOnly: true, savePassword: true, useSsl: true,
};

describe("validateDataSource", () => {
  const ok = { name: "local", host: "127.0.0.1", port: "3306", user: "root" };

  it("accepts a complete form", () => {
    expect(validateDataSource(ok)).toEqual({});
    expect(isValid(validateDataSource(ok))).toBe(true);
  });
  it("requires name, host and user (blank counts as missing)", () => {
    const e = validateDataSource({ name: "  ", host: "", port: "3306", user: " " });
    expect(Object.keys(e).sort()).toEqual(["host", "name", "user"]);
    expect(isValid(e)).toBe(false);
  });
  it("accepts ports 1 and 65535", () => {
    expect(validateDataSource({ ...ok, port: "1" })).toEqual({});
    expect(validateDataSource({ ...ok, port: "65535" })).toEqual({});
    expect(validateDataSource({ ...ok, port: " 4307 " })).toEqual({});
  });
  it("rejects ports outside 1–65535 and non-numbers", () => {
    for (const port of ["0", "65536", "-1", "3306.5", "abc", "33 06", "1e3", "999999", ""]) {
      expect(validateDataSource({ ...ok, port }).port, `port ${JSON.stringify(port)}`).toBeTruthy();
    }
  });
  it("rejects a host with spaces inside", () => {
    expect(validateDataSource({ ...ok, host: "my host" }).host).toBeTruthy();
    expect(validateDataSource({ ...ok, host: "  db.example.com  " })).toEqual({});
  });
  it("a new draft is valid as created", () => {
    expect(validateDataSource(newDraft([]))).toEqual({});
  });
});

describe("parsePort", () => {
  it("returns the number or null", () => {
    expect(parsePort("3306")).toBe(3306);
    expect(parsePort("0")).toBeNull();
    expect(parsePort("70000")).toBeNull();
    expect(parsePort("x")).toBeNull();
  });
});

describe("uniqueName", () => {
  it("numbers duplicates like IntelliJ", () => {
    expect(uniqueName("local", [])).toBe("local");
    expect(uniqueName("local", ["local"])).toBe("local [2]");
    expect(uniqueName("local", ["local", "local [2]"])).toBe("local [3]");
    expect(uniqueName("local [2]", ["local", "local [2]"])).toBe("local [3]");
  });
});

describe("toSaveInput", () => {
  it("keeps the stored password when the field was not touched", () => {
    const input = toSaveInput(draftOf(saved), saved);
    expect(input.password).toBeNull();
    expect(input).toMatchObject({ id: "ds-1", port: 3307, database: "shop", readOnly: true, useSsl: true });
  });
  it("sends the typed password when it was touched, even if empty", () => {
    expect(toSaveInput({ ...draftOf(saved), password: "s3cret", passwordTouched: true }, saved).password).toBe("s3cret");
    expect(toSaveInput({ ...draftOf(saved), password: "", passwordTouched: true }, saved).password).toBe("");
  });
  it("never sends a password when 'Save password' is off", () => {
    const d = { ...draftOf(saved), savePassword: false, password: "typed-for-test", passwordTouched: true };
    expect(toSaveInput(d, saved).password).toBeNull();
    expect(toSaveInput({ ...newDraft([]), savePassword: false, password: "x", passwordTouched: true }, undefined).password).toBeNull();
  });
  it("stores what the field shows for a data source that has no stored password yet", () => {
    expect(toSaveInput(newDraft([]), undefined).password).toBe("");
    const wasAsking: DataSource = { ...saved, savePassword: false };
    expect(toSaveInput({ ...draftOf(wasAsking), savePassword: true }, wasAsking).password).toBe("");
  });
  it("trims text fields and turns an empty database into null", () => {
    const input = toSaveInput({ ...newDraft([]), name: " a ", host: " h ", user: " u ", database: "  ", port: " 3310 " }, undefined);
    expect(input).toMatchObject({ id: "", name: "a", host: "h", user: "u", database: null, port: 3310 });
  });
});

describe("toTestInput", () => {
  it("uses the typed password even when it will not be saved", () => {
    const d = { ...draftOf(saved), savePassword: false, password: "typed", passwordTouched: true };
    expect(toTestInput(d).password).toBe("typed");
  });
  it("lets the backend use the stored password of a saved data source", () => {
    expect(toTestInput(draftOf(saved)).password).toBeNull();
  });
  it("tests a new data source with the empty password when nothing was typed", () => {
    expect(toTestInput(newDraft([])).password).toBe("");
  });
});

describe("isModified / needsReconnect", () => {
  it("an untouched draft of a saved data source is not modified", () => {
    expect(isModified(draftOf(saved), saved)).toBe(false);
    expect(isModified(draftOf({ ...saved, database: null }), { ...saved, database: null })).toBe(false);
  });
  it("detects edits, a typed password and unsaved drafts", () => {
    expect(isModified({ ...draftOf(saved), name: "prod 2" }, saved)).toBe(true);
    expect(isModified({ ...draftOf(saved), port: "abc" }, saved)).toBe(true);
    expect(isModified({ ...draftOf(saved), password: "x", passwordTouched: true }, saved)).toBe(true);
    expect(isModified(newDraft([]), undefined)).toBe(true);
  });
  it("a rename alone does not need a reconnect, a host or read-only change does", () => {
    expect(needsReconnect({ ...draftOf(saved), name: "renamed" }, saved)).toBe(false);
    expect(needsReconnect({ ...draftOf(saved), savePassword: false }, saved)).toBe(false);
    expect(needsReconnect({ ...draftOf(saved), host: "other" }, saved)).toBe(true);
    expect(needsReconnect({ ...draftOf(saved), readOnly: false }, saved)).toBe(true);
    expect(needsReconnect({ ...draftOf(saved), password: "new", passwordTouched: true }, saved)).toBe(true);
  });
});

describe("duplicateDraft", () => {
  it("is a new data source with a numbered name", () => {
    const d = duplicateDraft(draftOf(saved), ["prod"]);
    expect(d).toMatchObject({ id: "", name: "prod [2]", host: "db.example.com", port: "3307", readOnly: true });
  });
});
