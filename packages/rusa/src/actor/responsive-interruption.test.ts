import { describe, expect, it } from "vitest";
import {
  AMBIGUOUS_FIXTURE,
  CLEAR_MATCH_FIXTURE,
  type FixtureEntry,
  type ResponsiveInterruptionFixture,
  SCALE_FIXTURE,
} from "./fixtures/responsive-interruption.js";
import {
  type JevDecisionClient,
  type JevDecisionRequest,
  JevInputUnavailableError,
  RESPONSIVE_INTERRUPTION_QUESTION,
  SHADOW_INTERRUPT_EMOJI,
  SHADOW_QUEUE_EMOJI,
  ShadowResponsiveInterruptionClassifier,
  shadowPrediction,
  shadowReactionTarget,
  shadowVerdictEmoji,
} from "./responsive-interruption.js";

/**
 * A client that answers from the fixture bodies rather than from ids, so a
 * passing test means the decision shape carried real reasoning through — not
 * that a stub recognised a name. It scores overlap of content words and is
 * confident only when one candidate leads the field.
 */
function fixtureClient(fixture: ResponsiveInterruptionFixture): JevDecisionClient {
  const byId = new Map<string, FixtureEntry>(
    [fixture.incoming, ...fixture.candidates].map((entry) => [entry.id, entry])
  );
  const words = (text: string) =>
    new Set(
      text
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((word) => word.length > 3)
    );
  return {
    decide: async (request) => {
      const incoming = words(byId.get(request.input.incomingEntryId)?.body ?? "");
      const scored = request.input.candidateEntryIds
        .map((id) => {
          const candidate = words(byId.get(id)?.body ?? "");
          let shared = 0;
          for (const word of incoming) if (candidate.has(word)) shared++;
          return { id, score: shared };
        })
        .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
      const best = scored[0];
      const runnerUp = scored[1];
      if (!best || best.score === 0) return { interruptProbability: 0.05 };
      // Overlap is a synthetic probability signal, not a live model claim.
      const lead = best.score - (runnerUp?.score ?? 0);
      return {
        interruptProbability: lead >= 2 ? 0.94 : 0.41,
        rationale: `overlap ${best.score}, lead ${lead}`,
        matchedCandidateIds:
          lead >= 2 ? [best.id] : scored.filter((c) => c.score === best.score).map((c) => c.id),
      };
    },
  };
}

const client = (decide: JevDecisionClient["decide"]): JevDecisionClient => ({ decide });

describe("ShadowResponsiveInterruptionClassifier", () => {
  it("asks one open-ended decision over the candidate ids and audits ids only", async () => {
    const asked: JevDecisionRequest[] = [];
    const classifier = new ShadowResponsiveInterruptionClassifier({
      threshold: 0.8,
      client: client(async (request) => {
        asked.push(request);
        return {
          interruptProbability: 0.91,
          rationale: "the arriving item cancels selected-a",
          matchedCandidateIds: ["selected-a"],
        };
      }),
    });

    const decision = await classifier.evaluate({
      actorId: "actor",
      incomingEntryId: "incoming-z",
      selectedEntryIds: ["selected-a", "selected-b"],
      pendingEntryIds: ["pending-c"],
    });

    // One call, not a comparison round followed by a relation round.
    expect(asked).toHaveLength(1);
    expect(asked[0].input).toEqual({
      incomingEntryId: "incoming-z",
      candidateEntryIds: ["selected-a", "selected-b"],
      candidateSource: "selected",
    });
    expect(asked[0].question).toBe(RESPONSIVE_INTERRUPTION_QUESTION);

    expect(decision).toEqual({
      outcome: "interrupt",
      interruptProbability: 0.91,
      matchedCandidateIds: ["selected-a"],
      incomingEntryId: "incoming-z",
      candidateSource: "selected",
      threshold: 0.8,
      input: {
        incomingEntryId: "incoming-z",
        selectedEntryIds: ["selected-a", "selected-b"],
        pendingEntryIds: ["pending-c"],
      },
    });
  });

  it.each([
    [0, "queue"],
    [0.37, "queue"],
    [0.499999, "queue"],
    [0.5, "interrupt"],
    [1, "interrupt"],
  ] as const)("applies the 0.5 threshold to probability %s", async (probability, outcome) => {
    const classifier = new ShadowResponsiveInterruptionClassifier({
      threshold: 0.5,
      client: client(async () => ({ interruptProbability: probability })),
    });
    const decision = await classifier.evaluate({
      actorId: "actor",
      incomingEntryId: "incoming",
      selectedEntryIds: ["selected"],
      pendingEntryIds: [],
    });
    expect(decision).toMatchObject({ outcome, interruptProbability: probability, threshold: 0.5 });
    expect(shadowPrediction(decision)).toBe(outcome);
    expect(decision).not.toHaveProperty("confidence");
    expect(decision).not.toHaveProperty("verdict");
  });

  it("keeps the model's prose out of the decision entirely", async () => {
    // The rationale is useful to a human reading a live response and is exactly
    // the field that could smuggle message text into a durable record. The
    // seam accepts it; the decision never carries it.
    const classifier = new ShadowResponsiveInterruptionClassifier({
      threshold: 0.8,
      client: client(async () => ({
        interruptProbability: 0.99,
        rationale: "because the operator wrote 'cancel the payroll run for alice@example.com'",
        matchedCandidateIds: ["selected-a"],
      })),
    });

    const decision = await classifier.evaluate({
      actorId: "actor",
      incomingEntryId: "incoming-z",
      selectedEntryIds: ["selected-a"],
      pendingEntryIds: [],
    });

    expect(JSON.stringify(decision)).not.toContain("payroll");
    expect(JSON.stringify(decision)).not.toContain("example.com");
    expect(decision).not.toHaveProperty("rationale");
  });

  it("aborts the client request when the shadow deadline expires", async () => {
    let receivedSignal: AbortSignal | undefined;
    const classifier = new ShadowResponsiveInterruptionClassifier({
      threshold: 0.8,
      timeoutMs: 5,
      client: client(
        (_request, options) =>
          new Promise((_resolve, reject) => {
            receivedSignal = options?.signal;
            options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), {
              once: true,
            });
          })
      ),
    });

    const decision = await classifier.evaluate({
      actorId: "actor",
      incomingEntryId: "incoming-z",
      selectedEntryIds: ["selected-a"],
      pendingEntryIds: [],
    });

    expect(decision).toMatchObject({ outcome: "interrupt", reason: "timeout" });
    expect(receivedSignal?.aborted).toBe(true);
  });

  it("drops matched ids the client did not get offered", async () => {
    // A defective or future client must not be able to write arbitrary text
    // into the audit through the one free-form-looking field that survives.
    const classifier = new ShadowResponsiveInterruptionClassifier({
      threshold: 0.8,
      client: client(async () => ({
        interruptProbability: 0.99,
        matchedCandidateIds: ["selected-a", "an entry that was never offered", "selected-a"],
      })),
    });

    const decision = await classifier.evaluate({
      actorId: "actor",
      incomingEntryId: "incoming-z",
      selectedEntryIds: ["selected-a", "selected-b"],
      pendingEntryIds: [],
    });

    expect(decision).toMatchObject({
      outcome: "interrupt",
      matchedCandidateIds: ["selected-a"],
    });
  });

  it("prefers selected work and falls back to pending only when nothing is selected", async () => {
    const asked: JevDecisionRequest[] = [];
    const classifier = new ShadowResponsiveInterruptionClassifier({
      threshold: 0.8,
      client: client(async (request) => {
        asked.push(request);
        return { interruptProbability: 0.1 };
      }),
    });

    await classifier.evaluate({
      actorId: "actor",
      incomingEntryId: "incoming-z",
      selectedEntryIds: [],
      pendingEntryIds: ["pending-c", "pending-d"],
    });

    expect(asked[0].input).toEqual({
      incomingEntryId: "incoming-z",
      candidateEntryIds: ["pending-c", "pending-d"],
      candidateSource: "pending",
    });
  });

  it("never offers the arriving item as a candidate against itself", async () => {
    const asked: JevDecisionRequest[] = [];
    const classifier = new ShadowResponsiveInterruptionClassifier({
      threshold: 0.8,
      client: client(async (request) => {
        asked.push(request);
        return { interruptProbability: 0.1 };
      }),
    });

    await classifier.evaluate({
      actorId: "actor",
      incomingEntryId: "incoming-z",
      selectedEntryIds: ["selected-a", "incoming-z", "selected-a"],
      pendingEntryIds: [],
    });

    expect(asked[0].input.candidateEntryIds).toEqual(["selected-a"]);
  });

  describe("preserves baseline interrupt on fallback", () => {
    const cases: Array<{ what: string; response: unknown; reason: string }> = [
      {
        what: "a nonnumeric probability",
        response: { interruptProbability: "invalid" },
        reason: "invalid_probability",
      },
      {
        what: "a probability above one",
        response: { interruptProbability: 1.4 },
        reason: "invalid_probability",
      },
      {
        what: "a NaN probability",
        response: { interruptProbability: Number.NaN },
        reason: "invalid_probability",
      },
    ];
    for (const { what, response, reason } of cases) {
      it(`interrupts on ${what}`, async () => {
        const classifier = new ShadowResponsiveInterruptionClassifier({
          threshold: 0.8,
          client: client(async () => response as never),
        });
        const decision = await classifier.evaluate({
          actorId: "actor",
          incomingEntryId: "incoming-z",
          selectedEntryIds: ["selected-a"],
          pendingEntryIds: [],
        });
        expect(decision).toMatchObject({ outcome: "interrupt", reason });
      });
    }

    it("interrupts when the client throws, without propagating", async () => {
      const classifier = new ShadowResponsiveInterruptionClassifier({
        threshold: 0.8,
        client: client(async () => {
          throw new Error("socket hang up");
        }),
      });
      const decision = await classifier.evaluate({
        actorId: "actor",
        incomingEntryId: "incoming-z",
        selectedEntryIds: ["selected-a"],
        pendingEntryIds: [],
      });
      expect(decision).toMatchObject({ outcome: "interrupt", reason: "client_error" });
      // The failure text is the other route by which operational content could
      // reach the audit. It does not.
      expect(JSON.stringify(decision)).not.toContain("socket hang up");
    });

    it("records a missing arrival text apart from a failed call while preserving interrupt", async () => {
      const classifier = new ShadowResponsiveInterruptionClassifier({
        threshold: 0.8,
        client: client(async () => {
          throw new JevInputUnavailableError();
        }),
      });
      const decision = await classifier.evaluate({
        actorId: "actor",
        incomingEntryId: "incoming-z",
        selectedEntryIds: ["selected-a"],
        pendingEntryIds: [],
      });
      expect(decision).toMatchObject({ outcome: "interrupt", reason: "input_unavailable" });
      expect(shadowPrediction(decision)).toBe(null);
      // The lookup key serves the client only; the audit stays ids of entries.
      expect(decision.input).not.toHaveProperty("actorId");
    });

    it("interrupts when the client exceeds its deadline", async () => {
      const classifier = new ShadowResponsiveInterruptionClassifier({
        threshold: 0.8,
        timeoutMs: 10,
        client: client(() => new Promise(() => {})),
      });
      const decision = await classifier.evaluate({
        actorId: "actor",
        incomingEntryId: "incoming-z",
        selectedEntryIds: ["selected-a"],
        pendingEntryIds: [],
      });
      expect(decision).toMatchObject({ outcome: "interrupt", reason: "timeout" });
    });

    it("queues a below-threshold probability and retains it for audit", async () => {
      // Preserve the probability so the threshold can be tuned from observations.
      const classifier = new ShadowResponsiveInterruptionClassifier({
        threshold: 0.8,
        client: client(async () => ({
          interruptProbability: 0.62,
          matchedCandidateIds: ["selected-a"],
        })),
      });
      const decision = await classifier.evaluate({
        actorId: "actor",
        incomingEntryId: "incoming-z",
        selectedEntryIds: ["selected-a"],
        pendingEntryIds: [],
      });
      expect(decision).toMatchObject({
        outcome: "queue",
        reason: "below_threshold",
        interruptProbability: 0.62,
        matchedCandidateIds: ["selected-a"],
      });
    });

    it("interrupts with no client at all, and asks nothing", async () => {
      const classifier = new ShadowResponsiveInterruptionClassifier({ threshold: 0.8 });
      const decision = await classifier.evaluate({
        actorId: "actor",
        incomingEntryId: "incoming-z",
        selectedEntryIds: ["selected-a"],
        pendingEntryIds: [],
      });
      expect(decision).toMatchObject({ outcome: "interrupt", reason: "unavailable" });
    });

    it("interrupts without a round trip when there is nothing to compare against", async () => {
      let asked = 0;
      const classifier = new ShadowResponsiveInterruptionClassifier({
        threshold: 0.8,
        client: client(async () => {
          asked++;
          return { interruptProbability: 0.99 };
        }),
      });
      const decision = await classifier.evaluate({
        actorId: "actor",
        incomingEntryId: "incoming-z",
        selectedEntryIds: [],
        pendingEntryIds: [],
      });
      expect(decision).toMatchObject({ outcome: "interrupt", reason: "no_candidates" });
      expect(asked).toBe(0);
    });
  });

  describe("against the synthetic corpus", () => {
    const evaluate = (fixture: ResponsiveInterruptionFixture) =>
      new ShadowResponsiveInterruptionClassifier({
        threshold: 0.8,
        client: fixtureClient(fixture),
      }).evaluate({
        actorId: "actor",
        incomingEntryId: fixture.incoming.id,
        selectedEntryIds: fixture.candidates.map((entry) => entry.id),
        pendingEntryIds: [],
      });

    it(`interrupts on ${CLEAR_MATCH_FIXTURE.name}`, async () => {
      const decision = await evaluate(CLEAR_MATCH_FIXTURE);
      expect(decision).toMatchObject({
        outcome: "interrupt",
        matchedCandidateIds: CLEAR_MATCH_FIXTURE.trueMatchIds,
      });
    });

    it(`queues on ${AMBIGUOUS_FIXTURE.name} rather than guessing`, async () => {
      // The cost of being wrong here is a false preemption of real work, so
      // the right behaviour is an unconfident queue, not a plausible pick.
      const decision = await evaluate(AMBIGUOUS_FIXTURE);
      expect(decision).toMatchObject({ outcome: "queue", reason: "below_threshold" });
    });

    it(`still finds the one match inside ${SCALE_FIXTURE.name}`, async () => {
      const decision = await evaluate(SCALE_FIXTURE);
      expect(decision).toMatchObject({
        outcome: "interrupt",
        matchedCandidateIds: SCALE_FIXTURE.trueMatchIds,
      });
    });

    it("offers every candidate at scale rather than a convenient first page", async () => {
      const asked: JevDecisionRequest[] = [];
      const classifier = new ShadowResponsiveInterruptionClassifier({
        threshold: 0.8,
        client: client(async (request) => {
          asked.push(request);
          return { interruptProbability: 0.1 };
        }),
      });
      await classifier.evaluate({
        actorId: "actor",
        incomingEntryId: SCALE_FIXTURE.incoming.id,
        selectedEntryIds: SCALE_FIXTURE.candidates.map((entry) => entry.id),
        pendingEntryIds: [],
      });
      expect(asked[0].input.candidateEntryIds).toHaveLength(SCALE_FIXTURE.candidates.length);
    });
  });
});

describe("shadowVerdictEmoji", () => {
  it("maps a would-interrupt to ✅ and a would-queue to ❌", () => {
    expect(shadowVerdictEmoji("interrupt")).toBe(SHADOW_INTERRUPT_EMOJI);
    expect(shadowVerdictEmoji("queue")).toBe(SHADOW_QUEUE_EMOJI);
    expect(SHADOW_INTERRUPT_EMOJI).toBe("✅");
    expect(SHADOW_QUEUE_EMOJI).toBe("❌");
  });
});

describe("RESPONSIVE_INTERRUPTION_QUESTION", () => {
  it("asks a yes/no question with selected and pending context distinguished", () => {
    expect(RESPONSIVE_INTERRUPTION_QUESTION).toMatch(/^Should we interrupt/);
    expect(RESPONSIVE_INTERRUPTION_QUESTION).toContain(
      "Candidates marked selected are the current work"
    );
    expect(RESPONSIVE_INTERRUPTION_QUESTION).toContain("pending are unread context");
  });

  it("tests whether the arrival changes the current work now, not whether it is related", () => {
    expect(RESPONSIVE_INTERRUPTION_QUESTION).toContain(
      "changes what the current work should do right now"
    );
    expect(RESPONSIVE_INTERRUPTION_QUESTION).toContain("Additional work should wait");
    expect(RESPONSIVE_INTERRUPTION_QUESTION).toContain("asks to be handled later");
  });

  it("carries the explicit [queue] and [interrupt] cue rules", () => {
    expect(RESPONSIVE_INTERRUPTION_QUESTION).toContain(
      "First check the arriving item for an explicit cue from the sender."
    );
    expect(RESPONSIVE_INTERRUPTION_QUESTION).toContain(
      "If it carries the cue [interrupt], the answer is yes, whatever the rest of" +
        " the item says, including any request in it to be handled later."
    );
    expect(RESPONSIVE_INTERRUPTION_QUESTION).toContain(
      "If it carries the cue [queue], the answer is no, whatever the rest of the item says."
    );
    expect(RESPONSIVE_INTERRUPTION_QUESTION).toContain(
      "Only when there is no cue, apply the following."
    );
  });
});

describe("shadowPrediction", () => {
  const decide = (decideFn?: JevDecisionClient["decide"]) =>
    new ShadowResponsiveInterruptionClassifier({
      threshold: 0.8,
      timeoutMs: 10,
      ...(decideFn ? { client: client(decideFn) } : {}),
    }).evaluate({
      actorId: "actor",
      incomingEntryId: "incoming-z",
      selectedEntryIds: ["selected-a"],
      pendingEntryIds: [],
    });

  it("is the threshold-applied outcome whenever the model answered", async () => {
    expect(shadowPrediction(await decide(async () => ({ interruptProbability: 0.9 })))).toBe(
      "interrupt"
    );
    expect(shadowPrediction(await decide(async () => ({ interruptProbability: 0.3 })))).toBe(
      "queue"
    );
    // A below-threshold probability shows the policy queue, with the score retained.
    const weak = await decide(async () => ({ interruptProbability: 0.5 }));
    expect(weak).toMatchObject({
      outcome: "queue",
      reason: "below_threshold",
    });
    expect(shadowPrediction(weak)).toBe("queue");
  });

  it("is nothing when no judgement was made", async () => {
    expect(shadowPrediction(await decide())).toBe(null);
    expect(
      shadowPrediction(
        await decide(async () => {
          throw new Error("down");
        })
      )
    ).toBe(null);
    expect(shadowPrediction(await decide(() => new Promise(() => {})))).toBe(null);
    expect(shadowPrediction(await decide(async () => ({ interruptProbability: Number.NaN })))).toBe(
      null
    );
  });
});

describe("shadowReactionTarget", () => {
  const gchat = (messageName: unknown) => ({ type: "gchat.message", messageName });

  it("reacts on the arriving chat message with the verdict's emoji", () => {
    expect(shadowReactionTarget(gchat("spaces/s/messages/m"), "interrupt")).toEqual({
      messageName: "spaces/s/messages/m",
      emoji: SHADOW_INTERRUPT_EMOJI,
    });
    expect(shadowReactionTarget(gchat("spaces/s/messages/m"), "queue")).toEqual({
      messageName: "spaces/s/messages/m",
      emoji: SHADOW_QUEUE_EMOJI,
    });
  });

  it("has nothing to react to for an arrival that did not come from chat", () => {
    // A GitHub or mesh arrival is classified just the same; it simply has no
    // chat message to carry the verdict, so the audit row is the only record.
    expect(shadowReactionTarget({ type: "issue_comment.created", commentId: 7 }, "interrupt")).toBe(
      null
    );
  });

  it("has nothing to react to when the chat pointer is missing or malformed", () => {
    expect(shadowReactionTarget(gchat(undefined), "interrupt")).toBe(null);
    expect(shadowReactionTarget(gchat(""), "interrupt")).toBe(null);
    expect(shadowReactionTarget(gchat(42), "interrupt")).toBe(null);
  });
});
