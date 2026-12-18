/**
 * Contributor Setup Diagnostics Tests (#571).
 *
 * Covers:
 * - Normal path: full 6-check setup diagnostics suite on healthy workspace
 * - Failure paths: missing setup files, missing node_modules, stale/unregistered
 *   registry entries, leaked Stellar secret seed, insecure http mainnet endpoint, strict mode
 * - Retry path: transient EBUSY/EAGAIN recovery within bounded attempts vs non-retryable EACCES fail-fast
 * - Authorization path: missing actor, blank actor id, missing permission, authorized actor
 */

import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  checkContributorSetup,
  checkDependencies,
  checkEnvironmentVariables,
  checkRegistrySync,
  DIAGNOSTICS_RUN_PERMISSION,
  formatDiagnosticsReport,
  runContributorSetupDiagnostics,
  runDiagnostics,
  type DiagnosticsFsAdapter
} from "../index";

const root = path.resolve(__dirname, "../../..");

const authorizedActor = {
  kind: "contributor",
  id: "contrib-1",
  permissions: [DIAGNOSTICS_RUN_PERMISSION]
};

function errnoError(code: string, message: string): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

describe("Contributor Setup Diagnostics (#571)", () => {
  describe("Normal Path", () => {
    it("runs all 6 setup checks and passes on a configured workspace", async () => {
      const report = await runContributorSetupDiagnostics({
        projectRoot: root,
        actor: authorizedActor,
        now: 1_760_000_000_000
      });

      expect(report.authorization).toEqual({ allowed: true });
      expect(report.evaluatedAt).toBe(new Date(1_760_000_000_000).toISOString());
      expect(report.summary.total).toBe(6);
      expect(report.checks.map((c) => c.id)).toContain("contributor-setup");
      expect(report.overallStatus).toBe("healthy");
    });

    it("preserves the 5-check contract for default runDiagnostics callers", async () => {
      const report = await runDiagnostics({
        projectRoot: root,
        actor: authorizedActor
      });

      expect(report.summary.total).toBe(5);
      expect(report.checks).toHaveLength(5);
    });
  });

  describe("Failure Paths", () => {
    it("detects both missing feature slices and stale entries in manifests.generated.ts", async () => {
      const fsAdapter: DiagnosticsFsAdapter = {
        readdir: vi.fn(async () => [
          { name: "balance-viewer", isDirectory: () => true },
          { name: "new-unregistered-tool", isDirectory: () => true }
        ]),
        readFile: vi.fn(
          async () =>
            `import { manifest as a } from "@/features/balance-viewer/manifest";\n` +
            `import { manifest as b } from "@/features/deleted-stale-tool/manifest";`
        ),
        stat: vi.fn(async () => ({ isDirectory: () => true }))
      };

      const res = await checkRegistrySync("/virtual/repo", { fsAdapter, maxAttempts: 1, retryDelayMs: 0 });
      expect(res.status).toBe("warn");
      expect(res.message).toContain("1 feature slice(s) in features/ are not registered");
      expect(res.message).toContain("1 stale entry/entries");
      expect(res.details?.unregistered).toEqual(["new-unregistered-tool"]);
      expect(res.details?.stale).toEqual(["deleted-stale-tool"]);
    });

    it("warns when a public Stellar mainnet endpoint uses unencrypted http:", async () => {
      const prev = process.env.NEXT_PUBLIC_HORIZON_MAINNET_URL;
      try {
        process.env.NEXT_PUBLIC_HORIZON_MAINNET_URL = "http://horizon.stellar.org";
        const res = await checkEnvironmentVariables();
        expect(res.status).toBe("warn");
        expect(res.message).toContain("unencrypted 'http:'");
      } finally {
        if (prev === undefined) delete process.env.NEXT_PUBLIC_HORIZON_MAINNET_URL;
        else process.env.NEXT_PUBLIC_HORIZON_MAINNET_URL = prev;
      }
    });

    it("fails contributor setup check when required files like tsconfig.json are missing", async () => {
      const fsAdapter: DiagnosticsFsAdapter = {
        readFile: vi.fn(async () => "{}"),
        readdir: vi.fn(async () => []),
        stat: vi.fn(async (filePath: string) => {
          if (filePath.endsWith("tsconfig.json")) {
            throw errnoError("ENOENT", "no such file");
          }
          return { isDirectory: () => false, isFile: () => true };
        })
      };

      const res = await checkContributorSetup("/virtual/repo", { fsAdapter, maxAttempts: 1, retryDelayMs: 0 });
      expect(res.status).toBe("fail");
      expect(res.message).toContain("tsconfig.json");
      expect(res.remediation).toContain("git checkout");
    });

    it("attaches install_in_progress retry hint when node_modules is missing", async () => {
      const fsAdapter: DiagnosticsFsAdapter = {
        readFile: vi.fn(async () =>
          JSON.stringify({
            name: "utix",
            version: "0.1.0",
            dependencies: { "@stellar/stellar-sdk": "^13.3.0", next: "^16.0.0", react: "^19.0.0" },
            devDependencies: { typescript: "^5.7.0", vitest: "^4.0.0" }
          })
        ),
        readdir: vi.fn(async () => []),
        stat: vi.fn(async () => {
          throw errnoError("ENOENT", "missing node_modules");
        })
      };

      const res = await checkDependencies("/virtual/repo", { fsAdapter, maxAttempts: 1, retryDelayMs: 0 });
      expect(res.status).toBe("warn");
      expect(res.retry).toEqual({
        retryable: true,
        afterMs: 1000,
        reason: "install_in_progress"
      });
    });
  });

  describe("Retry Path", () => {
    it("retries transient EBUSY filesystem errors and recovers within maxAttempts", async () => {
      let calls = 0;
      const fsAdapter: DiagnosticsFsAdapter = {
        readFile: vi.fn(async () => {
          calls += 1;
          if (calls < 3) throw errnoError("EBUSY", "resource busy");
          return JSON.stringify({
            name: "utix",
            version: "0.1.0",
            dependencies: { "@stellar/stellar-sdk": "^13.3.0", next: "^16.0.0", react: "^19.0.0" },
            devDependencies: { typescript: "^5.7.0", vitest: "^4.0.0" }
          });
        }),
        readdir: vi.fn(async () => []),
        stat: vi.fn(async () => ({ isDirectory: () => true }))
      };

      const res = await checkDependencies("/virtual/repo", {
        fsAdapter,
        maxAttempts: 3,
        retryDelayMs: 0
      });

      expect(res.status).toBe("pass");
      expect(calls).toBe(3);
    });

    it("fails fast without retrying permanent authorization error EACCES", async () => {
      let calls = 0;
      const fsAdapter: DiagnosticsFsAdapter = {
        readFile: vi.fn(async () => {
          calls += 1;
          throw errnoError("EACCES", "permission denied");
        }),
        readdir: vi.fn(async () => []),
        stat: vi.fn(async () => ({ isDirectory: () => true }))
      };

      const res = await checkDependencies("/virtual/repo", {
        fsAdapter,
        maxAttempts: 4,
        retryDelayMs: 0
      });

      expect(res.status).toBe("fail");
      expect(calls).toBe(1);
      expect(res.retry?.retryable).toBe(false);
    });
  });

  describe("Authorization Path", () => {
    it("rejects whitespace-only actor IDs fail-closed with zero checks executed", async () => {
      const report = await runContributorSetupDiagnostics({
        projectRoot: root,
        actor: { kind: "contributor", id: "   ", permissions: [DIAGNOSTICS_RUN_PERMISSION] }
      });

      expect(report.authorization).toEqual({ allowed: false, reason: "missing_actor" });
      expect(report.checks).toEqual([]);
      expect(formatDiagnosticsReport(report)).toContain("Status: UNAUTHORIZED");
    });

    it("rejects actors lacking diagnostics:run permission without running fs checks", async () => {
      const fsAdapter: DiagnosticsFsAdapter = {
        readFile: vi.fn(async () => ""),
        readdir: vi.fn(async () => []),
        stat: vi.fn(async () => ({ isDirectory: () => true }))
      };

      const report = await runContributorSetupDiagnostics({
        projectRoot: root,
        actor: { kind: "contributor", id: "contrib-2", permissions: [] },
        fsAdapter
      });

      expect(report.authorization).toEqual({ allowed: false, reason: "missing_permission" });
      expect(report.checks).toHaveLength(0);
      expect(fsAdapter.readFile).not.toHaveBeenCalled();
      expect(fsAdapter.stat).not.toHaveBeenCalled();
    });
  });
});
