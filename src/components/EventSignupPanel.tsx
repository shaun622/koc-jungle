import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AuthModal } from '@/components/AuthModal';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Icons } from '@/components/Icons';
import { Portal } from '@/components/Portal';
import { SignupSoloPairing } from '@/components/SignupSoloPairing';
import { useAuth } from '@/hooks/useAuth';
import {
  buildSignupUrl,
  acknowledgeSignupPromotion,
  cancelSignupEvent,
  copySignupLink,
  defaultSignupAccountSlug,
  deleteOrganizerRegistrationIfStatus,
  deleteSignupTemplate,
  getOrganizerRegistrations,
  getOwnedSignup,
  getSignupPromotionNotices,
  getSignupAccountSlug,
  getSignupTemplates,
  normaliseSignupLinkPart,
  promotionMessage,
  saveSignupEvent,
  saveSignupTemplate,
  seedOrganizerSignupRoster,
  setSignupOpen,
  shareSignupLink,
  updateOrganizerRegistration,
  type SignupEvent,
  type SignupEventMutationResult,
  type SignupRegistration,
  type SignupPromotionNotice,
  type SignupTemplate,
} from '@/lib/signups';
import type { EventState, Team } from '@/types/domain';
import { buildSignupRosterView } from '@/utils/signupRosterView';
import { browserTimeZone, isoToZonedLocalInput, supportedTimeZones, zonedLocalToIso } from '@/lib/eventTime';
import { useEventStore } from '@/store/eventStore';

function inputDateTime(iso: string | null): string {
  if (!iso) return '';
  const date = new Date(iso);
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}

const FIVE_MINUTE_TIMES = Array.from({ length: 24 * 12 }, (_, index) => {
  const hours = Math.floor(index / 12);
  const minutes = (index % 12) * 5;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
});

function formatTimeOption(value: string): string {
  const [hours, minutes] = value.split(':').map(Number);
  const suffix = hours >= 12 ? 'pm' : 'am';
  const displayHours = hours % 12 || 12;
  return `${displayHours}:${String(minutes).padStart(2, '0')} ${suffix}`;
}

function DateTimeControl({
  label,
  value,
  defaultTime,
  fieldName,
  error,
  onChange,
}: {
  label: string;
  value: string;
  defaultTime: string;
  fieldName: 'startsAt' | 'endsAt';
  error?: string;
  onChange: (value: string) => void;
}) {
  const dateValue = value.slice(0, 10);
  const timeValue = value.slice(11, 16);
  const timeOptions = timeValue && !FIVE_MINUTE_TIMES.includes(timeValue)
    ? [...FIVE_MINUTE_TIMES, timeValue].sort()
    : FIVE_MINUTE_TIMES;

  return (
    <div
      className={'setup-field signup-date-time-field ' + (error ? 'has-error' : '')}
      data-signup-field={fieldName}
    >
      <label>{label}</label>
      <div className="signup-date-time-control">
        <label className="signup-date-part">
          <span>Date</span>
          <input
            className="setup-input"
            type="date"
            aria-label={`${label} date`}
            aria-invalid={Boolean(error)}
            value={dateValue}
            onChange={(event) => {
              const date = event.target.value;
              onChange(date ? `${date}T${timeValue || defaultTime}` : '');
            }}
          />
        </label>
        <label className="signup-time-part">
          <span>Time</span>
          <select
            className="setup-input"
            aria-label={`${label} time`}
            aria-invalid={Boolean(error)}
            value={timeValue}
            onChange={(event) => {
              const time = event.target.value;
              const date = dateValue || inputDateTime(new Date().toISOString()).slice(0, 10);
              onChange(time ? `${date}T${time}` : '');
            }}
          >
            <option value="">Select time</option>
            {timeOptions.map((time) => (
              <option value={time} key={time}>{formatTimeOption(time)}</option>
            ))}
          </select>
        </label>
      </div>
      {error && <small className="signup-field-error">{error}</small>}
    </div>
  );
}

type SignupFormField = 'title' | 'accountSlug' | 'startsAt' | 'endsAt' | 'timeZone' | 'publicContactMethod' | 'publicContactValue';

function saveErrorField(message: string): SignupFormField | null {
  if (/end time|ends? at|after (the )?start/i.test(message)) return 'endsAt';
  if (/start date|start time|starts? at/i.test(message)) return 'startsAt';
  if (/account link|account name|account slug/i.test(message)) return 'accountSlug';
  if (/event name|event title|public title/i.test(message)) return 'title';
  if (/time zone/i.test(message)) return 'timeZone';
  if (/contact method/i.test(message)) return 'publicContactMethod';
  if (/public contact|whatsapp|email/i.test(message)) return 'publicContactValue';
  return null;
}

function friendlySignupError(message: string): string {
  if (/column reference|ambiguous|sqlstate|database error/i.test(message)) {
    return 'The event details were saved, but the team list could not be refreshed. Reload the page and try again.';
  }
  return message;
}

function formatWhen(startsAt: string | null, endsAt: string | null, timeZone?: string | null): string {
  if (!startsAt) return 'Date not set';
  const start = new Date(startsAt);
  const end = endsAt ? new Date(endsAt) : null;
  const day = start.toLocaleDateString(undefined, {
    ...(timeZone ? { timeZone } : {}),
    weekday: 'short',
    day: 'numeric',
    month: 'short',
  });
  const startTime = start.toLocaleTimeString(undefined, { ...(timeZone ? { timeZone } : {}), hour: 'numeric', minute: '2-digit' });
  const endTime = end?.toLocaleTimeString(undefined, { ...(timeZone ? { timeZone } : {}), hour: 'numeric', minute: '2-digit' });
  return `${day} · ${startTime}${endTime ? `–${endTime}` : ''}`;
}

function registrationLabel(registration: SignupRegistration): string {
  if (!registration.playerTwo) return registration.playerOne;
  return registration.teamName?.trim()
    || `${registration.playerOne} & ${registration.playerTwo}`;
}

function templateSchedule(startsAt: string, endsAt: string): {
  startsWeekday: number | null;
  startsTime: string;
  durationMinutes: number | null;
} {
  if (!startsAt) return { startsWeekday: null, startsTime: '', durationMinutes: null };
  const start = new Date(startsAt);
  const end = endsAt ? new Date(endsAt) : null;
  const duration = end && end > start ? Math.round((end.getTime() - start.getTime()) / 60_000) : null;
  return {
    startsWeekday: start.getDay(),
    startsTime: startsAt.slice(11, 16),
    durationMinutes: duration,
  };
}

function nextTemplateSchedule(template: SignupTemplate): { startsAt: string; endsAt: string } {
  if (template.startsWeekday === null || !template.startsTime) {
    return { startsAt: '', endsAt: '' };
  }
  const [hours, minutes] = template.startsTime.split(':').map(Number);
  const now = new Date();
  const start = new Date(now);
  start.setHours(hours, minutes, 0, 0);
  start.setDate(start.getDate() + ((template.startsWeekday - start.getDay() + 7) % 7));
  if (start <= now) start.setDate(start.getDate() + 7);
  const end = template.durationMinutes
    ? new Date(start.getTime() + template.durationMinutes * 60_000)
    : null;
  return {
    startsAt: inputDateTime(start.toISOString()),
    endsAt: end ? inputDateTime(end.toISOString()) : '',
  };
}

export function EventSignupPanel({
  event,
  expectedTeams,
  teams,
  onSyncTeams,
  onRegistrationsChange,
  refreshRegistrationsVersion,
  onSignupChange,
}: {
  event: EventState;
  expectedTeams: number;
  teams: Team[];
  /** Kept for compatibility with older callers; roster syncing is now automatic. */
  onAddTeams?: (inputs: Array<{ name?: string; player1: string; player2: string; signupPairKey?: string; signupRegistrationId?: string }>) => void;
  onSyncTeams: (
    registrations: SignupRegistration[],
    capacity: number,
    options?: { includeIgnored?: boolean },
  ) => void;
  onRegistrationsChange?: (registrations: SignupRegistration[]) => void;
  refreshRegistrationsVersion?: number;
  onSignupChange?: (signup: SignupEvent | null) => void;
}) {
  const auth = useAuth();
  const updateEventSettings = useEventStore((state) => state.updateSettings);
  const [expanded, setExpanded] = useState(false);
  const [authOpen, setAuthOpen] = useState(false);
  const [signup, setSignup] = useState<SignupEvent | null>(null);
  const [registrations, setRegistrations] = useState<SignupRegistration[]>([]);
  const [promotionNotices, setPromotionNotices] = useState<SignupPromotionNotice[]>([]);
  const [registrationsReady, setRegistrationsReady] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [registrationDeleteTarget, setRegistrationDeleteTarget] = useState<SignupRegistration | null>(null);
  const [registrationEditTarget, setRegistrationEditTarget] = useState<SignupRegistration | null>(null);
  const [deletingRegistrationId, setDeletingRegistrationId] = useState<string | null>(null);
  const [editingRegistrationId, setEditingRegistrationId] = useState<string | null>(null);
  const [cancelTargetOpen, setCancelTargetOpen] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<SignupFormField, string>>>({});

  const [title, setTitle] = useState(event.name);
  const [accountSlug, setAccountSlug] = useState('organiser');
  const [venue, setVenue] = useState(event.venue ?? '');
  const [startsAt, setStartsAt] = useState('');
  const [endsAt, setEndsAt] = useState('');
  const [details, setDetails] = useState('');
  const [prizes, setPrizes] = useState('');
  const [timeZone, setTimeZone] = useState(browserTimeZone());
  const [organizerName, setOrganizerName] = useState('');
  const [publicContactMethod, setPublicContactMethod] = useState<'whatsapp' | 'email' | ''>('');
  const [publicContactValue, setPublicContactValue] = useState('');
  const [templates, setTemplates] = useState<SignupTemplate[]>([]);
  const [selectedTemplateId, setSelectedTemplateId] = useState('');
  const [templateName, setTemplateName] = useState('');
  const [templateSaving, setTemplateSaving] = useState(false);
  const deletingRegistrationRef = useRef<string | null>(null);
  const registrationsRefreshVersion = useRef(0);
  const requestedRosterVersion = refreshRegistrationsVersion ?? 0;
  const requestedRosterVersionRef = useRef(requestedRosterVersion);
  const appliedRosterVersionRef = useRef(-1);
  requestedRosterVersionRef.current = requestedRosterVersion;
  const signupMutationQueue = useRef<Promise<SignupEvent | null>>(Promise.resolve(null));
  const onlineSignupCapacity = expectedTeams;

  function clearFieldError(field: SignupFormField) {
    setFieldErrors((current) => {
      if (!current[field]) return current;
      const next = { ...current };
      delete next[field];
      return next;
    });
  }

  function showFieldError(field: SignupFormField, message: string) {
    setFieldErrors((current) => ({ ...current, [field]: message }));
    setError(null);
    window.setTimeout(() => {
      document.querySelector<HTMLElement>(
        `[data-signup-field="${field}"] input, [data-signup-field="${field}"] select`,
      )?.focus();
    }, 0);
  }

  function setEventDuration(minutes: number) {
    const start = new Date(startsAt);
    if (Number.isNaN(start.getTime())) {
      showFieldError('startsAt', 'Choose the start date and time first.');
      return;
    }
    setEndsAt(inputDateTime(new Date(start.getTime() + minutes * 60_000).toISOString()));
    setError(null);
    clearFieldError('endsAt');
  }

  const enqueueSignupMutation = useCallback((
    fallback: SignupEvent | null,
    sourceEventId: string,
    mutation: (current: SignupEvent | null) => Promise<SignupEventMutationResult>,
  ): Promise<SignupEventMutationResult> => {
    const operation = signupMutationQueue.current
      .catch(() => null)
      .then((queued) => mutation(
        queued?.sourceEventId === sourceEventId ? queued : fallback,
      ));
    signupMutationQueue.current = operation.then(
      (result) => result.event,
      () => fallback,
    );
    return operation;
  }, []);

  const syncCapacity = useCallback((
    row: SignupEvent,
    capacity: number,
  ): Promise<SignupEventMutationResult> => enqueueSignupMutation(
    row,
    row.sourceEventId,
    async (queued) => {
      const current = queued?.id === row.id ? queued : row;
      if (current.capacityTeams === capacity) {
        return { event: current, applied: false, conflict: false };
      }
      return saveSignupEvent({
        ownerUserId: current.ownerUserId,
        sourceEventId: current.sourceEventId,
        accountSlug: current.accountSlug,
        title: current.title,
        venue: current.venue,
        startsAt: current.startsAt,
        endsAt: current.endsAt,
        capacityTeams: capacity,
        details: current.details,
        prizes: current.prizes,
        // Retained only for backward-compatible schema writes; roster sync is
        // now always automatic while the tournament is in setup.
        autoAddPairs: true,
        signupEventId: current.id,
        baseRevision: current.capacityRevision,
        isOpen: current.isOpen,
        timeZone: current.timeZone,
        organizerName: current.organizerName,
        publicContactMethod: current.publicContactMethod,
        publicContactValue: current.publicContactValue,
      });
    },
  ), [enqueueSignupMutation]);

  const organizerRoster = useMemo(
    () => teams
      .filter((team) => team.active)
      .map((team, index) => ({
        registrationId: team.signupRegistrationId,
        teamName: team.name,
        playerOne: team.players[0].name,
        playerTwo: team.players[1].name,
        rank: index + 1,
      })),
    [teams],
  );
  const organizerRosterRef = useRef(organizerRoster);
  organizerRosterRef.current = organizerRoster;
  const refreshRegistrations = useCallback(async (signupId: string) => {
    const refreshVersion = ++registrationsRefreshVersion.current;
    const [rows, notices] = await Promise.all([
      getOrganizerRegistrations(signupId),
      getSignupPromotionNotices(signupId),
    ]);
    if (refreshVersion === registrationsRefreshVersion.current) {
      appliedRosterVersionRef.current = requestedRosterVersionRef.current;
      setRegistrations(rows);
      setPromotionNotices(notices);
      setRegistrationsReady(true);
    }
  }, []);

  useEffect(() => {
    onRegistrationsChange?.(registrations);
  }, [onRegistrationsChange, registrations]);

  useEffect(() => {
    onSignupChange?.(signup);
  }, [onSignupChange, signup]);

  useEffect(() => {
    if (!auth.user) return;
    let cancelled = false;
    registrationsRefreshVersion.current += 1;
    setLoading(true);
    setError(null);
    setSignup(null);
    setRegistrations([]);
    setPromotionNotices([]);
    setRegistrationsReady(false);
    appliedRosterVersionRef.current = -1;
    setTitle(event.name);
    setVenue(event.venue ?? '');
    setStartsAt('');
    setEndsAt('');
    setTimeZone(browserTimeZone());
    setOrganizerName('');
    setPublicContactMethod('');
    setPublicContactValue('');
    setFieldErrors({});
    setDetails('');
    setPrizes('');
    setSelectedTemplateId('');
    setTemplateName('');
    setRegistrationDeleteTarget(null);
    setRegistrationEditTarget(null);
    void Promise.all([
      getOwnedSignup(auth.user.id, event.id),
      getSignupAccountSlug(auth.user.id),
    ])
      .then(async ([row, savedAccountSlug]) => {
        if (cancelled) return;
        let currentRow = row;
        if (row && event.status === 'setup') {
          const capacityResult = await syncCapacity(row, expectedTeams);
          currentRow = capacityResult.event;
          if (cancelled) return;
          if (capacityResult.conflict) {
            setError('This sign-up changed in another tab. Refresh before changing its team limit.');
          } else if (capacityResult.applied) {
            setMessage(`Team capacity synced to ${expectedTeams} from ${event.courts.length} courts.`);
          }
        }
        setSignup(currentRow);
        setAccountSlug(
          currentRow?.accountSlug
          || savedAccountSlug
          || defaultSignupAccountSlug(auth.user?.email, auth.user?.id ?? ''),
        );
        if (!currentRow) return;
        setTitle(currentRow.title);
        setVenue(currentRow.venue);
        setStartsAt(isoToZonedLocalInput(currentRow.startsAt, currentRow.timeZone));
        setEndsAt(isoToZonedLocalInput(currentRow.endsAt, currentRow.timeZone));
        setTimeZone(currentRow.timeZone || '');
        setOrganizerName(currentRow.organizerName ?? '');
        setPublicContactMethod(currentRow.publicContactMethod ?? '');
        setPublicContactValue(currentRow.publicContactValue ?? '');
        setDetails(currentRow.details);
        setPrizes(currentRow.prizes);
        if (currentRow.rosterSeededAt == null) {
          try {
            await seedOrganizerSignupRoster(currentRow.id, organizerRosterRef.current);
            currentRow = { ...currentRow, rosterSeededAt: new Date().toISOString() };
            if (cancelled) return;
            setSignup(currentRow);
          } catch (seedError) {
            // Keep the event locally marked as unseeded. A later save/load can
            // safely retry because the server owns the one-time transition.
            if (!cancelled) setError((seedError as Error).message);
            // Do not reconcile an empty/partial server snapshot while the
            // one-time import is still pending: that could erase local teams.
            return;
          }
        }
        if (cancelled) return;
        await refreshRegistrations(currentRow.id);
      })
      .catch((err: Error) => !cancelled && setError(err.message))
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [
    auth.user,
    event.id,
    event.name,
    event.status,
    event.venue,
    event.courts.length,
    expectedTeams,
    refreshRegistrations,
    syncCapacity,
  ]);

  useEffect(() => {
    if (!auth.user || !expanded) return;
    let cancelled = false;
    void getSignupTemplates(auth.user.id)
      .then((rows) => !cancelled && setTemplates(rows))
      .catch((err: Error) => !cancelled && setError(err.message));
    return () => {
      cancelled = true;
    };
  }, [auth.user, expanded]);

  useEffect(() => {
    if (!signup || (!expanded && event.status !== 'setup')) return;
    const timer = window.setInterval(() => {
      void refreshRegistrations(signup.id).catch(() => undefined);
    }, 8_000);
    return () => window.clearInterval(timer);
  }, [event.status, expanded, refreshRegistrations, signup]);

  useEffect(() => {
    if (!signup || !refreshRegistrationsVersion) return;
    setRegistrationsReady(false);
    void refreshRegistrations(signup.id).catch((err: Error) => setError(err.message));
  }, [refreshRegistrations, refreshRegistrationsVersion, signup]);

  const { confirmedPairs, waitlistedPairs, lookingForPartner } = useMemo(
    () => buildSignupRosterView(registrations, expectedTeams),
    [expectedTeams, registrations],
  );
  const pendingRegistrations = [...waitlistedPairs, ...lookingForPartner];

  useEffect(() => {
    if (
      !signup
      || !registrationsReady
      || appliedRosterVersionRef.current !== requestedRosterVersion
      || event.status !== 'setup'
    ) return;
    onSyncTeams(registrations, expectedTeams, { includeIgnored: true });
  }, [
    confirmedPairs,
    event.status,
    expectedTeams,
    onSyncTeams,
    registrations,
    registrationsReady,
    requestedRosterVersion,
    signup,
  ]);

  function applyTemplate(templateId: string) {
    setSelectedTemplateId(templateId);
    const template = templates.find((row) => row.id === templateId);
    if (!template) return;
    const schedule = nextTemplateSchedule(template);
    setTemplateName(template.name);
    setTitle(template.title);
    setVenue(template.venue);
    setStartsAt(schedule.startsAt);
    setEndsAt(schedule.endsAt);
    setDetails(template.details);
    setPrizes(template.prizes);
    setTimeZone(template.timeZone || browserTimeZone());
    setOrganizerName(template.organizerName ?? '');
    setPublicContactMethod(template.publicContactMethod ?? '');
    setPublicContactValue(template.publicContactValue ?? '');
    setMessage(`${template.name} loaded. Check the date, then update the sign-up page.`);
    setError(null);
    setFieldErrors({});
  }

  async function saveCurrentTemplate() {
    if (!auth.user) return;
    if (!templateName.trim()) {
      setError('Give this template a name, such as Monday Night.');
      return;
    }
    const schedule = templateSchedule(startsAt, endsAt);
    setTemplateSaving(true);
    setMessage(null);
    setError(null);
    try {
      const row = await saveSignupTemplate({
        ownerUserId: auth.user.id,
        name: templateName,
        title,
        venue,
        // Capacity always describes the whole tournament and is recalculated
        // from the selected court count when the template is published.
        capacityTeams: expectedTeams,
        details,
        prizes,
        autoAddPairs: true,
        timeZone: timeZone || null,
        organizerName,
        publicContactMethod: publicContactMethod || null,
        publicContactValue,
        ...schedule,
      });
      setTemplates((current) =>
        [...current.filter((template) => template.id !== row.id && template.name !== row.name), row]
          .sort((a, b) => a.name.localeCompare(b.name)),
      );
      setSelectedTemplateId(row.id);
      setTemplateName(row.name);
      setMessage(`${row.name} template saved.`);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setTemplateSaving(false);
    }
  }

  async function removeSelectedTemplate() {
    const selected = templates.find((template) => template.id === selectedTemplateId);
    if (!selected || !window.confirm(`Delete the ${selected.name} template?`)) return;
    setTemplateSaving(true);
    setError(null);
    try {
      await deleteSignupTemplate(selected.id);
      setTemplates((current) => current.filter((template) => template.id !== selected.id));
      setSelectedTemplateId('');
      setTemplateName('');
      setMessage(`${selected.name} template deleted.`);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setTemplateSaving(false);
    }
  }

  async function save() {
    if (!auth.user) return;
    const ownerUserId = auth.user.id;
    if (!title.trim()) {
      showFieldError('title', 'Give the event a name first.');
      return;
    }
    if (!accountSlug.trim()) {
      showFieldError('accountSlug', 'Give the account link a name first.');
      return;
    }
    if (endsAt && !startsAt) {
      showFieldError('startsAt', 'Choose the start date and time before setting an end time.');
      return;
    }
    if (startsAt && endsAt && new Date(endsAt) <= new Date(startsAt)) {
      showFieldError('endsAt', 'End time must be after the start time.');
      return;
    }
    if (Boolean(publicContactMethod) !== Boolean(publicContactValue.trim())) {
      if (!publicContactMethod) showFieldError('publicContactMethod', 'Choose WhatsApp or email, or clear the contact value.');
      else showFieldError('publicContactValue', `Enter the public ${publicContactMethod === 'email' ? 'email' : 'WhatsApp number'}.`);
      return;
    }
    if (publicContactMethod === 'email' && !/^\S+@\S+\.\S+$/.test(publicContactValue.trim())) {
      showFieldError('publicContactValue', 'Enter a valid public email address.');
      return;
    }
    if (publicContactMethod === 'whatsapp' && publicContactValue.replace(/\D/g, '').length < 7) {
      showFieldError('publicContactValue', 'Enter a complete WhatsApp number including country code.');
      return;
    }
    setSaving(true);
    setMessage(null);
    setError(null);
    setFieldErrors({});
    try {
      const scheduledIso = (value: string, current: string | null, currentZone?: string | null) => {
        const nextZone = timeZone || null;
        if (current && nextZone === (currentZone || null) && value === isoToZonedLocalInput(current, currentZone)) return current;
        return value ? zonedLocalToIso(value, timeZone || browserTimeZone()) : null;
      };
      const result = await enqueueSignupMutation(signup, event.id, (current) =>
        saveSignupEvent({
          ownerUserId,
          sourceEventId: event.id,
          accountSlug,
          title,
          venue,
          startsAt: scheduledIso(startsAt, current?.startsAt ?? null, current?.timeZone),
          endsAt: scheduledIso(endsAt, current?.endsAt ?? null, current?.timeZone),
          capacityTeams: expectedTeams,
          details,
          prizes,
          autoAddPairs: true,
          signupEventId: current?.id,
          baseRevision: current?.capacityRevision ?? 0,
          isOpen: current?.isOpen,
          timeZone: timeZone || null,
          organizerName,
          publicContactMethod: publicContactMethod || null,
          publicContactValue,
        }));
      let row = result.event;
      setSignup(row);
      updateEventSettings({
        publishedSignupId: row.id,
        publishedStartsAt: row.startsAt,
        publishedEndsAt: row.endsAt,
        publishedSignupOpen: row.isOpen,
        publishedCancelledAt: row.cancelledAt ?? null,
      });
      setAccountSlug(row.accountSlug);
      // New and legacy unseeded sign-ups both use the same durable handshake.
      // Empty rosters must be seeded too: null means "not attempted", while a
      // timestamp permanently prevents stale device state being replayed.
      // This also runs for an authoritative conflict response: it is still a
      // real signup row, and the server makes the transition exactly once.
      if (row.rosterSeededAt == null) {
        await seedOrganizerSignupRoster(row.id, organizerRoster);
        row = { ...row, rosterSeededAt: new Date().toISOString() };
        setSignup(row);
      }
      if (result.conflict) {
        setTitle(row.title);
        setVenue(row.venue);
        setStartsAt(isoToZonedLocalInput(row.startsAt, row.timeZone));
        setEndsAt(isoToZonedLocalInput(row.endsAt, row.timeZone));
        setTimeZone(row.timeZone || '');
        setOrganizerName(row.organizerName ?? '');
        setPublicContactMethod(row.publicContactMethod ?? '');
        setPublicContactValue(row.publicContactValue ?? '');
        setDetails(row.details);
        setPrizes(row.prizes);
        setError('This sign-up changed in another tab, so the latest version was reloaded. Review it before saving again.');
        return;
      }
      await refreshRegistrations(row.id);
      setMessage(signup ? 'Sign-up page updated.' : 'Sign-up page is live. Share the link with every group.');
    } catch (err) {
      const message = (err as Error).message;
      const field = saveErrorField(message);
      if (field) showFieldError(field, message);
      else setError(friendlySignupError(message));
    } finally {
      setSaving(false);
    }
  }

  async function toggleOpen() {
    if (!signup) return;
    if (event.status !== 'setup' && !signup.isOpen) {
      setError('Registrations stay closed after the tournament starts.');
      return;
    }
    setError(null);
    try {
      const shouldOpen = !signup.isOpen;
      const result = await enqueueSignupMutation(signup, event.id, (current) => {
        const authoritative = current?.id === signup.id ? current : signup;
        return setSignupOpen(
          authoritative.id,
          shouldOpen,
          authoritative.sourceEventId,
          authoritative.capacityRevision,
        );
      });
      setSignup(result.event);
      updateEventSettings({ publishedSignupOpen: result.event.isOpen, publishedCancelledAt: result.event.cancelledAt ?? null });
      if (result.conflict) {
        setError('This sign-up changed in another tab. Refresh before opening or closing it.');
        return;
      }
      setMessage(shouldOpen ? 'Registrations reopened.' : 'Registrations closed.');
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function removeSelectedRegistration() {
    const registration = registrationDeleteTarget;
    if (!registration || !signup || deletingRegistrationRef.current) return;
    if (registration.status === 'cancelled') {
      setRegistrationDeleteTarget(null);
      setError('This registration was already removed. The list has been refreshed.');
      await refreshRegistrations(signup.id).catch(() => undefined);
      return;
    }
    if (
      event.status !== 'setup'
      && registration.status === 'confirmed'
      && Boolean(registration.playerTwo.trim())
    ) {
      setRegistrationDeleteTarget(null);
      setError('The event is already running. Remove this team from the tournament roster below.');
      return;
    }

    deletingRegistrationRef.current = registration.id;
    setDeletingRegistrationId(registration.id);
    setError(null);
    setMessage(null);
    try {
      await deleteOrganizerRegistrationIfStatus(
        registration.id,
        registration.status,
        registration.updatedAt,
        event.status !== 'setup',
      );
      await refreshRegistrations(signup.id);
      setRegistrationDeleteTarget(null);
      setMessage(`${registrationLabel(registration)} removed from this sign-up.`);
    } catch (err) {
      setError((err as Error).message);
      await refreshRegistrations(signup.id).catch(() => undefined);
    } finally {
      deletingRegistrationRef.current = null;
      setDeletingRegistrationId(null);
    }
  }

  async function cancelPublishedEvent() {
    if (!signup || cancelling) return;
    setCancelling(true);
    setError(null);
    setMessage(null);
    try {
      const result = await enqueueSignupMutation(signup, event.id, (current) => {
        const authoritative = current?.id === signup.id ? current : signup;
        return cancelSignupEvent(
          authoritative.id,
          authoritative.sourceEventId,
          authoritative.capacityRevision,
        );
      });
      setSignup(result.event);
      updateEventSettings({ publishedSignupOpen: result.event.isOpen, publishedCancelledAt: result.event.cancelledAt ?? null });
      if (result.conflict) {
        setError('This sign-up changed in another tab. Review the latest version before cancelling it.');
      } else {
        setCancelTargetOpen(false);
        setMessage('Event cancelled. The public link now shows the cancellation and keeps the roster history.');
      }
    } catch (cancelError) {
      setError((cancelError as Error).message);
    } finally {
      setCancelling(false);
    }
  }

  async function saveRegistrationEdit(draft: {
    teamName: string;
    playerOne: string;
    playerTwo: string;
    contact: string;
  }) {
    const registration = registrationEditTarget;
    if (!registration || !signup || editingRegistrationId) return;
    if (registration.status === 'cancelled') {
      setRegistrationEditTarget(null);
      setError('This registration was already removed. The list has been refreshed.');
      await refreshRegistrations(signup.id).catch(() => undefined);
      return;
    }
    setEditingRegistrationId(registration.id);
    setError(null);
    setMessage(null);
    try {
      await updateOrganizerRegistration(registration.id, draft, {
        status: registration.status,
        updatedAt: registration.updatedAt,
        allowLocked: event.status !== 'setup',
      });
      await refreshRegistrations(signup.id);
      setRegistrationEditTarget(null);
      setMessage(`${registrationLabel(registration)} updated on the live sign-up.`);
    } catch (editError) {
      setError((editError as Error).message);
      await refreshRegistrations(signup.id).catch(() => undefined);
    } finally {
      setEditingRegistrationId(null);
    }
  }

  return (
    <section className={'signup-admin ' + (expanded ? 'expanded' : '')}>
      <button className="signup-admin-toggle" type="button" onClick={() => setExpanded(!expanded)}>
        <span className="signup-admin-toggle-icon"><Icons.List className="icon" /></span>
        <span>
          <strong>Online team sign-up</strong>
          <small>One live link for confirmed teams, solo players and the waiting list.</small>
        </span>
        <span className="signup-admin-toggle-meta">
          {signup ? `${confirmedPairs.length}/${onlineSignupCapacity}` : 'SET UP'}
        </span>
      </button>

      {expanded && (
        <div className="signup-admin-body">
          {!auth.cloudEnabled ? (
            <div className="signup-admin-empty">
              Online sign-up needs the Supabase connection enabled in this build.
            </div>
          ) : !auth.user ? (
            <div className="signup-admin-empty">
              <p>Players will not need an account. You only sign in so the private organiser controls stay yours.</p>
              <button className="btn primary" type="button" onClick={() => setAuthOpen(true)}>
                Sign in to publish
              </button>
            </div>
          ) : loading ? (
            <div className="signup-admin-empty">Loading online sign-up…</div>
          ) : (
            <>
              <div className="signup-template-panel">
                <div className="signup-template-heading">
                  <strong>Saved sign-up templates</strong>
                  <small>Selecting one fills the form and schedules its next matching weekday.</small>
                </div>
                <div className="signup-template-controls">
                  <select
                    className="setup-input"
                    aria-label="Saved sign-up template"
                    value={selectedTemplateId}
                    onChange={(event) => applyTemplate(event.target.value)}
                  >
                    <option value="">{templates.length ? 'Select a template…' : 'No templates saved yet'}</option>
                    {templates.map((template) => (
                      <option value={template.id} key={template.id}>{template.name}</option>
                    ))}
                  </select>
                  <input
                    className="setup-input"
                    value={templateName}
                    onChange={(event) => setTemplateName(event.target.value)}
                    placeholder="Template name, e.g. Monday Night"
                    aria-label="Template name"
                  />
                  <button className="btn" type="button" disabled={templateSaving} onClick={saveCurrentTemplate}>
                    {templateSaving ? 'Saving…' : 'Save template'}
                  </button>
                  <button
                    className="btn ghost"
                    type="button"
                    disabled={!selectedTemplateId || templateSaving}
                    onClick={removeSelectedTemplate}
                  >
                    Delete
                  </button>
                </div>
              </div>

              <div className="signup-admin-form">
                <div
                  className={'setup-field signup-wide ' + (fieldErrors.accountSlug ? 'has-error' : '')}
                  data-signup-field="accountSlug"
                >
                  <label>Account link name</label>
                  <input
                    className="setup-input"
                    aria-invalid={Boolean(fieldErrors.accountSlug)}
                    value={accountSlug}
                    disabled={Boolean(signup)}
                    onChange={(e) => {
                      clearFieldError('accountSlug');
                      setAccountSlug(normaliseSignupLinkPart(e.target.value, ''));
                    }}
                    placeholder="jungle-padel"
                  />
                  {fieldErrors.accountSlug && <small className="signup-field-error">{fieldErrors.accountSlug}</small>}
                  <small className="setup-help">
                    {signup ? 'This published address is permanent, including after title or date changes.' : `Your links start with signup/${accountSlug || 'account-name'}/`}
                  </small>
                </div>
                <div
                  className={'setup-field signup-wide ' + (fieldErrors.title ? 'has-error' : '')}
                  data-signup-field="title"
                >
                  <label>Public event title</label>
                  <input
                    className="setup-input"
                    aria-invalid={Boolean(fieldErrors.title)}
                    value={title}
                    onChange={(e) => {
                      clearFieldError('title');
                      setTitle(e.target.value);
                    }}
                  />
                  {fieldErrors.title && <small className="signup-field-error">{fieldErrors.title}</small>}
                </div>
                <div className="setup-field signup-wide">
                  <label>Venue</label>
                  <input className="setup-input" value={venue} onChange={(e) => setVenue(e.target.value)} />
                </div>
                <div className={'setup-field signup-wide ' + (fieldErrors.timeZone ? 'has-error' : '')} data-signup-field="timeZone">
                  <label>Event time zone</label>
                  <select className="setup-input" aria-invalid={Boolean(fieldErrors.timeZone)} value={timeZone} onChange={(event) => { clearFieldError('timeZone'); setTimeZone(event.target.value); }}>
                    {!timeZone && <option value="">Legacy viewer time zone (choose before rescheduling)</option>}
                    {supportedTimeZones().map((zone) => <option value={zone} key={zone}>{zone.replaceAll('_', ' ')}</option>)}
                  </select>
                  {fieldErrors.timeZone && <small className="signup-field-error">{fieldErrors.timeZone}</small>}
                  <small className="setup-help">Dates, countdowns and shared times use this location.</small>
                </div>
                <DateTimeControl
                  label="Starts"
                  fieldName="startsAt"
                  value={startsAt}
                  defaultTime="18:00"
                  error={fieldErrors.startsAt}
                  onChange={(value) => {
                    clearFieldError('startsAt');
                    setStartsAt(value);
                  }}
                />
                <DateTimeControl
                  label="Ends"
                  fieldName="endsAt"
                  value={endsAt}
                  defaultTime="20:00"
                  error={fieldErrors.endsAt}
                  onChange={(value) => {
                    clearFieldError('endsAt');
                    setEndsAt(value);
                  }}
                />
                <div className="signup-duration-row signup-wide">
                  <span>Set duration from start</span>
                  <div>
                    <button className="btn ghost" type="button" onClick={() => setEventDuration(60)}>1 hour</button>
                    <button className="btn ghost" type="button" onClick={() => setEventDuration(90)}>1.5 hours</button>
                    <button className="btn ghost" type="button" onClick={() => setEventDuration(120)}>2 hours</button>
                    <button className="btn ghost" type="button" onClick={() => setEventDuration(180)}>3 hours</button>
                  </div>
                </div>
                <div className="setup-field">
                  <label>Team capacity</label>
                  <input
                    className="setup-input"
                    type="number"
                    value={onlineSignupCapacity}
                    readOnly
                  />
                  <small className="setup-help">
                    Set automatically by {event.courts.length} court{event.courts.length === 1 ? '' : 's'} × 2 teams.
                    Complete pairs fill these places; every extra pair joins the waiting list.
                  </small>
                </div>
                <div className="setup-field signup-wide">
                  <label>Event details</label>
                  <textarea className="setup-input signup-textarea" value={details} onChange={(e) => setDetails(e.target.value)} placeholder="Level, inclusions, arrival time…" />
                </div>
                <div className="setup-field signup-wide">
                  <label>Prizes or extras</label>
                  <textarea className="setup-input signup-textarea" value={prizes} onChange={(e) => setPrizes(e.target.value)} placeholder="Winner prizes, food, drinks…" />
                </div>
                <div className="setup-field signup-wide">
                  <label>Organiser name <small>optional</small></label>
                  <input className="setup-input" value={organizerName} onChange={(event) => setOrganizerName(event.target.value)} placeholder="Shown beside the contact action" />
                </div>
                <div className={'setup-field ' + (fieldErrors.publicContactMethod ? 'has-error' : '')} data-signup-field="publicContactMethod">
                  <label>Public contact <small>optional</small></label>
                  <select className="setup-input" aria-invalid={Boolean(fieldErrors.publicContactMethod)} value={publicContactMethod} onChange={(event) => { clearFieldError('publicContactMethod'); setPublicContactMethod(event.target.value as typeof publicContactMethod); }}>
                    <option value="">Do not publish contact</option>
                    <option value="whatsapp">WhatsApp</option>
                    <option value="email">Email</option>
                  </select>
                  {fieldErrors.publicContactMethod && <small className="signup-field-error">{fieldErrors.publicContactMethod}</small>}
                </div>
                <div className={'setup-field ' + (fieldErrors.publicContactValue ? 'has-error' : '')} data-signup-field="publicContactValue">
                  <label>{publicContactMethod === 'email' ? 'Public email' : 'Public WhatsApp number'}</label>
                  <input className="setup-input" aria-invalid={Boolean(fieldErrors.publicContactValue)} disabled={!publicContactMethod} value={publicContactValue} onChange={(event) => { clearFieldError('publicContactValue'); setPublicContactValue(event.target.value); }} placeholder={publicContactMethod === 'email' ? 'organiser@example.com' : '+62…'} />
                  {fieldErrors.publicContactValue && <small className="signup-field-error">{fieldErrors.publicContactValue}</small>}
                  <small className="setup-help">Only this opted-in value appears publicly. Player contacts remain private.</small>
                </div>
              </div>

              <div className="signup-admin-actions">
                <button className="btn primary" type="button" disabled={saving} onClick={save}>
                  {saving ? 'Saving…' : signup ? 'Update sign-up page' : 'Publish sign-up page'}
                </button>
                {signup && (
                  <>
                    <button
                      className="btn"
                      type="button"
                      onClick={async () => {
                        setMessage(null);
                        try {
                          await shareSignupLink(signup);
                          setMessage('Link ready to share.');
                        } catch (err) {
                          if ((err as Error).name !== 'AbortError') setError((err as Error).message);
                        }
                      }}
                    >
                      Share link
                    </button>
                    {!signup.cancelledAt && (event.status === 'setup' || signup.isOpen) && (
                      <button className="btn" type="button" onClick={toggleOpen}>
                        {signup.isOpen ? 'Close registrations' : 'Reopen registrations'}
                      </button>
                    )}
                    {!signup.cancelledAt && (
                      <button className="btn danger" type="button" onClick={() => setCancelTargetOpen(true)}>
                        Cancel event
                      </button>
                    )}
                  </>
                )}
              </div>

              {signup && (
                <>
                  <div className="signup-admin-link-row">
                    <input
                      className="signup-admin-link"
                      aria-label="Public sign-up link"
                      readOnly
                      value={buildSignupUrl(signup.eventSlug, signup.accountSlug)}
                      onFocus={(event) => event.currentTarget.select()}
                    />
                    <button
                      className="btn"
                      type="button"
                      onClick={async () => {
                        setError(null);
                        try {
                          await copySignupLink(signup);
                          setMessage('Sign-up link copied.');
                        } catch (err) {
                          setError((err as Error).message);
                        }
                      }}
                    >
                      Copy link
                    </button>
                    <a className="btn" href={buildSignupUrl(signup.eventSlug, signup.accountSlug)} target="_blank" rel="noopener noreferrer">
                      Open page
                    </a>
                  </div>
                  <div className="signup-admin-summary">
                    <div><strong>{confirmedPairs.length}</strong><span>Confirmed teams / {onlineSignupCapacity}</span></div>
                    <div><strong>{waitlistedPairs.length}</strong><span>Teams waiting</span></div>
                    <div><strong>{lookingForPartner.length}</strong><span>Looking for a partner</span></div>
                    <div><strong>{formatWhen(signup.startsAt, signup.endsAt, signup.timeZone)}</strong><span>{signup.cancelledAt ? 'Event cancelled' : signup.isOpen ? 'Sign-up open' : 'Sign-up closed'}</span></div>
                  </div>

                  {event.status === 'setup' && !signup.cancelledAt && <SignupSoloPairing key={signup.id} signupEventId={signup.id} onPaired={async () => { await refreshRegistrations(signup.id); setMessage('The solo requests are now one pair.'); }} />}
                  {pendingRegistrations.length > 0 && (
                    <section className="signup-admin-pending" aria-label="Waiting pairs and partner requests">
                      <div className="signup-admin-pending-heading">
                        <strong>Waiting &amp; partner requests</strong>
                        <span>Not yet in the tournament roster</span>
                      </div>
                      <div className="signup-admin-roster">
                      {pendingRegistrations.map((registration) => (
                        <div className="signup-admin-row" key={registration.id}>
                          <span className={'signup-position ' + registration.status}>
                            {!registration.playerTwo
                              ? 'S'
                              : registration.status === 'confirmed'
                                ? registration.position
                                : `W${registration.position}`}
                          </span>
                          <span>
                            <strong>
                              {registration.playerTwo
                                ? registration.teamName || `${registration.playerOne} & ${registration.playerTwo}`
                                : registration.playerOne}
                            </strong>
                            <small>
                              {registration.playerTwo
                                ? `${registration.playerOne} · ${registration.playerTwo}`
                                : 'Solo · looking for partner'}
                            </small>
                          </span>
                          <span className="signup-contact">
                            {registration.contact}
                            {registration.playerTwoContact ? ` · ${registration.playerTwoContact}` : ''}
                          </span>
                          <span className="signup-admin-row-actions">
                            {event.status === 'setup' ? (
                              <button
                                className="setup-team-action"
                                type="button"
                                aria-label={`Edit ${registrationLabel(registration)}`}
                                title="Edit registration"
                                disabled={Boolean(editingRegistrationId || deletingRegistrationId)}
                                onClick={() => setRegistrationEditTarget(registration)}
                              >
                                <Icons.Edit className="icon" />
                              </button>
                            ) : null}
                            <button
                              className="setup-team-action danger signup-admin-delete"
                              type="button"
                              aria-label={`Remove ${registrationLabel(registration)} from sign-up`}
                              title="Remove from sign-up"
                              disabled={deletingRegistrationId === registration.id}
                              onClick={() => setRegistrationDeleteTarget(registration)}
                            >
                              <Icons.Trash className="icon" />
                            </button>
                          </span>
                        </div>
                      ))}
                      </div>
                    </section>
                  )}

                  {promotionNotices.length > 0 && (
                    <section className="signup-admin-pending" aria-label="Promoted teams to contact">
                      <div className="signup-admin-pending-heading">
                        <strong>Newly promoted</strong>
                        <span>Contact these teams, then mark them contacted.</span>
                      </div>
                      <div className="signup-admin-roster">
                        {promotionNotices.map((notice) => {
                          const text = promotionMessage(notice, signup);
                          return (
                            <div className="signup-admin-row" key={notice.id}>
                              <span className="signup-position confirmed">↑</span>
                              <span><strong>{notice.teamName || `${notice.playerOne} & ${notice.playerTwo}`}</strong><small>{notice.contact}{notice.playerTwoContact ? ` · ${notice.playerTwoContact}` : ''}</small></span>
                              <span className="signup-admin-row-actions">
                                <button className="btn sm" type="button" onClick={async () => {
                                  if (navigator.share) await navigator.share({ title: signup.title, text }).catch(() => undefined);
                                  else await navigator.clipboard.writeText(text);
                                }}>Share message</button>
                                <button className="btn ghost sm" type="button" onClick={async () => {
                                  try {
                                    await acknowledgeSignupPromotion(notice.id);
                                    setPromotionNotices((current) => current.filter((item) => item.id !== notice.id));
                                  } catch (noticeError) { setError((noticeError as Error).message); }
                                }}>Mark contacted</button>
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    </section>
                  )}

                  <div className={'signup-auto-status ' + (event.status === 'setup' ? '' : 'paused')}>
                    <strong>{event.status === 'setup' ? 'One roster, kept in sync' : 'Roster locked for play'}</strong>
                    <span>
                      {event.status === 'setup'
                        ? 'Confirmed teams are managed in the tournament roster below. Only waiting pairs and partner requests appear here.'
                        : 'The playing roster is locked. Waiting pairs and partner requests remain here for organiser follow-up.'}
                    </span>
                  </div>
                </>
              )}
            </>
          )}

          {message && <div className="signup-message success">{message}</div>}
          {error && <div className="signup-message error">{error}</div>}
        </div>
      )}
      {authOpen && <AuthModal onClose={() => setAuthOpen(false)} />}
      {registrationEditTarget && (
        <SignupRegistrationEditModal
          registration={registrationEditTarget}
          saving={editingRegistrationId === registrationEditTarget.id}
          onSave={(draft) => void saveRegistrationEdit(draft)}
          onClose={() => setRegistrationEditTarget(null)}
        />
      )}
      <ConfirmDialog
        open={cancelTargetOpen}
        title="Cancel this event?"
        message="Registration will close immediately. The public link and roster will remain available with an event-cancelled notice. This cannot be reopened."
        confirmLabel={cancelling ? 'Cancelling…' : 'Cancel event'}
        destructive
        busy={cancelling}
        onConfirm={() => void cancelPublishedEvent()}
        onCancel={() => setCancelTargetOpen(false)}
      />
      <ConfirmDialog
        open={Boolean(registrationDeleteTarget)}
        title="Remove from sign-up?"
        message={registrationDeleteTarget
          ? `${registrationLabel(registrationDeleteTarget)} will be permanently removed. If this frees a team place, the first complete pair on the waiting list will move into the event.`
          : ''}
        confirmLabel={deletingRegistrationId ? 'Removing…' : 'Remove'}
        destructive
        busy={Boolean(deletingRegistrationId)}
        onConfirm={() => void removeSelectedRegistration()}
        onCancel={() => setRegistrationDeleteTarget(null)}
      />
    </section>
  );
}

function SignupRegistrationEditModal({
  registration,
  saving,
  onSave,
  onClose,
}: {
  registration: SignupRegistration;
  saving: boolean;
  onSave: (draft: {
    teamName: string;
    playerOne: string;
    playerTwo: string;
    contact: string;
  }) => void;
  onClose: () => void;
}) {
  const [teamName, setTeamName] = useState(registration.teamName);
  const [playerOne, setPlayerOne] = useState(registration.playerOne);
  const [playerTwo, setPlayerTwo] = useState(registration.playerTwo);
  const [contact, setContact] = useState(registration.contact ?? '');
  const valid = playerOne.trim().length > 0
    && contact.trim().length >= 3
    && (!playerTwo.trim() || playerTwo.trim().toLocaleLowerCase() !== playerOne.trim().toLocaleLowerCase());

  useEffect(() => {
    const onKeyDown = (keyboardEvent: KeyboardEvent) => {
      if (keyboardEvent.key === 'Escape' && !saving) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, saving]);

  return (
    <Portal>
      <div className="modal-backdrop" onClick={() => !saving && onClose()}>
        <div className="modal edit-team-modal" onClick={(event) => event.stopPropagation()}>
          <div className="edit-team-heading">
            <div>
              <h2>Edit registration</h2>
              <p>Changes update the organiser roster and public sign-up link.</p>
            </div>
            <button className="op-score-btn" type="button" disabled={saving} onClick={onClose} aria-label="Close">
              <Icons.Close className="icon" />
            </button>
          </div>
          <div className="edit-team-fields">
            <label>
              <span>Team name <small>optional</small></span>
              <input className="setup-input" value={teamName} onChange={(event) => setTeamName(event.target.value)} />
            </label>
            <label>
              <span>Player one</span>
              <input className="setup-input" value={playerOne} onChange={(event) => setPlayerOne(event.target.value)} />
            </label>
            <label>
              <span>Player two <small>leave blank while looking</small></span>
              <input className="setup-input" value={playerTwo} onChange={(event) => setPlayerTwo(event.target.value)} />
            </label>
            <label>
              <span>WhatsApp number or email <small>kept private</small></span>
              <input className="setup-input" value={contact} onChange={(event) => setContact(event.target.value)} />
            </label>
          </div>
          <div className="modal-actions">
            <button className="btn" type="button" disabled={saving} onClick={onClose}>Cancel</button>
            <button
              className="btn primary"
              type="button"
              disabled={!valid || saving}
              onClick={() => onSave({ teamName, playerOne, playerTwo, contact })}
            >
              {saving ? 'Saving…' : 'Save changes'}
            </button>
          </div>
        </div>
      </div>
    </Portal>
  );
}
