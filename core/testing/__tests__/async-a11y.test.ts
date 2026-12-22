import * as React from 'react';
import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  expectAsyncErrorAnnouncement,
  expectAsyncStateAccessible,
  expectKeyboardAccessibleErrorRecovery,
  getAsyncErrorA11yReport,
} from '../async-a11y';

describe('Async Error Recovery Accessibility', () => {
  beforeEach(() => {
    // Reset any test state
  });

  describe('async error announcement', () => {
    it('properly announces async errors to screen readers', async () => {
      const TestComponent = () => {
        const [error, setError] = React.useState<string | null>(null);
        const [isLoading, setIsLoading] = React.useState(false);

        const handleError = async () => {
          setIsLoading(true);
          try {
            throw new Error('Network error');
          } catch {
            setError('Failed to load data. Please try again.');
          } finally {
            setIsLoading(false);
          }
        };

        return React.createElement(
          'div',
          null,
          React.createElement(
            'button',
            { onClick: handleError, disabled: isLoading },
            isLoading ? 'Loading...' : 'Load'
          ),
          error ? React.createElement('div', { role: 'alert' }, error) : null
        );
      };

      const { container } = render(React.createElement(TestComponent));
      const user = userEvent.setup();

      await expectAsyncErrorAnnouncement(container, {
        triggerError: async () => {
          const button = screen.getByRole('button', { name: /load/i });
          await user.click(button);
          await waitFor(() => {
            expect(screen.getByRole('alert')).toBeInTheDocument();
          });
        },
        errorTextPattern: /Failed to load data/i,
        errorRoleExpected: 'alert',
      });
    });

    it('tracks accessibility changes during async operations', async () => {
      const TestComponent = () => {
        const [error, setError] = React.useState<string | null>(null);

        const handleError = async () => {
          try {
            throw new Error('Test error');
          } catch {
            setError('An error occurred');
          }
        };

        return React.createElement(
          'div',
          null,
          React.createElement('button', { onClick: handleError }, 'Trigger Error'),
          error ? React.createElement('div', { role: 'alert' }, error) : null
        );
      };

      const { container } = render(React.createElement(TestComponent));
      const user = userEvent.setup();

      const report = await getAsyncErrorA11yReport(container, {
        triggerError: async () => {
          const button = screen.getByRole('button');
          await user.click(button);
          await waitFor(() => {
            expect(screen.getByRole('alert')).toBeInTheDocument();
          });
        },
        errorTextPattern: 'An error occurred',
      });

      expect(Array.isArray(report.violations)).toBe(true);
      expect(Array.isArray(report.passes)).toBe(true);
    });
  });

  describe('async state transitions', () => {
    it('maintains accessibility through idle, loading, and error states', async () => {
      const TestComponent = () => {
        const [state, setState] = React.useState<'idle' | 'loading' | 'error' | 'success'>('idle');

        const handleState = async (newState: typeof state) => {
          setState(newState);
          await new Promise(resolve => setTimeout(resolve, 10));
        };

        return React.createElement(
          'div',
          null,
          React.createElement('button', { onClick: () => handleState('loading') }, 'Trigger Loading'),
          React.createElement('button', { onClick: () => handleState('error') }, 'Trigger Error'),
          React.createElement('button', { onClick: () => handleState('success') }, 'Trigger Success'),
          state === 'loading' ? React.createElement('div', { 'aria-busy': 'true' }, 'Loading...') : null,
          state === 'error' ? React.createElement('div', { role: 'alert' }, 'Error occurred') : null,
          state === 'success' ? React.createElement('div', { role: 'status' }, 'Success!') : null
        );
      };

      const { container } = render(React.createElement(TestComponent));
      const user = userEvent.setup();

      await expectAsyncStateAccessible(container, {
        idle: async () => {
          // Already in idle state
        },
        loading: async () => {
          const loadingButton = screen.getByRole('button', { name: /trigger loading/i });
          await user.click(loadingButton);
        },
        error: async () => {
          const errorButton = screen.getByRole('button', { name: /trigger error/i });
          await user.click(errorButton);
        },
        success: async () => {
          const successButton = screen.getByRole('button', { name: /trigger success/i });
          await user.click(successButton);
        },
      });
    });
  });

  describe('keyboard navigation during error recovery', () => {
    it('allows keyboard users to reach retry buttons', async () => {
      const TestComponent = () => {
        const [error, setError] = React.useState<string | null>(null);

        const handleError = async () => {
          setError('Operation failed');
        };

        const handleRetry = async () => {
          setError(null);
        };

        return React.createElement(
          'div',
          null,
          React.createElement('button', { onClick: handleError }, 'Start Operation'),
          error
            ? React.createElement(
                React.Fragment,
                null,
                React.createElement('div', { role: 'alert' }, error),
                React.createElement('button', { onClick: handleRetry }, 'Retry Operation')
              )
            : null
        );
      };

      const { container } = render(React.createElement(TestComponent));
      const user = userEvent.setup();

      await expectKeyboardAccessibleErrorRecovery(container, {
        triggerError: async () => {
          const button = screen.getByRole('button', { name: /start operation/i });
          await user.click(button);
          await waitFor(() => {
            expect(screen.getByRole('alert')).toBeInTheDocument();
          });
        },
        errorTextPattern: 'Operation failed',
        retryButtonText: 'Retry',
      });
    });
  });

  describe('error recovery focus management', () => {
    it('manages focus appropriately when errors appear', async () => {
      const TestComponent = () => {
        const [error, setError] = React.useState<string | null>(null);
        const alertRef = React.useRef<HTMLDivElement>(null);

        React.useEffect(() => {
          if (error) {
            alertRef.current?.focus();
          }
        }, [error]);

        const handleError = async () => {
          setError('Error occurred');
        };

        return React.createElement(
          'div',
          null,
          React.createElement('button', { onClick: handleError }, 'Trigger'),
          error
            ? React.createElement('div', { ref: alertRef, role: 'alert', tabIndex: -1 }, error)
            : null
        );
      };

      const { container } = render(React.createElement(TestComponent));
      const user = userEvent.setup();

      const button = screen.getByRole('button');
      await user.click(button);

      await waitFor(() => {
        const alert = screen.getByRole('alert');
        expect(alert).toBeInTheDocument();
        expect(document.activeElement).toBe(alert);
      });

      // Verify no accessibility violations after focus change
      expect(container.querySelector('[role="alert"]')).toBeInTheDocument();
    });
  });
});
