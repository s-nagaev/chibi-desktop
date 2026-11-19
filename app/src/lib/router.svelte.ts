/**
 * Hash router (Svelte 5 runes). Three routes for desktop v1: `chat`,
 * `settings`, `onboarding`. Lanes 6/7/8 fill the screens; the shell only
 * navigates between them. A hash may carry one extra segment (`#/settings/theme`)
 * as a deep-link anchor; the target screen consumes and clears it on mount.
 */
export type RouteId = 'chat' | 'settings' | 'onboarding';

const ROUTES: readonly RouteId[] = ['chat', 'settings', 'onboarding'];
const DEFAULT_ROUTE: RouteId = 'chat';

interface RouteTarget {
  route: RouteId;
  /** Segment after the route id; '' when the hash names a bare route. */
  anchor: string;
}

function routeFromHash(hash: string): RouteTarget {
  const parts = hash.replace(/^#\/?/, '').split('/');
  if (!(ROUTES as readonly string[]).includes(parts[0] ?? '')) {
    return { route: DEFAULT_ROUTE, anchor: '' };
  }
  return { route: parts[0] as RouteId, anchor: parts[1] ?? '' };
}

class Router {
  current = $state<RouteId>(DEFAULT_ROUTE);
  /** One-shot deep-link target (e.g. 'theme'); cleared by the consumer screen. */
  settingsAnchor = $state('');

  constructor() {
    if (typeof window !== 'undefined') {
      this.adopt(window.location.hash);
      window.addEventListener('hashchange', () => {
        this.adopt(window.location.hash);
      });
    }
  }

  private adopt(hash: string): void {
    const target = routeFromHash(hash);
    this.current = target.route;
    this.settingsAnchor = target.anchor;
  }

  navigate(route: RouteId, anchor = ''): void {
    this.current = route;
    this.settingsAnchor = anchor;
    const next = anchor === '' ? `/${route}` : `/${route}/${anchor}`;
    if (window.location.hash !== `#${next}`) window.location.hash = next;
  }
}

export const router = new Router();
