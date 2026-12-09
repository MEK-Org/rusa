import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { QUICKSTART_MIN_FLUTTER_VERSION } from "../commands/quickstart-doctor.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const packageRoot = join(__dirname, "..", "..");
const repoRoot = join(packageRoot, "..", "..");
const read = (path: string) => readFileSync(path, "utf8");

function match(text: string, pattern: RegExp, source: string): string {
  const found = pattern.exec(text);
  if (!found) throw new Error(`no Flutter version found in ${source}`);
  return found[1];
}

// The dashboard's Flutter SDK is pinned in several places that different
// builders read (#1385): hosted CI, the container image, FVM users, the pub
// solver floor and the quickstart preflight. They drift silently, because each
// builder only reads its own pin, so they are kept equal here.
describe("dashboard Flutter SDK pins", () => {
  it("name the same Flutter release on every build path", () => {
    const pins = {
      "flutter-dashboard.yml": match(
        read(join(repoRoot, ".github", "workflows", "flutter-dashboard.yml")),
        /flutter-version:\s*["']?([\d.]+)/,
        "flutter-dashboard.yml"
      ),
      Dockerfile: match(
        read(join(repoRoot, "Dockerfile")),
        /--branch\s+([\d.]+)\s+\S*flutter/,
        "Dockerfile"
      ),
      ".fvmrc": (
        JSON.parse(read(join(packageRoot, "flutter_dashboard", ".fvmrc"))) as { flutter: string }
      ).flutter,
      "pubspec.yaml floor": match(
        read(join(packageRoot, "flutter_dashboard", "pubspec.yaml")),
        /^\s+flutter:\s*["']>=([\d.]+)["']/m,
        "pubspec.yaml"
      ),
      "quickstart doctor minimum": QUICKSTART_MIN_FLUTTER_VERSION,
    };
    const expected = pins["flutter-dashboard.yml"];
    expect(pins).toEqual(Object.fromEntries(Object.keys(pins).map((name) => [name, expected])));
  });
});
