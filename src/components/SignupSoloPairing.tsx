import { useState } from 'react';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { getOrganizerRegistrations, pairOrganizerSignupSolos, type OrganizerPairingResult, type SignupRegistration } from '@/lib/signups';

export function SignupSoloPairing({ signupEventId, onPaired }: { signupEventId: string; onPaired: (result: OrganizerPairingResult) => Promise<void> }) {
  const [rows, setRows] = useState<SignupRegistration[]>([]);
  const [open, setOpen] = useState(false);
  const [firstId, setFirstId] = useState('');
  const [secondId, setSecondId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [requestId, setRequestId] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  const first = rows.find((row) => row.id === firstId);
  const second = rows.find((row) => row.id === secondId);

  async function load() {
    setBusy(true); setError('');
    try {
      const next = (await getOrganizerRegistrations(signupEventId)).filter((row) => row.status === 'looking' && !row.playerTwo.trim());
      setRows(next); setOpen(true); setFirstId(''); setSecondId(''); setRequestId(null);
    } catch (failure) { setError(failure instanceof Error ? failure.message : 'Could not load solo requests.'); }
    finally { setBusy(false); }
  }

  async function pair() {
    if (!first || !second || first.id === second.id || busy) return;
    const immutableId = requestId ?? crypto.randomUUID();
    setRequestId(immutableId); setBusy(true); setError('');
    try {
      const result = await pairOrganizerSignupSolos(first, second, immutableId);
      await onPaired(result);
      setConfirm(false); setOpen(false); setRequestId(null);
    } catch (failure) { setError(failure instanceof Error ? failure.message : 'Pairing could not be completed. Retry or refresh the list.'); }
    finally { setBusy(false); }
  }

  return <div className="signup-solo-pairing">
    <button className="btn" type="button" disabled={busy} onClick={() => void load()}>{busy && !open ? 'Loading solo requests…' : 'Pair existing solo requests'}</button>
    {open && <div className="signup-admin-form">
      <p className="signup-wide">Choose two players who have agreed to play together. Both contacts are kept. Their pair enters the queue now.</p>
      {rows.length < 2 ? <p>At least two current solo requests are needed.</p> : <>
        <label className="setup-field">First player<select className="setup-input" value={firstId} disabled={busy || Boolean(requestId)} onChange={(event) => setFirstId(event.target.value)}><option value="">Choose player</option>{rows.map((row) => <option key={row.id} value={row.id}>{row.playerOne} · {row.contact}</option>)}</select></label>
        <label className="setup-field">Second player<select className="setup-input" value={secondId} disabled={busy || Boolean(requestId)} onChange={(event) => setSecondId(event.target.value)}><option value="">Choose player</option>{rows.filter((row) => row.id !== firstId).map((row) => <option key={row.id} value={row.id}>{row.playerOne} · {row.contact}</option>)}</select></label>
        <button className="btn primary" type="button" disabled={busy || !first || !second || first.id === second.id} onClick={() => setConfirm(true)}>{requestId ? 'Retry pairing' : 'Pair these players'}</button>
      </>}
      <button className="btn ghost" type="button" disabled={busy} onClick={() => { setOpen(false); setConfirm(false); }}>Close</button>
    </div>}
    {error && <p role="alert">{error}</p>}
    <ConfirmDialog open={confirm} title="Pair these solo players?" message={`${first?.playerOne ?? ''} and ${second?.playerOne ?? ''} will become one pair. Confirm that both players agreed. The pair joins the queue at the current time.`} confirmLabel={busy ? 'Pairing…' : 'Pair players'} busy={busy} onConfirm={() => void pair()} onCancel={() => setConfirm(false)} />
  </div>;
}
