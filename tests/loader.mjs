import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";

// Run the production TypeScript with a local D1 binding and no extra test dependency.
export async function resolve(specifier, context, nextResolve) {
  if (specifier === "cloudflare:workers") return { url: new URL("./d1.mjs", import.meta.url).href, shortCircuit: true };
  if (specifier.startsWith(".") && context.parentURL?.endsWith(".ts")) {
    for (const suffix of [".ts", "/index.ts"]) {
      try { return await nextResolve(specifier + suffix, context); } catch (error) { if (error.code !== "ERR_MODULE_NOT_FOUND") throw error; }
    }
  }
  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  if (url.endsWith(".ts")) return { format: "module", source: stripTypeScriptTypes(await readFile(new URL(url), "utf8")), shortCircuit: true };
  return nextLoad(url, context);
}
