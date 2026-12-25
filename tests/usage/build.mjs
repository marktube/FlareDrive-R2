import { build } from "esbuild";
import path from "node:path";
import fs from "node:fs";
const stub = { name:"stub-usage", setup(b){ b.onResolve({filter:/^@\/functions\/api\/usage$/}, a => fs.existsSync(path.join(root,"functions/api/usage.ts")) ? null : {path:"usage-stub", namespace:"stub"}); b.onLoad({filter:/.*/, namespace:"stub"}, () => ({contents:"const r=()=>new Response(\"no route\",{status:404}); export const onRequestGet=r, onRequestPost=r;", loader:"js"})); } };
const [rootArg = "../..", out = "worker.bundle.mjs"] = process.argv.slice(2);
const root = path.resolve(rootArg);
await build({
  entryPoints: [path.resolve("worker-entry.ts")],
  outfile: path.resolve(out), bundle: true, format: "esm", platform: "neutral", target: "es2022",
  mainFields: ["module", "main"], conditions: ["workerd", "worker", "browser"],
  alias: { "@": root }, logLevel: "error", plugins: [stub], external: [],
});
