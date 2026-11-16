/**
 * Hash router (Svelte 5 runes). Three routes for desktop v1: `chat`,
 * `settings`, `onboarding`. Lanes 6/7/8 fill the screens; the shell only
 * navigates between them.
 */
export type RouteId = 'chat' | 'settings' | 'onboarding';

const ROUTES: readonly RouteId[] = ['chat', 'settings', 'onboarding'];
const DEFAULT_ROUTE: RouteId = 'chat';

function routeFromHash(hash: string): RouteId {
  const id = hash.replace(/^#\/?/, '');
  return (ROUTES as readonly string[]).includes(id) ? (id as RouteId) : DEFAULT_ROUTE;
}

class Router {
  current = $state<RouteId>(DEFAULT_ROUTE);

  constructor() {
    if (typeof window !== 'undefined') {
      this.current = routeFromHash(window.location.hash);
      window.addEventListener('hashchange', () => {
        this.current = routeFromHash(window.location.hash);
      });
    }
  }

  navigate(route: RouteId): void {
    if (route === this.current) return;
    window.location.hash = `/${route}`;
    this.current = route;
  }
}

export const router = new Router();
