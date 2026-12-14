'use client'

import { useEffect } from 'react'
import { trackAdEvent } from '@/app/_lib/adTags'

/**
 * Fires the "houses loaded" ad event once per account per browser, the first
 * time a recent signup is seen with at least one homeowner. Catches houses
 * added on the web AND houses added in the phone app (fires on their next web
 * visit). The server decides eligibility; this only dedupes and fires.
 */
export default function HousesLoadedBeacon({ userId, eligible }: { userId: string; eligible: boolean }) {
  useEffect(() => {
    if (!eligible) return
    const key = `roofsip_houses_loaded_${userId}`
    try {
      if (window.localStorage.getItem(key)) return
      // Give the tags a moment to load on a fresh page.
      const t = window.setTimeout(() => {
        trackAdEvent('houses_loaded')
        window.localStorage.setItem(key, '1')
      }, 2500)
      return () => window.clearTimeout(t)
    } catch {
      // blocked storage: skip rather than fire on every page
    }
  }, [eligible, userId])
  return null
}
