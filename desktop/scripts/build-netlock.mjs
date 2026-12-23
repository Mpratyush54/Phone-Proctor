#!/usr/bin/env node
/**
 * Builds the network-lock service and places it where the Tauri bundler expects a sidecar
 * (src-tauri/binaries/netlock-service-<target triple>[.exe]); `tauri build --config
 * src-tauri/tauri.netlock.conf.json` then installs it beside the app and registers it.
 *
 *   node scripts/build-netlock.mjs [--target <triple>]
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const i = process.argv.indexOf("--target");
const target = i > 0 ? process.argv[i + 1] : /host: (\S+)/.exec(execFileSync("rustc", ["-vV"], { encoding: "utf8" }))[1];
const exe = target.includes("windows") ? ".exe" : "";
// Windows: .cargo/config.toml links the static C runtime, so the service needs no VC++ redistributable.
execFileSync("cargo", ["build", "--release", "-p", "pp-netlock", "--bin", "netlock-service", "--target", target], { cwd: root, stdio: "inherit" });
mkdirSync(join(root, "src-tauri", "binaries"), { recursive: true });
copyFileSync(join(root, "target", target, "release", `netlock-service${exe}`), join(root, "src-tauri", "binaries", `netlock-service-${target}${exe}`));
console.log(`netlock-service for ${target} ready`);
