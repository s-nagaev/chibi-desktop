/**
 * Global error surface (§9.4): `backend://backend_error` broadcasts land
 * here for the shell banner. Command failures can be funneled in as well;
 * the UI dismisses, nothing auto-hides (the user decides).
 */
import { transport } from '../transport';
import type { BackendErrorEvent } from '../transport/types';
import { EVENT_BACKEND_ERROR, asCmdError } from '../transport/types';

export interface GlobalError extends BackendErrorEvent {
  /** Origin label for the banner ("backend" vs a command name). */
  origin: string;
}

class ErrorStore {
  current = $state<GlobalError | null>(null);

  /** Unlisten closure for the currently attached broadcast handler. */
  private unlisten: (() => void) | null = null;

  /**
   * Subscribe to `backend://backend_error` broadcasts. Re-runnable by
   * design: the transport's handler registry can be reset underneath the
   * singleton (test isolation), so every init re-attaches. Re-init first
   * detaches the previous handler, so repeated init calls never
   * double-register.
   */
  init(): void {
    this.unlisten?.();
    this.unlisten = transport.on(EVENT_BACKEND_ERROR, (event) => {
      this.push(event.code, event.message, 'backend');
    });
  }

  push(code: string, message: string, origin: string): void {
    this.current = { code, message, origin };
  }

  /** Record a thrown command failure when it carries the `CmdError` shape. */
  catchCommandFailure(cmd: string, err: unknown): boolean {
    const cmdError = asCmdError(err);
    if (cmdError) {
      this.push(cmdError.code, cmdError.message, cmd);
      return true;
    }
    return false;
  }

  dismiss(): void {
    this.current = null;
  }
}

export const errors = new ErrorStore();
