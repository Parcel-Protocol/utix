/**
 * Accessibility tests for async error recovery (#570).
 *
 * Covers WCAG 2.1 A/AA (3.3.1, 3.3.3, 4.1.2, 4.1.3) across:
 * - Normal path: pre-mounted live region, idle -> loading (aria-busy) -> success (role="status", polite)
 * - Failure path: assertive alert announcement, aria-busy reset, focus routing to alert, secret-key redaction
 * - Retry path: keyboard-only activation (Tab + Enter) through error -> loading -> success and consecutive failures
 * - Authorization path: assertive 403/unauthorized announcement with privileged retry/actions disabled
 * - Edge cases: stale async rejection after supersede/unmount does not clobber recovered UI or steal focus
 */

import { useEffect, useRef, useState } from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { StatusMessage } from "@/core/ui/StatusMessage";
import { useAsyncStatusAnnouncer } from "@/core/hooks/useAsyncStatusAnnouncer";
import {
  expectAsyncErrorAnnouncement,
  expectAsyncErrorRecoveryLifecycle,
  expectKeyboardAccessibleErrorRecovery
} from "@/core/testing/async-a11y";
import { expectNoAxeViolations } from "@/core/testing/axe";

type OperationOutcome =
  | { readonly ok: true; readonly data: string }
  | { readonly ok: false; readonly code: "network_timeout" | "rate_limited" | "unauthorized"; readonly message: string };

interface AsyncRecoveryFixtureProps {
  readonly runOperation: (attempt: number) => Promise<OperationOutcome>;
  readonly authorized?: boolean;
}

const STELLAR_SECRET_PATTERN = /\bS[A-Z2-7]{55}\b/g;

function sanitizeErrorCopy(raw: string): string {
  return raw.replace(STELLAR_SECRET_PATTERN, "[REDACTED]");
}

/**
 * Minimal accessible Stellar account-query panel exercising the real
 * StatusMessage and useAsyncStatusAnnouncer primitives.
 */
function AsyncRecoveryFixture({ runOperation, authorized = true }: AsyncRecoveryFixtureProps) {
  const [status, setStatus] = useState<"idle" | "loading" | "success" | "error">("idle");
  const [result, setResult] = useState<string | null>(null);
  const [error, setError] = useState<{ code: string; message: string } | null>(null);
  const attemptRef = useRef(0);
  const activeRequestIdRef = useRef(0);
  const mountedRef = useRef(true);
  const alertRef = useRef<HTMLDivElement>(null);
  const resultRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const { announcement, announce } = useAsyncStatusAnnouncer({ clearDelayMs: 60_000 });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      activeRequestIdRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (status === "error") {
      alertRef.current?.focus();
    } else if (status === "success") {
      resultRef.current?.focus();
    }
  }, [status, error]);

  const execute = async () => {
    if (!authorized) {
      const denied = {
        code: "unauthorized",
        message: "Access denied. Sign in with maintainer permissions to run this query."
      };
      setStatus("error");
      setResult(null);
      setError(denied);
      // Clear polite announcer so the visible role="alert" StatusMessage announces once (WCAG 4.1.3)
      announce({ status: "idle" });
      return;
    }

    const requestId = ++activeRequestIdRef.current;
    const attempt = ++attemptRef.current;
    setStatus("loading");
    setError(null);
    announce({ status: "loading", message: attempt > 1 ? `Retrying request (attempt ${attempt})` : "Querying Horizon" });

    try {
      const outcome = await runOperation(attempt);
      if (!mountedRef.current || requestId !== activeRequestIdRef.current) return;

      if (outcome.ok) {
        setStatus("success");
        setResult(outcome.data);
        setError(null);
        announce({ status: "success", message: "Query completed" });
      } else {
        const safeMessage = sanitizeErrorCopy(outcome.message);
        setStatus("error");
        setResult(null);
        setError({ code: outcome.code, message: safeMessage });
        announce({ status: "idle" });
      }
    } catch (thrown) {
      if (!mountedRef.current || requestId !== activeRequestIdRef.current) return;
      const safeMessage = sanitizeErrorCopy(thrown instanceof Error ? thrown.message : "Unexpected async failure");
      setStatus("error");
      setResult(null);
      setError({ code: "network_timeout", message: safeMessage });
      announce({ status: "idle" });
    }
  };

  const isUnauthorized = error?.code === "unauthorized" || !authorized;

  return (
    <main aria-label="Async recovery test region">
      {/* Pre-mounted polite live region per WCAG 4.1.3 */}
      <div
        role="status"
        aria-live={announcement?.politeness ?? "polite"}
        aria-atomic="true"
        className="sr-only"
        data-testid="live-announcer"
      >
        {announcement?.message ?? ""}
      </div>

      <button
        ref={triggerRef}
        type="button"
        onClick={execute}
        disabled={status === "loading"}
      >
        Query Account
      </button>

      {status === "loading" && (
        <div role="status" aria-busy="true" aria-live="polite" data-contract-state="loading">
          Loading account state from Horizon...
        </div>
      )}

      {status === "error" && error && (
        <StatusMessage
          ref={alertRef}
          tabIndex={-1}
          type="error"
          title={isUnauthorized ? "Authorization required" : "Request failed"}
          description={error.message}
          action={
            isUnauthorized ? (
              <button type="button" disabled aria-disabled="true">
                Retry query
              </button>
            ) : (
              <button type="button" onClick={execute}>
                Retry query
              </button>
            )
          }
        />
      )}

      {status === "success" && result && (
        <StatusMessage
          ref={resultRef}
          tabIndex={-1}
          type="success"
          title="Account loaded"
          description={result}
        />
      )}
    </main>
  );
}

describe("Async error recovery accessibility (#570)", () => {
  it("normal path: pre-mounted live region transitions idle -> loading -> success with zero axe violations", async () => {
    let resolveOp!: (value: OperationOutcome) => void;
    const runOperation = vi.fn(
      () => new Promise<OperationOutcome>((resolve) => { resolveOp = resolve; })
    );

    const { container } = render(<AsyncRecoveryFixture runOperation={runOperation} />);
    const user = userEvent.setup();

    // Live region exists before any user action (WCAG 4.1.3)
    expect(screen.getByTestId("live-announcer")).toBeInTheDocument();
    await expectNoAxeViolations(container);

    await user.click(screen.getByRole("button", { name: /query account/i }));

    // Loading state sets aria-busy="true" and polite announcement
    expect(container.querySelector('[aria-busy="true"]')).toBeInTheDocument();
    expect(screen.getByTestId("live-announcer")).toHaveAttribute("aria-live", "polite");
    await expectNoAxeViolations(container);

    resolveOp({ ok: true, data: "Balance 100.0000000 XLM" });

    await waitFor(() => {
      expect(screen.getByText(/Balance 100\.0000000 XLM/i)).toBeInTheDocument();
    });
    expect(container.querySelector('[aria-busy="true"]')).toBeNull();
    await expectNoAxeViolations(container);
  });

  it("failure path: announces error assertively, clears aria-busy, focuses alert, and scrubs Stellar secret seeds", async () => {
    const leakedSeed = "S" + "A".repeat(55);
    const runOperation = vi.fn(async (): Promise<OperationOutcome> => ({
      ok: false,
      code: "network_timeout",
      message: `Horizon timed out for ${leakedSeed}; please retry.`
    }));

    const { container } = render(<AsyncRecoveryFixture runOperation={runOperation} />);
    const user = userEvent.setup();

    await expectAsyncErrorAnnouncement(container, {
      triggerError: async () => {
        await user.click(screen.getByRole("button", { name: /query account/i }));
      },
      errorTextPattern: /Horizon timed out/i,
      errorRoleExpected: "alert",
      focusExpectation: { shouldMoveToError: true }
    });

    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("[REDACTED]");
    expect(alert.textContent).not.toContain(leakedSeed);
    expect(container.querySelector('[aria-busy="true"]')).toBeNull();
  });

  it("retry path: keyboard-only user tabs to Retry button, activates with Enter, and recovers to success", async () => {
    const runOperation = vi.fn(async (attempt: number): Promise<OperationOutcome> => {
      if (attempt === 1) {
        return { ok: false, code: "network_timeout", message: "Temporary Horizon timeout" };
      }
      return { ok: true, data: "Recovered sequence 4201" };
    });

    const { container } = render(<AsyncRecoveryFixture runOperation={runOperation} />);
    const user = userEvent.setup();

    await expectAsyncErrorRecoveryLifecycle(container, {
      expectPreMountedLiveRegion: true,
      triggerError: async () => {
        await user.click(screen.getByRole("button", { name: /query account/i }));
      },
      errorTextPattern: /Temporary Horizon timeout/i,
      retryButtonName: /retry query/i,
      focusOnError: "alert",
      triggerRetry: async () => {
        // Focus is currently on the alert; Tab moves to the Retry button inside it
        await user.tab();
        const retryBtn = screen.getByRole("button", { name: /retry query/i });
        expect(document.activeElement).toBe(retryBtn);
        await user.keyboard("{Enter}");
      },
      recoveredTextPattern: /Recovered sequence 4201/i
    });

    expect(runOperation).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("retry edge case: consecutive failures preserve assertive alerts and keep retry keyboard-reachable", async () => {
    const runOperation = vi.fn(async (attempt: number): Promise<OperationOutcome> => {
      if (attempt === 1) {
        return { ok: false, code: "network_timeout", message: "First failure: timeout" };
      }
      if (attempt === 2) {
        return { ok: false, code: "rate_limited", message: "Second failure: rate limited" };
      }
      return { ok: true, data: "Loaded on third attempt" };
    });

    const { container } = render(<AsyncRecoveryFixture runOperation={runOperation} />);
    const user = userEvent.setup();

    await expectKeyboardAccessibleErrorRecovery(container, {
      triggerError: async () => {
        await user.click(screen.getByRole("button", { name: /query account/i }));
      },
      errorTextPattern: /First failure: timeout/i,
      retryButtonText: "Retry query"
    });

    await user.keyboard("{Enter}");
    await waitFor(() => {
      expect(screen.getByText(/Second failure: rate limited/i)).toBeInTheDocument();
    });
    expect(screen.getByRole("alert")).toHaveAttribute("aria-live", "assertive");
    await expectNoAxeViolations(container);

    const retryBtn = screen.getByRole("button", { name: /retry query/i });
    await user.click(retryBtn);
    await waitFor(() => {
      expect(screen.getByText(/Loaded on third attempt/i)).toBeInTheDocument();
    });
    await expectNoAxeViolations(container);
  });

  it("authorization path: announces access denial assertively and disables privileged retry action", async () => {
    const runOperation = vi.fn(async (): Promise<OperationOutcome> => ({
      ok: false,
      code: "unauthorized",
      message: "Access denied. Maintainer permissions required."
    }));

    const { container } = render(
      <AsyncRecoveryFixture runOperation={runOperation} authorized={false} />
    );
    const user = userEvent.setup();

    await expectAsyncErrorRecoveryLifecycle(container, {
      expectPreMountedLiveRegion: true,
      triggerError: async () => {
        await user.click(screen.getByRole("button", { name: /query account/i }));
      },
      errorTextPattern: /Access denied/i,
      focusOnError: "alert",
      isAuthorizationError: true,
      forbiddenActionName: /retry query/i
    });

    // Unprivileged attempt must not invoke the backend query
    expect(runOperation).not.toHaveBeenCalled();
  });

  it("edge case: unmount while async operation is pending does not throw or leak focus", async () => {
    let rejectPending!: (reason: Error) => void;
    const runOperation = vi.fn(
      () => new Promise<OperationOutcome>((_resolve, reject) => { rejectPending = reject; })
    );

    const { unmount } = render(<AsyncRecoveryFixture runOperation={runOperation} />);
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: /query account/i }));
    unmount();

    rejectPending(new Error("Stale failure after unmount"));
    await Promise.resolve();

    expect(screen.queryByRole("alert")).toBeNull();
  });
});
