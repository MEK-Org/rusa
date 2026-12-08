import {
  type ActorRunModelConfig,
  createActorRunModelConfig,
} from "../db/repositories/actor-run-model-config.js";
import type { ActorRunRepository } from "../db/repositories/actor-run-repository.js";
import type { RawProviderModelConfig } from "../providers/model-config.js";
import type { RunResult } from "../providers/types.js";
import { outputOmittedChars } from "../remote-instances/run-material.js";
import type { ActorLifecycleListener } from "./actor-lifecycle.js";

/**
 * Project the exact validated tuple selected for a launch into the durable run
 * document. Production and the provider-matrix test share this boundary.
 */
export function projectActorRunLaunchConfig(selected: RawProviderModelConfig): ActorRunModelConfig {
  return createActorRunModelConfig({
    provider: selected.provider,
    model: selected.model ?? "",
    ...(selected.effort === undefined ? {} : { effort: selected.effort }),
  });
}

/**
 * The leader's durable run ledger, addressed by actor.
 *
 * An actor has at most one open run, and terminal accounting is addressed to
 * *that* run: {@link RunAccounting.complete} closes the run this actor actually
 * started, so a caller cannot invent a run that never began, nor close the same
 * one twice. The execution coordinator mints the id before start, then every
 * observer receives that same id through the lifecycle event. The distinction matters most for a remote actor, whose failures
 * arrive out of band — a follower can drop while its actor sits idle, or while a
 * completion is already in flight, and neither is a run outcome.
 */
export interface RunAccounting {
  /** Open this actor's externally-minted durable run. Throws if one is already open. */
  begin(actorId: string, runId: string, modelConfig: ActorRunModelConfig): void;
  /** Close this actor's named open run. Throws if it is not the active run. */
  complete(actorId: string, runId: string, result: RunResult): void;
  /** Close this actor's named open run as abandoned, or report there was none. */
  abandon(actorId: string, runId: string, reason: string): string | null;
  /** The run this actor currently has open, if any. */
  activeRunId(actorId: string): string | undefined;
}

export function createRunAccounting(runs: () => ActorRunRepository): RunAccounting {
  const activeRunIds = new Map<string, string>();
  const assertActive = (actorId: string, runId: string): void => {
    const activeRunId = activeRunIds.get(actorId);
    if (!activeRunId) throw new Error(`actor has no active durable run: ${actorId}`);
    if (activeRunId !== runId) {
      throw new Error(`actor ${actorId} has active durable run ${activeRunId}, not ${runId}`);
    }
  };
  const complete = (actorId: string, runId: string, result: RunResult): void => {
    assertActive(actorId, runId);
    // The write is synchronous, so nothing can interleave between it and the
    // claim it closes: a second terminal event either precedes this one and
    // finds a claim, or follows it and finds none. Writing first is what makes
    // a failed write recoverable — the claim still names the open row, so the
    // close can be retried and no new run can start over the top of it.
    runs().complete(runId, {
      success: result.success,
      exitCode: result.exitCode,
      output: result.output,
      outputOmittedChars: outputOmittedChars(result),
    });
    activeRunIds.delete(actorId);
  };
  return {
    begin: (actorId, runId, modelConfig) => {
      if (activeRunIds.has(actorId)) {
        throw new Error(`actor already has an active durable run: ${actorId}`);
      }
      runs().start({ id: runId, actorId, modelConfig });
      activeRunIds.set(actorId, runId);
    },
    complete,
    abandon: (actorId, runId, reason) => {
      const activeRunId = activeRunIds.get(actorId);
      if (!activeRunId) return null;
      if (activeRunId !== runId) {
        throw new Error(`actor ${actorId} has active durable run ${activeRunId}, not ${runId}`);
      }
      runs().abandon(runId, reason);
      activeRunIds.delete(actorId);
      return runId;
    },
    activeRunId: (actorId) => activeRunIds.get(actorId),
  };
}

/**
 * The run-ledger lifecycle observer for one actor: it opens the run on
 * `onStart` and closes it on that run's terminal event.
 *
 * A failed result (`success: false`) for a run that never reached `onStart`
 * opened nothing, so while no claim is open it has nothing to close. That
 * covers every pre-launch failure, for example admission refusing a responsive
 * start because no candidate has quota (#1382): the failed result still reaches
 * the failure-routing observers, but it is not a run outcome here. Only that
 * case is skipped — a `success: true` result, a duplicate `onEnd` for a run
 * already closed, a result while some run is open, or a result for a run that
 * did start still goes through {@link RunAccounting.complete}, so genuine
 * mismatches still throw.
 *
 * `startedRunId` is what keeps the last case visible: when `begin`'s opening
 * write fails, no claim is open, yet the run started, and its result must
 * still throw rather than be skipped as if it had never launched.
 */
export function runAccountingListener(
  accounting: RunAccounting,
  actorId: string
): ActorLifecycleListener {
  let startedRunId: string | undefined;
  let lastClosedRunId: string | undefined;
  return {
    onStart: (event) => {
      startedRunId = event.runId;
      accounting.begin(actorId, event.runId, projectActorRunLaunchConfig(event.selected));
    },
    onEnd: (event) => {
      const started = startedRunId === event.runId;
      if (started) {
        startedRunId = undefined;
        lastClosedRunId = event.runId;
      }
      if (event.terminal.kind === "abandoned") {
        if (event.terminal.started) {
          accounting.abandon(actorId, event.runId, event.terminal.reason);
        }
        return;
      }
      if (
        !started &&
        event.runId !== lastClosedRunId &&
        !event.terminal.result.success &&
        accounting.activeRunId(actorId) === undefined
      ) {
        return;
      }
      accounting.complete(actorId, event.runId, event.terminal.result);
    },
  };
}
