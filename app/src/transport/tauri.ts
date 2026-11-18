/**
 * Production transport: the Tauri 2 command surface and event bus
 * (`@tauri-apps/api`). One `listen` per handler; the unlisten function is
 * returned so callers can drop subscriptions.
 */
import { invoke as tauriInvoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';

import type {
  BackendCommand,
  BackendEventName,
  ChibiTransport,
  CommandMap,
  InferEventPayload,
} from './types';

export class TauriTransport implements ChibiTransport {
  on<K extends BackendEventName>(
    event: K,
    handler: (payload: InferEventPayload<K>) => void,
  ): () => void {
    let unlisten: UnlistenFn | null = null;
    let disposed = false;
    // `listen` is async; if the caller unsubscribes before the promise
    // resolves, the listener is torn down the moment it exists.
    void listen<InferEventPayload<K>>(event, (e) => {
      if (!disposed) handler(e.payload);
    }).then((fn) => {
      if (disposed) {
        fn();
      } else {
        unlisten = fn;
      }
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }

  invoke<K extends BackendCommand>(
    cmd: K,
    ...args: CommandMap[K][0] extends undefined ? [] : [CommandMap[K][0]]
  ): Promise<CommandMap[K][1]> {
    const payload = args[0] as CommandMap[K][0] | undefined;
    return payload === undefined
      ? tauriInvoke(cmd)
      : tauriInvoke(cmd, payload as Record<string, unknown>);
  }
}
