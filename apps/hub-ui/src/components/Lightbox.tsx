'use client';

/**
 * A picture full size, over the whole page: rendered into <body> (a portal), so no chat layout can clip it or draw
 * on top of it. Tap the backdrop, the Close button, or press Escape to close.
 */
import { useEffect } from 'react';
import { createPortal } from 'react-dom';

export function Lightbox({ url, alt, onClose }: { url: string; alt: string; onClose: () => void }) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('keydown', onKey, true);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKey, true);
      document.body.style.overflow = overflow;
    };
  }, [onClose]);
  return createPortal(
    <div className="lightbox" role="dialog" aria-modal="true" aria-label="Picture" onClick={onClose}>
      <img src={url} alt={alt} onClick={(event) => event.stopPropagation()} />
      <div className="lightbox-bar" onClick={(event) => event.stopPropagation()}>
        <button type="button" className="btn btn-secondary btn-small" onClick={onClose} autoFocus>Close</button>
        <a className="btn btn-ghost btn-small" href={url} download>Save</a>
      </div>
    </div>,
    document.body,
  );
}
