#!/usr/bin/env node
// Builds both versions of the mod from src/:
//   dist/dev/ultimate-tod/      Dev build: testing tools (Skip 2 Weeks, Finish Now, Run Cycle Now, Wipe All)
//   dist/release/ultimate-tod/  Release build: what players get; every @dev-start ... @dev-end block removed
//   dist/ultimate-tod-<version>.zip  the Release build's files (manifest.json at the top), for a GitHub release
// Usage: node scripts/build.js
"use strict";
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const root = path.join(__dirname, "..");
const src = fs.readFileSync(path.join(root, "src/index.js"), "utf8");
const manifest = JSON.parse(fs.readFileSync(path.join(root, "src/manifest.json"), "utf8"));
const FLAG = "const DEV = true; // @build-flag";
if (!src.includes(FLAG)) throw new Error("build flag line not found in src/index.js");

function stripDev(code) {
  const out = [];
  let depth = 0;
  for (const line of code.split("\n")) {
    const t = line.trim();
    if (t === "// @dev-start") { if (depth) throw new Error("nested @dev-start"); depth = 1; continue; }
    if (t === "// @dev-end") { if (!depth) throw new Error("@dev-end without @dev-start"); depth = 0; continue; }
    if (!depth) out.push(line);
  }
  if (depth) throw new Error("unclosed @dev-start");
  return out.join("\n");
}

const release = stripDev(src).replace(FLAG, "const DEV = false;");
for (const word of ["@dev-", "completeZone", "wipeTod", "wipeAsk", "Testing (Dev build)", "Run Development Cycle Now"]) {
  if (release.includes(word)) throw new Error("release build still contains " + JSON.stringify(word));
}

function write(dir, code, man) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "index.js"), code);
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(man, null, 2) + "\n");
  execFileSync(process.execPath, ["--check", path.join(dir, "index.js")]);
}

const dist = path.join(root, "dist");
write(path.join(dist, "dev", manifest.id), src, Object.assign({}, manifest, { name: manifest.name + " (Dev)", version: manifest.version + "-dev" }));
write(path.join(dist, "release", manifest.id), release, manifest);

const zip = path.join(dist, manifest.id + "-" + manifest.version + ".zip");
fs.rmSync(zip, { force: true });
// Railyard needs manifest.json at the top of the zip, not inside a folder.
execFileSync("zip", ["-qrX", zip, "."], { cwd: path.join(dist, "release", manifest.id) });
const sha = require("crypto").createHash("sha256").update(fs.readFileSync(zip)).digest("hex");
fs.writeFileSync(zip + ".sha256", sha + "  " + path.basename(zip) + "\n");

const kb = (f) => Math.round(fs.statSync(f).size / 1024) + " KB";
console.log("dev:     dist/dev/" + manifest.id + " (" + kb(path.join(dist, "dev", manifest.id, "index.js")) + ")");
console.log("release: dist/release/" + manifest.id + " (" + kb(path.join(dist, "release", manifest.id, "index.js")) + ")");
console.log("zip:     " + path.relative(root, zip) + " (" + kb(zip) + ")  sha256 " + sha.slice(0, 12) + "…");
