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
  if (window.location.pathname === path) return;
  window.history.pushState({}, '', path);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

export type Screen = 'mail' | 'calendar' | 'booking' | 'admin';

export function screenFromPath(path: string): Screen {
  if (path.startsWith('/calendar')) return 'calendar';
  if (path.startsWith('/booking')) return 'booking';
  if (path.startsWith('/admin')) return 'admin';
  return 'mail';
}
