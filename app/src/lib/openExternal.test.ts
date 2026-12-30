import { beforeEach, describe, expect, it } from 'vitest';

import { openExternal, openExternalLink } from './openExternal';
import { transport } from '../transport';
import type { MockTransport } from '../transport/mock';

const mock = () => transport as MockTransport;
beforeEach(() => {
  mock().reset();
});

describe('openExternal', () => {
  it('invokes open_external with the url as an argument', async () => {
    mock().respond('open_external', undefined);

    await openExternal('https://github.com/sergio/chibi-desktop');

    expect(mock().invocations.at(-1)).toEqual({
      cmd: 'open_external',
      args: { url: 'https://github.com/sergio/chibi-desktop' },
    });
  });

  it('swallows a command failure without an unhandled rejection', async () => {
    mock().respond('open_external', new Error('no browser'));

    await expect(openExternal('https://github.com/sergio/chibi-desktop')).resolves.toBeUndefined();
    expect(mock().invocations.at(-1)?.cmd).toBe('open_external');
  });

  it('openExternalLink prevents the default navigation synchronously and opens the url', () => {
    mock().respond('open_external', undefined);
    const anchor = document.createElement('a');
    anchor.href = 'https://github.com/sergio/chibi-desktop';
    document.body.appendChild(anchor);
    const event = new MouseEvent('click', { bubbles: true, cancelable: true });

    openExternalLink(event, anchor.href);

    // Default prevented before any await: the click never navigates.
    expect(event.defaultPrevented).toBe(true);
    expect(mock().invocations.at(-1)).toEqual({
      cmd: 'open_external',
      args: { url: 'https://github.com/sergio/chibi-desktop' },
    });
    anchor.remove();
  });
});
