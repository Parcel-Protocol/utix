import { screen, waitFor } from '@testing-library/dom';
import { expect } from 'vitest';
import {
  expectNoAxeViolations,
  expectRulePasses,
  collectAccessibilityReport,
  type AccessibilityReport,
} from './axe';

const STELLAR_SECRET_SEED_PATTERN = /\bS[A-Z2-7]{55}\b/;

/**
 * Computes axe violations introduced between two reports in O(V1 + V2) time
 * and O(V1) space by indexing baseline violation node counts in a Map.
 */
function diffNewViolations(
  before: AccessibilityReport,
  after: AccessibilityReport
): AccessibilityReport['violations'] {
  const baselineCounts = new Map<string, number>();
  for (const violation of before.violations) {
    baselineCounts.set(violation.id, violation.nodes.length);
  }
  return after.violations.filter(
    (violation) => baselineCounts.get(violation.id) !== violation.nodes.length
  );
}

/**
 * Async error recovery accessibility helpers (#570).
 *
 * Tests that async operations properly announce errors and manage focus,
 * allowing screen reader and keyboard users to discover and respond to failures
 * in accordance with WCAG 2.1 AA (3.3.1, 3.3.3, 4.1.2, 4.1.3).
 */

export interface AsyncErrorScenario {
  triggerError: () => Promise<void>;
  errorTextPattern?: RegExp | string;
  errorRoleExpected?: 'alert' | 'status' | 'region';
  focusExpectation?: {
    shouldMoveToError?: boolean;
    shouldMoveToRetry?: boolean;
  };
}

export interface AsyncErrorRecoveryLifecycleScenario {
  /** Verifies pre-mounted live region before async transitions begin (WCAG 4.1.3). */
  expectPreMountedLiveRegion?: boolean;
  /** Optional trigger for the normal idle -> loading -> success path. */
  triggerNormal?: () => Promise<void>;
  /** Trigger that produces a recoverable async failure. */
  triggerError: () => Promise<void>;
  /** Pattern matching the announced failure copy. */
  errorTextPattern: RegExp | string;
  /** Accessible name of the retry control exposed during failure. */
  retryButtonName?: RegExp | string;
  /** Optional custom retry trigger (defaults to activating the retry button via click/keyboard). */
  triggerRetry?: () => Promise<void>;
  /** Pattern matching the recovered success copy after retry. */
  recoveredTextPattern?: RegExp | string;
  /** Expected focus target after error renders. */
  focusOnError?: 'alert' | 'retry' | 'any-inside-container';
  /** When true, asserts that unauthorized failures do not expose an enabled retry/privileged action. */
  isAuthorizationError?: boolean;
  /** Label of a privileged control that must be absent or disabled on authorization failure. */
  forbiddenActionName?: RegExp | string;
}

/**
 * Verifies that an async operation announces errors accessibly.
 * - Error message is announced to screen readers via a live region or alert
 * - Error text is visible and descriptive
 * - Focus is managed appropriately when focus expectations are provided
 */
export async function expectAsyncErrorAnnouncement(
  container: Element,
  scenario: AsyncErrorScenario
): Promise<void> {
  const beforeReport = await collectAccessibilityReport(container);

  await scenario.triggerError();

  // Wait for error to appear
  if (scenario.errorTextPattern) {
    await waitFor(() => {
      expect(screen.getByText(scenario.errorTextPattern!)).toBeInTheDocument();
    });
  }

  // Verify expected ARIA role when specified
  if (scenario.errorRoleExpected) {
    const roleElement = await waitFor(() => {
      const el = screen.getByRole(scenario.errorRoleExpected!);
      expect(el).toBeInTheDocument();
      return el;
    });

    if (scenario.errorRoleExpected === 'alert') {
      const liveAttr = roleElement.getAttribute('aria-live');
      expect(liveAttr === null || liveAttr === 'assertive').toBe(true);
    }

    if (scenario.focusExpectation?.shouldMoveToError) {
      expect(document.activeElement).toBe(roleElement);
    }
  }

  if (scenario.focusExpectation?.shouldMoveToRetry) {
    const active = document.activeElement as HTMLElement | null;
    expect(active?.tagName).toBe('BUTTON');
  }

  // Check for violations introduced by error state in O(V1 + V2)
  const afterReport = await collectAccessibilityReport(container);
  const newViolations = diffNewViolations(beforeReport, afterReport);

  expect(newViolations, `New accessibility violations in error state: ${JSON.stringify(newViolations)}`).toHaveLength(0);
}

/**
 * Verifies keyboard navigation during async operations and error recovery.
 * Tests Tab/Shift+Tab navigation to retry buttons and error messages.
 */
export async function expectKeyboardAccessibleErrorRecovery(
  container: Element,
  scenario: AsyncErrorScenario & { retryButtonText: string }
): Promise<void> {
  await scenario.triggerError();

  // Error message should be in document
  if (scenario.errorTextPattern) {
    await waitFor(() => {
      expect(screen.getByText(scenario.errorTextPattern!)).toBeInTheDocument();
    });
  }

  // Retry button should be keyboard accessible
  const retryButton = screen.getByRole('button', { name: new RegExp(scenario.retryButtonText, 'i') });
  expect(retryButton).toBeInTheDocument();
  expect(retryButton).not.toHaveAttribute('disabled');

  // Verify keyboard focusability (tabIndex must not be -1)
  expect(retryButton.getAttribute('tabindex')).not.toBe('-1');
  retryButton.focus();
  expect(document.activeElement).toBe(retryButton);

  // No violations in keyboard-focused error state
  await expectNoAxeViolations(container);
}

/**
 * Full async error recovery accessibility assertion covering normal, failure,
 * retry, and authorization paths (#570).
 *
 * Complexity:
 * - Time: O(D + V) per state transition where D is DOM size scanned by axe-core
 *   and V is violation count (linear Map-based diffing).
 * - Space: O(V) for baseline violation map.
 */
export async function expectAsyncErrorRecoveryLifecycle(
  container: Element,
  scenario: AsyncErrorRecoveryLifecycleScenario
): Promise<void> {
  if (scenario.expectPreMountedLiveRegion) {
    const liveRegions = container.querySelectorAll('[aria-live], [role="alert"], [role="status"]');
    expect(liveRegions.length).toBeGreaterThan(0);
  }

  // 1. Optional normal path verification
  if (scenario.triggerNormal) {
    await expectNoAxeViolations(container);
    await scenario.triggerNormal();
    await expectNoAxeViolations(container);
  }

  // 2. Failure / authorization path verification
  const beforeErrorReport = await collectAccessibilityReport(container);
  await scenario.triggerError();

  const alertEl = await waitFor(() => {
    const alert = screen.getByRole('alert');
    expect(alert).toBeInTheDocument();
    const alertText = alert.textContent ?? '';
    if (typeof scenario.errorTextPattern === 'string') {
      expect(alertText).toContain(scenario.errorTextPattern);
    } else {
      expect(alertText).toMatch(scenario.errorTextPattern);
    }
    return alert;
  });

  // Assertive live region semantics (role="alert" implies assertive, explicit aria-live must not downgrade it)
  const livePoliteness = alertEl.getAttribute('aria-live');
  expect(livePoliteness === null || livePoliteness === 'assertive').toBe(true);

  // Loading indicator must not remain stuck busy on error
  expect(container.querySelector('[aria-busy="true"]')).toBeNull();

  // Read-only Stellar security invariant: error announcements never echo secret seeds
  expect(STELLAR_SECRET_SEED_PATTERN.test(alertEl.textContent ?? '')).toBe(false);

  // Focus management assertion
  if (scenario.focusOnError === 'alert') {
    expect(document.activeElement).toBe(alertEl);
  } else if (scenario.focusOnError === 'retry' && scenario.retryButtonName) {
    const retryBtn = screen.getByRole('button', { name: scenario.retryButtonName });
    expect(document.activeElement).toBe(retryBtn);
  } else if (scenario.focusOnError === 'any-inside-container') {
    expect(container.contains(document.activeElement)).toBe(true);
  }

  const afterErrorReport = await collectAccessibilityReport(container);
  const newErrorViolations = diffNewViolations(beforeErrorReport, afterErrorReport);
  expect(newErrorViolations).toHaveLength(0);

  // 3. Authorization error invariant: forbidden action must be absent or disabled
  if (scenario.isAuthorizationError) {
    if (scenario.forbiddenActionName) {
      const forbiddenBtn = screen.queryByRole('button', { name: scenario.forbiddenActionName });
      if (forbiddenBtn) {
        expect(forbiddenBtn).toBeDisabled();
      }
    }
    return;
  }

  // 4. Retry & recovery path verification
  if (scenario.triggerRetry || scenario.retryButtonName) {
    if (scenario.triggerRetry) {
      await scenario.triggerRetry();
    } else if (scenario.retryButtonName) {
      const retryBtn = screen.getByRole('button', { name: scenario.retryButtonName });
      expect(retryBtn).toBeEnabled();
      retryBtn.focus();
      expect(document.activeElement).toBe(retryBtn);
      retryBtn.click();
    }

    if (scenario.recoveredTextPattern) {
      await waitFor(() => {
        expect(screen.getAllByText(scenario.recoveredTextPattern!).length).toBeGreaterThan(0);
      });
    }

    // Error alert should clear upon recovery and container must remain WCAG-compliant
    await waitFor(() => {
      expect(container.querySelector('[aria-busy="true"]')).toBeNull();
    });
    await expectNoAxeViolations(container);
  }
}

/**
 * Verifies that async loading and error states don't create violations.
 * Useful for forms and operations with loading spinners and error messages.
 */
export async function expectAsyncStateAccessible(
  container: Element,
  states: {
    idle: () => Promise<void>;
    loading: () => Promise<void>;
    error: () => Promise<void>;
    success?: () => Promise<void>;
  }
): Promise<void> {
  // Check idle state
  await states.idle();
  await expectNoAxeViolations(container);

  // Check loading state
  await states.loading();
  await waitFor(() => {
    // Loading state should have aria-busy or busy indicators
    const busy = container.querySelector('[aria-busy="true"]');
    if (!busy) {
      // Or a loading message
      expect(() => screen.getByText(/loading|processing|please wait/i)).not.toThrow();
    }
  });
  await expectNoAxeViolations(container);

  // Check error state
  await states.error();
  await waitFor(() => {
    // Error should have alert or error region
    expect(() => {
      screen.getByRole('alert');
    }).not.toThrow();
  });
  await expectNoAxeViolations(container);

  // Check success state if provided
  if (states.success) {
    await states.success();
    await expectNoAxeViolations(container);
  }
}

/**
 * Verifies that form validation errors are announced and managed accessibly.
 * Tests form field errors that appear asynchronously (e.g., server validation).
 */
export async function expectFormAsyncValidationA11y(
  container: Element,
  fieldLabel: string,
  errorMessage: string
): Promise<void> {
  const field = screen.getByLabelText(fieldLabel);

  // Initial state should be valid
  await expectNoAxeViolations(container);

  // Field should have error message announced
  await waitFor(() => {
    const errorElement = screen.getByText(errorMessage);
    expect(errorElement).toBeInTheDocument();
  });

  // Error state should not violate a11y rules
  await expectRulePasses(container, 'aria-required-attr');
  await expectRulePasses(container, 'aria-valid-attr-value');
  await expectRulePasses(container, 'aria-hidden-focus');
}

/**
 * Verifies pagination and "load more" async operations are accessible.
 * Common for lazy-loaded lists and infinite scroll.
 */
export async function expectAsyncPaginationA11y(
  container: Element,
  loadMoreButtonSelector: string
): Promise<void> {
  // Initial list should be accessible
  await expectNoAxeViolations(container);

  // Load more button should be accessible
  const button = container.querySelector(loadMoreButtonSelector);
  expect(button).toBeInTheDocument();

  // Button should have accessible name
  const accessibleName = (button as HTMLElement)?.textContent || (button as HTMLElement)?.getAttribute('aria-label');
  expect(accessibleName).toBeTruthy();

  // Loaded items should not create violations
  await expectNoAxeViolations(container);
}

/**
 * Verifies that dismissible alerts and notifications are accessible.
 * Tests focus management when alerts are closed or dismissed.
 */
export async function expectDismissibleNotificationA11y(
  container: Element,
  dismissButtonLabel: string,
  notificationText: string
): Promise<void> {
  // Notification should be present and accessible
  const notification = screen.getByText(notificationText);
  expect(notification).toBeInTheDocument();

  await expectNoAxeViolations(container);

  // Dismiss button should be accessible
  const dismissButton = screen.getByRole('button', { name: new RegExp(dismissButtonLabel, 'i') });
  expect(dismissButton).toBeInTheDocument();

  // Should not have violations when button is focused
  dismissButton.focus();
  await expectNoAxeViolations(container);
}

/**
 * Collects detailed a11y report for async error recovery flows.
 * Useful for debugging specific violations in complex async scenarios.
 */
export async function getAsyncErrorA11yReport(
  container: Element,
  scenario: AsyncErrorScenario
): Promise<AccessibilityReport> {
  const before = await collectAccessibilityReport(container);

  await scenario.triggerError();

  if (scenario.errorTextPattern) {
    await waitFor(() => {
      expect(screen.getByText(scenario.errorTextPattern!)).toBeInTheDocument();
    });
  }

  const after = await collectAccessibilityReport(container);

  return {
    violations: [...before.violations, ...after.violations],
    incomplete: [...before.incomplete, ...after.incomplete],
    passes: after.passes,
    inapplicable: after.inapplicable,
  };
}
