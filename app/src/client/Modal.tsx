/**
 * Centered modal for the admin overlays (Sending, App passwords, Aliases, Add
 * domain, New mailbox, account-link results).
 *
 * It is deliberately separate from the `.overlay` + `.composer` / calendar
 * panel system, which opens bottom-right for the composer and event editors.
 * Here the overlay itself is centered (`.overlay.centered`) and the card is a
 * `.modal-card` with a fixed header, a scrollable body and an optional footer:
 *
 *   - backdrop click closes (unless `busy`),
 *   - Escape closes (unless `busy`),
 *   - the close button always closes,
 *   - `data-modal="<name>"` on the overlay gives tests and styles a stable hook.
 *
 * Only one centered modal is expected to be open at a time; screens own that
 * state and mount/unmount this component accordingly.
 */

import {useEffect, type ReactNode} from 'react';
import {X} from 'lucide-react';

export type ModalSize = 'sm' | 'md' | 'lg' | 'xl';

interface ModalProps {
  /** Stable hook for styles/tests: the overlay gets `data-modal="<name>"`. */
  name: string;
  title: ReactNode;
  subtitle?: ReactNode;
  /** Small badges rendered next to the title (counts, status). */
  badges?: ReactNode;
  size?: ModalSize;
  /** When true, backdrop/Escape do not dismiss (a mutation is in flight). */
  busy?: boolean;
  onClose: () => void;
  footer?: ReactNode;
  children: ReactNode;
}

export function Modal({
  name,
  title,
  subtitle,
  badges,
  size = 'md',
  busy = false,
  onClose,
  footer,
  children,
}: ModalProps) {
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key !== 'Escape' || busy) return;
      // The shell's global Escape handler ignores keys while a centered modal is
      // open (see App.tsx), so this is the only handler that acts on it.
      event.stopPropagation();
      onClose();
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [busy, onClose]);

  const ariaLabel = typeof title === 'string' ? title : name;

  return (
    <div
      className="overlay on centered"
      data-modal={name}
      onClick={event => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}>
      <div
        className={`modal-card ${size}`}
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel}>
        <header className="modal-head">
          <div className="modal-head-main">
            <div className="modal-title-row">
              <h2>{title}</h2>
              {badges ? <span className="modal-badges">{badges}</span> : null}
            </div>
            {subtitle ? <div className="modal-sub">{subtitle}</div> : null}
          </div>
          <button
            type="button"
            className="modal-close"
            aria-label="Close"
            title="Close (Esc)"
            onClick={onClose}>
            <X size={16} strokeWidth={1.7} aria-hidden />
          </button>
        </header>
        <div className="modal-body">{children}</div>
        {footer ? <footer className="modal-foot">{footer}</footer> : null}
      </div>
    </div>
  );
}
