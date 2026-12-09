import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const __dirname = dirname(fileURLToPath(import.meta.url));
const dashboardLib = join(__dirname, "..", "..", "flutter_dashboard", "lib");

function dartFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return dartFiles(path);
    return entry.name.endsWith(".dart") ? [path] : [];
  });
}

// The release dashboard ships a dart2wasm build (#1385). dart2wasm defines
// none of `dart.library.html`, `dart.library.js` or `dart.library.js_util`, so a
// conditional import keyed on one of them silently selects the stub/io variant
// in the Wasm app: the browser loads main.dart.wasm and then throws from the
// stub (`Unsupported operation: platformInit`). `dart.library.js_interop` is
// defined by both web compilers and by neither the VM nor native builds.
describe("dashboard conditional imports", () => {
  it("select web implementations with dart.library.js_interop, which dart2wasm defines", () => {
    const offenders = dartFiles(dashboardLib)
      .filter((path) =>
        /\bif\s*\(\s*dart\.library\.(?:html|js|js_util)\s*\)/.test(readFileSync(path, "utf8"))
      )
      .map((path) => relative(dashboardLib, path));
    expect(offenders).toEqual([]);
  });
});
