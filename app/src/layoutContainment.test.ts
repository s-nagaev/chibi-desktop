import { describe, expect, it } from 'vitest';

import appShell from './App.svelte?raw';
import chatScreen from './screens/ChatScreen.svelte?raw';
import chatPane from './screens/chat/ChatPane.svelte?raw';
import messageBubble from './screens/chat/MessageBubble.svelte?raw';
import onboardingScreen from './screens/OnboardingScreen.svelte?raw';
import settingsScreen from './screens/SettingsScreen.svelte?raw';
import threadSidebar from './screens/chat/ThreadSidebar.svelte?raw';
import appStyles from './app.css?raw';
import globalStyles from '../styles.css?raw';

/**
 * Regression guard for the scroll-containment fix (owner issues 1, 2, 6).
 *
 * jsdom applies no stylesheet, so the shell geometry cannot be asserted on a
 * mounted tree. These tests read the style sources instead and pin the
 * declarations that make every lane scroll inside itself: the page never
 * scrolls, the conversation and the thread list own their scrollers, and the
 * screens that used to rely on the page scrollbar now scroll internally.
 */

/** Body of the first rule for `selector` in `css`. */
function rule(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
  if (!match) throw new Error(`No rule found for selector "${selector}"`);
  return match[1];
}

describe('layout containment (the page never scrolls)', () => {
  it('clips html, body and #app to the viewport', () => {
    const root = rule(globalStyles, 'html, body');
    expect(root).toMatch(/height:\s*100%/);
    expect(root).toMatch(/overflow:\s*hidden/);

    const app = rule(appStyles, '#app');
    expect(app).toMatch(/height:\s*100%/);
    expect(app).toMatch(/overflow:\s*hidden/);
    expect(app).not.toMatch(/100vh/);
  });

  it('gives the app shell the viewport height instead of letting it grow', () => {
    expect(rule(appShell, '.app-shell')).toMatch(/height:\s*100vh/);
    expect(appShell).not.toContain('min-height: 100vh');
  });

  it('keeps the conversation and the thread list as contained scrollers', () => {
    // Split view task 2: the conversation is a per-pane lane in ChatPane.
    const conversation = rule(chatPane, '.conversation');
    expect(conversation).toMatch(/overflow-y:\s*auto/);
    expect(conversation).toMatch(/overscroll-behavior:\s*contain/);

    const threadList = rule(threadSidebar, '.thread-scroll');
    expect(threadList).toMatch(/overflow-y:\s*auto/);
    expect(threadList).toMatch(/overscroll-behavior:\s*contain/);
  });

  it('holds the header and the composer still around the one scroller', () => {
    expect(rule(chatScreen, '.chat')).toMatch(/overflow:\s*hidden/);
    // Every pane is a containment lane of its own (split view): the pane
    // strip clips as a whole and each pane column clips its own content.
    expect(rule(chatScreen, '.panes')).toMatch(/overflow:\s*hidden/);
    expect(rule(chatPane, '.pane')).toMatch(/min-height:\s*0/);
    expect(rule(chatPane, '.main')).toMatch(/min-height:\s*0/);
    expect(rule(chatPane, '.composer-wrap')).toMatch(/flex:\s*none/);
    // The lane host clips too, so a tall lane cannot push the shell apart.
    expect(appShell).toMatch(/main\s*\{[^}]*overflow:\s*hidden/);
  });

  it('scrolls the screens that used to rely on the page scrollbar', () => {
    const page = rule(settingsScreen, '.settings-page');
    expect(page).toMatch(/height:\s*100%/);
    expect(page).toMatch(/overflow-y:\s*auto/);
    expect(settingsScreen).not.toContain('min-height: 100vh');

    expect(rule(onboardingScreen, '.onboarding')).toMatch(/overflow-y:\s*auto/);
  });

  it('caps the bottom docks and pins the dock zone in the pane column', () => {
    // The docks live between the transcript and the composer: the zone never
    // grows the pane, and a long dock body scrolls inside itself. The body is
    // exactly the rows the dock shows at once (the five-row viewport).
    expect(rule(globalStyles, '.dock-zone')).toMatch(/flex:\s*none/);

    const dockBody = rule(globalStyles, '.dock-body');
    expect(dockBody).toMatch(/max-height:\s*calc\(var\(--dock-row-h\) \* 5\)/);
    expect(dockBody).toMatch(/overflow-y:\s*auto/);
    expect(dockBody).toMatch(/overscroll-behavior:\s*contain/);
    expect(dockBody).not.toMatch(/32vh/);
  });

  it('skips layout and paint for offscreen messages and contains each bubble block', () => {
    // The divider-drag fix: offscreen messages cost no rewrap on a pane
    // width change, and one rewrapped bubble never dirties its siblings.
    const msg = rule(messageBubble, '.msg');
    expect(msg).toMatch(/content-visibility:\s*auto/);
    expect(msg).toMatch(/contain-intrinsic-size:\s*auto\s+120px/);

    const block = rule(chatPane, '.msg-block');
    expect(block).toMatch(/contain:\s*layout\s+paint/);
  });
});
