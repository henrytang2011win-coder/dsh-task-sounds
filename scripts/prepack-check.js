/**
 * Pre-publish health check for dsh-task-sounds.
 * Verifies the pieces DSH's loader depends on, so a broken publish is caught
 * before it reaches the registry:
 *   - host half exports `apply`
 *   - client half registers via window.__ModuleLoader__.load with the package id
 *   - cordis.patch.yml contains the plain insert row the bundle layer needs
 *   - package.json declares dsh.bundle.patch and dsh.client.platform
 */
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = fileURLToPath(new URL("..", import.meta.url));
const fail = (message) => {
	console.error(`prepack-check: FAIL — ${message}`);
	process.exit(1);
};
const ok = (message) => console.log(`prepack-check: ok — ${message}`);

const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

// 1. package.json declarations
if (pkg.name !== "dsh-task-sounds") fail(`expected name dsh-task-sounds, got ${pkg.name}`);
if (!pkg.dsh || !pkg.dsh.bundle || pkg.dsh.bundle.patch !== "./cordis.patch.yml") {
	fail("dsh.bundle.patch must be './cordis.patch.yml'");
}
if (!pkg.dsh.client || pkg.dsh.client.platform !== "web") fail("dsh.client.platform must be 'web'");
if (!pkg.exports || pkg.exports["./client"] !== "./client/client.js") {
	fail("exports['./client'] must point at ./client/client.js");
}
ok("package.json declarations");

// 2. host half
const host = readFileSync(join(root, "lib/index.js"), "utf8");
if (!/export\s+function\s+apply/.test(host)) fail("lib/index.js must export apply()");
ok("lib/index.js exports apply");

// 3. client half
const client = readFileSync(join(root, "client/client.js"), "utf8");
if (!client.includes('window.__ModuleLoader__.load')) fail("client/client.js must call window.__ModuleLoader__.load");
if (!client.includes('id: "dsh-task-sounds"')) fail("client bundle must register id 'dsh-task-sounds'");
ok("client/client.js registers the bundle");

// 4. bundle patch (plain insert only — hot-mount compatible)
const patch = readFileSync(join(root, "cordis.patch.yml"), "utf8");
if (!patch.includes("- insert:")) fail("cordis.patch.yml must contain a plain insert list");
if (!patch.includes("id: dsh-task-sounds") || !patch.includes("name: 'dsh-task-sounds'")) {
	fail("cordis.patch.yml must insert id dsh-task-sounds / name 'dsh-task-sounds'");
}
ok("cordis.patch.yml plain insert");

// 5. referenced files exist
for (const rel of ["lib/index.js", "client/client.js", "cordis.patch.yml", "LICENSE", "README.md"]) {
	if (!existsSync(join(root, rel))) fail(`missing ${rel}`);
}
ok("all shipped files present");
console.log("prepack-check: PASS");
