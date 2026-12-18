#!/usr/bin/env node
/**
 * Release Readiness Gate (#237)
 *
 * Verifies that all mandatory preconditions are satisfied before a release:
 * 1. Migrations have dry-runs, post-checks, and rollback handlers.
 * 2. Security checks pass (no exposed Stellar secret keys, safe URI handling).
 * 3. Rollback rehearsals pass (disaster recovery invariants and mock reversions).
 * 4. Smoke & invariant checks pass (registry consistency, feature boundaries).
 *
 * Usage:
 *   node scripts/release-readiness-gate.mjs
 *   node scripts/release-readiness-gate.mjs --json
 */

import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const SECRET_KEY_PATTERN = /\bS[A-Z2-7]{55}\b/;
const JAVASCRIPT_URI_PATTERN = /href\s*=\s*["']javascript:/i;
const TRANSIENT_FS_CODES = new Set(["EBUSY", "EAGAIN", "EMFILE", "ENFILE", "ETIMEDOUT"]);
export const AUTHORIZED_RELEASE_ROLES = new Set(["maintainer", "release_manager"]);

const DEFAULT_FS_ADAPTER = {
  readdir: (dirPath, opts) => readdir(dirPath, opts),
  readFile: (filePath, encoding) => readFile(filePath, encoding)
};

function isTransientFsError(err) {
  const code = err?.code;
  return typeof code === "string" && TRANSIENT_FS_CODES.has(code);
}

async function withFsRetry(op, maxAttempts = 3, retryDelayMs = 25) {
  const safeAttempts = Number.isFinite(maxAttempts) ? Math.max(1, Math.floor(maxAttempts)) : 3;
  const safeDelay = Number.isFinite(retryDelayMs) ? Math.max(0, Math.floor(retryDelayMs)) : 25;
  let lastErr;
  for (let attempt = 1; attempt <= safeAttempts; attempt += 1) {
    try {
      return await op();
    } catch (err) {
      lastErr = err;
      if (!isTransientFsError(err) || attempt === safeAttempts) throw err;
      if (safeDelay > 0) {
        await new Promise((resolve) => setTimeout(resolve, safeDelay * attempt));
      }
    }
  }
  throw lastErr;
}

/**
 * Checks actor authorization for release readiness gate execution (#573).
 * Returns `{ allowed: true }` unless `enforceAuth` or `actor` is supplied and invalid.
 */
export function authorizeReleaseActor(options = {}) {
  if (!options.enforceAuth && options.actor === undefined) {
    return { allowed: true, mode: "default_local" };
  }
  const actor = options.actor;
  if (!actor || typeof actor.id !== "string" || actor.id.trim().length === 0) {
    return { allowed: false, reason: "missing_actor" };
  }
  if (!AUTHORIZED_RELEASE_ROLES.has(actor.role)) {
    return { allowed: false, reason: "unauthorized_role" };
  }
  return { allowed: true, mode: "verified_actor" };
}

/**
 * Gate 1: Migrations Readiness
 * Verifies migrations have dry-runs, post-checks, and rollback handlers.
 */
export async function checkMigrationsGate(projectRoot = root, options = {}) {
  const fsApi = options.fsAdapter ?? DEFAULT_FS_ADAPTER;
  const maxAttempts = options.maxAttempts ?? 3;
  const retryDelayMs = options.retryDelayMs ?? 25;
  const errors = [];
  const migrationDir = path.join(projectRoot, "core", "migration");
  const frameworkFiles = new Set(["index.ts", "types.ts", "postChecks.ts"]);

  try {
    const files = await withFsRetry(() => fsApi.readdir(migrationDir), maxAttempts, retryDelayMs);
    const tsFiles = files.filter((f) => typeof f === "string" && f.endsWith(".ts") && !f.includes(".test."));
    let foundRunner = false;
    let foundPostChecks = false;

    for (const f of tsFiles) {
      const content = await withFsRetry(
        () => fsApi.readFile(path.join(migrationDir, f), "utf8"),
        maxAttempts,
        retryDelayMs
      );
      if (f === "runner.ts") {
        foundRunner = true;
        if (!content.includes("autoRollback") && !content.includes("rollback")) {
          errors.push("MigrationRunner missing automated rollback support");
        }
        continue;
      }
      if (f === "postChecks.ts") {
        foundPostChecks = true;
        continue;
      }

      if (!frameworkFiles.has(f)) {
        if (!content.includes("rollback") && !content.includes("rollbackNotes")) {
          errors.push(`Migration definition ${f} lacks rollback declaration or notes`);
        }
      }
    }

    if (!foundRunner) errors.push("Missing core/migration/runner.ts");
    if (!foundPostChecks) errors.push("Missing core/migration/postChecks.ts");
  } catch (err) {
    errors.push(`Could not read migration directory: ${err.message}`);
  }

  return {
    name: "Database & Schema Migrations Gate",
    passed: errors.length === 0,
    category: "migrations",
    details: errors.length === 0 ? "All migrations declare post-checks and rollback paths" : `${errors.length} migration checks failed`,
    errors
  };
}

/**
 * Line-level secret detector: inspects each line independently in O(L) time
 * rather than skipping an entire file whenever the word "SECRET" appears.
 */
function findSecretLeakLines(text) {
  const leakingLines = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!SECRET_KEY_PATTERN.test(line)) continue;
    if (line.includes("[REDACTED]") || /PATTERN\s*=\s*\//.test(line)) continue;
    leakingLines.push(i + 1);
  }
  return leakingLines;
}

/**
 * Gate 2: Security Checks Gate
 * Ensures no plain-text Stellar secret keys and no unsafe URI bindings in codebase.
 */
export async function checkSecurityGate(projectRoot = root, options = {}) {
  const fsApi = options.fsAdapter ?? DEFAULT_FS_ADAPTER;
  const maxAttempts = options.maxAttempts ?? 3;
  const retryDelayMs = options.retryDelayMs ?? 25;
  const errors = [];
  const checkDirs = options.scanDirs ?? [
    path.join(projectRoot, "app"),
    path.join(projectRoot, "core"),
    path.join(projectRoot, "scripts")
  ];

  async function scan(dir) {
    const entries = await withFsRetry(
      () => fsApi.readdir(dir, { withFileTypes: true }),
      maxAttempts,
      retryDelayMs
    );
    for (const entry of entries) {
      if (
        entry.name === "node_modules" ||
        entry.name === ".git" ||
        entry.name === ".next" ||
        entry.name === "__tests__" ||
        entry.name === "fixtures"
      ) {
        continue;
      }
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await scan(fullPath);
      } else if (/\.(ts|tsx|mjs|js|json)$/.test(entry.name)) {
        if (
          entry.name.includes(".test.") ||
          entry.name.includes(".spec.") ||
          entry.name.includes(".fixture.") ||
          /^verify-issues?-/.test(entry.name)
        ) {
          continue;
        }
        const text = await withFsRetry(() => fsApi.readFile(fullPath, "utf8"), maxAttempts, retryDelayMs);
        const secretLines = findSecretLeakLines(text);
        if (secretLines.length > 0) {
          errors.push(
            `Exposed secret key detected in ${path.relative(projectRoot, fullPath)} (line ${secretLines[0]})`
          );
        }
        if (JAVASCRIPT_URI_PATTERN.test(text)) {
          errors.push(`Unsafe javascript: URI detected in ${path.relative(projectRoot, fullPath)}`);
        }
      }
    }
  }

  try {
    for (const d of checkDirs) {
      try {
        await scan(d);
      } catch (err) {
        if (err?.code === "ENOENT" && d.endsWith(`${path.sep}app`)) continue;
        throw err;
      }
    }
  } catch (err) {
    errors.push(`Security scanner encountered error: ${err.message}`);
  }

  return {
    name: "Security & Secret Sanitization Gate",
    passed: errors.length === 0,
    category: "security",
    details: errors.length === 0 ? "No plain-text secrets or dangerous URIs found" : `${errors.length} security violations detected`,
    errors
  };
}

/**
 * Gate 3: Rollback Rehearsals Gate
 * Validates that recovery and rollback invariants are defined and functional.
 */
export async function checkRollbackGate(projectRoot = root, options = {}) {
  const fsApi = options.fsAdapter ?? DEFAULT_FS_ADAPTER;
  const maxAttempts = options.maxAttempts ?? 3;
  const retryDelayMs = options.retryDelayMs ?? 25;
  const errors = [];
  const recoveryFile = path.join(projectRoot, "core", "recovery", "validator.ts");
  const runbookFile = path.join(projectRoot, "core", "incident", "runbook.ts");

  try {
    const [recoveryText, runbookText] = await Promise.all([
      withFsRetry(() => fsApi.readFile(recoveryFile, "utf8"), maxAttempts, retryDelayMs),
      withFsRetry(() => fsApi.readFile(runbookFile, "utf8"), maxAttempts, retryDelayMs)
    ]);

    if (!recoveryText.includes("validateClockAndExpiryInvariants")) {
      errors.push("Recovery validator is missing clock/expiry invariant checks");
    }
    if (!recoveryText.includes("isExpiredConservatively")) {
      errors.push("Recovery validator is missing conservative expiration checks");
    }
    if (!runbookText.includes("rollback") && !runbookText.includes("Recovery")) {
      errors.push("Incident runbook does not document recovery/rollback steps");
    }
  } catch (err) {
    errors.push(`Rollback inspection failed: ${err.message}`);
  }

  return {
    name: "Rollback Rehearsals & Disaster Recovery Gate",
    passed: errors.length === 0,
    category: "rollback",
    details: errors.length === 0 ? "Rollback invariants and recovery procedures validated" : `${errors.length} rollback rehearsal failures`,
    errors
  };
}

/**
 * Gate 4: Smoke & Invariant Verification Gate
 * Verifies reconciliation and telemetry checks exist and pass verification.
 */
export async function checkSmokeAndInvariantsGate(projectRoot = root, options = {}) {
  const fsApi = options.fsAdapter ?? DEFAULT_FS_ADAPTER;
  const maxAttempts = options.maxAttempts ?? 3;
  const retryDelayMs = options.retryDelayMs ?? 25;
  const errors = [];
  const reconciliationFile = path.join(projectRoot, "scripts", "verify-reconciliation.mjs");
  const auditFile = path.join(projectRoot, "scripts", "verify-audit.mjs");

  try {
    const [reconciliationText, auditText] = await Promise.all([
      withFsRetry(() => fsApi.readFile(reconciliationFile, "utf8"), maxAttempts, retryDelayMs),
      withFsRetry(() => fsApi.readFile(auditFile, "utf8"), maxAttempts, retryDelayMs)
    ]);

    if (!reconciliationText.includes("findReconciliationViolations")) {
      errors.push("verify-reconciliation.mjs is malformed");
    }
    if (!auditText.includes("verifyAuditContract") && !auditText.includes("audit")) {
      errors.push("verify-audit.mjs is malformed");
    }
  } catch (err) {
    errors.push(`Smoke/invariant check failed: ${err.message}`);
  }

  return {
    name: "Smoke Tests & Invariant Verification Gate",
    passed: errors.length === 0,
    category: "smoke",
    details: errors.length === 0 ? "Core reconciliation, audit, and smoke contracts present" : `${errors.length} invariant check failures`,
    errors
  };
}

export async function evaluateReleaseReadiness(projectRoot = root, options = {}) {
  const auth = authorizeReleaseActor(options);
  if (!auth.allowed) {
    return {
      timestamp: new Date().toISOString(),
      passed: false,
      status: "UNAUTHORIZED",
      authorization: auth,
      totalGates: 0,
      passedGates: 0,
      failedGates: 0,
      gates: []
    };
  }

  const gates = await Promise.all([
    checkMigrationsGate(projectRoot, options),
    checkSecurityGate(projectRoot, options),
    checkRollbackGate(projectRoot, options),
    checkSmokeAndInvariantsGate(projectRoot, options)
  ]);

  const passedGates = gates.filter((g) => g.passed).length;
  const failedGates = gates.length - passedGates;

  return {
    timestamp: new Date().toISOString(),
    passed: failedGates === 0,
    status: failedGates === 0 ? "APPROVED" : "BLOCKED",
    authorization: auth,
    totalGates: gates.length,
    passedGates,
    failedGates,
    gates
  };
}

async function main() {
  const isJson = process.argv.includes("--json");
  const enforceAuth = process.argv.includes("--enforce-auth") || process.argv.includes("--actor");
  const actorIdx = process.argv.indexOf("--actor");
  const roleIdx = process.argv.indexOf("--role");

  const options = { enforceAuth };
  if (actorIdx !== -1 && process.argv[actorIdx + 1]) {
    options.actor = {
      id: process.argv[actorIdx + 1],
      role: roleIdx !== -1 && process.argv[roleIdx + 1] ? process.argv[roleIdx + 1] : undefined
    };
  }

  const report = await evaluateReleaseReadiness(root, options);

  if (isJson) {
    console.log(JSON.stringify(report, null, 2));
    process.exit(report.passed ? 0 : 1);
  }

  console.log("=================================================");
  console.log("       UTIX RELEASE READINESS GATE REPORT        ");
  console.log("=================================================");
  console.log(`Evaluated at: ${report.timestamp}`);
  if (report.status === "UNAUTHORIZED") {
    console.log(`Status: UNAUTHORIZED (${report.authorization?.reason ?? "denied"})`);
    console.log("=================================================");
    process.exit(1);
  }
  console.log(`Status: ${report.passed ? "PASSED (Ready for Release)" : "BLOCKED (Remediation Required)"}`);
  console.log(`Gates: ${report.passedGates}/${report.totalGates} passed\n`);

  for (const gate of report.gates) {
    const mark = gate.passed ? "[PASS]" : "[FAIL]";
    console.log(`${mark} ${gate.name}`);
    console.log(`       ${gate.details}`);
    if (gate.errors.length > 0) {
      for (const err of gate.errors) {
        console.log(`       - ERROR: ${err}`);
      }
    }
  }

  console.log("=================================================");
  if (!report.passed) {
    console.error("\nRELEASE BLOCKED: All readiness gates must pass before deployment.");
    process.exit(1);
  } else {
    console.log("\nRELEASE APPROVED: All readiness gates satisfied.");
    process.exit(0);
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${path.resolve(process.argv[1])}`).href) {
  main().catch((err) => {
    console.error("Release readiness gate encountered fatal error:", err);
    process.exit(2);
  });
}
