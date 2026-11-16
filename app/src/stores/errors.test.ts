import { describe, expect, it, vi } from 'vitest';

import type { MockTransport } from '../transport/mock';

/** Fresh transport + store registry per test. */
async function fresh(): Promise<{
  transport: MockTransport;
  errors: typeof import('./errors.svelte').errors;
}> {
  vi.resetModules();
  const [transportMod, storeMod] = await Promise.all([
    import('../transport'),
    import('./errors.svelte'),
  ]);
  const errors = storeMod.errors;
  await errors.init();
  return { transport: transportMod.transport as MockTransport, errors };
}

describe('ErrorStore', () => {
  it('shows backend_error broadcasts until dismissed', async () => {
    const { transport, errors } = await fresh();
    transport.emit('backend://backend_error', { code: 'provider_failed', message: 'upstream 500' });

    expect(errors.current).toEqual({
      code: 'provider_failed',
      message: 'upstream 500',
      origin: 'backend',
    });

    errors.dismiss();
    expect(errors.current).toBeNull();
  });

  it('records command failures that carry the CmdError shape', async () => {
    const { errors } = await fresh();
    const handled = errors.catchCommandFailure(
      'thread_save',
      Object.assign(new Error('nope'), { code: 'io', message: 'disk full' }),
    );
    expect(handled).toBe(true);
    expect(errors.current).toEqual({ code: 'io', message: 'disk full', origin: 'thread_save' });
  });

  it('ignores plain errors so unexpected throws surface elsewhere', async () => {
    const { errors } = await fresh();
    expect(errors.catchCommandFailure('reconnect', new Error('totally unexpected'))).toBe(false);
  });

  it('replaces the previous error with the newest broadcast', async () => {
    const { transport, errors } = await fresh();
    transport.emit('backend://backend_error', { code: 'a', message: 'first' });
    transport.emit('backend://backend_error', { code: 'b', message: 'second' });
    expect(errors.current?.code).toBe('b');
  });
});
