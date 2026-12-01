import { readFileSync, writeFileSync } from "node:fs";

/**
 * dsh combo-query tolerance patch (Task 18 incident fix).
 *
 * dsh's /plugins combo resource lookup is byte-exact (`pathname+search` is the
 * responses map key). The public gateway routes browser requests via an
 * `XTransformPort` query param, and dynamic `import()` URLs can inherit that
 * param (from import.meta.url), so the extra param made every individually
 * loaded plugin chunk miss the map and 404 → the HARNESS error screen
 * "Failed to load plugins". The patch strips the gateway param before lookup.
 *
 * Any dsh (re)install overwrites the package — run this after npm install.
 * Idempotent: skips when the marker is present, no-ops when the file is gone.
 */
export const DSH_COMBO_FILE =
  "/home/z/.npm-global/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-modules/lib/index.js";
export const DSH_COMBO_PATCH_MARKER = "dsh-ha-patch (Task 18)";

const DSH_COMBO_OLD =
  "const resourceUrl = `${requestUrl.pathname}${requestUrl.search}`;";

export function applyDshComboPatch(): "applied" | "present" | "absent" | "incompatible" | "failed" {
  try {
    let src: string;
    try {
      src = readFileSync(DSH_COMBO_FILE, "utf8");
    } catch {
      return "absent"; // dsh not installed
    }
    if (src.includes(DSH_COMBO_PATCH_MARKER)) return "present";
    if (!src.includes(DSH_COMBO_OLD)) return "incompatible";
    const patched = [
      `/* ${DSH_COMBO_PATCH_MARKER}: gateway XTransformPort routing param must`,
      "   never leak into the byte-exact combo lookup (see worklog Task 18). */",
      "const __rawSearch = requestUrl.search;",
      'const __cleanParts = __rawSearch.replace(/^\\?/, "").split("&").filter((part) => part !== "" && !part.startsWith("XTransformPort="));',
      'const resourceUrl = `${requestUrl.pathname}${__cleanParts.length > 0 ? `?${__cleanParts.join("&")}` : ""}`;',
    ].join("\n\t\t\t");
    writeFileSync(DSH_COMBO_FILE, src.replace(DSH_COMBO_OLD, patched));
    return "applied";
  } catch {
    return "failed";
  }
}
