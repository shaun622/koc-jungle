/**
 * AppMenu: the single, consistent menu used across the app.
 *
 * One gear button (always top-right) opens a slide-over panel containing
 * every action + setting in one place, so the operator chrome stops
 * shuffling buttons around per screen:
 *   - Account / cloud sync
 *   - Appearance (dark / light)
 *   - Event settings (opens SettingsModal)
 *   - Format guide
 *   - New event / Import / Export
 *   - Finish event now (contextual)
 *
 * Rendered by TopNav (operator routes) and DisplayScreen (live canvas).
 */

import { useRef, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { useEventStore } from '@/store/eventStore';
import { useAuth } from '@/hooks/useAuth';
import { ThemeSwitch } from './ThemeSwitch';
import { Icons } from './Icons';
import { AuthModal } from './AuthModal';
import { SettingsModal } from './SettingsModal';
import { ClubBrandingModal } from './ClubBrandingModal';
import { ConfirmDialog } from './ConfirmDialog';
import { Portal } from './Portal';
import { eventRoute } from '@/lib/eventRoutes';
import type { EventState } from '@/types/domain';
import { useCloudSyncStatus } from '@/store/cloudSync';
import { CloudSyncDialog } from './CloudSyncDialog';

export function AppMenu({ event, trigger, onCreate }: { event: EventState | null; trigger?: ReactNode; onCreate?: () => void }) {
  const [open, setOpen] = useState(false);
  const [signOutError, setSignOutError] = useState<string | null>(null);
  const [confirmFinish, setConfirmFinish] = useState(false);
  const [authOpen, setAuthOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [clubOpen, setClubOpen] = useState(false);
  const [syncOpen, setSyncOpen] = useState(false);
  const menuButton = useRef<HTMLButtonElement>(null);

  const navigate = useNavigate();
  const finishEventNow = useEventStore((s) => s.finishEventNow);

  const auth = useAuth();
  const syncStatus = useCloudSyncStatus();

  const close = () => setOpen(false);

  const canFinish =
    event &&
    (event.status === 'round-in-progress' || event.status === 'between-rounds');

  return (
    <>
      <button
        ref={menuButton}
        className="app-menu-toggle"
        onClick={() => setOpen(true)}
        aria-label="Menu"
        title="Menu"
      >
        {trigger ?? <Icons.Gear className="icon" />}
      </button>

      {open && (
        <Portal>
        <div className={'app-menu-backdrop' + (trigger ? ' event-design ed-home-menu' : '')} onClick={(e) => e.target === e.currentTarget && close()}>
          <div className="app-menu-panel" role="dialog" aria-label="Menu">
            <div className="app-menu-head">
              <span className="app-menu-title">MENU</span>
              <button className="op-score-btn" onClick={close} aria-label="Close" style={{ background: 'transparent', border: 0 }}>
                <Icons.Close className="icon" />
              </button>
            </div>

            {/* Home / dashboard */}
            <button
              className="app-menu-item"
              onClick={() => {
                close();
                navigate('/home');
              }}
            >
              <Icons.Home className="icon" />
              <span className="app-menu-item-label">Home / dashboard</span>
            </button>

            {/* Club branding */}
            <button
              className="app-menu-item"
              onClick={() => {
                close();
                setClubOpen(true);
              }}
            >
              <Icons.Crown className="icon" />
              <span className="app-menu-item-label">Club branding</span>
            </button>

            {/* Format guide */}
            <button
              className="app-menu-item"
              onClick={() => {
                close();
                navigate('/help');
              }}
            >
              <Icons.Book className="icon" />
              <span className="app-menu-item-label">Format guide</span>
            </button>

            {/* Event settings (only mid-event) */}
            {event && (
              <button
                className="app-menu-item"
                onClick={() => {
                  close();
                  setSettingsOpen(true);
                }}
              >
                <Icons.Gear className="icon" />
                <span className="app-menu-item-label">Event settings</span>
              </button>
            )}

            {auth.user && (syncStatus.phase === 'error' || syncStatus.phase === 'pending' || syncStatus.conflicts.length > 0) && (
              <button className="app-menu-item" onClick={() => { close(); setSyncOpen(true); }}>
                <Icons.Account className="icon" />
                <span className="app-menu-item-label">{syncStatus.conflicts.length ? 'Review sync conflicts' : 'Retry cloud sync'}</span>
              </button>
            )}

            {/* Appearance */}
            <div className="app-menu-item app-menu-appearance">
              <Icons.Moon className="icon" />
              <span className="app-menu-item-label">Appearance</span>
              <ThemeSwitch />
            </div>

            {/* Account / sync */}
            {auth.cloudEnabled && (
              <button
                className="app-menu-item"
                onClick={() => {
                  close();
                  setAuthOpen(true);
                }}
              >
                <Icons.Account className="icon" />
                <span className="app-menu-item-label">
                  {auth.user ? 'Account settings' : 'Sign in to sync'}
                </span>
                <span className={'app-menu-item-meta ' + (auth.user && syncStatus.phase === 'synced' ? 'sync-on' : '')}>
                  {auth.user
                    ? syncStatus.phase === 'syncing' ? '☁ Syncing…'
                      : syncStatus.phase === 'pending' ? '☁ Waiting to sync'
                        : syncStatus.phase === 'error' ? '☁ Sync failed'
                          : syncStatus.phase === 'synced' ? '☁ Synced' : 'Saved on device'
                    : ''}
                </span>
              </button>
            )}

            <div className="app-menu-divider" />

            {/* Event actions */}
            {canFinish && (
              <button
                className="app-menu-item"
                onClick={() => {
                  close();
                  setConfirmFinish(true);
                }}
              >
                <Icons.Trophy className="icon" />
                <span className="app-menu-item-label">Finish event now</span>
              </button>
            )}

            <button
              className="app-menu-item"
              onClick={() => {
                close();
                if (onCreate) onCreate();
                else navigate('/home');
              }}
            >
              <Icons.Plus className="icon" />
              <span className="app-menu-item-label">New event</span>
            </button>

            {auth.cloudEnabled && auth.user && (
              <button
                className="app-menu-item"
                onClick={async () => {
                  close();
                  const result = await auth.signOut();
                  if (result.error) {
                    setSignOutError(`Could not sign out safely: ${result.error}`);
                    setAuthOpen(true);
                  }
                }}
              >
                <Icons.Account className="icon" />
                <span className="app-menu-item-label">Sign out</span>
              </button>
            )}

            <div className="app-menu-divider" />
            <div className="app-menu-foot">
              <a href="/privacy/" target="_blank" rel="noopener noreferrer">Privacy</a>
              <span aria-hidden>·</span>
              <a href="/terms/" target="_blank" rel="noopener noreferrer">Terms</a>
              <span aria-hidden>·</span>
              <a href="mailto:info@padelkoc.com">Contact</a>
            </div>
          </div>
        </div>
        </Portal>
      )}

      <ConfirmDialog
        open={confirmFinish}
        title="Finish the event now?"
        message="The podium is revealed with the scores entered so far. A round in progress that hasn't been scored is dropped."
        confirmLabel="Finish event"
        onConfirm={() => {
          finishEventNow();
          setConfirmFinish(false);
          if (event) setTimeout(() => navigate(eventRoute(event.id, 'display')), 0);
        }}
        onCancel={() => setConfirmFinish(false)}
      />

      {authOpen && <AuthModal initialError={signOutError} onClose={() => { setAuthOpen(false); setSignOutError(null); }} />}
      {clubOpen && <ClubBrandingModal onClose={() => setClubOpen(false)} />}
      {syncOpen && <CloudSyncDialog onClose={() => setSyncOpen(false)} returnFocus={menuButton.current} />}
      <SettingsModal open={settingsOpen} onClose={() => setSettingsOpen(false)} />
    </>
  );
}
