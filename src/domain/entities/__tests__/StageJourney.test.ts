import { describe, expect, it } from "vitest";
import type { ArtifactProfile } from "../ArtifactProfile";
import { COGNITIVE_STAGES } from "../CognitiveStage";
import { completeJourney, sanitizeJourneyAnchors, type StageJourney } from "../StageJourney";

const base: ArtifactProfile = {
  contentKind: "video_script",
  facts: [],
  openQuestions: [],
  stageAnchorKind: "timestamp",
  confidence: "high",
  degraded: [],
};

function anchoredStage(stageName: StageJourney["stage"], anchor?: StageJourney["anchor"]): StageJourney {
  return { stage: stageName, description: "d", sentiment: "neutral", outcome: "succeeded", ...(anchor ? { anchor } : {}) };
}

function stage(
  name: StageJourney["stage"],
  outcome: StageJourney["outcome"],
  description = `${name} description`,
): StageJourney {
  return { stage: name, description, sentiment: "neutral", outcome };
}

describe("sanitizeJourneyAnchors", () => {
  it("keeps rising timestamps and drops a descending one", () => {
    const journey = sanitizeJourneyAnchors(
      [
        anchoredStage("interpretation", { kind: "timestamp", value: "0:12" }),
        anchoredStage("understanding", { kind: "timestamp", value: "0:40" }),
        anchoredStage("belief", { kind: "timestamp", value: "0:20" }),
      ],
      base,
    );

    expect(journey[0].anchor).toEqual({ kind: "timestamp", value: "0:12" });
    expect(journey[1].anchor).toEqual({ kind: "timestamp", value: "0:40" });
    expect(journey[2].anchor).toBeUndefined();
  });

  it("drops an anchor of the wrong kind for a video profile", () => {
    const journey = sanitizeJourneyAnchors(
      [anchoredStage("interpretation", { kind: "quote", value: "hello" })],
      base,
    );
    expect(journey[0].anchor).toBeUndefined();
  });

  it("keeps a heading that appears in the text and drops one that does not", () => {
    const textProfile: ArtifactProfile = {
      ...base,
      contentKind: "document",
      stageAnchorKind: "heading",
    };
    const journey = sanitizeJourneyAnchors(
      [
        anchoredStage("interpretation", { kind: "heading", value: "Pricing" }),
        anchoredStage("understanding", { kind: "heading", value: "Security" }),
      ],
      textProfile,
      "## Pricing\n$99 per run",
    );

    expect(journey[0].anchor).toEqual({ kind: "heading", value: "Pricing" });
    expect(journey[1].anchor).toBeUndefined();
  });

  it("drops a heading or quote when there is no artifact text to verify it", () => {
    const textProfile: ArtifactProfile = { ...base, contentKind: "landing_page", stageAnchorKind: "quote" };
    const journey = sanitizeJourneyAnchors(
      [anchoredStage("interpretation", { kind: "quote", value: "The Growth tier is required" })],
      textProfile,
      undefined,
    );
    expect(journey[0].anchor).toBeUndefined();
  });

  it("drops every anchor when the profile allows none", () => {
    const siteProfile: ArtifactProfile = { ...base, contentKind: "landing_page", stageAnchorKind: "none" };
    const journey = sanitizeJourneyAnchors(
      [anchoredStage("interpretation", { kind: "quote", value: "Know what your users think" })],
      siteProfile,
    );
    expect(journey[0].anchor).toBeUndefined();
  });
});

describe("completeJourney", () => {
  it("projects a sparse journey to five stages and marks the tail not reached", () => {
    const reached = [
      stage("interpretation", "succeeded"),
      stage("understanding", "blocked"),
    ];

    const journey = completeJourney(reached);

    expect(journey.map((s) => s.stage)).toEqual([...COGNITIVE_STAGES]);
    expect(journey.slice(0, 2)).toEqual(reached);
    for (const tail of journey.slice(2)) {
      expect(tail.outcome).toBe("stopped");
      expect(tail.sentiment).toBe("neutral");
      expect(tail.description).toBe("Not reached. Abandoned at understanding.");
    }
  });

  it("projects a journey that stops at the first stage", () => {
    const journey = completeJourney([stage("interpretation", "stopped")]);

    expect(journey).toHaveLength(COGNITIVE_STAGES.length);
    expect(journey[1].description).toBe("Not reached. Abandoned at interpretation.");
    expect(journey.every((s, i) => i === 0 || s.outcome === "stopped")).toBe(true);
  });

  it("leaves a complete journey unchanged", () => {
    const complete = COGNITIVE_STAGES.map((name) => stage(name, "succeeded"));

    expect(completeJourney(complete)).toEqual(complete);
  });
});