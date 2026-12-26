/**
 * In-App Purchase wrapper for native Capacitor builds.
 *
 * Two layers:
 *  - Web (PWA, including koc-jungle.pages.dev): Pro is temporarily
 *    included at no charge while the native store release is prepared.
 *  - Native (Capacitor iOS / Android): wires through RevenueCat which
 *    talks to StoreKit / Google Billing. The free trial is the
 *    store-managed introductory offer, never a local entitlement.
 *
 * Architecture detail: the platform-specific imports are dynamic so
 * the @revenuecat/purchases-capacitor module doesn't get bundled into
 * the web build. On native, Capacitor's runtime injects the plugin.
 *
 * Env vars (Cloudflare Pages + Xcode .xcconfig):
 *   VITE_REVENUECAT_PUBLIC_API_KEY_IOS     — RevenueCat dashboard, iOS app, public SDK key
 *   VITE_REVENUECAT_PUBLIC_API_KEY_ANDROID — Same for Android
 */

import { Capacitor } from '@capacitor/core';
import { useEntitlementsStore } from '@/store/entitlements';
import type { StoreTrialProduct } from '@/lib/subscriptionTrial';

/** Whether the runtime can perform real in-app purchases. */
export function isIAPAvailable(): boolean {
  return Capacitor.isNativePlatform();
}

/** Identifier matching App Store Connect + Google Play product setup. */
export const PRODUCT_IDS = {
  monthly: 'padel_tm_pro_monthly',
  annual: 'padel_tm_pro_annual',
} as const;

interface RevenueCatOffering {
  monthly?: RevenueCatPackage;
  annual?: RevenueCatPackage;
}
interface RevenueCatPackage {
  identifier: string;
  packageType: string;
  product: StoreTrialProduct & {
    identifier: string;
    priceString: string;
    title: string;
  };
}

let cachedOfferings: RevenueCatOffering | null = null;

// The native SDK has one mutable identity. Serialize all customer operations
// and invalidate their results immediately when the desired identity changes.
type PurchasesSdk = typeof import('@revenuecat/purchases-capacitor')['Purchases'];
let configured = false;
let desired: string | null | undefined;
let generation = 0;
let readyGeneration = -1;
let failedGeneration = -1;
let tail = Promise.resolve();
let boot: Promise<void> | undefined;

function enqueue<T>(operation: () => Promise<T>): Promise<T> {
  const result = tail.then(operation);
  tail = result.then(() => {}, () => {});
  return result;
}

async function reconcile(sdk: PurchasesSdk, ticket: number) {
  if (ticket !== generation || desired === undefined) return;
  try {
    const result = desired
      ? await sdk.logIn({ appUserID: desired })
      : (await sdk.isAnonymous()).isAnonymous
        ? await sdk.getCustomerInfo()
        : await sdk.logOut();
    if (ticket !== generation) return;
    applyCustomerInfo(result.customerInfo);
    readyGeneration = ticket;
    failedGeneration = -1;
  } catch {
    if (ticket === generation) failedGeneration = ticket;
    // Remain locked until a subsequent successful reconciliation.
    console.warn('[iap] Could not verify the billing account.');
  }
}

export async function initIAP(): Promise<void> {
  if (!isIAPAvailable()) {
    useEntitlementsStore.getState().setPro(true);
    return;
  }
  if (boot) return boot;
  useEntitlementsStore.getState().setPro(false);
  boot = enqueue(async () => {
    const { Purchases, LOG_LEVEL } = await import('@revenuecat/purchases-capacitor');
    const apiKey = Capacitor.getPlatform() === 'ios'
      ? import.meta.env.VITE_REVENUECAT_PUBLIC_API_KEY_IOS
      : import.meta.env.VITE_REVENUECAT_PUBLIC_API_KEY_ANDROID;
    if (!apiKey) {
      console.warn('[iap] no RevenueCat API key configured');
      return;
    }
    await Purchases.setLogLevel({ level: LOG_LEVEL.WARN });
    await Purchases.configure({ apiKey });
    configured = true;
    await Purchases.addCustomerInfoUpdateListener(() => {
      // Native callbacks can arrive late and an originalAppUserId can be
      // an alias. Refetch from the currently reconciled SDK session.
      const ticket = generation;
      if (readyGeneration !== ticket) return;
      void enqueue(async () => {
        if (ticket !== generation) return;
        const { customerInfo } = await Purchases.getCustomerInfo();
        if (ticket === generation) applyCustomerInfo(customerInfo);
      }).catch(() => console.warn('[iap] Billing refresh failed.'));
    });
    await reconcile(Purchases, generation);
  }).catch(() => {
    boot = undefined;
    configured = false;
    console.warn('[iap] Billing initialization failed.');
  });
  return boot;
}

async function identify(id: string | null) {
  if (!isIAPAvailable()) return;
  if (desired === id && readyGeneration === generation) return;
  desired = id;
  const ticket = ++generation;
  cachedOfferings = null;
  useEntitlementsStore.getState().setPro(false);
  if (!configured) return; // initIAP reconciles the latest auth decision.
  return enqueue(async () => {
    const { Purchases } = await import('@revenuecat/purchases-capacitor');
    await reconcile(Purchases, ticket);
  });
}

export async function logInIAP(appUserId: string): Promise<void> {
  if (appUserId) await identify(appUserId);
}

export async function logOutIAP(): Promise<void> {
  await identify(null);
}

type BillingResult = { ok: boolean; error?: string };
const accountChanged = { ok: false, error: 'Billing account is changing or unavailable. Verify your account and try again.' };

function withCustomer(operation: (sdk: PurchasesSdk, ticket: number) => Promise<BillingResult>) {
  const ticket = generation;
  // Keep account transitions blocked. A user action may retry a completed,
  // failed identity check before any customer operation reaches the SDK.
  if (ticket !== readyGeneration && ticket !== failedGeneration) return Promise.resolve(accountChanged);
  return enqueue(async () => {
    const { Purchases } = await import('@revenuecat/purchases-capacitor');
    if (ticket !== generation) return accountChanged;
    if (readyGeneration !== ticket) await reconcile(Purchases, ticket);
    if (ticket !== generation || readyGeneration !== ticket) return accountChanged;
    const result = await operation(Purchases, ticket);
    return ticket === generation ? result : accountChanged;
  });
}

/** Pre-fetch the offerings so the paywall shows live prices. Safe to call multiple times. */
export async function fetchOfferings(): Promise<RevenueCatOffering | null> {
  if (!isIAPAvailable()) return null;
  const ticket = generation;
  if (cachedOfferings) return cachedOfferings;
  const { Purchases } = await import('@revenuecat/purchases-capacitor');
  // Bound the call: a hung getOfferings (the symptom App Review saw while
  // the Paid Apps Agreement was inactive) must never freeze the paywall.
  // Resolve to null on timeout; the caller shows a fallback label.
  const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), 10000));
  const load = (async (): Promise<RevenueCatOffering | null> => {
    try {
      const result = await Purchases.getOfferings();
      const current = result.current;
      if (!current || ticket !== generation) return null;
      cachedOfferings = {
        monthly: current.monthly ?? undefined,
        annual: current.annual ?? undefined,
      };
      return cachedOfferings;
    } catch {
      // SDK not configured (missing key), store unreachable, agreement not
      // active, etc. Resolve to null so the paywall shows a fallback label
      // rather than letting an unhandled rejection escape.
      return null;
    }
  })();
  return Promise.race([load, timeout]);
}

/** Purchase a plan. Returns true on success (entitlement applied via listener). */
export async function purchasePlan(plan: 'monthly' | 'annual'): Promise<{
  ok: boolean;
  error?: string;
}> {
  if (!isIAPAvailable()) {
    return {
      ok: false,
      error: 'Open the Padel Tournament Maker app on iOS or Android to subscribe.',
    };
  }
  return withCustomer(async (Purchases, ticket) => {
    const offerings = await fetchOfferings();
    if (ticket !== generation) return accountChanged;
    const pkg = plan === 'monthly' ? offerings?.monthly : offerings?.annual;
    if (!pkg) {
      return { ok: false, error: `Couldn't find the ${plan} subscription. Try again in a moment.` };
    }
    try {
      const { customerInfo } = await Purchases.purchasePackage({
        aPackage: pkg as unknown as Parameters<typeof Purchases.purchasePackage>[0]['aPackage'],
      });
      if (ticket === generation) applyCustomerInfo(customerInfo);
      return { ok: true };
    } catch (err) {
      const e = err as { code?: string; message?: string; userCancelled?: boolean };
      if (e.userCancelled || e.code === '1') return { ok: false, error: 'Purchase cancelled.' };
      return { ok: false, error: e.message ?? 'Purchase failed.' };
    }
  });
}

export async function restorePurchases(): Promise<BillingResult> {
  if (!isIAPAvailable()) {
    return { ok: false, error: 'Restore Purchases works inside the iOS / Android app.' };
  }
  return withCustomer(async (Purchases, ticket) => {
    try {
      const { customerInfo } = await Purchases.restorePurchases();
      if (ticket === generation) applyCustomerInfo(customerInfo);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: (err as Error).message ?? 'Restore failed.' };
    }
  });
}

/** iOS only: whether the App Store offer-code redemption sheet can be shown. */
export function isRedeemCodeAvailable(): boolean {
  return isIAPAvailable() && Capacitor.getPlatform() === 'ios';
}

/**
 * Present the native App Store offer-code redemption sheet (iOS only).
 * Any entitlement the code unlocks arrives via the customer-info listener,
 * so the paywall flips to the Pro state on its own with no manual refresh.
 */
export async function presentRedeemCodeSheet(): Promise<{ ok: boolean; error?: string }> {
  if (!isRedeemCodeAvailable()) {
    return { ok: false, error: 'Code redemption opens inside the iOS app.' };
  }
  return withCustomer(async Purchases => {
    try {
      await Purchases.presentCodeRedemptionSheet();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: (err as Error).message ?? 'Could not open the redemption sheet.' };
    }
  });
}

/**
 * Translate RevenueCat's customerInfo into the entitlements store.
 *
 * We treat ANY active entitlement as Pro rather than matching a specific
 * identifier string. The project has a single entitlement ("Padel
 * Tournament Maker Pro"), so "any active entitlement" == Pro, and this
 * avoids breaking if the dashboard identifier is ever renamed.
 */
function applyCustomerInfo(customerInfo: unknown): void {
  const info = customerInfo as {
    entitlements?: {
      active?: Record<
        string,
        {
          isActive?: boolean;
          expirationDate?: string | null;
          periodType?: string;
        }
      >;
    };
  };
  const active = info.entitlements?.active ?? {};
  const entries = Object.values(active).filter((e) => e?.isActive !== false);
  const proActive = entries.length > 0;
  // A paid subscription's expiration is its renewal date, not a trial end.
  // Only expose a countdown for RevenueCat's actual StoreKit trial period.
  const exps = entries
    .filter((e) => e.periodType?.toUpperCase() === 'TRIAL')
    .map((e) => (e.expirationDate ? new Date(e.expirationDate).getTime() : undefined))
    .filter((n): n is number => typeof n === 'number');
  const trialEndsAt = exps.length ? Math.min(...exps) : undefined;
  useEntitlementsStore.getState().setPro(proActive, trialEndsAt);
}
