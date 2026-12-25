import { useLayoutEffect, useRef, useSyncExternalStore } from 'react'

const reasons = new Map<symbol, string>()
const listeners = new Set<() => void>()
function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function getUpdateGuard(): string | null {
  return reasons.values().next().value ?? null
}

export function useUpdateReason() {
  return useSyncExternalStore(subscribe, getUpdateGuard, getUpdateGuard)
}

/** Register an in-memory draft that would be lost on service worker activation. */
export function useUpdateGuard(reason: string | null) {
  const key = useRef(Symbol())
  useLayoutEffect(() => {
    if (!reason) return
    const id = key.current
    reasons.set(id, reason)
    listeners.forEach(listener => listener())
    return () => {
      reasons.delete(id)
      listeners.forEach(listener => listener())
    }
  }, [reason])
}
