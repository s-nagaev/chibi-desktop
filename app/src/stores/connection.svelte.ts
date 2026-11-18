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
  private started = false;

  /** Subscribe to live events and seed from the queryable bridge state. */
  async init(): Promise<void> {
    if (this.started) return;
    this.started = true;
    let connectionEventSeen = false;
    let readyEventSeen = false;
    transport.on(EVENT_CONNECTION, (event) => {
      connectionEventSeen = true;
      this.connection = event;
    });
    transport.on(EVENT_READY, (event) => {
      readyEventSeen = true;
      this.ready = event;
    });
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
