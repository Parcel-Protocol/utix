import { describe, expect, it } from "vitest";
import { FailureInjectionEngine } from "@/core/testing/failure-injection";
import {
  exportRareFailureFixture,
  generateAdvancedRareFailureCorpus,
  generateAdvancedRareFailureFixture,
  importRareFailureFixture,
  installRareFailureCorpus,
  replayRareFailureFixture
} from "@/core/testing/rare-failure-fixtures";

const OPTIONS = { workflow: "settlement", steps: ["validate", "reserve", "commit"] };
const MAINTAINER = { role: "maintainer" as const, userId: "maintainer:ADMIN" };
const VIEWER = { role: "viewer" as const, userId: "viewer:EVE" };

describe("Issue #508: Advanced rare-failure fixture generators", () => {
  describe("normal path: deterministic generation and full rare-kind coverage", () => {
    it("generates identical advanced fixtures and fault configs for the same seed", () => {
      const a = generateAdvancedRareFailureCorpus(10, 40, OPTIONS);
      const b = generateAdvancedRareFailureCorpus(10, 40, OPTIONS);
      expect(a).toEqual(b);
    });

    it("covers oscillating, late_stage_corruption, and cascading_retry_storm kinds", () => {
      const corpus = generateAdvancedRareFailureCorpus(1, 200, OPTIONS);
      const kinds = new Set(corpus.map((f) => f.kind));
      expect(kinds.has("oscillating")).toBe(true);
      expect(kinds.has("late_stage_corruption")).toBe(true);
      expect(kinds.has("cascading_retry_storm")).toBe(true);

      for (const fixture of corpus) {
        for (const rule of fixture.rules) {
          expect(rule.condition?.probability).toBeUndefined();
          expect(rule.faultConfig).toBeDefined();
        }
      }
    });
  });

  describe("failure paths: option validation and tampered fixture imports", () => {
    it("rejects invalid seeds, empty workflows, and invalid bounds", () => {
      expect(() => generateAdvancedRareFailureFixture(1.5, OPTIONS)).toThrow(RangeError);
      expect(() => generateAdvancedRareFailureFixture(1, { workflow: " ", steps: ["a"] })).toThrow(RangeError);
      expect(() => generateAdvancedRareFailureFixture(1, { workflow: "w", steps: ["a", ""] })).toThrow(RangeError);
      expect(() => generateAdvancedRareFailureFixture(1, { ...OPTIONS, maxAttempt: 1 })).toThrow(RangeError);
      expect(() => generateAdvancedRareFailureCorpus(1, -1, OPTIONS)).toThrow(RangeError);
    });

    it("rejects malformed or checksum-tampered fixture imports", () => {
      const badJson = importRareFailureFixture("{not-json");
      expect(!badJson.ok && badJson.code).toBe("invalid_fixture_format");

      const fixture = generateAdvancedRareFailureFixture(42, OPTIONS);
      const exported = exportRareFailureFixture(fixture, MAINTAINER);
      expect(exported.ok).toBe(true);
      if (!exported.ok) return;

      const parsed = JSON.parse(exported.value);
      parsed.fixture.seed = 999;
      const tampered = importRareFailureFixture(JSON.stringify(parsed));
      expect(!tampered.ok && tampered.code).toBe("invalid_fixture_checksum");
    });
  });

  describe("retry and replay paths: export/import round-trip and workflow recovery", () => {
    it("replays a cascading_retry_storm fixture through failures to deterministic recovery", async () => {
      const storm = generateAdvancedRareFailureCorpus(1, 200, OPTIONS).find(
        (f) => f.kind === "cascading_retry_storm"
      )!;
      const exported = exportRareFailureFixture(storm, MAINTAINER);
      expect(exported.ok).toBe(true);
      if (!exported.ok) return;

      const imported = importRareFailureFixture(exported.value);
      expect(imported.ok).toBe(true);
      if (!imported.ok) return;

      const report = await replayRareFailureFixture(
        imported.value,
        MAINTAINER,
        async (engine, step) => {
          await engine.wrapAsync(OPTIONS.workflow, step, async () => "ok");
        },
        { steps: OPTIONS.steps, maxAttempts: 5 }
      );

      expect(report.ok).toBe(true);
      if (!report.ok) return;
      expect(report.value.failures).toBe(2);
      expect(report.value.attempts).toBe(3);
      expect(report.value.recovered).toBe(true);
    });

    it("replays oscillating faults that pass attempt 1, fail attempt 2, pass 3, fail 4, recover 5", async () => {
      const oscillating = generateAdvancedRareFailureCorpus(1, 200, {
        workflow: "sync",
        steps: ["step"]
      }).find((f) => f.kind === "oscillating")!;

      const report = await replayRareFailureFixture(
        oscillating,
        MAINTAINER,
        async (engine, step) => {
          await engine.wrapAsync("sync", step, async () => "ok");
        },
        { steps: ["step"], maxAttempts: 6 }
      );

      expect(report.ok).toBe(true);
      if (!report.ok) return;
      expect(report.value.failures).toBe(2);
      expect(report.value.recovered).toBe(true);
      expect(report.value.injectedHistory.map((h) => h.attemptNumber)).toEqual([2, 4]);
    });
  });

  describe("authorization and atomic rollback paths", () => {
    it("blocks unauthorized export, replay, and corpus install", async () => {
      const corpus = generateAdvancedRareFailureCorpus(5, 3, OPTIONS);
      expect(exportRareFailureFixture(corpus[0], VIEWER)).toEqual({
        ok: false,
        code: "permission_denied"
      });

      const replayDenied = await replayRareFailureFixture(
        corpus[0],
        VIEWER,
        async () => undefined,
        { steps: OPTIONS.steps }
      );
      expect(replayDenied).toEqual({ ok: false, code: "permission_denied" });

      const engine = new FailureInjectionEngine();
      const installDenied = installRareFailureCorpus(engine, corpus, VIEWER);
      expect(installDenied).toEqual({ ok: false, code: "permission_denied" });
    });

    it("rolls back all earlier fixtures in a corpus when a later fixture has an invalid rule", async () => {
      const corpus = generateAdvancedRareFailureCorpus(10, 2, OPTIONS);
      const brokenCorpus = [
        corpus[0],
        {
          ...corpus[1],
          rules: [{ ...corpus[1].rules[0], targetStep: "" }]
        }
      ];
      const engine = new FailureInjectionEngine();
      const res = installRareFailureCorpus(engine, brokenCorpus, MAINTAINER);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe("invalid_rule");

      // Nothing from corpus[0] remains active
      for (const step of OPTIONS.steps) {
        await expect(engine.wrapAsync(OPTIONS.workflow, step, async () => "clean")).resolves.toBe("clean");
      }
    });
  });
});
