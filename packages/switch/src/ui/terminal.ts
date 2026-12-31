import { dlopen, FFIType, ptr } from "bun:ffi";
import { createInterface, type Interface } from "node:readline/promises";

interface WinConsoleHandle {
  restore: () => void;
}

const FONT_INFO_SIZE = 84; // CONSOLE_FONT_INFOEX
const STD_OUTPUT_HANDLE = -11;
const ENABLE_VIRTUAL_TERMINAL_PROCESSING = 0x0004;

function readFontFaceName(buf: Uint8Array): string {
  const u16 = new Uint16Array(buf.buffer, buf.byteOffset + 20, 32);
  let name = "";
  for (const ch of u16) {
    if (!ch) break;
    name += String.fromCharCode(ch);
  }
  return name;
}

function buildConsoleFontInfo(face: string, base?: Uint8Array): Uint8Array {
  const buf = new Uint8Array(FONT_INFO_SIZE);
  const dv = new DataView(buf.buffer);
  dv.setUint32(0, FONT_INFO_SIZE, true); // cbSize
  dv.setUint32(4, 0, true); // nFont
  const baseY = base ? new DataView(base.buffer, base.byteOffset).getInt16(10, true) : 0;
  const height = baseY >= 12 && baseY <= 40 ? baseY : 16;
  dv.setInt16(8, 0, true); // dwFontSize.X (0 = auto)
  dv.setInt16(10, height, true); // dwFontSize.Y
  dv.setUint32(12, 54, true); // FontFamily = FF_MODERN | FIXED_PITCH
  dv.setUint32(16, 400, true); // FontWeight = FW_NORMAL
  const u16 = new Uint16Array(buf.buffer, 20, 32);
  for (let i = 0; i < Math.min(face.length, 31); i++) {
    u16[i] = face.charCodeAt(i);
  }
  return buf;
}

/**
 * Windows 控制台窗口级初始化（仅作用于当前进程窗口，绝不修改注册表或全局配置）：
 * - 强制 UTF-8 输入/输出代码页（65001），即使未走 start.bat 直接运行 exe 也不乱码
 * - 为老版 cmd.exe (conhost) 开启 ANSI VT 转义处理
 * - 在非 Windows Terminal 环境下将当前窗口临时切换为 Windows 必带的 Consolas 字体，退出时自动还原
 */
export function initWindowsConsole(opts?: { preferConsolas?: boolean }): WinConsoleHandle {
  const noop: WinConsoleHandle = { restore() {} };
  if (process.platform !== "win32") return noop;
  try {
    const lib = dlopen("kernel32.dll", {
      GetStdHandle: { args: [FFIType.i32], returns: FFIType.ptr },
      GetConsoleOutputCP: { args: [], returns: FFIType.u32 },
      SetConsoleOutputCP: { args: [FFIType.u32], returns: FFIType.i32 },
      GetConsoleCP: { args: [], returns: FFIType.u32 },
      SetConsoleCP: { args: [FFIType.u32], returns: FFIType.i32 },
      GetConsoleMode: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      SetConsoleMode: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
      GetCurrentConsoleFontEx: { args: [FFIType.ptr, FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
      SetCurrentConsoleFontEx: { args: [FFIType.ptr, FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
    });
    const k32 = lib.symbols;

    const prevOutCp = k32.GetConsoleOutputCP();
    const prevInCp = k32.GetConsoleCP();
    let changedOutCp = false;
    let changedInCp = false;
    if (prevOutCp !== 65001 && k32.SetConsoleOutputCP(65001)) changedOutCp = true;
    if (prevInCp !== 65001 && k32.SetConsoleCP(65001)) changedInCp = true;

    const hOut = k32.GetStdHandle(STD_OUTPUT_HANDLE);
    let origMode: number | null = null;
    let origFont: Uint8Array | null = null;

    if (hOut && process.stdout.isTTY) {
      const modeBuf = new Uint32Array(1);
      if (k32.GetConsoleMode(hOut, ptr(modeBuf))) {
        const curMode = modeBuf[0]!;
        if ((curMode & ENABLE_VIRTUAL_TERMINAL_PROCESSING) === 0) {
          if (k32.SetConsoleMode(hOut, curMode | ENABLE_VIRTUAL_TERMINAL_PROCESSING)) {
            origMode = curMode;
          }
        }
      }

      // 仅在传统 cmd.exe / PowerShell (conhost) 且交互菜单下临时切为 Consolas（不干扰 Windows Terminal）
      const inWindowsTerminal = Boolean(process.env.WT_SESSION);
      if (opts?.preferConsolas && !inWindowsTerminal) {
        const curFont = new Uint8Array(FONT_INFO_SIZE);
        new DataView(curFont.buffer).setUint32(0, FONT_INFO_SIZE, true);
        if (k32.GetCurrentConsoleFontEx(hOut, 0, ptr(curFont))) {
          const curName = readFontFaceName(curFont);
          if (!/^Consolas$/i.test(curName)) {
            const nextFont = buildConsoleFontInfo("Consolas", curFont);
            if (k32.SetCurrentConsoleFontEx(hOut, 0, ptr(nextFont))) {
              origFont = curFont;
            }
          }
        }
      }
    }

    let restored = false;
    return {
      restore() {
        if (restored) return;
        restored = true;
        try {
          if (origFont && hOut) k32.SetCurrentConsoleFontEx(hOut, 0, ptr(origFont));
          if (origMode !== null && hOut) k32.SetConsoleMode(hOut, origMode);
          if (changedOutCp && prevOutCp) k32.SetConsoleOutputCP(prevOutCp);
          if (changedInCp && prevInCp) k32.SetConsoleCP(prevInCp);
        } catch {
          // ignore
        }
      },
    };
  } catch {
    return noop;
  }
}

export interface SelectMenuItem<T> {
  label: string;
  detail?: string;
  value: T;
  /** 标记默认/当前激活项（显示 ★） */
  marked?: boolean;
}

export interface SelectMenuOptions<T> {
  headerLines?: string[];
  footerLines?: string[];
  items: SelectMenuItem<T>[];
  initialIndex?: number;
  /** 单键字母快捷键（键名不区分大小写，如 { D: "dir", R: "remote" }） */
  hotkeys?: Record<string, string>;
  /** Esc / 0 取消时的提示文案（默认 "Esc 返回"） */
  cancelLabel?: string;
  /** 空列表时是否允许仅通过快捷键/Esc 操作 */
  emptyMessage?: string;
  /** 是否在进入菜单时清屏（默认 true） */
  clearScreen?: boolean;
}

export type SelectMenuResult<T> =
  | { kind: "select"; index: number; item: SelectMenuItem<T>; value: T }
  | { kind: "hotkey"; key: string; action: string; index: number; item?: SelectMenuItem<T>; value?: T }
  | { kind: "cancel" };

export type MenuKeyAction =
  | { type: "move"; index: number; buffer: string }
  | { type: "edit"; index: number; buffer: string }
  | { type: "select"; index: number }
  | { type: "hotkey"; key: string; action: string }
  | { type: "cancel" }
  | { type: "none" };

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  cyan: "\x1b[96m",
  gray: "\x1b[90m",
  yellow: "\x1b[93m",
  invert: "\x1b[7m",
  hideCursor: "\x1b[?25l",
  showCursor: "\x1b[?25h",
  clearAll: "\x1b[2J\x1b[H",
  home: "\x1b[H",
  clearLine: "\x1b[K",
  clearDown: "\x1b[J",
};

/** 纯函数按键解析器（便于单元测试覆盖所有按键路径） */
export function resolveSelectKey(params: {
  token: string;
  index: number;
  buffer: string;
  count: number;
  hotkeys?: Record<string, string>;
}): MenuKeyAction {
  const { token, count, hotkeys } = params;
  const safeIdx = count > 0 ? Math.max(0, Math.min(params.index, count - 1)) : 0;

  // Ctrl+C / Esc 取消或返回
  if (token === "\u0003" || token === "\x1b") {
    return { type: "cancel" };
  }

  // 上下方向键（VT + Application Cursor 模式）
  if (token === "\x1b[A" || token === "\x1bOA") {
    if (count === 0) return { type: "none" };
    return { type: "move", index: (safeIdx - 1 + count) % count, buffer: "" };
  }
  if (token === "\x1b[B" || token === "\x1bOB") {
    if (count === 0) return { type: "none" };
    return { type: "move", index: (safeIdx + 1) % count, buffer: "" };
  }
  if (token === "\x1b[H" || token === "\x1b[1~") {
    if (count === 0) return { type: "none" };
    return { type: "move", index: 0, buffer: "" };
  }
  if (token === "\x1b[F" || token === "\x1b[4~") {
    if (count === 0) return { type: "none" };
    return { type: "move", index: count - 1, buffer: "" };
  }
  if (token === "\x1b[5~") {
    if (count === 0) return { type: "none" };
    return { type: "move", index: Math.max(0, safeIdx - 8), buffer: "" };
  }
  if (token === "\x1b[6~") {
    if (count === 0) return { type: "none" };
    return { type: "move", index: Math.min(count - 1, safeIdx + 8), buffer: "" };
  }

  // 回车确认
  if (token === "\r" || token === "\n") {
    if (params.buffer !== "") {
      if (params.buffer === "0") return { type: "cancel" };
      const num = Number.parseInt(params.buffer, 10);
      if (num >= 1 && num <= count) {
        return { type: "select", index: num - 1 };
      }
      return { type: "move", index: safeIdx, buffer: "" };
    }
    if (count === 0) return { type: "none" };
    return { type: "select", index: safeIdx };
  }

  // Backspace 删除数字缓冲
  if (token === "\u007f" || token === "\b") {
    if (params.buffer.length > 0) {
      const nextBuf = params.buffer.slice(0, -1);
      const n = nextBuf ? Number.parseInt(nextBuf, 10) : 0;
      const nextIdx = n >= 1 && n <= count ? n - 1 : safeIdx;
      return { type: "edit", index: nextIdx, buffer: nextBuf };
    }
    return { type: "none" };
  }

  // 数字键：0 取消；<=9 项时 1-9 单键直选，>9 项时走数字缓冲+高亮+回车
  if (/^[0-9]$/.test(token)) {
    if (token === "0" && params.buffer === "") {
      return { type: "cancel" };
    }
    if (count > 0 && count <= 9 && params.buffer === "") {
      const n = Number.parseInt(token, 10);
      if (n >= 1 && n <= count) {
        return { type: "select", index: n - 1 };
      }
      return { type: "none" };
    }
    if (count > 9) {
      const nextBuf = (params.buffer + token).slice(0, 4);
      const n = Number.parseInt(nextBuf, 10);
      const nextIdx = n >= 1 && n <= count ? n - 1 : safeIdx;
      return { type: "edit", index: nextIdx, buffer: nextBuf };
    }
    return { type: "none" };
  }

  // 单键字母快捷键（大小写不敏感）
  if (token.length === 1 && hotkeys) {
    const upper = token.toUpperCase();
    for (const [k, action] of Object.entries(hotkeys)) {
      if (k.toUpperCase() === upper) {
        return { type: "hotkey", key: upper, action };
      }
    }
  }

  return { type: "none" };
}

/** 将 raw stdin chunk 拆分为按键 token（完整保留 ANSI 转义序列） */
export function tokenizeRawInput(raw: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  while (i < raw.length) {
    if (raw[i] === "\x1b") {
      // CSI sequence: ESC [ ... <final>
      if (raw[i + 1] === "[") {
        let j = i + 2;
        while (j < raw.length && !/[A-Za-z~]/.test(raw[j]!)) j++;
        if (j < raw.length) {
          tokens.push(raw.slice(i, j + 1));
          i = j + 1;
          continue;
        }
      }
      // SS3 sequence: ESC O <char>
      if (raw[i + 1] === "O" && i + 2 < raw.length) {
        tokens.push(raw.slice(i, i + 3));
        i += 3;
        continue;
      }
      tokens.push("\x1b");
      i++;
      continue;
    }
    tokens.push(raw[i]!);
    i++;
  }
  return tokens;
}

/** 去除 ANSI 颜色码，计算近似终端显示宽度（CJK 字符按 2 列计） */
function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
}

function truncateLine(line: string, maxCols: number): string {
  if (maxCols <= 8) return line;
  const plain = stripAnsi(line);
  let cols = 0;
  for (const ch of plain) {
    const cp = ch.codePointAt(0) ?? 0;
    cols += cp >= 0x1100 ? 2 : 1;
  }
  if (cols <= maxCols) return line;
  // 若含 ANSI 则保守截断纯文本，避免破坏未闭合颜色码
  let out = "";
  let used = 0;
  for (const ch of plain) {
    const w = (ch.codePointAt(0) ?? 0) >= 0x1100 ? 2 : 1;
    if (used + w + 1 > maxCols) break;
    out += ch;
    used += w;
  }
  return `${out}…`;
}

export class TerminalIO {
  private rl: Interface | null = null;

  private ensureRl(): Interface {
    if (!this.rl) {
      this.rl = createInterface({
        input: process.stdin,
        output: process.stdout,
        terminal: Boolean(process.stdin.isTTY && process.stdout.isTTY),
      });
    }
    return this.rl;
  }

  println(text = ""): void {
    process.stdout.write(`${text}\n`);
  }

  clear(): void {
    if (process.stdout.isTTY) {
      process.stdout.write(ANSI.clearAll);
    }
  }

  async ask(prompt: string, defaultValue?: string): Promise<string> {
    const suffix = defaultValue !== undefined && defaultValue !== "" ? ` [${defaultValue}]` : "";
    const rl = this.ensureRl();
    const answer = (await rl.question(`${prompt}${suffix}: `)).trim();
    return answer === "" && defaultValue !== undefined ? defaultValue : answer;
  }

  /** 读取敏感输入（如 Bot Token / App Secret / Device Token）：TTY 下以 * 回显 */
  async askSecret(prompt: string): Promise<string> {
    if (!process.stdin.isTTY || !process.stdout.isTTY || typeof process.stdin.setRawMode !== "function") {
      return this.ask(prompt);
    }
    this.suspend();
    process.stdout.write(`${prompt}: `);
    return new Promise<string>((resolve) => {
      const stdin = process.stdin;
      const wasRaw = stdin.isRaw;
      let buf = "";
      const finish = (value: string) => {
        stdin.removeListener("data", onData);
        try { stdin.setRawMode(Boolean(wasRaw)); } catch { /* ignore */ }
        stdin.pause();
        process.stdout.write("\n");
        resolve(value.trim());
      };
      const onData = (chunk: Buffer | string) => {
        const s = typeof chunk === "string" ? chunk : chunk.toString("utf8");
        for (const ch of s) {
          if (ch === "\r" || ch === "\n") {
            finish(buf);
            return;
          }
          if (ch === "\u0003") {
            finish("");
            return;
          }
          if (ch === "\u007f" || ch === "\b") {
            if (buf.length > 0) {
              buf = buf.slice(0, -1);
              process.stdout.write("\b \b");
            }
            continue;
          }
          if (ch >= " ") {
            buf += ch;
            process.stdout.write("*");
          }
        }
      };
      stdin.resume();
      try { stdin.setRawMode(true); } catch { /* ignore */ }
      stdin.on("data", onData);
    });
  }

  async confirm(prompt: string, defaultYes = false): Promise<boolean> {
    if (process.stdin.isTTY && process.stdout.isTTY && typeof process.stdin.setRawMode === "function") {
      const hint = defaultYes ? "Y/n" : "y/N";
      this.suspend();
      process.stdout.write(`${prompt} (${hint}): `);
      return new Promise<boolean>((resolve) => {
        const stdin = process.stdin;
        const wasRaw = stdin.isRaw;
        const finish = (val: boolean, echo: string) => {
          stdin.removeListener("data", onData);
          try { stdin.setRawMode(Boolean(wasRaw)); } catch { /* ignore */ }
          stdin.pause();
          process.stdout.write(`${echo}\n`);
          resolve(val);
        };
        const onData = (chunk: Buffer | string) => {
          const s = (typeof chunk === "string" ? chunk : chunk.toString("utf8")).toLowerCase();
          if (s.includes("\u0003") || s === "\x1b") {
            finish(false, "n");
          } else if (s.includes("\r") || s.includes("\n")) {
            finish(defaultYes, defaultYes ? "y" : "n");
          } else if (s.includes("y")) {
            finish(true, "y");
          } else if (s.includes("n")) {
            finish(false, "n");
          }
        };
        stdin.resume();
        try { stdin.setRawMode(true); } catch { /* ignore */ }
        stdin.on("data", onData);
      });
    }
    const hint = defaultYes ? "Y/n" : "y/N";
    const ans = (await this.ask(`${prompt} (${hint})`)).toLowerCase();
    if (!ans) return defaultYes;
    return ans === "y" || ans === "yes";
  }

  async pause(message = "按任意键返回..."): Promise<void> {
    if (!process.stdin.isTTY || !process.stdout.isTTY) return;
    if (typeof process.stdin.setRawMode !== "function") {
      await this.ensureRl().question(`\n${message}`);
      return;
    }
    this.suspend();
    process.stdout.write(`\n${ANSI.gray}${message}${ANSI.reset}`);
    return new Promise<void>((resolve) => {
      const stdin = process.stdin;
      const wasRaw = stdin.isRaw;
      const onData = () => {
        stdin.removeListener("data", onData);
        try { stdin.setRawMode(Boolean(wasRaw)); } catch { /* ignore */ }
        stdin.pause();
        process.stdout.write("\n");
        resolve();
      };
      stdin.resume();
      try { stdin.setRawMode(true); } catch { /* ignore */ }
      stdin.on("data", onData);
    });
  }

  /**
   * 通用方向键交互列表：
   * - TTY 下支持 ↑/↓ 移动高亮 + Enter 确认 + 单键字母快捷键 + 数字键 + Esc 返回
   * - 长列表自动按终端高度视口滚动，全程零闪烁覆写
   * - 非 TTY 环境自动降级为传统文本输入
   */
  async selectMenu<T>(opts: SelectMenuOptions<T>): Promise<SelectMenuResult<T>> {
    const items = opts.items;
    const isTty = Boolean(
      process.stdin.isTTY &&
      process.stdout.isTTY &&
      typeof process.stdin.setRawMode === "function",
    );

    if (!isTty) {
      return this.selectMenuFallback(opts);
    }

    this.suspend();
    let index = items.length > 0
      ? Math.max(0, Math.min(opts.initialIndex ?? 0, items.length - 1))
      : 0;
    let buffer = "";
    let scrollTop = 0;

    const header = opts.headerLines ?? [];
    const footer = opts.footerLines ?? [];
    const cancelHint = opts.cancelLabel ?? "Esc 返回";
    const clearScreen = opts.clearScreen !== false;

    const render = (first: boolean) => {
      const termRows = process.stdout.rows || 26;
      const termCols = Math.max(40, (process.stdout.columns || 100) - 2);
      const reserved = header.length + footer.length + 5;
      const maxVisible = Math.max(5, Math.min(items.length || 1, termRows - reserved));

      if (items.length > maxVisible) {
        if (index < scrollTop) scrollTop = index;
        if (index >= scrollTop + maxVisible) scrollTop = index - maxVisible + 1;
        scrollTop = Math.max(0, Math.min(scrollTop, items.length - maxVisible));
      } else {
        scrollTop = 0;
      }

      const lines: string[] = [];
      for (const h of header) lines.push(truncateLine(h, termCols));

      if (items.length === 0) {
        lines.push(`  ${ANSI.gray}${opts.emptyMessage ?? "暂无可选项"}${ANSI.reset}`);
      } else {
        if (scrollTop > 0) {
          lines.push(`  ${ANSI.gray}↑ 还有 ${scrollTop} 项${ANSI.reset}`);
        }
        const numWidth = String(items.length).length;
        const end = Math.min(items.length, scrollTop + maxVisible);
        for (let i = scrollTop; i < end; i++) {
          const item = items[i]!;
          const numStr = String(i + 1).padStart(numWidth, " ");
          const star = item.marked ? " ★" : "";
          const active = i === index;
          if (active) {
            const detailStr = item.detail ? `  ${item.detail}` : "";
            const rawText = ` > [${numStr}] ${item.label}${detailStr}${star} `;
            lines.push(`${ANSI.invert}${ANSI.bold}${truncateLine(rawText, termCols)}${ANSI.reset}`);
          } else {
            const detailStr = item.detail ? `  ${ANSI.gray}${item.detail}${ANSI.reset}` : "";
            const rawText = `   [${numStr}] ${item.label}${detailStr}${star ? `${ANSI.yellow}${star}${ANSI.reset}` : ""}`;
            lines.push(truncateLine(rawText, termCols));
          }
        }
        const below = items.length - end;
        if (below > 0) {
          lines.push(`  ${ANSI.gray}↓ 还有 ${below} 项${ANSI.reset}`);
        }
      }

      if (footer.length > 0) {
        lines.push(...footer.map((f) => truncateLine(f, termCols)));
      }
      const statusHint = buffer
        ? `${ANSI.yellow}  已输入序号: ${buffer}（Enter 确认 / Backspace 删除）${ANSI.reset}`
        : `${ANSI.gray}  ↑/↓ 切换 · Enter 确认 · ${cancelHint}${ANSI.reset}`;
      lines.push(truncateLine(statusHint, termCols));

      let out = first && clearScreen ? ANSI.clearAll : ANSI.home;
      for (const l of lines) {
        out += `${l}${ANSI.clearLine}\n`;
      }
      out += ANSI.clearDown;
      process.stdout.write(out);
    };

    return new Promise<SelectMenuResult<T>>((resolve) => {
      const stdin = process.stdin;
      const wasRaw = stdin.isRaw;
      let escTimer: ReturnType<typeof setTimeout> | null = null;
      let pendingEsc = false;

      const cleanup = () => {
        if (escTimer) {
          clearTimeout(escTimer);
          escTimer = null;
        }
        stdin.removeListener("data", onData);
        try { stdin.setRawMode(Boolean(wasRaw)); } catch { /* ignore */ }
        stdin.pause();
        process.stdout.write(ANSI.showCursor);
      };

      const finish = (res: SelectMenuResult<T>) => {
        cleanup();
        resolve(res);
      };

      const handleToken = (tok: string): boolean => {
        const act = resolveSelectKey({
          token: tok,
          index,
          buffer,
          count: items.length,
          hotkeys: opts.hotkeys,
        });
        if (act.type === "cancel") {
          finish({ kind: "cancel" });
          return true;
        }
        if (act.type === "select") {
          const item = items[act.index]!;
          finish({ kind: "select", index: act.index, item, value: item.value });
          return true;
        }
        if (act.type === "hotkey") {
          const curItem = items[index];
          finish({
            kind: "hotkey",
            key: act.key,
            action: act.action,
            index,
            ...(curItem ? { item: curItem, value: curItem.value } : {}),
          });
          return true;
        }
        if (act.type === "move" || act.type === "edit") {
          index = act.index;
          buffer = act.buffer;
          render(false);
        }
        return false;
      };

      const onData = (chunk: Buffer | string) => {
        let raw = typeof chunk === "string" ? chunk : chunk.toString("utf8");
        if (pendingEsc) {
          if (escTimer) { clearTimeout(escTimer); escTimer = null; }
          pendingEsc = false;
          raw = "\x1b" + raw;
        }
        // 孤立 ESC 延迟 35ms 以区分方向键拆包
        if (raw === "\x1b") {
          pendingEsc = true;
          escTimer = setTimeout(() => {
            pendingEsc = false;
            escTimer = null;
            handleToken("\x1b");
          }, 35);
          return;
        }
        for (const tok of tokenizeRawInput(raw)) {
          if (handleToken(tok)) return;
        }
      };

      process.stdout.write(ANSI.hideCursor);
      render(true);
      stdin.resume();
      try { stdin.setRawMode(true); } catch { /* ignore */ }
      stdin.on("data", onData);
    });
  }

  private async selectMenuFallback<T>(opts: SelectMenuOptions<T>): Promise<SelectMenuResult<T>> {
    for (const h of opts.headerLines ?? []) this.println(h);
    if (opts.items.length === 0) {
      this.println(`  ${opts.emptyMessage ?? "暂无可选项"}`);
    } else {
      opts.items.forEach((item, i) => {
        const star = item.marked ? " ★" : "";
        const detail = item.detail ? `  ${item.detail}` : "";
        this.println(`  [${i + 1}] ${item.label}${detail}${star}`);
      });
    }
    for (const f of opts.footerLines ?? []) this.println(f);

    const defIdx = opts.items.length > 0
      ? Math.max(0, Math.min(opts.initialIndex ?? 0, opts.items.length - 1))
      : 0;
    const raw = (await this.ask("请选择 (回车默认, 0 返回)")).trim();
    if (raw === "" && opts.items.length > 0) {
      const item = opts.items[defIdx]!;
      return { kind: "select", index: defIdx, item, value: item.value };
    }
    if (raw === "0" || raw.toUpperCase() === "Q") {
      return { kind: "cancel" };
    }
    const num = Number.parseInt(raw, 10);
    if (!Number.isNaN(num) && num >= 1 && num <= opts.items.length) {
      const item = opts.items[num - 1]!;
      return { kind: "select", index: num - 1, item, value: item.value };
    }
    if (raw.length === 1 && opts.hotkeys) {
      const upper = raw.toUpperCase();
      for (const [k, action] of Object.entries(opts.hotkeys)) {
        if (k.toUpperCase() === upper) {
          const item = opts.items[defIdx];
          return { kind: "hotkey", key: upper, action, index: defIdx, ...(item ? { item, value: item.value } : {}) };
        }
      }
    }
    return { kind: "cancel" };
  }

  /** 在启动交互子进程（如 codex login / cdock pair --qr）前释放 readline 对 stdin 的独占 */
  suspend(): void {
    if (this.rl) {
      this.rl.close();
      this.rl = null;
    }
  }

  close(): void {
    this.suspend();
  }
}
