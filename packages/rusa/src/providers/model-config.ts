import type { RusaConfig } from "../config/types.js";
import {
  providerCapabilityName,
  providerThrottleKey,
  validateProviderSelection,
} from "./registry.js";

/**
 * One declared provider/model/effort choice — the atomic unit of the
 * modelConfig/model_config API. A bare object is a fixed choice; an ordered
 * array is a pool of acceptable choices, tried earliest-available first.
 */
export interface ProviderModelConfig {
  provider: string;
  model: string;
  effort?: string;
}

/**
 * One raw provider/model/effort entry as it arrives from untrusted input
 * (YAML, JSON, an MCP tool call) — `model` is optional here only because
 * nothing upstream of {@link validateModelConfigPool} can enforce the
 * required-field contract on parsed input; the validated
 * {@link ProviderModelConfig} that comes out always has one.
 */
export interface RawProviderModelConfig {
  provider: string;
  model?: string;
  effort?: string;
}

/** One entry as `provider:model @ effort`, the wording every pool summary shares. */
export function describeModelConfigEntry(entry: RawProviderModelConfig): string {
  return `${entry.provider}${entry.model ? `:${entry.model}` : ""}${entry.effort ? ` @ ${entry.effort}` : ""}`;
}

/** Human-readable ordered pool summary for events, refusals and boot lines. */
export function describeModelConfigPool(pool: readonly RawProviderModelConfig[]): string {
  return pool.map(describeModelConfigEntry).join(", ");
}

/**
 * A reference to a runtime-managed named model class. It is deliberately the
 * *whole* model_config value rather than an entry inside a pool: a class
 * already names a pool, so allowing it to sit beside tuples would make "what
 * did this actor actually ask for" ambiguous.
 */
export interface ModelClassReference {
  class: string;
}

/** A model_config value that names providers/models directly. */
export type ConcreteModelConfigInput = RawProviderModelConfig | RawProviderModelConfig[];

/**
 * Everything a caller may supply as model_config: concrete tuples, or a named
 * class reference resolved against the current committed class store by
 * {@link resolveModelClasses}.
 * There is still no implicit default — omitting model_config entirely remains
 * an error at every entry point.
 */
export type ModelConfigInput = ConcreteModelConfigInput | ModelClassReference;

/**
 * The read surface needed at class-resolution time. The production
 * implementation queries `model_classes` on every call; keeping this small
 * makes the resolver testable and prevents a boot-time config snapshot from
 * becoming an accidental second authority.
 */
export interface ModelClassStore {
  get(name: string): { modelConfig: ProviderModelConfig[] } | undefined;
  /** Lists names without decoding class definitions. */
  names(): string[];
}

export function isModelClassReference(input: unknown): input is ModelClassReference {
  return typeof input === "object" && input !== null && !Array.isArray(input) && "class" in input;
}

/**
 * Narrow an already-resolved model_config, rejecting a residual class
 * reference rather than repairing it. Used where no config is in hand (the
 * config-free mesh fallback, the tuple validator's own entry guard) so a
 * reference that slipped past its resolution boundary fails loudly instead of
 * being read as a tuple with a missing provider.
 */
export function assertConcreteModelConfig(input: ModelConfigInput): ConcreteModelConfigInput {
  if (isModelClassReference(input)) {
    throw new Error(
      `modelConfig carries an unresolved model class reference ({ class: "${input.class}" }) — model classes are resolved against the runtime store and are not available here`
    );
  }
  return input;
}

/**
 * The outcome of looking one model class up in the runtime store: its current
 * ordered pool, or the reason it could not be resolved.
 */
export type ModelClassLookup =
  | { modelConfig: ProviderModelConfig[]; error?: undefined }
  | { modelConfig?: undefined; error: string };

/**
 * Look a model class name up in the runtime store without throwing — the same
 * checks and the same wording as {@link resolveModelClasses}, returned instead
 * of raised.
 *
 * Read paths need this shape. A class-bound actor resolves its pool on every
 * record read (#626), and one deleted class must surface as that actor's own
 * visible failure rather than an exception that takes the whole actor listing
 * down with it. The throwing resolver, used at the ingress boundaries where a
 * bad reference should refuse the request outright, is written in terms of it
 * so the two can never drift apart.
 */
export function lookupModelClassPool(
  classes: ModelClassStore,
  name: string | undefined
): ModelClassLookup {
  if (!name?.trim()) {
    return { error: "model class reference is missing a class name" };
  }
  if (name.trim() !== name) {
    return { error: "model class reference must not have leading or trailing whitespace" };
  }
  let defined: { modelConfig: ProviderModelConfig[] } | undefined;
  try {
    defined = classes.get(name);
  } catch {
    // A corrupt definition must fail only the actor bound to it. In particular,
    // a read-time class lookup cannot turn one bad row into a failed actor list.
    return { error: `model class "${name}" is invalid or unreadable` };
  }
  if (!defined) {
    let known: string[];
    try {
      known = classes.names().sort();
    } catch {
      return { error: `model class "${name}" could not be looked up` };
    }
    return {
      error:
        known.length > 0
          ? `unknown model class "${name}" — runtime classes: ${known.join(", ")}`
          : `unknown model class "${name}" — no runtime model classes are defined`,
    };
  }
  if (defined.modelConfig.length === 0) {
    return {
      error: `model class "${name}" is empty — a class must declare at least one provider/model entry`,
    };
  }
  return { modelConfig: defined.modelConfig.map((entry) => ({ ...entry })) };
}

/**
 * Resolve a named model class reference into the concrete pool committed in the
 * runtime store, and pass concrete input through untouched (by identity, so no
 * path is silently renormalized). This is the single resolution boundary for
 * *ingress*: a spawn or `set_actor_model` resolves once, up front, so the
 * request is validated against real tuples and refused outright if the class is
 * unusable.
 *
 * The returned pool is a copy taken at resolution time. For a class-bound
 * actor that copy is validated and then discarded rather than persisted: the
 * class row stays the one authority, and the actor's record re-resolves it on
 * every read (#626).
 */
export function resolveModelClasses(
  classes: ModelClassStore,
  input: ModelConfigInput
): ConcreteModelConfigInput {
  if (!isModelClassReference(input)) {
    if (Array.isArray(input)) {
      for (const entry of input) {
        if (isModelClassReference(entry)) {
          throw new Error(
            `model class reference { class: "${entry.class}" } must be the whole model_config value, not one entry inside a pool`
          );
        }
      }
    }
    return input;
  }
  const found = lookupModelClassPool(classes, input.class);
  if (found.error !== undefined) throw new Error(found.error);
  return found.modelConfig;
}

/**
 * Bounds a modelConfig pool so a misconfigured actor can't fan a single spawn
 * out across an unbounded number of provider lanes.
 */
export const MAX_MODEL_CONFIG_POOL_SIZE = 8;

/**
 * Normalize the modelConfig/model_config object-or-array API into a bounded,
 * non-empty, declaration-ordered `ProviderModelConfig[]`, validating every
 * tuple through {@link validateProviderSelection} — the single config-aware
 * boundary — and rejecting empty/oversized/duplicate pools. Pools longer than
 * one require a portable actor: a native provider session is tied to one
 * provider and can't be handed between candidates.
 */
/**
 * Fill an omitted `model` on each entry from the actor's current declared
 * pool, matched by provider — so an effort-only or provider-only partial
 * `setActorModel` update ("keep running the same model, just change the
 * effort") keeps working under the required-model contract. An entry whose
 * provider has no match in `current` (e.g. a genuine cross-provider move)
 * is left as-is and will still fail {@link validateModelConfigPool}'s
 * required-model check — falling back to the actor's own currently-running
 * model is safe and intentional; falling back to an unrelated provider's
 * default is exactly what #169 forbids.
 */
export function fillModelConfigFromCurrent(
  input: ConcreteModelConfigInput,
  current: readonly ProviderModelConfig[] | undefined
): ConcreteModelConfigInput {
  const filled = (Array.isArray(input) ? input : [input]).map((entry) => {
    if (entry.model?.trim()) return entry;
    const match = current?.find((c) => c.provider === entry.provider);
    return match ? { ...entry, model: match.model } : entry;
  });
  return Array.isArray(input) ? filled : filled[0];
}

export function validateModelConfigPool(
  config: RusaConfig,
  input: ModelConfigInput,
  opts: { portable: boolean; allowPartial?: boolean }
): ProviderModelConfig[] {
  return validateModelConfigPoolWithWarnings(config, input, opts).modelConfig;
}

export function validateModelConfigPoolWithWarnings(
  config: RusaConfig,
  input: ModelConfigInput,
  opts: { portable: boolean; allowPartial?: boolean }
): { modelConfig: ProviderModelConfig[]; warnings: string[] } {
  const concrete = assertConcreteModelConfig(input);
  const list = Array.isArray(concrete) ? concrete : [concrete];
  if (list.length === 0) {
    throw new Error("modelConfig must declare at least one provider/model entry");
  }
  if (list.length > MAX_MODEL_CONFIG_POOL_SIZE) {
    throw new Error(
      `modelConfig may declare at most ${MAX_MODEL_CONFIG_POOL_SIZE} entries, got ${list.length}`
    );
  }
  if (list.length > 1 && !opts.portable) {
    throw new Error(
      "a modelConfig pool of more than one entry requires a portable actor — a native provider session can't move between candidates"
    );
  }

  const seen = new Set<string>();
  const selectionErrors: string[] = [];
  let resolvableCount = 0;
  const validated = list.map((entry) => {
    const providerName = entry.provider?.trim();
    if (!providerName) {
      throw new Error("modelConfig entry is missing a provider");
    }
    // An omitted or blank model must fail here, before anything is mutated —
    // never silently fall through to the provider's own default. #169
    // migrates the formerly-required spawn model onto every pool entry.
    const requestedModel = entry.model?.trim();
    if (!requestedModel) {
      throw new Error(
        `modelConfig entry for provider "${providerName}" is missing a model — omitted/blank models are not allowed, since that would silently select the provider's default`
      );
    }
    if (providerCapabilityName(providerName, config) === "pi" && !opts.portable) {
      throw new Error("OpenRouter requires portable context");
    }
    let selection: ReturnType<typeof validateProviderSelection>;
    try {
      selection = validateProviderSelection(config, providerName, requestedModel, entry.effort);
      resolvableCount++;
    } catch (err) {
      if (!opts.allowPartial) throw err;
      selectionErrors.push(err instanceof Error ? err.message : String(err));
      const fallbackIdentity = JSON.stringify([
        providerThrottleKey(providerName, config),
        requestedModel,
        entry.effort ?? "",
      ]);
      if (seen.has(fallbackIdentity)) {
        throw new Error(
          `modelConfig has a duplicate entry: provider "${providerName}" model "${requestedModel}"${entry.effort ? ` effort "${entry.effort}"` : ""}`
        );
      }
      seen.add(fallbackIdentity);
      return { provider: providerName, model: requestedModel, effort: entry.effort };
    }
    const identity = JSON.stringify([
      providerThrottleKey(providerName, config),
      selection.model ?? "",
      selection.effort ?? "",
    ]);
    if (seen.has(identity)) {
      throw new Error(
        `modelConfig has a duplicate entry: provider "${providerName}"${selection.model ? ` model "${selection.model}"` : ""}${selection.effort ? ` effort "${selection.effort}"` : ""}`
      );
    }
    seen.add(identity);
    if (!selection.model) {
      throw new Error(
        `modelConfig entry for provider "${providerName}" resolved to no model — this should be unreachable since a model was required above`
      );
    }
    return { provider: providerName, model: selection.model, effort: selection.effort };
  });
  if (opts.allowPartial && resolvableCount === 0) {
    throw new Error(selectionErrors.join("; "));
  }
  return { modelConfig: validated, warnings: selectionErrors };
}
