import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sdk = vi.hoisted(() => ({
  configure: vi.fn(), setLogLevel: vi.fn(), addCustomerInfoUpdateListener: vi.fn(),
  logOut: vi.fn(), logIn: vi.fn(), getCustomerInfo: vi.fn(), isAnonymous: vi.fn(),
  purchasePackage: vi.fn(), restorePurchases: vi.fn(),
}));
const setPro = vi.hoisted(() => vi.fn());
vi.mock('@revenuecat/purchases-capacitor', () => ({ Purchases: sdk, LOG_LEVEL: { WARN: 2 } }));
const platform = vi.hoisted(() => ({ name: 'ios' }));
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => true, getPlatform: () => platform.name } }));
vi.mock('@/store/entitlements', () => ({ useEntitlementsStore: { getState: () => ({ setPro }) } }));

const pro = { customerInfo: { entitlements: { active: { premium: { isActive: true } } } } };
const free = { customerInfo: { entitlements: { active: {} } } };
function deferred<T>() {
  let resolve!: (result: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

describe.each(['ios', 'android'])('native billing identity on %s', (os) => {
  it('lets Restore retry billing identity after a transient login failure', async () => {
    const api = await import('@/lib/iap');
    await api.initIAP();
    sdk.logIn.mockRejectedValueOnce(new Error('Temporary offline')).mockResolvedValueOnce(pro);
    sdk.restorePurchases.mockResolvedValue(pro);
    await api.logInIAP('same-user');
    const restored = await api.restorePurchases();
    expect(restored.ok).toBe(true);
    expect(sdk.logIn).toHaveBeenCalledTimes(2);
    expect(sdk.restorePurchases).toHaveBeenCalledOnce();
  });
  it('never restores when the user changes during an identity retry', async () => {
    const api = await import('@/lib/iap');
    await api.initIAP();
    const pending = deferred<typeof pro>();
    sdk.logIn.mockRejectedValueOnce(new Error('Temporary offline'))
      .mockReturnValueOnce(pending.promise).mockResolvedValueOnce(free);
    await api.logInIAP('a');
    const restoring = api.restorePurchases();
    await vi.waitFor(() => expect(sdk.logIn).toHaveBeenCalledTimes(2));
    const switching = api.logInIAP('b');
    pending.resolve(pro);
    expect((await restoring).ok).toBe(false);
    await switching;
    expect(sdk.restorePurchases).not.toHaveBeenCalled();
    expect(sdk.logIn).toHaveBeenLastCalledWith({appUserID:'b'});
    expect(setPro.mock.calls.every(([active]) => !active)).toBe(true);
  });
  it('serializes two Restore actions behind one successful identity retry', async () => {
    const api = await import('@/lib/iap');
    await api.initIAP();
    sdk.logIn.mockRejectedValueOnce(new Error('Temporary offline')).mockResolvedValueOnce(pro);
    sdk.restorePurchases.mockResolvedValue(pro);
    await api.logInIAP('a');
    const results = await Promise.all([api.restorePurchases(), api.restorePurchases()]);
    expect(results.every(result => result.ok)).toBe(true);
    expect(sdk.logIn).toHaveBeenCalledTimes(2);
    expect(sdk.restorePurchases).toHaveBeenCalledTimes(2);
  });
  beforeEach(() => {
    vi.resetModules();
    vi.resetAllMocks();
    platform.name = os;
    vi.stubEnv('VITE_REVENUECAT_PUBLIC_API_KEY_' + os.toUpperCase(), 'mock');
    sdk.getCustomerInfo.mockResolvedValue(free);
    sdk.logOut.mockResolvedValue(free);
    sdk.isAnonymous.mockResolvedValue({ isAnonymous: false });
  });
  afterEach(() => vi.unstubAllEnvs());

  it('serializes logout behind an in-flight login and never publishes the old entitlement', async () => {
    const api = await import('@/lib/iap');
    const pending = deferred<typeof pro>();
    sdk.logIn.mockReturnValueOnce(pending.promise);
    await api.initIAP();
    const login = api.logInIAP('a');
    await vi.waitFor(() => expect(sdk.logIn).toHaveBeenCalled());
    const logout = api.logOutIAP();
    expect((await api.purchasePlan('monthly')).ok).toBe(false);
    expect((await api.restorePurchases()).ok).toBe(false);
    expect(sdk.logOut).not.toHaveBeenCalled();
    pending.resolve(pro);
    await Promise.all([login, logout]);
    expect(sdk.logOut).toHaveBeenCalledOnce();
    expect(setPro.mock.calls.every(([active]) => !active)).toBe(true);
  });

  it('reconciles B after A and rechecks old listener notifications against B', async () => {
    const api = await import('@/lib/iap');
    const pending = deferred<typeof pro>();
    sdk.logIn.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(free);
    await api.initIAP();
    const a = api.logInIAP('a');
    await vi.waitFor(() => expect(sdk.logIn).toHaveBeenCalled());
    const b = api.logInIAP('b');
    pending.resolve(pro);
    await Promise.all([a, b]);
    sdk.addCustomerInfoUpdateListener.mock.calls[0][0](pro.customerInfo);
    await vi.waitFor(() => expect(sdk.getCustomerInfo).toHaveBeenCalled());
    expect(sdk.logIn).toHaveBeenLastCalledWith({ appUserID: 'b' });
    expect(setPro.mock.calls.every(([active]) => !active)).toBe(true);
  });

  it('applies only the last auth decision while configuring', async () => {
    const api = await import('@/lib/iap');
    const pending = deferred<void>();
    sdk.configure.mockReturnValueOnce(pending.promise);
    const boot = api.initIAP();
    await vi.waitFor(() => expect(sdk.configure).toHaveBeenCalled());
    await api.logInIAP('a');
    await api.logOutIAP();
    pending.resolve();
    await boot;
    expect(sdk.logIn).not.toHaveBeenCalled();
    expect(sdk.logOut).toHaveBeenCalledOnce();
  });

  it('blocks billing after a rejected login and allows a successful retry', async () => {
    const api = await import('@/lib/iap');
    await api.initIAP();
    sdk.logIn.mockRejectedValueOnce(new Error('unreachable')).mockRejectedValueOnce(new Error('still unreachable')).mockResolvedValueOnce(pro);
    await api.logInIAP('b');
    expect((await api.restorePurchases()).ok).toBe(false);
    expect(sdk.restorePurchases).not.toHaveBeenCalled();
    await api.logInIAP('b');
    expect(setPro).toHaveBeenLastCalledWith(true, undefined);
  });

  it('ignores a restore result received after an account switch', async () => {
    const api = await import('@/lib/iap');
    await api.initIAP();
    sdk.logIn.mockResolvedValue(free);
    await api.logInIAP('a');
    const pending = deferred<typeof pro>();
    sdk.restorePurchases.mockReturnValueOnce(pending.promise);
    const restore = api.restorePurchases();
    await vi.waitFor(() => expect(sdk.restorePurchases).toHaveBeenCalled());
    const change = api.logInIAP('b');
    pending.resolve(pro);
    expect((await restore).ok).toBe(false);
    await change;
    expect(setPro.mock.calls.every(([active]) => !active)).toBe(true);
  });
});
