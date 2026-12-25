import { useId, useLayoutEffect, useRef } from 'react';
import { createPortal } from 'react-dom';

interface Props {
  open: boolean;
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export function ConfirmDialog({
  open,
  title,
  message,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  destructive = false,
  busy = false,
  onConfirm,
  onCancel,
}: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const messageId = useId();

  useLayoutEffect(() => {
    const node = dialog.current;
    if (!open || !node) return;
    const trigger = document.activeElement;
    if (node.showModal) node.showModal();
    else node.setAttribute('open', '');
    cancel.current?.focus();
    return () => {
      node.close?.();
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true });
    };
  }, [open]);

  if (!open) return null;

  // Portal to <body> so the fixed backdrop is never trapped by a
  // transformed/animated ancestor (which would pin it mid-page).
  return createPortal(
    <dialog
      ref={dialog}
      className="modal-backdrop"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={messageId}
      style={{ width: '100%', height: '100%', maxWidth: 'none', maxHeight: 'none', margin: 0, border: 0, color: 'inherit' }}
      onCancel={e => { e.preventDefault(); if (!busy) onCancel(); }}
      onKeyDown={e => {
        e.stopPropagation();
        if (e.key === 'Escape') {
          e.preventDefault();
          if (!busy) onCancel();
        } else if (e.key === 'Tab') {
          e.preventDefault();
          const buttons = e.currentTarget.querySelectorAll('button:enabled');
          const index = Array.from(buttons).indexOf(document.activeElement as Element);
          (buttons[(index + (e.shiftKey ? -1 : 1) + buttons.length) % buttons.length] as HTMLElement)?.focus();
        }
      }}
      onClick={() => !busy && onCancel()}
    >
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h2 id={titleId}>{title}</h2>
        <p id={messageId}>{message}</p>
        <div className="modal-actions">
          <button ref={cancel} className="btn" disabled={busy} onClick={onCancel}>
            {cancelLabel}
          </button>
          <button className={destructive ? 'btn danger' : 'btn primary'} disabled={busy} onClick={onConfirm}>
            {confirmLabel}
          </button>
        </div>
      </div>
    </dialog>,
    document.body,
  );
}
