import { existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SWITCH_VERSION } from "../packages/switch/src/version";

const here = dirname(fileURLToPath(import.meta.url));
const srcRoot = resolve(here, "..");
const distDir = join(srcRoot, "dist");
mkdirSync(distDir, { recursive: true });

const targetFlagIdx = process.argv.indexOf("--target");
const target = targetFlagIdx >= 0 ? process.argv[targetFlagIdx + 1] : undefined;
const outFlagIdx = process.argv.indexOf("--outfile");
const explicitOut = outFlagIdx >= 0 ? process.argv[outFlagIdx + 1] : undefined;

const isWinTarget = target ? target.includes("windows") : process.platform === "win32";
const defaultOut = join(distDir, isWinTarget ? "agent-switch.exe" : "agent-switch");
const outfile = explicitOut ? resolve(explicitOut) : defaultOut;
mkdirSync(dirname(outfile), { recursive: true });

const cmd = [
  process.execPath,
  "build",
  "--compile",
  join(srcRoot, "packages", "switch", "src", "main.ts"),
  "--outfile",
  outfile,
];
if (target) {
  cmd.push("--target", target);
}

console.log(`[build] Compiling Agent Switch ${SWITCH_VERSION} -> ${outfile}`);
const proc = Bun.spawnSync(cmd, {
  cwd: srcRoot,
  stdout: "inherit",
  stderr: "inherit",
});

if (proc.exitCode !== 0 || !existsSync(outfile)) {
  console.error(`[build] Failed with exit code ${proc.exitCode}`);
  process.exit(proc.exitCode || 1);
}

const sizeMiB = (statSync(outfile).size / (1024 * 1024)).toFixed(2);
console.log(`[build] Done: ${outfile} (${sizeMiB} MiB)`);
