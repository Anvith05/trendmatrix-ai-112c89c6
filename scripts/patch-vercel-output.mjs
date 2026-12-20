// Post-build tweak for Vercel's Build Output API.
//
// The Nitro "vercel" preset writes functions to .vercel/output/functions/*.
// Long operations (the agent scan hits Yahoo ~60x and calls an LLM) need more
// than the default function duration, so bump each function's maxDuration.
//
// No-op when the build is not targeting Vercel (e.g. Lovable/Cloudflare).
import { readFileSync, writeFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";

const OUTPUT = ".vercel/output/functions";
const MAX_DURATION = 300; // seconds — allowed on Hobby with Fluid Compute

if (!existsSync(OUTPUT)) {
  console.log("[patch-vercel-output] no .vercel/output/functions — skipping");
  process.exit(0);
}

let patched = 0;
for (const entry of readdirSync(OUTPUT)) {
  const cfgPath = join(OUTPUT, entry, ".vc-config.json");
  if (!existsSync(cfgPath)) continue;
  try {
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
    if ((cfg.maxDuration ?? 0) < MAX_DURATION) {
      cfg.maxDuration = MAX_DURATION;
      writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
      patched++;
    }
  } catch (e) {
    console.warn(`[patch-vercel-output] could not patch ${cfgPath}: ${e}`);
  }
}
console.log(`[patch-vercel-output] patched ${patched} function(s) to maxDuration=${MAX_DURATION}s`);
