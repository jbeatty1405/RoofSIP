import { localDateKey } from '@/app/_lib/timezone'

// One storm lead per homeowner per storm. A lead counts as "already sent" if it
// went out on the homeowner's same local calendar day OR within the last
// STORM_LEAD_REPEAT_GAP_MS. The calendar-day check alone broke at midnight: on
// 2026-12-01 a storm lead went out at 11:50pm MST and the same storm produced a
// second one at 12:00am, because the date had changed.
export const STORM_LEAD_REPEAT_GAP_MS = 12 * 3600 * 1000

export function stormLeadAlreadySent(sentAt: Date, now: Date, tz: string): boolean {
  if (now.getTime() - sentAt.getTime() < STORM_LEAD_REPEAT_GAP_MS) return true
  return localDateKey(sentAt, tz) === localDateKey(now, tz)
}
