// Bundle each tests/*.test.ts with esbuild ('obsidian' replaced by a stub)
// and run the bundles with Node's built-in test runner.
import esbuild from "esbuild";
import { readdirSync, mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { spawnSync } from "child_process";

const outdir = mkdtempSync(join(tmpdir(), "gcal-sync-tests-"));
const entryPoints = readdirSync("tests").filter(f => f.endsWith(".test.ts")).map(f => join("tests", f));
await esbuild.build({
	entryPoints,
	outdir,
	bundle: true,
	platform: "node",
	format: "cjs",
	external: ["googleapis"],
	alias: { obsidian: "./tests/obsidian-stub.ts" },
	logLevel: "error",
});
const files = readdirSync(outdir).filter(f => f.endsWith(".js")).map(f => join(outdir, f));
const r = spawnSync(process.execPath, ["--test", ...files], { stdio: "inherit" });
process.exit(r.status ?? 1);
