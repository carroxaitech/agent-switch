import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveSelectKey, tokenizeRawInput } from "../packages/switch/src/ui/terminal";

describe("Arrow-key selectMenu key state machine", () => {
  test("tokenizes ANSI arrow keys, page keys, Esc, and single-key chars cleanly", () => {
    expect(tokenizeRawInput("\x1b[A\x1b[B\r")).toEqual(["\x1b[A", "\x1b[B", "\r"]);
    expect(tokenizeRawInput("\x1bOA\x1bOB")).toEqual(["\x1bOA", "\x1bOB"]);
    expect(tokenizeRawInput("\x1b[5~\x1b[6~")).toEqual(["\x1b[5~", "\x1b[6~"]);
    expect(tokenizeRawInput("\x1b")).toEqual(["\x1b"]);
    expect(tokenizeRawInput("d")).toEqual(["d"]);
  });

  test("wraps Up/Down arrows and confirms highlighted index on Enter", () => {
    expect(resolveSelectKey({ token: "\x1b[A", index: 0, buffer: "", count: 5 })).toEqual({
      type: "move",
      index: 4,
      buffer: "",
    });
    expect(resolveSelectKey({ token: "\x1b[B", index: 4, buffer: "", count: 5 })).toEqual({
      type: "move",
      index: 0,
      buffer: "",
    });
    expect(resolveSelectKey({ token: "\r", index: 2, buffer: "", count: 5 })).toEqual({
      type: "select",
      index: 2,
    });
  });

  test("supports direct 1-9 selection for short menus and buffered multi-digit selection for long menus", () => {
    // 5-item menu: pressing '3' directly selects index 2
    expect(resolveSelectKey({ token: "3", index: 0, buffer: "", count: 5 })).toEqual({
      type: "select",
      index: 2,
    });

    // 25-item menu: pressing '1' then '2' then Enter selects index 11
    const s1 = resolveSelectKey({ token: "1", index: 0, buffer: "", count: 25 });
    expect(s1).toEqual({ type: "edit", index: 0, buffer: "1" });
    const s2 = resolveSelectKey({ token: "2", index: 0, buffer: "1", count: 25 });
    expect(s2).toEqual({ type: "edit", index: 11, buffer: "12" });
    const s3 = resolveSelectKey({ token: "\r", index: 11, buffer: "12", count: 25 });
    expect(s3).toEqual({ type: "select", index: 11 });

    // Backspace trims buffer
    expect(resolveSelectKey({ token: "\u007f", index: 11, buffer: "12", count: 25 })).toEqual({
      type: "edit",
      index: 0,
      buffer: "1",
    });
  });

  test("dispatches case-insensitive single-key hotkeys and Esc/0 cancel", () => {
    const hotkeys = { D: "dir", R: "remote", Q: "quit" };
    expect(resolveSelectKey({ token: "r", index: 1, buffer: "", count: 5, hotkeys })).toEqual({
      type: "hotkey",
      key: "R",
      action: "remote",
    });
    expect(resolveSelectKey({ token: "\x1b", index: 1, buffer: "", count: 5, hotkeys })).toEqual({
      type: "cancel",
    });
    expect(resolveSelectKey({ token: "0", index: 1, buffer: "", count: 5, hotkeys })).toEqual({
      type: "cancel",
    });
  });

  test("forbids Windows cmd.exe missing-glyph Dingbats symbols across switch source", () => {
    const srcRoot = join(import.meta.dir, "..", "packages", "switch", "src");
    const forbidden = /[❯✓✗⚠⬆•]/;
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile() && entry.name.endsWith(".ts")) {
          const text = readFileSync(full, "utf8");
          if (forbidden.test(text)) hits.push(full);
        }
      }
    };
    walk(srcRoot);
    expect(hits).toEqual([]);
  });
});
