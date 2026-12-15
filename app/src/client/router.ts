import {useEffect, useState} from 'react';

/** Tiny path router: the app has four real URLs, so a library is overkill. */
export function usePathname() {
  const [path, setPath] = useState(() => window.location.pathname);
  useEffect(() => {
    const onPop = () => setPath(window.location.pathname);
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  return path;
}

export function navigate(path: string) {
  // Compare the full target (pathname + search + hash), not just the pathname:
  // screens like Admin and Settings keep sub-views in the query string, so
  // navigating from `/admin?mailbox=…` to `/admin` (or `/settings?view=…` to
  // `/settings`) must still update the URL and notify the screen via popstate.
  const target = new URL(path, window.location.origin);
  const {pathname, search, hash} = window.location;
  if (pathname === target.pathname && search === target.search && hash === target.hash) return;
  window.history.pushState({}, '', `${target.pathname}${target.search}${target.hash}`);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

export type Screen = 'mail' | 'calendar' | 'booking' | 'admin';

export function screenFromPath(path: string): Screen {
  if (path.startsWith('/calendar')) return 'calendar';
  if (path.startsWith('/booking')) return 'booking';
  if (path.startsWith('/admin')) return 'admin';
  return 'mail';
}
