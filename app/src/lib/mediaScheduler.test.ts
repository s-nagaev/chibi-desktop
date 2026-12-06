import { describe, expect, it, vi } from 'vitest';

import { createMediaScheduler } from './mediaScheduler';

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe('createMediaScheduler', () => {
  it('defers the call to a macrotask instead of running it synchronously', async () => {
    const scheduler = createMediaScheduler();
    const fn = vi.fn();

    scheduler.schedule(fn);

    expect(fn).not.toHaveBeenCalled();
    await tick();
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('a newer schedule supersedes the pending one (stale calls never fire)', async () => {
    const scheduler = createMediaScheduler();
    const first = vi.fn();
    const second = vi.fn();

    scheduler.schedule(first);
    scheduler.schedule(second);
    await tick();

    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('cancel drops the pending call', async () => {
    const scheduler = createMediaScheduler();
    const fn = vi.fn();

    scheduler.schedule(fn);
    scheduler.cancel();
    await tick();

    expect(fn).not.toHaveBeenCalled();
  });
});
