import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ getOrganizerRegistrations: vi.fn(), pairOrganizerSignupSolos: vi.fn() }));
vi.mock('@/lib/signups', () => mocks);
import { SignupSoloPairing } from '@/components/SignupSoloPairing';
const solos = [
  { id: 'one', playerOne: 'Alex', playerTwo: '', contact: 'one@example.invalid', status: 'looking', updatedAt: '2099-01-01T00:00:00Z' },
  { id: 'two', playerOne: 'Bea', playerTwo: '', contact: 'two@example.invalid', status: 'looking', updatedAt: '2099-01-01T00:00:01Z' },
];
beforeEach(() => { vi.clearAllMocks(); mocks.getOrganizerRegistrations.mockResolvedValue(solos); });
afterEach(cleanup);
async function choose(onPaired = vi.fn().mockResolvedValue(undefined)) {
  render(<SignupSoloPairing signupEventId="signup" onPaired={onPaired} />);
  fireEvent.click(screen.getByRole('button', { name: 'Pair existing solo requests' }));
  await screen.findByLabelText('First player');
  fireEvent.change(screen.getByLabelText('First player'), { target: { value: 'one' } });
  fireEvent.change(screen.getByLabelText('Second player'), { target: { value: 'two' } });
  fireEvent.click(screen.getByRole('button', { name: 'Pair these players' }));
  return onPaired;
}
describe('owner-confirmed pairing', () => {
  it('requires a confirmation of both players agreeing', async () => {
    await choose();
    expect(screen.getByText(/Confirm that both players agreed/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(mocks.pairOrganizerSignupSolos).not.toHaveBeenCalled();
  });
  it('sends the selected current rows and applies the canonical response', async () => {
    const result = { requestId: 'id', registrationId: 'one' };
    mocks.pairOrganizerSignupSolos.mockResolvedValue(result);
    const onPaired = await choose();
    fireEvent.click(screen.getByRole('button', { name: 'Pair players' }));
    await act(async () => undefined);
    expect(mocks.pairOrganizerSignupSolos).toHaveBeenCalledWith(solos[0], solos[1], expect.any(String));
    expect(onPaired).toHaveBeenCalledWith(result);
    expect(screen.queryByLabelText('First player')).not.toBeInTheDocument();
  });
  it('retries an unknown outcome using the identical rows and request ID', async () => {
    mocks.pairOrganizerSignupSolos.mockRejectedValueOnce(new Error('Outcome unknown')).mockResolvedValueOnce({ requestId: 'id', registrationId: 'one' });
    await choose();
    fireEvent.click(screen.getByRole('button', { name: 'Pair players' }));
    await screen.findByRole('alert');
    const first = mocks.pairOrganizerSignupSolos.mock.calls[0];
    fireEvent.click(screen.getByRole('button', { name: 'Pair players' }));
    await act(async () => undefined);
    expect(mocks.pairOrganizerSignupSolos.mock.calls[1]).toEqual(first);
  });
});
