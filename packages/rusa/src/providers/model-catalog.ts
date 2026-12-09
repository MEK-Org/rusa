import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Type } from "@google/genai";
import { parse as parseToml } from "smol-toml";
import { generateGeminiContent } from "../observability/gemini-usage.js";
import { extractGeminiText, getGeminiClient } from "../understanding/gemini-utils.js";
import { parseCodexModel } from "./reasoning-effort.js";

/**
 * One model as presented by a provider and as identified underneath that
 * presentation. These are deliberately separate: equality is valid (Codex),
 * but must never be assumed (agy and Kimi).
 */
export interface ModelEntry {
  displayLabel: string;
  identifier: string;
  /**
   * Whether this model entry is passable as a model pin (CLI `--model` value).
   * True for concrete models; false for quota-group headers/labels
   * (e.g. agy's "Gemini Flash" / "Gemini Pro"). Defaults to true when omitted.
   */
  passable?: boolean;
  /**
   * Allowed reasoning efforts for this specific model, if it exposes a discrete
   * set of supported effort levels.
   */
  efforts?: string[];
}

export type ModelCommandLineField = keyof ModelEntry;

/** Antigravity accepts only Gemini-family model pins in this mesh. */
export function isAntigravityGeminiModel(model: string): boolean {
  return /^gemini(?:[\s._-]|$)/i.test(model.trim());
}

export interface ProviderModelDescriptor {
  provider: string;
  /** The ModelEntry field this provider's CLI accepts for `--model`. */
  commandLineField: ModelCommandLineField;
  extractionGuidance: string;
}

// Source: antigravity.ts's class documentation: agy accepts display names such
// as "Gemini 3.1 Pro (High)", including the effort qualifier.
const antigravityDescriptor: ProviderModelDescriptor = {
  provider: "antigravity",
  commandLineField: "displayLabel",
  extractionGuidance:
    "agy accepts the complete display label, including parenthesized effort qualifiers. Preserve that label exactly; record a distinct underlying identifier only when the raw input supplies one. In the /usage 'Models & Quota' panel, quota group header names (such as 'Gemini Flash' or 'Gemini Pro') under 'Models within this group:' are quota group labels, not passable models — mark them with passable: false. Mark actual tiered models (such as 'Gemini 3.7 Flash (High)', 'Gemini 3.1 Pro (High)') with passable: true.",
};

export const PROVIDER_MODEL_DESCRIPTORS: Readonly<Record<string, ProviderModelDescriptor>> = {
  // Source: Operator's investigation in ISSUE_NUM: Codex /model prints passable model ids.
  codex: {
    provider: "codex",
    commandLineField: "identifier",
    extractionGuidance:
      "Codex displays its passable model slug (e.g. 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.5') in the 'Select Model and Effort' menu panel. Do not extract model names from the banner status line or '/model to change' header line. Only extract models listed in the selectable menu panel. If no model selection menu is present, return an empty entries list. Omit UI annotations such as '(current)' and reasoning effort qualifiers such as 'medium', 'low', 'high', 'extra-high'. Copy the plain model slug into both fields. Mark concrete models with passable: true.",
  },
  // Source: Operator's investigation in ISSUE_NUM: Claude displays friendly aliases while
  // the corresponding passable values are claude-* identifiers.
  claude: {
    provider: "claude",
    commandLineField: "identifier",
    extractionGuidance:
      "Claude displays friendly labels and descriptions. Map each selectable non-default model to the corresponding full claude-* identifier when the raw input supplies it (e.g. 'Claude Opus 4.8' maps to 'claude-opus-4-8', replacing periods with hyphens). Mark concrete models with passable: true.",
  },
  // Source: antigravity.ts's class documentation: agy accepts display names such
  // as "Gemini 3.1 Pro (High)", including the effort qualifier.
  antigravity: antigravityDescriptor,
  // Provider configs commonly use the binary name as the provider key.
  agy: antigravityDescriptor,
  // Source: Operator's investigation in ISSUE_NUM: Kimi accepts config keys such as
  // kimi-code rather than display strings such as "K2.7 Coding".
  kimi: {
    provider: "kimi",
    commandLineField: "identifier",
    extractionGuidance:
      "Kimi accepts the config key, not its friendly display string. Only emit entries when both are supplied by the raw input. Mark concrete models with passable: true.",
  },
};

export type ModelCatalogExtraction =
  | { status: "known"; entries: ModelEntry[] }
  | { status: "unknown"; entries: []; message: string };

/**
 * LLM-only extraction seam for vendor enumeration output . Code consumes
 * the structured fields returned by Gemini and never regex/substrings the TUI.
 */
export async function extractModelCatalog(
  rawOutput: string,
  descriptor: ProviderModelDescriptor,
  geminiApiKey?: string
): Promise<ModelCatalogExtraction> {
  const apiKey = geminiApiKey?.trim();
  if (!apiKey) {
    return {
      status: "unknown",
      entries: [],
      message: "no geminiApiKey configured for LLM model catalog parsing",
    };
  }

  // Guard against panel-less captures that contain only the startup banner/status line.
  // Note: Keep regex in sync with buildCodexModelTmuxScript panel detection markers in model-scrape.ts
  if (
    descriptor.provider === "codex" &&
    /(?:model\s*:\s*[^\n]+\/model to change|OpenAI Codex|Welcome to Codex)/i.test(rawOutput) &&
    !/(?:Select Model|Select a model|Select model and effort|[0-9]+\.\s*gpt-)/i.test(rawOutput)
  ) {
    return {
      status: "unknown",
      entries: [],
      message:
        "codex screen capture contains banner status line but no model selection panel rendered",
    };
  }

  try {
    const client = getGeminiClient(apiKey);
    const response = await generateGeminiContent(client, "model_catalog_parse", {
      model: "gemini-3.5-flash-lite",
      contents: `Extract the model catalog for provider '${descriptor.provider}' from this raw enumeration output:\n\n${rawOutput}`,
      config: {
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            entries: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  displayLabel: { type: Type.STRING },
                  identifier: { type: Type.STRING },
                  passable: {
                    type: Type.BOOLEAN,
                    description:
                      "Whether this entry is a passable model pin (true) or a quota group header/label that is not a valid model pin (false).",
                  },
                },
                required: ["displayLabel", "identifier"],
              },
            },
          },
          required: ["entries"],
        },
        systemInstruction:
          "You are a precise model-catalog parser. Return only models grounded in the raw input; never invent or infer an identifier that is not present. " +
          "For each entry, set 'passable' to true if it is a concrete selectable model, or false if it is a quota-group header or non-passable label. " +
          descriptor.extractionGuidance,
      },
    });
    const parsed = JSON.parse(await extractGeminiText(response)) as { entries?: unknown };
    if (!Array.isArray(parsed.entries)) {
      throw new Error("structured response omitted entries");
    }
    const entries = parsed.entries
      .filter(
        (entry): entry is ModelEntry =>
          typeof entry === "object" &&
          entry !== null &&
          typeof (entry as ModelEntry).displayLabel === "string" &&
          typeof (entry as ModelEntry).identifier === "string"
      )
      .map((entry) => ({
        displayLabel: entry.displayLabel,
        identifier: entry.identifier,
        ...(typeof (entry as { passable?: unknown }).passable === "boolean"
          ? { passable: (entry as { passable: boolean }).passable }
          : {}),
      }));
    return { status: "known", entries };
  } catch (err) {
    return {
      status: "unknown",
      entries: [],
      message: `LLM model catalog parsing failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export interface ModelScrapeStore {
  recordRaw(opts: { provider: string; scrapedAt: string; rawOutput: string }): string;
  recordParsed(id: string, models: readonly ModelEntry[]): void;
  recordParseError(id: string, error: unknown): void;
  getLatestForProvider?(
    provider: string
  ): { scrapedAt: string; parsedModels: readonly ModelEntry[] | null } | null;
  getLatestParsedForProvider?(
    provider: string
  ): { scrapedAt: string; parsedModels: readonly ModelEntry[] | null } | null;
}

/**
 * Persist raw screen output and parsed model entries following the quota scrape pattern (ISSUE_NUM, ISSUE_NUM).
 * Records raw output before LLM extraction, updates DB on success/failure, and syncs in-memory catalog on success.
 */
export async function recordAndExtractModelCatalog(opts: {
  provider: string;
  rawOutput: string;
  scrapedAt?: string;
  descriptor?: ProviderModelDescriptor;
  geminiApiKey?: string;
  scrapeStore?: ModelScrapeStore;
}): Promise<ModelCatalogExtraction> {
  const scrapedAt = opts.scrapedAt ?? new Date().toISOString();
  let id: string | undefined;
  try {
    id = opts.scrapeStore?.recordRaw({
      provider: opts.provider,
      scrapedAt,
      rawOutput: opts.rawOutput,
    });
  } catch (err) {
    console.warn(
      `[model-catalog] failed to record raw model scrape for ${opts.provider}: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  const descriptor = opts.descriptor ?? PROVIDER_MODEL_DESCRIPTORS[opts.provider];
  if (!descriptor) {
    const message = `no provider model descriptor configured for "${opts.provider}"`;
    if (id && opts.scrapeStore) {
      try {
        opts.scrapeStore.recordParseError(id, new Error(message));
      } catch {
        /* best effort */
      }
    }
    return {
      status: "unknown",
      entries: [],
      message,
    };
  }

  try {
    const result = await extractModelCatalog(opts.rawOutput, descriptor, opts.geminiApiKey);
    const normalized =
      result.status === "known" ? normalizeModelEntries(opts.provider, result.entries) : [];
    if (result.status === "known" && normalized.length > 0) {
      if (id && opts.scrapeStore) {
        try {
          opts.scrapeStore.recordParsed(id, result.entries);
        } catch {
          /* best effort */
        }
      }
      setProviderModelCatalog(opts.provider, normalized);
      return result;
    } else {
      const message =
        result.status === "unknown"
          ? result.message
          : `no models parsed from ${opts.provider} output`;
      if (id && opts.scrapeStore) {
        try {
          opts.scrapeStore.recordParseError(id, new Error(message));
        } catch {
          /* best effort */
        }
      }
      return {
        status: "unknown",
        entries: [],
        message,
      };
    }
  } catch (err) {
    if (id && opts.scrapeStore) {
      try {
        opts.scrapeStore.recordParseError(id, err);
      } catch {
        /* best effort */
      }
    }
    throw err;
  }
}

const catalogs = new Map<string, readonly ModelEntry[]>();

/** Lowercases a slug; an identifier containing whitespace is a display label. */
function slugCase(identifier: string): string {
  return /\s/.test(identifier) ? identifier : identifier.toLowerCase();
}

/**
 * Known non-effort parenthesized UI tags that the Codex `/model` picker can
 * append after a slug (e.g. `gpt-5.5 (current)`). Bounded so an arbitrary
 * parenthesized word like `GPT-6.1 (Terra)` is never stripped to a shorter id.
 */
const CODEX_UI_ANNOTATION_PATTERN = /^\((?:current|default|latest)\)$/i;

/**
 * The full catalog slug for a scraped Codex identifier, or undefined when the
 * row is unparseable.
 *
 * #1395: the /model picker can render a spaced display label ("GPT-6.1 Terra")
 * where sibling rows are hyphenated slugs. `parseCodexModel` alone truncates
 * that label at its first space, yielding "gpt-6.1" — a shorter identifier
 * that names a different model or none, yet still passes pin validation. Only
 * a recognized effort qualifier ("gpt-6.2-sol medium") or a known parenthesized
 * UI annotation ("gpt-5.5 (current)") may be stripped from a slug; any other
 * spaced remainder means the row is presentation text whose true slug the
 * panel never showed, and the row is dropped rather than guessed at.
 */
function codexCatalogSlug(identifier: string): string | undefined {
  const trimmed = identifier.trim();
  const parsed = parseCodexModel(trimmed);
  const base = parsed.model ?? trimmed;
  const remainder = trimmed.slice(base.length).trim();
  if (
    remainder &&
    parsed.reasoningEffort === undefined &&
    !CODEX_UI_ANNOTATION_PATTERN.test(remainder)
  ) {
    return undefined;
  }
  const slug = base.toLowerCase();
  return slug.length > 0 && !/\s/.test(slug) ? slug : undefined;
}

/**
 * Normalizes model entries for a provider if necessary.
 * For Codex, entries that include reasoning effort suffixes (e.g. 'gpt-5.6-sol medium')
 * are normalized to their base model identifier and display label ('gpt-5.6-sol').
 * Entries whose identifier is a spaced display label rather than a slug are
 * dropped (#1395).
 *
 * Model names are case-insensitive (#974). Identifiers are stored lowercase
 * where the provider's native launch value is lowercase by construction:
 * Codex slugs, `agy models` slugs and claude-* ids. That gives one spelling per
 * model, whichever source or presentation produced it. The Codex models cache
 * shows why: its `slug` ('gpt-5.6-sol') is the `--model` value and
 * `display_name` ('GPT-5.6-Sol') is presentation, and a /model picker that
 * renders display names hands the TUI fallback the capitalized form. Recorded
 * rows pass through here on restore, so earlier capitalized scrapes are
 * canonicalized without rewriting them.
 *
 * Spelling is kept where the launch value is not a slug: a Kimi identifier is
 * a key the operator chose in config.toml, and an agy or Claude identifier
 * containing whitespace is a display label, which launches as written. Display
 * labels keep their casing.
 */
export function normalizeModelEntries(
  provider: string,
  entries: readonly ModelEntry[]
): ModelEntry[] {
  if (provider === "codex") {
    const seen = new Set<string>();
    const normalized: ModelEntry[] = [];
    for (const entry of entries) {
      const slug = codexCatalogSlug(entry.identifier);
      if (slug === undefined) continue;
      if (!seen.has(slug)) {
        seen.add(slug);
        normalized.push({
          identifier: slug,
          displayLabel: slug,
          ...(entry.passable !== undefined ? { passable: entry.passable } : {}),
        });
      }
    }
    return normalized;
  }
  if (provider === "agy" || provider === "antigravity") {
    const AGY_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
    const baseModels = new Map<string, ModelEntry>();

    for (const entry of entries) {
      if (!isAntigravityGeminiModel(entry.identifier)) {
        continue;
      }
      let parsedBase = entry.identifier;
      let parsedEffort: string | undefined;

      const slugRe = new RegExp(`-(${AGY_EFFORTS.join("|")})$`, "i");
      const match = entry.identifier.match(slugRe);
      if (match) {
        parsedBase = entry.identifier.replace(slugRe, "").trim();
        parsedEffort = match[1].toLowerCase();
      }
      parsedBase = slugCase(parsedBase);

      let parsedDisplay = entry.displayLabel;
      const displayRe = new RegExp(`\\s*\\((${AGY_EFFORTS.join("|")})\\)$`, "i");
      const displayMatch = entry.displayLabel.match(displayRe);
      if (displayMatch) {
        parsedDisplay = entry.displayLabel.replace(displayRe, "").trim();
        if (!parsedEffort) parsedEffort = displayMatch[1].toLowerCase();
      }

      let existing = baseModels.get(parsedBase);
      if (!existing) {
        existing = {
          identifier: parsedBase,
          displayLabel: parsedDisplay,
          ...(entry.passable !== undefined ? { passable: entry.passable } : {}),
          efforts: [],
        };
        baseModels.set(parsedBase, existing);
      } else {
        if (entry.passable !== undefined) existing.passable = entry.passable;
      }

      if (parsedEffort && existing.efforts && !existing.efforts.includes(parsedEffort)) {
        existing.efforts.push(parsedEffort);
      }
    }
    return Array.from(baseModels.values());
  }
  if (provider === "claude") {
    return entries.map((entry) => ({ ...entry, identifier: slugCase(entry.identifier) }));
  }
  return [...entries];
}

/** Host-enumeration seam for a later slice. An absent provider is unknown. */
export function setProviderModelCatalog(provider: string, entries: readonly ModelEntry[]): void {
  catalogs.set(provider, normalizeModelEntries(provider, entries));
}

export function clearProviderModelCatalog(provider?: string): void {
  if (provider) {
    catalogs.delete(provider);
    if (provider === "agy") catalogs.delete("antigravity");
    if (provider === "antigravity") catalogs.delete("agy");
  } else {
    catalogs.clear();
  }
}

export function getProviderModelCatalog(provider: string): readonly ModelEntry[] | undefined {
  const entries =
    catalogs.get(provider) ??
    (provider === "agy"
      ? catalogs.get("antigravity")
      : provider === "antigravity"
        ? catalogs.get("agy")
        : undefined);
  return entries ? [...entries] : undefined;
}

export function getAllProviderModelCatalogs(): ReadonlyMap<string, readonly ModelEntry[]> {
  return new Map(catalogs);
}

/**
 * Populate in-memory catalogs from the latest model scrapes in SQLite.
 * Called at startup to restore known model inventories.
 */
export function populateModelCatalogsFromDb(repo: {
  listLatestForEachProvider(): Map<string, readonly ModelEntry[]>;
}): void {
  const latest = repo.listLatestForEachProvider();
  for (const [provider, entries] of latest) {
    setProviderModelCatalog(provider, entries);
  }
}

/**
 * Every value this provider's scraped catalog will actually accept as a
 * `--model` pin, or `undefined` when no catalog has been scraped for it.
 *
 * This is the single definition of "a model name this provider knows". It is
 * what {@link validateModelPin} quotes back on rejection and what the
 * `/halt provider:<p> model:<m>` gate validates against, so an operator can
 * never be told a name is acceptable by one and unknown by the other.
 *
 * Display labels are included alongside identifiers because `validateModelPin`
 * matches either — except for Kimi, whose CLI takes only the config key
 * (identifier) and never the friendly `display_name`, so advertising a Kimi
 * display label would offer a pin that fails to launch.
 */
export function acceptableModelPins(provider: string): readonly string[] | undefined {
  const entries = getProviderModelCatalog(provider);
  if (!entries) return undefined;
  const fields: readonly ModelCommandLineField[] =
    provider === "kimi" ? ["identifier"] : ["displayLabel", "identifier"];
  return [
    ...new Set(
      entries
        .filter((entry) => entry.passable !== false)
        .flatMap((entry) => fields.map((field) => entry[field]))
        .filter((value): value is string => typeof value === "string" && value.length > 0)
    ),
  ];
}

export type ModelPinValidation =
  /** `model` is the catalog's spelling of the field the pin matched. */
  | { status: "accepted"; model: string; efforts?: string[] }
  | { status: "unknown"; warning: string };

/**
 * Validate locally before constructing a provider. Absent and empty catalogs
 * are unknown and remain permissive until live enumeration lands.
 * Accepts both slug identifiers (e.g. gemini-3.1-pro-high) and display labels (e.g. Gemini 3.1 Pro (High)) .
 * Matching ignores case (#974). The accepted `model` is the field the pin
 * matched, in the catalog's spelling, so a case variant launches what the exact
 * spelling would. Which field launches is unchanged: an identifier pin launches
 * the identifier and a display-label pin launches the display label.
 *
 * The `/halt provider:<p> model:<m>` gate shares this function's vocabulary via
 * {@link acceptableModelPins} but deliberately *refuses* on an absent or empty
 * catalog rather than allowing it through. The asymmetry is intended: a pin that
 * turns out wrong fails one launch loudly, whereas a halt that turns out wrong
 * silently disarms the brake and then blocks the corrected command.
 */
export function validateModelPin(provider: string, pin: string): ModelPinValidation {
  const descriptor = PROVIDER_MODEL_DESCRIPTORS[provider];
  const entries = getProviderModelCatalog(provider);
  if (!descriptor || !entries || entries.length === 0) {
    return {
      status: "unknown",
      warning: `model catalog for provider "${provider}" is unknown; allowing pin "${pin}" without validation`,
    };
  }

  const passableEntries = entries.filter((entry) => entry.passable !== false);
  // Kimi's CLI takes only the config key (identifier), never the friendly
  // display_name, so a display-label match here would accept a pin that
  // fails to launch. Every other provider keeps matching either field.
  const fields: readonly ModelCommandLineField[] =
    provider === "kimi" ? ["identifier"] : ["identifier", "displayLabel"];
  const sameName = (a: string | undefined, b: string) =>
    a !== undefined && a.toLowerCase() === b.toLowerCase();
  const resolve = (name: string, equal: (a: string, b: string) => boolean) => {
    for (const entry of passableEntries) {
      for (const field of fields) {
        const value = entry[field];
        if (typeof value === "string" && equal(value, name)) return { entry, value };
      }
    }
    return undefined;
  };

  // Exact spelling is tried first because Kimi config.toml keys are
  // case-sensitive and may differ only in case; a case variant then takes the
  // first entry it matches.
  let match = resolve(pin, (a, b) => a === b) ?? resolve(pin, sameName);
  if (!match && provider === "codex") {
    const { model: pinModel } = parseCodexModel(pin);
    if (pinModel) {
      const entry = passableEntries.find(
        (candidate) =>
          sameName(candidate.identifier, pinModel) ||
          sameName(candidate.displayLabel, pinModel) ||
          sameName(parseCodexModel(candidate.identifier).model, pinModel) ||
          sameName(parseCodexModel(candidate.displayLabel).model, pinModel)
      );
      if (entry) match = { entry, value: entry.identifier };
    }
  }
  if (!match) {
    const acceptable = acceptableModelPins(provider) ?? [];
    throw new Error(
      `model pin validation failed for provider "${provider}": rejected "${pin}"; acceptable values: ${acceptable.length > 0 ? acceptable.map((value) => `"${value}"`).join(", ") : "(none)"}`
    );
  }
  return { status: "accepted", model: match.value, efforts: match.entry.efforts };
}

/**
 * Mechanically extract ModelEntry items from Kimi's config.toml content.
 * Reads the `[models."..."]` tables and emits each config key as the only
 * accepted identifier. The Kimi CLI's `-m/--model` takes the config key
 * ("LLM model alias to use for this invocation"), never the underlying
 * `model` slug, so the bare slug is not advertised.
 */
export function extractKimiModelsFromToml(tomlContent: string): ModelEntry[] {
  try {
    const parsed = parseToml(tomlContent) as Record<string, unknown>;
    const modelsObj = parsed.models;
    if (!modelsObj || typeof modelsObj !== "object" || modelsObj === null) {
      return [];
    }
    const entries: ModelEntry[] = [];

    for (const [key, val] of Object.entries(modelsObj)) {
      if (typeof val !== "object" || val === null) continue;
      const modelVal = val as { display_name?: unknown; model?: unknown };
      const displayLabel =
        typeof modelVal.display_name === "string" && modelVal.display_name.trim()
          ? modelVal.display_name.trim()
          : key;

      entries.push({ displayLabel, identifier: key, passable: true });
    }
    return entries;
  } catch {
    return [];
  }
}

/**
 * Structural parse of `agy models` non-interactive CLI output .
 * Splits two columns: <slug> <display label>.
 */
export function parseAgyModelsOutput(raw: string): ModelEntry[] {
  const lines = raw.split("\n");
  const entries: ModelEntry[] = [];
  for (let line of lines) {
    // Strip spinner noise or ANSI/status prefixes if present
    line = line.replace(/(?:[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏\s]*Fetching available models\.{3})+/gi, "").trim();
    if (!line) continue;
    let identifier: string;
    let displayLabel: string;
    if (line.includes("\t")) {
      // Live `agy models` output separates the columns with a single tab
      const tabIdx = line.indexOf("\t");
      identifier = line.slice(0, tabIdx).trim();
      displayLabel = line.slice(tabIdx + 1).trim();
      if (identifier.includes(" ")) continue; // first column must be a slug, not prose
    } else {
      // Match "<slug>   <display label>" (two-or-more spaces)
      const match = line.match(/^([a-z0-9_.-]+)\s{2,}(.+)$/i);
      if (!match) continue;
      identifier = match[1].trim();
      displayLabel = match[2].trim();
    }
    if (identifier && displayLabel && isAntigravityGeminiModel(identifier)) {
      entries.push({ identifier, displayLabel, passable: true });
    }
  }
  return entries;
}

/**
 * Resolves the host Kimi config.toml path.
 */
export function getHostKimiConfigPath(): string | null {
  const primary = join(process.env.KIMI_CODE_HOME || join(homedir(), ".kimi-code"), "config.toml");
  if (existsSync(primary)) return primary;
  const legacy = join(homedir(), ".kimi", "config.toml");
  if (existsSync(legacy)) return legacy;
  return null;
}

/**
 * Ingests Kimi's host config.toml:
 * 1. Reads config.toml from disk
 * 2. Mechanically parses model definitions
 * 3. Persists to model_scrapes (using config.toml content as raw_output)
 * 4. Populates in-memory catalog for "kimi"
 */
export function ingestKimiHostModels(opts?: {
  configPath?: string;
  scrapeStore?: ModelScrapeStore;
}): ModelEntry[] {
  const path = opts?.configPath ?? getHostKimiConfigPath();
  if (!path || !existsSync(path)) return [];

  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch (err) {
    console.warn(
      `[model-catalog] failed to read kimi config from ${path}: ${err instanceof Error ? err.message : String(err)}`
    );
    return [];
  }

  const entries = extractKimiModelsFromToml(content);
  if (entries.length > 0) {
    const scrapedAt = new Date().toISOString();
    try {
      const id = opts?.scrapeStore?.recordRaw({
        provider: "kimi",
        scrapedAt,
        rawOutput: content,
      });
      if (id && opts?.scrapeStore) {
        opts.scrapeStore.recordParsed(id, entries);
      }
    } catch (err) {
      console.warn(
        `[model-catalog] failed to persist kimi model scrape: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    setProviderModelCatalog("kimi", entries);
  }
  return entries;
}

/**
 * The one visibility value the Codex CLI's own model picker lists.
 * Entries carrying any other value (`"hide"`) are reachable by pin but are not
 * what `/model` enumerates, so the catalog does not advertise them.
 */
export const CODEX_LISTED_VISIBILITY = "list";

/**
 * How old the Codex models cache may be and still be preferred over driving the
 * TUI. The CLI rewrites the file whenever it starts, and the daemon refreshes
 * catalogs on start and daily, so a file older than a day means the CLI has not
 * run in that window — and the TUI fallback launches the CLI, which refreshes
 * the file for the next pass. One day is therefore the point where falling back
 * both costs least and repairs the cheap source.
 */
export const CODEX_MODELS_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * How far ahead of the reader's clock a `fetched_at` may sit and still be taken
 * as a real timestamp. Writer and reader are the same host, so the only sources
 * of a future stamp are a clock correction landing between write and read, or a
 * corrupt file; a few minutes absorbs the former without letting the latter
 * grant a cache indefinite freshness while wall time catches up to it.
 */
export const CODEX_MODELS_CACHE_MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;

/**
 * Why a Codex models cache could not be used, or that it could.
 * `malformed` covers every structural problem including a missing or
 * unparseable `fetched_at`, since the freshness rule cannot be applied without
 * one. `stale` is the timestamp failing to place the file inside the trusted
 * window - too old, or implausibly far in the future. `client-mismatch` is the
 * file failing to belong to the codex that is installed now, whether because it
 * names a different client version or because no installed version could be
 * read to compare it against.
 */
export type CodexModelsCacheStatus =
  | "usable"
  | "absent"
  | "unreadable"
  | "malformed"
  | "client-mismatch"
  | "stale"
  | "empty";

export interface CodexModelsCacheRead {
  status: CodexModelsCacheStatus;
  entries: ModelEntry[];
  /** The cache's `fetched_at` as an ISO string, rendered from the parsed instant. */
  fetchedAt?: string;
  /** Bounded, path-free explanation, present on every non-usable status. */
  reason?: string;
}

/**
 * Identifier-only projection of a `models_cache.json` document.
 *
 * Two fields are read and no others: `visibility`, to take exactly the subset
 * the picker lists, and `slug`, which is the value codex accepts for `--model`.
 * A cache entry also carries `display_name`, `description`, `availability_nux`
 * and `model_messages` — vendor- and model-authored prose — and #195 settled
 * that catalog validation consumes identifiers only, so none of it is read,
 * stored or advertised. The slug is copied into both fields, which is also
 * exactly what `normalizeModelEntries` reduces a Codex entry to.
 *
 * `client_version` is read as well, but only as an identifier to compare
 * against the installed CLI - never as a claim about what the models are.
 *
 * Returns null when the content is not a cache document at all.
 */
export function extractCodexModelsFromCacheJson(
  content: string
): { fetchedAt?: string; clientVersion?: string; entries: ModelEntry[] } | null {
  let doc: unknown;
  try {
    doc = JSON.parse(content);
  } catch {
    return null;
  }
  if (typeof doc !== "object" || doc === null) return null;
  const models = (doc as { models?: unknown }).models;
  if (!Array.isArray(models)) return null;
  const rawFetchedAt = (doc as { fetched_at?: unknown }).fetched_at;
  const fetchedAt = typeof rawFetchedAt === "string" ? rawFetchedAt : undefined;
  const rawClientVersion = (doc as { client_version?: unknown }).client_version;
  const clientVersion = typeof rawClientVersion === "string" ? rawClientVersion : undefined;

  const seen = new Set<string>();
  const entries: ModelEntry[] = [];
  for (const model of models) {
    if (typeof model !== "object" || model === null) continue;
    const { slug, visibility } = model as { slug?: unknown; visibility?: unknown };
    if (visibility !== CODEX_LISTED_VISIBILITY) continue;
    if (typeof slug !== "string") continue;
    const identifier = slug.trim();
    if (!identifier || seen.has(identifier)) continue;
    seen.add(identifier);
    entries.push({ displayLabel: identifier, identifier, passable: true });
  }
  return { fetchedAt, clientVersion, entries };
}

/** Resolves the host Codex models cache path, honouring `CODEX_HOME` as codex does. */
export function getHostCodexModelsCachePath(): string {
  return join(process.env.CODEX_HOME || join(homedir(), ".codex"), "models_cache.json");
}

/**
 * Read, attribute and age-check the host Codex models cache. Every failure is a
 * named status with a bounded reason so the caller can say which stage gave up;
 * the reason never carries a filesystem path, since it ends up in
 * operator-facing logs and issue reports.
 *
 * `installedClientVersion` is what the codex on this host reports now, or null
 * when that could not be determined. Age alone does not establish that a cache
 * describes the models the installed binary offers: an upgrade replaces the
 * binary without touching the file, and cache-first refreshing is precisely the
 * path that would not start the new binary to find out. Passing it is how the
 * caller says which codex the answer has to belong to. Omitting it entirely
 * (`undefined`) checks age only, which is for callers reading a file whose
 * provenance is already known - a fixture, or a cache being inspected rather
 * than trusted.
 */
export function readCodexModelsCache(opts?: {
  cachePath?: string;
  now?: number;
  maxAgeMs?: number;
  installedClientVersion?: string | null;
}): CodexModelsCacheRead {
  const path = opts?.cachePath ?? getHostCodexModelsCachePath();
  if (!existsSync(path)) {
    return { status: "absent", entries: [], reason: "codex models cache file is absent" };
  }
  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch (err) {
    // The code, never the message: Node spells a filesystem failure
    // `EACCES: permission denied, open '/home/<someone>/.codex/models_cache.json'`,
    // and this reason is written into operator-facing logs and pasted into issue
    // reports. The code is the actionable half and carries no path; it is
    // pattern-checked rather than trusted, so only a real errno-shaped token
    // can reach the message.
    const rawCode = (err as { code?: unknown } | null)?.code;
    const code =
      typeof rawCode === "string" && /^[A-Z][A-Z0-9_]{1,31}$/.test(rawCode) ? rawCode : undefined;
    return {
      status: "unreadable",
      entries: [],
      reason: code
        ? `codex models cache could not be read (${code})`
        : "codex models cache could not be read",
    };
  }

  const parsed = extractCodexModelsFromCacheJson(content);
  if (!parsed) {
    return {
      status: "malformed",
      entries: [],
      reason: "codex models cache is not a JSON document with a models array",
    };
  }
  const fetchedAtMs = parsed.fetchedAt ? Date.parse(parsed.fetchedAt) : Number.NaN;
  if (Number.isNaN(fetchedAtMs)) {
    return {
      status: "malformed",
      entries: [],
      reason: "codex models cache has no parseable fetched_at timestamp",
    };
  }
  // From here down the timestamp is the parsed instant re-rendered, never the
  // string the file carried. `Date.parse` accepts trailing parenthesised text -
  // `Tue Sep 05 2026 00:00:00 GMT+0000 (<anything>)` parses - so echoing the raw
  // field would let a corrupt cache put arbitrary bytes into an operator log and
  // into the stored scrape record.
  const fetchedAt = new Date(fetchedAtMs).toISOString();
  // Attribution before freshness: a cache written by a codex that is no longer
  // installed describes that codex's models, however recently it was written.
  // Upgrades are exactly when the catalog changes, and are the one moment
  // cache-first would otherwise keep serving the previous binary's list until
  // it aged out. Declining sends this refresh to the TUI, which starts the
  // installed binary - and starting it is what rewrites the file, so the next
  // refresh is cheap again.
  if (opts?.installedClientVersion !== undefined) {
    const installed = opts.installedClientVersion;
    if (installed === null) {
      return {
        status: "client-mismatch",
        entries: [],
        fetchedAt,
        reason:
          "the installed codex client version could not be read, so the cache could not be attributed to it",
      };
    }
    if (parsed.clientVersion !== installed) {
      // Neither version is named. `installed` is a semver token this process
      // read from `codex --version`, but `client_version` is whatever the file
      // says - any length, any bytes, a path - and this reason is written into
      // operator logs and pasted into issue reports. That the cache belongs to
      // another build is the whole actionable fact; `codex --version` and the
      // file itself are where the two versions live.
      return {
        status: "client-mismatch",
        entries: [],
        fetchedAt,
        reason: parsed.clientVersion
          ? "codex models cache was written by a different codex client version than the one installed"
          : "codex models cache does not state which codex client version wrote it",
      };
    }
  }

  const maxAgeMs = opts?.maxAgeMs ?? CODEX_MODELS_CACHE_MAX_AGE_MS;
  const ageMs = (opts?.now ?? Date.now()) - fetchedAtMs;
  if (ageMs > maxAgeMs) {
    return {
      status: "stale",
      entries: [],
      fetchedAt,
      reason: `codex models cache is stale (fetched at ${fetchedAt}, max age ${maxAgeMs}ms)`,
    };
  }
  // A negative age is not freshness. Without this, a stamp a year ahead - a
  // clock jump, a corrupt write - reads as "aged -365 days" and holds the
  // catalog trusted until wall time catches up to it.
  if (ageMs < -CODEX_MODELS_CACHE_MAX_FUTURE_SKEW_MS) {
    return {
      status: "stale",
      entries: [],
      fetchedAt,
      reason: `codex models cache is stamped in the future (fetched at ${fetchedAt}, max skew ${CODEX_MODELS_CACHE_MAX_FUTURE_SKEW_MS}ms)`,
    };
  }
  if (parsed.entries.length === 0) {
    return {
      status: "empty",
      entries: [],
      fetchedAt,
      reason: `codex models cache lists no models with visibility "${CODEX_LISTED_VISIBILITY}"`,
    };
  }
  return { status: "usable", entries: parsed.entries, fetchedAt };
}

/**
 * Ingests the Codex CLI's own models cache as the catalog source:
 * 1. Reads and age-checks `models_cache.json`
 * 2. Projects the listed entries down to identifiers
 * 3. Persists the projection to model_scrapes
 * 4. Populates the in-memory catalog for "codex"
 *
 * The persisted raw output is that identifier projection rather than the file
 * itself. The file is a quarter-megabyte of model-authored prose per refresh,
 * none of which the catalog is allowed to consume, so storing it verbatim would
 * be paying to keep the exact material #195 put outside the trust boundary.
 */
export function ingestCodexHostModels(opts?: {
  cachePath?: string;
  scrapeStore?: ModelScrapeStore;
  now?: number;
  maxAgeMs?: number;
  installedClientVersion?: string | null;
}): CodexModelsCacheRead {
  const read = readCodexModelsCache(opts);
  if (read.status !== "usable") return read;

  const scrapedAt = new Date().toISOString();
  try {
    const id = opts?.scrapeStore?.recordRaw({
      provider: "codex",
      scrapedAt,
      rawOutput: JSON.stringify(
        {
          source: "codex-models-cache",
          fetchedAt: read.fetchedAt,
          listedIdentifiers: read.entries.map((entry) => entry.identifier),
        },
        null,
        2
      ),
    });
    if (id && opts?.scrapeStore) {
      opts.scrapeStore.recordParsed(id, read.entries);
    }
  } catch (err) {
    console.warn(
      `[model-catalog] failed to persist codex models cache scrape: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  setProviderModelCatalog("codex", read.entries);
  return read;
}
