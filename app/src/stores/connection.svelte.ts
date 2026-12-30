/**
 * Connection/backend status store: the sidebar status dot / topbar pill data.
 * Seeded synchronously from `get_connection_state` / `get_ready_info` (late
 * window loads recover state emitted before the webview attached), then kept
 * live by `backend://connection` and `backend://ready`. A live event that
 * lands while the seed query is in flight wins: the seed never clobbers it.
 */
import { transport } from '../transport';
import type { ConnectionEvent, ReadyInfo } from '../transport/types';
import { EVENT_CONNECTION, EVENT_READY } from '../transport/types';

class ConnectionStore {
  connection = $state<ConnectionEvent>({ state: 'connecting', mock: false });
  ready = $state<ReadyInfo | null>(null);

  /** Unlisten closures for the currently attached live-event handlers. */
  private unlisten: (() => void)[] = [];

  /**
   * Subscribe to live events and seed from the queryable bridge state.
   * Re-runnable by design: the transport's handler registry can be reset
   * underneath the singleton (test isolation), so re-init must re-attach and
   * re-seed. Re-init first detaches the previous live handlers, so repeated
   * init calls never double-register. The live-event-seen guards keep a late
   * seed from clobbering a fresher event within one call.
   */
  async init(): Promise<void> {
    for (const off of this.unlisten) off();
    this.unlisten = [];
    let connectionEventSeen = false;
    let readyEventSeen = false;
    this.unlisten.push(
      transport.on(EVENT_CONNECTION, (event) => {
        connectionEventSeen = true;
        this.connection = event;
      }),
    );
    this.unlisten.push(
      transport.on(EVENT_READY, (event) => {
        readyEventSeen = true;
        this.ready = event;
      }),
    );
    try {
      const seeded = await transport.invoke('get_connection_state');
      if (!connectionEventSeen) this.connection = seeded;
    } catch {
      // Mock dev sessions outside the shell have no bridge state.
    }
    try {
      const seeded = await transport.invoke('get_ready_info');
      if (!readyEventSeen) this.ready = seeded;
    } catch {
      // Same as above.
    }
  }
}

export const connection = new ConnectionStore();
