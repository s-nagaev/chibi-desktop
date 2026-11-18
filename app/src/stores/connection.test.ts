import { describe, expect, it, vi } from 'vitest';

type StoreMod = typeof import('./connection.svelte');
type Mock = import('../transport/mock').MockTransport;

/** Fresh transport + store registry per test (stores hold one-shot init state). */
async function fresh(): Promise<{ transport: Mock; store: StoreMod['connection'] }> {
  vi.resetModules();
  const [transportMod, storeMod] = await Promise.all([
    import('../transport'),
    import('./connection.svelte'),
  ]);
  return { transport: transportMod.transport as import('../transport/mock').MockTransport, store: storeMod.connection };
}

describe('ConnectionStore', () => {
  it('seeds from get_connection_state and get_ready_info, then follows live events', async () => {
    const { transport, store } = await fresh();
    transport
      .respond('get_connection_state', { state: 'connected', mock: false })
      .respond('get_ready_info', { protocolVersion: 1, commands: ['/model'], models: true });

    await store.init();
    expect(store.connection.state).toBe('connected');
    expect(store.ready?.commands).toEqual(['/model']);

    transport.emit('backend://connection', { state: 'disconnected', detail: 'backend exited' });
    expect(store.connection.state).toBe('disconnected');
    expect(store.connection.detail).toBe('backend exited');

    transport.emit('backend://ready', { protocolVersion: 1, commands: [], models: true });
    expect(store.ready).toEqual({ protocolVersion: 1, commands: [], models: true });
  });

  it('falls back to defaults when the shell has no bridge state', async () => {
    const { transport, store } = await fresh();
    transport
      .respond('get_connection_state', new Error('no bridge'))
      .respond('get_ready_info', new Error('no bridge'));

    await store.init();
    expect(store.connection.state).toBe('connecting');
    expect(store.connection.mock).toBeFalsy();
    expect(store.ready).toBeNull();

    transport.emit('backend://ready', { protocolVersion: 1, commands: [], models: true });
    expect(store.ready).toEqual({ protocolVersion: 1, commands: [], models: true });
  });

  it('subscribes before seeding so no event is missed between the two', async () => {
    const { transport, store } = await fresh();
    transport
      .respond('get_connection_state', { state: 'connecting', mock: true })
      .respond('get_ready_info', null);
    const pending = store.init();
    transport.emit('backend://connection', { state: 'connected', mock: true });
    await pending;
    expect(store.connection.state).toBe('connected');
    expect(store.connection.mock).toBe(true);
  });

  it('keeps the wire payload of backend://ready verbatim', async () => {
    const { transport, store } = await fresh();
    transport
      .respond('get_connection_state', { state: 'connecting', mock: false })
      .respond('get_ready_info', null);
    await store.init();
    transport.emit('backend://ready', { serverVersion: '1.2.3', protocolVersion: 1, commands: [], models: false });
    expect(store.ready?.serverVersion).toBe('1.2.3');
  });
});
