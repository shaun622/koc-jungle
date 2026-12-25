import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useParams } from 'react-router-dom';
import { BrandLogo } from '@/components/BrandLogo';
import { ThemeSwitch } from '@/components/ThemeSwitch';
import type { TournamentPublicProjection } from '@/logic/tournament';
import { loadPublicTournament, readTournamentPairReceipt, submitPublicTournamentPair, TournamentPublicError } from '@/lib/tournamentPublic';

const draftKey = (slug: string) => `tournament-signup:${slug}`;
type SignupDraft = { commandId: string; divisionId: string; teamName: string; playerOne: string; playerTwo: string; contact: string };

function storedDraft(slug: string): SignupDraft | null {
  try {
    const parsed = JSON.parse(sessionStorage.getItem(draftKey(slug)) ?? 'null') as SignupDraft | null;
    return parsed && ['commandId', 'divisionId', 'teamName', 'playerOne', 'playerTwo', 'contact'].every((key) => typeof parsed[key as keyof SignupDraft] === 'string') && parsed.commandId ? parsed : null;
  }
  catch { return null; }
}

function saveDraft(slug: string, draft: SignupDraft | null) {
  try { if (draft) sessionStorage.setItem(draftKey(slug), JSON.stringify(draft)); else sessionStorage.removeItem(draftKey(slug)); }
  catch { /* An in-memory retry still works when browser storage is unavailable. */ }
}

function unavailable(error: unknown): boolean {
  return error instanceof TournamentPublicError && ['EVENT_DELETED', 'NOT_FOUND', 'HTTP_404', 'HTTP_410'].includes(error.code);
}

export function TournamentPublicSignup() {
  const { publicSlug = '' } = useParams();
  const [projection, setProjection] = useState<TournamentPublicProjection | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [divisionId, setDivisionId] = useState('');
  const [teamName, setTeamName] = useState('');
  const [playerOne, setPlayerOne] = useState('');
  const [playerTwo, setPlayerTwo] = useState('');
  const [contact, setContact] = useState('');
  const [submissionId, setSubmissionId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [message, setMessage] = useState('');
  const [clockNow, setClockNow] = useState(Date.now);
  const [unavailableEvent, setUnavailableEvent] = useState(false);
  const [lastUpdated, setLastUpdated] = useState<number | null>(null);
  const [readVersion, setReadVersion] = useState(0);
  const [receipt, setReceipt] = useState<{ entryId: string; version: number } | null>(null);
  const currentSlug = useRef(publicSlug);
  currentSlug.current = publicSlug;
  const generation = useRef(0);
  const inFlight = useRef<{ slug: string; promise: Promise<void> } | null>(null);
  const sealedDraft = useRef<SignupDraft | null>(null);

  const loadRemote = useCallback((): Promise<void> => {
    if (inFlight.current?.slug === publicSlug) return inFlight.current.promise;
    const version = generation.current;
    const request = (async () => {
      try {
        const response = await loadPublicTournament(publicSlug);
        if (currentSlug.current !== publicSlug || generation.current !== version) return;
        setProjection(response.projection); setLoadError(''); setUnavailableEvent(false); setLastUpdated(Date.now());
        setReadVersion((version) => version + 1);
      } catch (error) {
        if (currentSlug.current !== publicSlug || generation.current !== version) return;
        setLoadError(error instanceof Error ? error.message : 'Could not load tournament.');
        if (unavailable(error)) { setUnavailableEvent(true); setMessage(error instanceof Error ? error.message : 'This signup page is unavailable.'); }
      } finally { if (currentSlug.current === publicSlug && generation.current === version) setLoading(false); }
    })();
    inFlight.current = { slug: publicSlug, promise: request };
    void request.finally(() => { if (inFlight.current?.promise === request) inFlight.current = null; });
    return request;
  }, [publicSlug]);

  useEffect(() => {
    generation.current += 1;
    inFlight.current = null;
    setProjection(null); setLoading(true); setLoadError(''); setMessage(''); setSubmitting(false); setUnavailableEvent(false); setLastUpdated(null); setReceipt(null);
    const draft = storedDraft(publicSlug); sealedDraft.current = draft;
    setSubmissionId(draft?.commandId ?? null); setDivisionId(draft?.divisionId ?? ''); setTeamName(draft?.teamName ?? ''); setPlayerOne(draft?.playerOne ?? ''); setPlayerTwo(draft?.playerTwo ?? ''); setContact(draft?.contact ?? '');
    let cancelled = false;
    let timer: number | undefined;
    const poll = async () => { await loadRemote(); if (!cancelled) timer = window.setTimeout(() => void poll(), 8_000); };
    void poll();
    const onVisible = () => { if (!document.hidden) void loadRemote(); };
    window.addEventListener('focus', onVisible); document.addEventListener('visibilitychange', onVisible);
    return () => { cancelled = true; generation.current += 1; window.clearTimeout(timer); window.removeEventListener('focus', onVisible); document.removeEventListener('visibilitychange', onVisible); };
  }, [publicSlug, loadRemote]);
  useEffect(() => { const timer = window.setInterval(() => setClockNow(Date.now()), 1_000); return () => window.clearInterval(timer); }, []);
  useEffect(() => {
    if (!sealedDraft.current && projection?.divisions.length && !projection.divisions.some((division) => division.id === divisionId)) setDivisionId(projection.divisions[0].id);
  }, [projection?.revision, divisionId]);
  useEffect(() => {
    if (!receipt || readVersion <= receipt.version) return;
    const current = projection?.entries.find((entry) => entry.id === receipt.entryId);
    setMessage(current ? current.admission === 'waiting' ? 'Your pair is on the waiting list.' : 'Your pair is confirmed.' : 'Your pair is no longer on the live list. Contact the organiser to check the change.');
  }, [projection, readVersion, receipt]);

  const invalidateSubmission = () => { sealedDraft.current = null; setSubmissionId(null); setReceipt(null); saveDraft(publicSlug, null); setMessage(''); };
  const division = projection?.divisions.find((item) => item.id === divisionId) ?? projection?.divisions[0];
  const entries = projection?.entries.filter((entry) => entry.divisionId === division?.id) ?? [];
  const confirmed = entries.filter((entry) => entry.admission === 'confirmed');
  const waiting = entries.filter((entry) => entry.admission === 'waiting');
  const started = projection?.startsAt ? Date.parse(projection.startsAt) <= clockNow : false;
  const open = Boolean(projection?.signupOpen && projection.lifecycle === 'setup' && !started && !unavailableEvent);
  const date = useMemo(() => projection?.startsAt ? new Intl.DateTimeFormat(undefined, { dateStyle: 'full', timeStyle: 'short', timeZone: projection.timeZone }).format(new Date(projection.startsAt)) : 'Date to be confirmed', [projection?.startsAt, projection?.timeZone]);

  async function submit() {
    if (!projection || !division || submitting || unavailableEvent || (!open && !sealedDraft.current)) return;
    const slug = publicSlug;
    const version = generation.current;
    const draft = sealedDraft.current ?? { commandId: submissionId ?? crypto.randomUUID(), divisionId: division.id, teamName, playerOne, playerTwo, contact };
    sealedDraft.current = draft;
    saveDraft(slug, draft); setSubmissionId(draft.commandId); setSubmitting(true); setMessage('');
    try {
      const response = readTournamentPairReceipt(await submitPublicTournamentPair(slug, { ...draft, tournamentId: projection.tournamentId }));
      if (currentSlug.current !== slug || version !== generation.current) return;
      const admission = response.result.admission;
      setReceipt({ entryId: response.result.entryId, version: readVersion });
      setMessage(admission === 'waiting' ? 'Your pair is on the waiting list.' : 'Your pair is confirmed.');
      saveDraft(slug, null); sealedDraft.current = null; setSubmissionId(null);
      setTeamName(''); setPlayerOne(''); setPlayerTwo(''); setContact('');
      if (inFlight.current?.slug === slug) await inFlight.current.promise;
      await loadRemote();
    } catch (error) {
      if (currentSlug.current !== slug || version !== generation.current) return;
      if (unavailable(error)) setUnavailableEvent(true);
      const retry = error instanceof TournamentPublicError && error.retryAfter ? ` Retry in ${error.retryAfter} seconds.` : '';
      setMessage(`${error instanceof Error ? error.message : 'Could not register this pair.'}${retry}`);
    } finally { if (currentSlug.current === slug && version === generation.current) setSubmitting(false); }
  }

  if (loading && !projection) return <div className="splash">Loading tournament…</div>;
  if (!projection || !division) return <div className="splash tv1-missing"><p>{loadError || 'Tournament not found.'}</p><button className="btn primary" onClick={() => void loadRemote()}>Retry</button></div>;
  return <div className="tv1 tv1-public"><header className="tv1-public-head"><div className="tv1-brand"><BrandLogo/><span>PADEL<small>TOURNAMENT MAKER</small></span></div><ThemeSwitch/></header><main className="tv1-public-main">
    <section className="tv1-public-hero"><p className="eyebrow">LIVE TOURNAMENT SIGN-UP</p><h1>{projection.title}</h1><div className="tv1-public-meta"><span>{date}</span>{projection.venue && <span>{projection.venue}</span>}</div><div className={`tv1-public-state ${open ? 'open' : 'closed'}`}><strong>{open ? `${Math.max(0, division.capacity - division.confirmed)} pair spaces left` : 'Registration closed'}</strong><span>{open ? 'Confirmed places fill first. Overflow pairs join the waiting list.' : started ? 'This tournament has started.' : 'The organiser has closed new entries.'}</span></div></section>
    {projection.divisions.length > 1 && <label className="tv1-public-division">Division<select disabled={submitting} value={division.id} onChange={(event) => { invalidateSubmission(); setDivisionId(event.target.value); }}>{projection.divisions.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>}
    {loadError && <div className="tv1-alert error" role="alert">Latest refresh failed: {loadError} <button className="tv1-link-button" onClick={() => void loadRemote()}>Retry</button></div>}
    {lastUpdated && <p role="status">List updated {new Date(lastUpdated).toLocaleTimeString()}{loadError ? ' · Showing the last saved list' : ' · Refreshes automatically'}</p>}
    <div className="tv1-public-grid"><section className="tv1-panel"><div className="tv1-panel-head"><div><p className="eyebrow">LIVE LIST</p><h2>Pairs</h2></div><strong>{confirmed.length}/{division.capacity}</strong></div><div className="tv1-public-list">{confirmed.map((entry,index) => <div key={entry.id}><span>{index + 1}</span><div><strong>{entry.label}</strong><small>{entry.players.join(' & ')}</small></div></div>)}{!confirmed.length && <p>No confirmed pairs yet.</p>}</div><h3>Waiting list <span>{waiting.length}</span></h3><div className="tv1-public-list">{waiting.map((entry,index) => <div key={entry.id}><span>{index + 1}</span><div><strong>{entry.label}</strong><small>Waiting</small></div></div>)}{!waiting.length && <p>Nobody waiting.</p>}</div></section>
      <section className="tv1-panel"><p className="eyebrow">NO ACCOUNT NEEDED</p><h2>Register your pair</h2>{message && <div className="tv1-alert" role="status">{message}</div>}<label>Team name (optional)<input disabled={submitting} value={teamName} maxLength={80} onChange={(event) => { invalidateSubmission(); setTeamName(event.target.value); }}/></label><label>Player one<input disabled={submitting} value={playerOne} maxLength={80} onChange={(event) => { invalidateSubmission(); setPlayerOne(event.target.value); }}/></label><label>Player two<input disabled={submitting} value={playerTwo} maxLength={80} onChange={(event) => { invalidateSubmission(); setPlayerTwo(event.target.value); }}/></label><label>WhatsApp or phone (private)<input disabled={submitting} value={contact} maxLength={100} onChange={(event) => { invalidateSubmission(); setContact(event.target.value); }}/></label><button className="btn primary wide" disabled={submitting || unavailableEvent || (!open && !submissionId) || !playerOne.trim() || !playerTwo.trim()} onClick={() => void submit()}>{submitting ? 'Registering…' : submissionId ? 'Retry registration' : 'Register our pair'}</button><small>Contact details are visible only to the organiser.</small></section></div>
  </main></div>;
}
