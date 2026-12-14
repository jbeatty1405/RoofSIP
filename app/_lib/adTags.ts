/**
 * Ad platform tags (Google Ads + Meta pixel) for the YouTube test.
 *
 * Inert until the IDs exist: with no env vars set, nothing loads and every
 * call here is a no-op. Our own database (profiles.signup_source + homeowner
 * counts) stays the source of truth; these events only let the ad platforms
 * report and build retargeting audiences.
 *
 * Env (Vercel, all public by nature since they ship to the browser):
 *   NEXT_PUBLIC_GOOGLE_ADS_ID              e.g. AW-123456789
 *   NEXT_PUBLIC_GOOGLE_ADS_SIGNUP_LABEL    conversion label for "Signup"
 *   NEXT_PUBLIC_GOOGLE_ADS_HOUSES_LABEL    conversion label for "Houses loaded"
 *   NEXT_PUBLIC_META_PIXEL_ID              e.g. 1234567890
 */

export const GOOGLE_ADS_ID = process.env.NEXT_PUBLIC_GOOGLE_ADS_ID?.trim() || ''
export const META_PIXEL_ID = process.env.NEXT_PUBLIC_META_PIXEL_ID?.trim() || ''
const LABELS = {
  signup: process.env.NEXT_PUBLIC_GOOGLE_ADS_SIGNUP_LABEL?.trim() || '',
  houses_loaded: process.env.NEXT_PUBLIC_GOOGLE_ADS_HOUSES_LABEL?.trim() || '',
}

export const AD_TAGS_ON = Boolean(GOOGLE_ADS_ID || META_PIXEL_ID)

type Gtag = (...args: unknown[]) => void
type Fbq = (...args: unknown[]) => void

export type AdEvent = 'signup' | 'houses_loaded'

export function trackAdEvent(kind: AdEvent): void {
  if (typeof window === 'undefined') return
  try {
    const w = window as unknown as { gtag?: Gtag; fbq?: Fbq }
    if (GOOGLE_ADS_ID && w.gtag) {
      // Named event always (feeds audiences); conversion only once a label exists.
      w.gtag('event', kind === 'signup' ? 'sign_up' : 'houses_loaded')
      if (LABELS[kind]) w.gtag('event', 'conversion', { send_to: `${GOOGLE_ADS_ID}/${LABELS[kind]}` })
    }
    if (META_PIXEL_ID && w.fbq) {
      if (kind === 'signup') w.fbq('track', 'CompleteRegistration')
      else w.fbq('trackCustom', 'HousesLoaded')
    }
  } catch {
    // Tracking must never break signup or the dashboard.
  }
}
