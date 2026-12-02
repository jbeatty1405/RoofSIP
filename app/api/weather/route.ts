import { createServiceClient } from '@/app/_lib/supabase/server'
import { geocodeZip, scanStates, alertsAtPoint, hailInches, WeatherAlert } from '@/app/_lib/noaa'
import { getTwilioClient, buildWeatherSms, buildIntroSms, buildOutOfMarketSms, isMonthlySmsCapped } from '@/app/_lib/twilio'
import { generateStormSms } from '@/app/_lib/ai-sms'
import { isQuietHoursForZip } from '@/app/_lib/schedule'
import { rooferTimezone, timezoneFromZips, zipTimezone, zipState, localDateKey } from '@/app/_lib/timezone'
import { getMarketById, getNextAvailableSlot, formatSlot, getRooferSchedule } from '@/app/_lib/markets'
import { notifyRoofer } from '@/app/_lib/notify'
import { loadHitData, checkHit, radarHailInches, HAIL_TEXT_INCHES, brakeTrips, brakeReleased } from '@/app/_lib/storm-hit'
import { notifyAdmin, claimOnce } from '@/app/_lib/admin'
import { alreadyNotifiedIds } from '@/app/_lib/follow-ups'
import { stormLeadAlreadySent } from '@/app/_lib/storm-dedup'
import { checkRateLimit } from '@/app/_lib/rate-limit'
import { bumpSmsCount, PER_ACCOUNT_HARD_CEILING } from '@/app/_lib/sms-meter'
import { NextRequest, NextResponse } from 'next/server'

function resolveTemplate(body: string, vars: Record<string, string>): string {
  return body.replace(/{{(\w+)}}/g, (_, key) => vars[key] ?? '')
}

// Last 10 digits, for comparing a homeowner phone against contractor phones.
function normalizePhone(raw: string | null | undefined): string {
  return (raw ?? '').replace(/\D/g, '').slice(-10)
}

// Read rows for a large set of ids without hitting PostgREST's 1000-row cap or
// blowing the URL length on a huge .in() list: chunk the ids, surface errors so
// callers can fail closed (skip sending) instead of silently getting a truncated
// or empty dedup set that causes re-sends.
async function fetchInChunks(
  ids: string[],
  run: (chunk: string[]) => PromiseLike<{ data: any[] | null; error: any }>,
): Promise<{ rows: any[]; ok: boolean }> {
  const rows: any[] = []
  for (let i = 0; i < ids.length; i += 500) {
    const { data, error } = await run(ids.slice(i, i + 500))
    if (error) { console.error('[weather] chunked read failed:', error); return { rows, ok: false } }
    if (data) rows.push(...data)
  }
  return { rows, ok: true }
}

// Which of these homeowners has already had a STORM lead today, judged in each
// homeowner's OWN local calendar day.
//
// This used to be `new Date().toISOString().slice(0, 10)` plus a `gte` on
// `${today}T00:00:00Z` — the UTC date. UTC midnight is 5pm in Phoenix, so on
// 2026-08-19 the 3:18pm and 5:54pm MST runs computed different "today"s, the
// second one couldn't see the first, and every storm lead went out twice (~98
// duplicated). One bulk read over a wide window, narrowed per-homeowner in JS,
// gets the boundary right in any US timezone.
//
// Returns null when the read fails, which callers must treat as "skip" — a
// truncated dedup set reads as "nobody has been notified yet" and re-notifies
// the entire book, which is the exact failure this guard exists to prevent.
async function notifiedTodaySet(
  supabase: Awaited<ReturnType<typeof createServiceClient>>,
  homeowners: any[],
): Promise<Set<string> | null> {
  const ids = homeowners.map((h: any) => h.id)
  if (!ids.length) return new Set()
  // 36h comfortably spans the widest US local day (Hawaii UTC-10 to Puerto Rico UTC-4).
  const lookback = new Date(Date.now() - 36 * 3600 * 1000).toISOString()
  const { rows, ok } = await fetchInChunks(ids, (chunk) =>
    // Storm leads only. Counting every notification let the "hasn't opted in"
    // nudge (sent earlier in the same run) swallow that day's storm lead.
    supabase.from('notifications').select('homeowner_id, created_at').in('homeowner_id', chunk).gte('created_at', lookback).ilike('message', 'Storm%'),
  )
  if (!ok) return null

  const tzByHomeowner = new Map<string, string>(
    homeowners.map((h: any) => [h.id, zipTimezone(h.zip_code).tz]),
  )
  const now = new Date()
  const notified = new Set<string>()
  for (const row of rows) {
    const tz = tzByHomeowner.get(row.homeowner_id)
    if (!tz) continue
    if (stormLeadAlreadySent(new Date(row.created_at), now, tz)) {
      notified.add(row.homeowner_id)
    }
  }
  return notified
}

// Roof-damaging hail (>= 1", quarter size) may text again inside the 48h
// cooldown. Until 2026-11-01 this could never fire (the hail reader matched 0
// real warnings), so it is deliberately strict; see HAIL_RETEXT_GAP_MS.
function isSevereHail(alert: WeatherAlert): boolean {
  return hailInches(alert) >= 1
}

function pickTemplate(templates: any[], stormType: string): string | null {
  if (!templates.length) return null
  const active = templates.filter(t => t.active)
  if (!active.length) return null
  const stormLower = stormType.toLowerCase()
  const specific = active.find(t =>
    t.storm_type !== 'Any storm' && stormLower.includes(t.storm_type.toLowerCase())
  )
  const fallback = active.find(t => t.storm_type === 'Any storm')
  return (specific ?? fallback ?? active[0])?.body ?? null
}

// Geocode all ZIPs with DB cache — minimises geocoder calls across cron runs.
// Both the read and the write-back used to swallow their errors, which hid a
// missing service_role GRANT on zip_geocache: the cache silently never populated
// and every ZIP was re-geocoded every hour. Surface both failures loudly.
async function buildGeoCache(
  supabase: Awaited<ReturnType<typeof createServiceClient>>,
  zips: string[]
): Promise<Record<string, { lat: string; lon: string }>> {
  const cache: Record<string, { lat: string; lon: string }> = {}
  if (!zips.length) return cache

  const { data: cached, error: readErr } = await supabase.from('zip_geocache').select('zip, lat, lon').in('zip', zips)
  if (readErr) console.error('[geocache] read failed — falling back to live geocoding for every ZIP:', readErr)
  for (const row of cached ?? []) cache[row.zip] = { lat: row.lat, lon: row.lon }

  const missing = zips.filter(z => !cache[z])
  await Promise.all(missing.map(async (zip) => {
    const point = await geocodeZip(zip)
    if (!point) return // geocodeZip already logged which providers failed
    cache[zip] = point
    const { error: writeErr } = await supabase
      .from('zip_geocache')
      .upsert({ zip, lat: point.lat, lon: point.lon, cached_at: new Date().toISOString() })
    if (writeErr) console.error(`[geocache] write-back failed for ${zip} — cache will stay cold:`, writeErr)
  }))

  return cache
}

// Hard limits per cron execution — prevents a single bad run from blasting everyone
const MAX_STORM_ALERTS_PER_RUN = 50
const MAX_INTRO_SMS_PER_RUN = 50
// Longest an overnight storm text may wait for the homeowner's 8am (see storm_text_queue).
const QUEUE_MAX_AGE_MS = 13 * 3600 * 1000
// A second storm text needs severe hail AND this long since the last one, so the
// next warning on the same storm cell 30 minutes later can't double-text.
const HAIL_RETEXT_GAP_MS = 12 * 3600 * 1000

export async function POST(request: NextRequest) {
  const authHeader = request.headers.get('authorization')
  if (authHeader !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  // Master switch (defense in depth alongside the cron route). Sends stay OFF
  // until a deliberate go-live: set STORM_CRON_ENABLED=true once real homeowners
  // exist and the recipient list has been reviewed.
  if (process.env.STORM_CRON_ENABLED !== 'true') {
    return NextResponse.json({ paused: true, reason: 'STORM_CRON_ENABLED not set' })
  }

  // A storm hit ALWAYS becomes a lead. Texting rules (quiet hours, SMS cap, kill
  // switch, pauses) only hold or stop the TEXT. Until 2026-11-01 the run bailed
  // entirely during all-US quiet hours (~midnight-6am AZ) and on the SMS cap, so
  // overnight storms produced no leads at all. Quiet hours are enforced per
  // homeowner at each send site below; overnight texts are queued for 8am.
  const smsBlocked = await isMonthlySmsCapped()
  if (smsBlocked) console.error('[weather] SMS cap / kill switch on — no texts this run; storm hits become PM leads instead')

  const supabase = await createServiceClient()

  // At most one run per 4 minutes, even with a valid secret. The Vercel cron
  // fires every 10; the GitHub hourly backup that lands next to one is skipped
  // here, so two runs can't overlap and double-send.
  const cronAllowed = await checkRateLimit(supabase, null, 'cron_weather', 1, 4 * 60 * 1000)
  if (!cronAllowed) return NextResponse.json({ skipped: true, reason: 'cron_rate_limited' })
  const twilio = getTwilioClient()

  // PM-phone guard: never text a number that belongs to a contractor (a PM who
  // entered their own number as a homeowner while testing). Defense in depth on
  // top of is_test filtering below.
  const { data: pmRows } = await supabase.from('profiles').select('pm_phone')
  const pmPhoneSet = new Set((pmRows ?? []).map((p: any) => normalizePhone(p.pm_phone)).filter(Boolean))

  // ── 48h opt-in nudge ──────────────────────────────────────────────────────
  // A homeowner who consented at signup but never replied YES can't be auto-
  // texted (TCPA). After 48h with no YES, hand the PM a hot lead to call and
  // secure the opt-in, so loaded homeowners don't just rot. Storm-independent;
  // fires once per homeowner (deduped on the message marker).
  {
    const optinCutoff = new Date(Date.now() - 48 * 3600 * 1000).toISOString()
    const { data: staleOptins } = await supabase
      .from('homeowners')
      .select('id, name, phone, zip_code, roofer_id, profiles(subscription_status)')
      .eq('tcpa_consent', true)
      .eq('is_test', false)
      .eq('sms_confirmed', false)
      .eq('monitor_only', false)
      .lt('created_at', optinCutoff)
      .limit(500)

    for (const h of (staleOptins ?? []) as any[]) {
      if (h.profiles?.subscription_status !== 'active') continue
      // Not urgent: now that the run goes all night, don't push this at 2am.
      if (isQuietHoursForZip(h.zip_code)) continue
      // Once per homeowner: skip if we already sent the opt-in nudge.
      const { count } = await supabase
        .from('notifications')
        .select('id', { count: 'exact', head: true })
        .eq('homeowner_id', h.id)
        .ilike('message', '%opted in to texts%')
      if (count && count > 0) continue
      await notifyRoofer(supabase, {
        roofer_id: h.roofer_id,
        homeowner_id: h.id,
        pushTitle: '📲 Opt-in needed',
        message: `${h.name} hasn't opted in to texts — no reply in 48h. Call ${h.phone} and have them reply YES so we can send storm alerts. Until they do, we can't text them.`,
      })
    }
  }

  // Deferred intro texts: homeowners added during quiet hours, not yet texted.
  // monitor_only is excluded: a PM can flip a consented homeowner to watch-only
  // before the intro ever goes out, and "never text them" has to mean this one too.
  // The dedup below only catches homeowners who were ALREADY texted.
  const { data: uncontacted } = await supabase
    .from('homeowners')
    .select('*, profiles(pm_name, company_name, subscription_status, sms_cap)')
    .eq('tcpa_consent', true)
    .eq('sms_confirmed', false)
    .eq('monitor_only', false)
    .eq('is_test', false)
    .limit(10000)

  if (uncontacted?.length && !smsBlocked) {
    const dedup = await fetchInChunks(
      uncontacted.map((h: any) => h.id),
      (chunk) => supabase.from('sms_logs').select('homeowner_id').in('homeowner_id', chunk).eq('direction', 'outbound'),
    )
    // Fail closed: if we can't read who's already been contacted, skip intros
    // rather than risk re-texting everyone. Only intros: storm detection below
    // must still run.
    if (!dedup.ok) console.error('[weather] intro dedup read failed — skipping intro texts this run')
    const alreadySentIds = new Set(dedup.rows.map((l: any) => l.homeowner_id))
    let introSent = 0

    for (const h of (dedup.ok ? uncontacted : []) as any[]) {
      if (introSent >= MAX_INTRO_SMS_PER_RUN) break
      if (alreadySentIds.has(h.id)) continue
      // This homeowner's local window, not the run's. A deferred intro must wait
      // for 8am where the homeowner lives.
      if (isQuietHoursForZip(h.zip_code)) continue
      const profile = h.profiles
      if (!profile || profile.subscription_status !== 'active') continue
      if (pmPhoneSet.has(normalizePhone(h.phone))) continue // never text a contractor's own number
      const msg = buildIntroSms(profile.pm_name ?? 'Your contractor', h.name, profile.company_name ?? undefined)
      try {
        const sent = await twilio.messages.create({ body: msg, messagingServiceSid: process.env.TWILIO_MESSAGING_SERVICE_SID!, to: h.phone })
        const { error: logErr } = await supabase.from('sms_logs').insert({
          roofer_id: h.roofer_id,
          homeowner_id: h.id,
          message: msg,
          twilio_sid: sent.sid,
          direction: 'outbound',
          status: sent.status,
          message_type: 'intro',
        })
        if (logErr) console.error(`sms_logs insert failed for intro to ${h.phone}:`, logErr)
        else {
          introSent++
          await bumpSmsCount(supabase, h.roofer_id, profile.sms_cap ?? 1000, profile.company_name ?? profile.pm_name ?? 'Account')
        }
      } catch (err: any) {
        console.error(`Deferred opt-in SMS failed to ${h.phone}:`, err)
        // 21211/21612/21614 = invalid/unreachable number — stop retrying
        const unrecoverable = [21211, 21612, 21614, 21408, 21610]
        if (unrecoverable.includes(err?.code)) {
          await supabase.from('homeowners').update({ sms_confirmed: true }).eq('id', h.id)
        }
      }
    }
  }

  // Follow-up: homeowners who got a storm alert 48–96h ago with no reply.
  // Collected here, inserted after the storm loop so we can skip anyone who
  // gets a fresh storm alert this run (new alert supersedes the follow-up).
  const followUpStart = new Date(Date.now() - 96 * 3600 * 1000).toISOString()
  const followUpEnd = new Date(Date.now() - 48 * 3600 * 1000).toISOString()

  const { data: optedInHomeowners } = await supabase
    .from('homeowners')
    .select('id, name, phone, roofer_id, profiles(subscription_status, pm_name, company_name)')
    .eq('tcpa_consent', true)
    .eq('sms_confirmed', true)
    .limit(10000)

  type FollowUp = { roofer_id: string; homeowner_id: string; name: string; phone: string; alertTime: string }
  const pendingFollowUps: FollowUp[] = []

  if ((optedInHomeowners ?? []).length > 0) {
    const optedInIds = (optedInHomeowners ?? []).map((h: any) => h.id)

    const { data: windowAlertLogs } = await supabase
      .from('sms_logs')
      .select('homeowner_id, sent_at')
      .in('homeowner_id', optedInIds)
      .eq('direction', 'outbound')
      .eq('message_type', 'storm_alert')
      .gte('sent_at', followUpStart)
      .lte('sent_at', followUpEnd)

    const alertTimeByHomeowner = new Map<string, string>()
    for (const log of windowAlertLogs ?? []) {
      if (!alertTimeByHomeowner.has(log.homeowner_id)) {
        alertTimeByHomeowner.set(log.homeowner_id, log.sent_at)
      }
    }

    if (alertTimeByHomeowner.size > 0) {
      const relevantIds = [...alertTimeByHomeowner.keys()]
      const minAlertTime = [...alertTimeByHomeowner.values()].sort()[0]

      const { data: postAlertLogs } = await supabase
        .from('sms_logs')
        .select('homeowner_id, direction, sent_at')
        .in('homeowner_id', relevantIds)
        .gt('sent_at', minAlertTime)

      const inboundByHomeowner = new Map<string, string[]>()
      const outboundByHomeowner = new Map<string, string[]>()
      for (const log of postAlertLogs ?? []) {
        const arr = (log.direction === 'inbound' ? inboundByHomeowner : outboundByHomeowner).get(log.homeowner_id) ?? []
        arr.push(log.sent_at)
        ;(log.direction === 'inbound' ? inboundByHomeowner : outboundByHomeowner).set(log.homeowner_id, arr)
      }

      for (const h of (optedInHomeowners ?? []) as any[]) {
        if (h.profiles?.subscription_status !== 'active') continue
        const alertTime = alertTimeByHomeowner.get(h.id)
        if (!alertTime) continue
        if ((inboundByHomeowner.get(h.id) ?? []).some(t => t > alertTime)) continue
        if ((outboundByHomeowner.get(h.id) ?? []).some(t => t > alertTime)) continue
        pendingFollowUps.push({ roofer_id: h.roofer_id, homeowner_id: h.id, name: h.name, phone: h.phone, alertTime })
      }
    }
  }

  const now = new Date().toISOString()

  const { data: monitorOnlyHomeowners } = await supabase
    .from('homeowners')
    .select('id, name, phone, address, zip_code, roofer_id, profiles(subscription_status)')
    .eq('monitor_only', true)
    .eq('is_test', false)
    .limit(10000)

  const { data: activeHomeowners } = await supabase
    .from('homeowners')
    .select('*, profiles(id, pm_name, company_name, sms_count_this_month, sms_cap, subscription_status, message_style)')
    .eq('tcpa_consent', true)
    .eq('sms_confirmed', true)
    .eq('monitor_only', false)
    .eq('is_test', false)
    // Paused homeowners (declined an inspection in the last 30 days) stay in
    // here so a new storm still reaches the PM as a lead; they just aren't texted.
    .limit(10000)

  // Opt-in non-responders: consented but never replied YES (not monitor-only, not
  // opted out — STOP sets tcpa_consent=false, so those are excluded). When a storm
  // hits their zip we don't text them; we hand the PM a hot lead to call personally.
  const { data: unconfirmedHomeowners } = await supabase
    .from('homeowners')
    .select('id, name, phone, address, zip_code, roofer_id, profiles(subscription_status)')
    .eq('tcpa_consent', true)
    .eq('sms_confirmed', false)
    .eq('monitor_only', false)
    .eq('is_test', false)
    .limit(10000)

  // Opted out (replied STOP or no) or never consented, and not watch-only. Never
  // texted, but a storm on their roof is still a lead the PM can try to save by
  // phone. Before 2026-11-01 they fell out of every list and storms there were
  // invisible.
  const { data: optedOutHomeowners } = await supabase
    .from('homeowners')
    .select('id, name, phone, address, zip_code, roofer_id, opted_out_at, profiles(subscription_status)')
    .eq('tcpa_consent', false)
    .eq('monitor_only', false)
    .eq('is_test', false)
    .limit(10000)

  // One zone per roofer, resolved from the ZIPs of every homeowner they hold, so
  // the slot grid below can't shift between homeowners inside a single run.
  // Built from all three lists because they partition the roofer's real book.
  const zipsByRoofer = new Map<string, string[]>()
  for (const h of [
    ...((monitorOnlyHomeowners ?? []) as any[]),
    ...((activeHomeowners ?? []) as any[]),
    ...((unconfirmedHomeowners ?? []) as any[]),
    ...((optedOutHomeowners ?? []) as any[]),
  ]) {
    const list = zipsByRoofer.get(h.roofer_id) ?? []
    list.push(h.zip_code)
    zipsByRoofer.set(h.roofer_id, list)
  }
  const rooferTzCache: Record<string, string> = {}
  for (const [rooferId, zips] of zipsByRoofer) rooferTzCache[rooferId] = timezoneFromZips(zips)

  // Geocache all unique ZIPs in one batch for monitor-only, active, and unconfirmed homeowners
  const allZips = [...new Set([
    ...(monitorOnlyHomeowners ?? []).map((h: any) => h.zip_code),
    ...(activeHomeowners ?? []).map((h: any) => h.zip_code),
    ...(unconfirmedHomeowners ?? []).map((h: any) => h.zip_code),
    ...(optedOutHomeowners ?? []).map((h: any) => h.zip_code),
  ].filter(Boolean))] as string[]

  const geoCache = await buildGeoCache(supabase, allZips)

  // One NWS scan per state (active + recently issued), matched to each ZIP here.
  // See scanStates for why this replaced a live per-ZIP lookup.
  const stateByZip = new Map(allZips.map(z => [z, zipState(z)]))
  const states = [...new Set([...stateByZip.values()].filter(Boolean))] as string[]
  const { alerts: scanned, failedStates } = await scanStates(states)

  // A ZIP we cannot geocode, place in a state, or scan is NOT "no storm" — it is
  // a blind spot. Previously all of these collapsed to an empty alert list, so an
  // outage looked exactly like clear skies. Track them separately and report them.
  const blindZips = allZips.filter(z => {
    const state = stateByZip.get(z)
    return !geoCache[z] || !state || failedStates.includes(state)
  })
  if (blindZips.length) {
    console.error(
      `[weather] BLIND on ${blindZips.length}/${allZips.length} ZIP(s) — could not geocode or scan, so storms there CANNOT be detected this run: ${blindZips.join(', ')}`
    )
  }

  const warnedByZip: Record<string, WeatherAlert[]> = {}
  for (const zip of allZips) {
    const point = geoCache[zip]
    warnedByZip[zip] = point ? alertsAtPoint(scanned, point.lat, point.lon) : []
  }

  // A warning is not a hit (see app/_lib/storm-hit.ts). Only ZIPs where the storm
  // is CONFIRMED at the home keep their alerts; every lead and text below keys off
  // alertsByZip, so an unconfirmed warning produces nothing. Radar hail >= 3/4"
  // with no warning at all also counts (NWS only warns at 1").
  const anyWarning = Object.values(warnedByZip).some(a => a.length > 0)
  const hitData = await loadHitData(states, { wind: anyWarning })
  if (hitData.errors.length) {
    console.error(`[weather] hit-check sources unavailable (fails closed: no confirmed hits from them): ${hitData.errors.join('; ')}`)
  }
  const alertsByZip: Record<string, WeatherAlert[]> = {}
  const hitReasonByZip: Record<string, string> = {}
  let warnedNotHit = 0
  for (const zip of allZips) {
    const g = geoCache[zip]
    alertsByZip[zip] = []
    if (!g) continue
    const point = { lat: Number(g.lat), lon: Number(g.lon) }
    const warned = warnedByZip[zip]
    if (warned.length) {
      const hit = checkHit(hitData, point)
      if (hit.hit) {
        alertsByZip[zip] = warned
        hitReasonByZip[zip] = hit.reason
      } else {
        warnedNotHit++
        console.log(`[weather] ${zip}: inside "${warned[0].type}" but ${hit.reason}; no lead, no text`)
      }
      continue
    }
    const hailIn = radarHailInches(hitData, point)
    if (hailIn >= HAIL_TEXT_INCHES) {
      // One synthetic alert per ZIP per day, so the alert-id dedup texts once.
      const day = localDateKey(new Date(), zipTimezone(zip).tz)
      alertsByZip[zip] = [{
        id: `mrms-hail:${zip}:${day}`,
        type: 'Hail',
        headline: `Radar-detected hail (about ${hailIn.toFixed(2)}") near ${zip}`,
        description: `NOAA MRMS radar hail size estimate of ${hailIn.toFixed(2)} inches near ZIP ${zip}.`,
        severity: '',
        ends: null,
        maxHailInches: hailIn,
      }]
      hitReasonByZip[zip] = `radar shows ${hailIn.toFixed(2)}" hail at the home (no NWS warning)`
    }
  }

  // Safety brake (see brakeTrips): if this run would hit a big share of all
  // homeowners at once, send nothing and page Justin instead.
  const everyone = [
    ...(monitorOnlyHomeowners ?? []), ...(activeHomeowners ?? []),
    ...(unconfirmedHomeowners ?? []), ...(optedOutHomeowners ?? []),
  ] as any[]
  const hitCount = everyone.filter(h => (alertsByZip[h.zip_code] ?? []).length > 0).length
  if (brakeTrips(hitCount, everyone.length)) {
    const { data: release } = await supabase.from('app_flags').select('enabled, updated_at').eq('flag', 'storm_brake_release').maybeSingle()
    if (!brakeReleased(release)) {
      const hitZips = Object.entries(alertsByZip).filter(([, a]) => a.length > 0).map(([z]) => z)
      const summary = `${hitCount} of ${everyone.length} homeowners (${Math.round((100 * hitCount) / everyone.length)}%) in ${hitZips.length} ZIPs`
      console.error(`[weather] SAFETY BRAKE: run would hit ${summary}. Nothing sent. Reasons: ${hitZips.slice(0, 5).map(z => `${z}: ${hitReasonByZip[z]}`).join('; ')}`)
      const day = localDateKey(new Date(), 'America/Phoenix')
      if (await claimOnce(supabase, `storm_brake_paged:${day}`, summary)) {
        await notifyAdmin(supabase, {
          title: '🛑 Storm brake held a run',
          message: `A storm run would have hit ${summary}, so nothing went out (no leads, no texts). Example: ${hitZips[0]}: ${hitReasonByZip[hitZips[0]]}. If it's a real storm, have Claude release the brake.`,
        })
      }
      // A held run is a finished run: keep the heartbeat so the stalled-scan alarm stays quiet.
      await supabase.from('rate_limit_events').insert({ action: 'cron_weather_done' })
      return NextResponse.json({ held: true, reason: 'safety_brake', hit_homeowners: hitCount, total_homeowners: everyone.length, hit_zips: hitZips })
    }
    console.error(`[weather] safety brake would trip (${hitCount}/${everyone.length}) but storm_brake_release is on; proceeding`)
  }

  // Persist every confirmed hit (with why it counted). weather_events existed in
  // the schema but nothing ever wrote to it. Best-effort: never block sends.
  const detected = Object.entries(alertsByZip).filter(([, alerts]) => alerts.length > 0)
  if (detected.length) {
    const { error: eventErr } = await supabase.from('weather_events').insert(
      detected.map(([zip, alerts]) => ({
        zip_code: zip,
        event_type: alerts[0].type,
        description: `${alerts[0].headline} | confirmed: ${hitReasonByZip[zip]}`,
      }))
    )
    if (eventErr) console.error('[weather] weather_events insert failed:', eventErr)
  }

  // Monitor-only: notify PM on storm hit, never text the homeowner
  if (monitorOnlyHomeowners?.length) {
    const monitorNotifiedSet = await notifiedTodaySet(supabase, monitorOnlyHomeowners as any[])
    if (!monitorNotifiedSet) return NextResponse.json({ skipped: true, reason: 'monitor_dedup_read_failed' })

    for (const h of monitorOnlyHomeowners as any[]) {
      const profile = h.profiles
      if (!profile || profile.subscription_status !== 'active') continue
      if (monitorNotifiedSet.has(h.id)) continue
      const alerts = alertsByZip[h.zip_code] ?? []
      if (!alerts.length) continue
      await notifyRoofer(supabase, {
        roofer_id: h.roofer_id,
        homeowner_id: h.id,
        pushTitle: '⛈️ Storm lead',
        message: `Storm just hit ${h.name}'s area (${h.address}). You're only monitoring them — no texts go out. ${h.phone ? `Call ${h.phone}` : 'Reach out'} to offer the free inspection.`,
      })
    }
  }

  // Opt-in non-responders: storm hit, but they never replied YES. Don't text them —
  // hand the PM a hot lead to call personally. Same once-per-day dedup as monitor-only.
  if (unconfirmedHomeowners?.length) {
    const unconfirmedNotifiedSet = await notifiedTodaySet(supabase, unconfirmedHomeowners as any[])
    if (!unconfirmedNotifiedSet) return NextResponse.json({ skipped: true, reason: 'unconfirmed_dedup_read_failed' })

    for (const h of unconfirmedHomeowners as any[]) {
      const profile = h.profiles
      if (!profile || profile.subscription_status !== 'active') continue
      if (unconfirmedNotifiedSet.has(h.id)) continue
      const alerts = alertsByZip[h.zip_code] ?? []
      if (!alerts.length) continue
      await notifyRoofer(supabase, {
        roofer_id: h.roofer_id,
        homeowner_id: h.id,
        pushTitle: '⛈️ Storm lead — call now',
        message: `Storm just hit ${h.name}'s area (${h.address}). They never confirmed texts, so we couldn't auto-alert them. Call ${h.phone} now — offer the free inspection while it's fresh, and have them reply YES for future alerts.`,
      })
    }
  }

  // Opted out / never consented: PM lead only, never a text. Same once-a-day dedup.
  if (optedOutHomeowners?.length) {
    const optedOutNotifiedSet = await notifiedTodaySet(supabase, optedOutHomeowners as any[])
    if (!optedOutNotifiedSet) return NextResponse.json({ skipped: true, reason: 'opted_out_dedup_read_failed' })

    for (const h of optedOutHomeowners as any[]) {
      if (h.profiles?.subscription_status !== 'active') continue
      if (optedOutNotifiedSet.has(h.id)) continue
      if (!(alertsByZip[h.zip_code] ?? []).length) continue
      await notifyRoofer(supabase, {
        roofer_id: h.roofer_id,
        homeowner_id: h.id,
        pushTitle: '⛈️ Storm lead — call now',
        message: `Storm just hit ${h.name}'s area (${h.address}). ${h.opted_out_at ? 'They opted out of texts' : "They haven't agreed to texts"}, so nothing went to them. Call ${h.phone} to offer the free inspection. Don't text them.`,
      })
    }
  }

  // Alert dedup: skip homeowners who already received this specific NOAA alert
  const activeIds = (activeHomeowners ?? []).map((h: any) => h.id)
  const sentAlert = await fetchInChunks(
    activeIds,
    (chunk) => supabase.from('sms_logs').select('homeowner_id, noaa_alert_id').in('homeowner_id', chunk).not('noaa_alert_id', 'is', null).eq('direction', 'outbound'),
  )
  // Fail closed: a truncated/empty dedup set would re-send storm alerts.
  if (!sentAlert.ok) return NextResponse.json({ skipped: true, reason: 'storm_dedup_read_failed' })
  const sentAlertSet = new Set(sentAlert.rows.map((l: any) => `${l.homeowner_id}:${l.noaa_alert_id}`))

  // 48h cooldown — prevents multiple hits from the same lingering storm system.
  // Severe hail can re-text after HAIL_RETEXT_GAP_MS (see isSevereHail).
  const cutoff48h = new Date(Date.now() - 48 * 3600 * 1000).toISOString()
  const recentAlert = await fetchInChunks(
    activeIds,
    (chunk) => supabase.from('sms_logs').select('homeowner_id, sent_at').in('homeowner_id', chunk).eq('direction', 'outbound').eq('message_type', 'storm_alert').gte('sent_at', cutoff48h),
  )
  if (!recentAlert.ok) return NextResponse.json({ skipped: true, reason: 'storm_dedup_read_failed' })
  const sentLast48hSet = new Set(recentAlert.rows.map((l: any) => l.homeowner_id))
  // Latest storm text per homeowner, for the severe-hail re-text gap.
  const lastStormTextAt = new Map<string, number>()
  for (const l of recentAlert.rows as any[]) {
    const t = Date.parse(l.sent_at)
    if (!(t <= (lastStormTextAt.get(l.homeowner_id) ?? 0))) lastStormTextAt.set(l.homeowner_id, t)
  }

  // Don't re-pitch (and clobber the booking of) anyone who already has a future
  // confirmed inspection — the reserve upsert below keys on homeowner_id and would
  // otherwise overwrite their 'confirmed' row back to awaiting_ho_reply.
  const confirmedBookings = await fetchInChunks(
    activeIds,
    (chunk) => supabase.from('pending_bookings').select('homeowner_id').in('homeowner_id', chunk).eq('status', 'confirmed').gt('proposed_slot', now),
  )
  if (!confirmedBookings.ok) return NextResponse.json({ skipped: true, reason: 'confirmed_booking_read_failed' })
  const confirmedSet = new Set(confirmedBookings.rows.map((b: any) => b.homeowner_id))

  // Overnight queue: a storm that hits an opted-in homeowner during their quiet
  // hours is queued here and texted once their window opens (8am local). Before,
  // they were skipped, and by 8am the storm had aged out of the scan, so they got
  // nothing at all. Rows older than QUEUE_MAX_AGE_MS are dropped unsent: a 9pm
  // storm is ~11h old at 8am, anything older is not "last night" anymore.
  // A failed read just means no queued texts this run; it never blocks leads.
  await supabase.from('storm_text_queue').delete().lt('queued_at', new Date(Date.now() - QUEUE_MAX_AGE_MS).toISOString())
  const queueRead = await fetchInChunks(
    activeIds,
    (chunk) => supabase.from('storm_text_queue').select('*').in('homeowner_id', chunk),
  )
  if (!queueRead.ok) console.error('[weather] storm_text_queue read failed — queued overnight texts wait for the next run')
  const queuedByHomeowner = new Map<string, any>(queueRead.rows.map((q: any) => [q.homeowner_id, q]))
  const consumedQueue: string[] = []
  let queuedTonight = 0

  // Storm leads already handed to the PM today for opted-in homeowners, so a
  // lingering storm can't produce a lead every 10 minutes.
  const activeLeadSet = (await notifiedTodaySet(supabase, (activeHomeowners ?? []) as any[])) ?? new Set<string>()
  let leadsInsteadOfText = 0
  async function leadOnce(h: any, message: string, pushTitle = '⛈️ Storm lead — call now') {
    if (activeLeadSet.has(h.id)) return
    activeLeadSet.add(h.id)
    await notifyRoofer(supabase, { roofer_id: h.roofer_id, homeowner_id: h.id, pushTitle, message })
  }

  // Cross-contractor dedup: same phone number across multiple roofer accounts
  const hoById = new Map((activeHomeowners as any[]).map((h: any) => [h.id, h]))
  const sentLast48hPhones = new Set(
    [...sentLast48hSet].map(id => hoById.get(id)?.phone).filter(Boolean)
  )
  const lastStormTextAtPhone = new Map<string, number>()
  for (const [id, t] of lastStormTextAt) {
    const phone = hoById.get(id)?.phone
    if (phone && t > (lastStormTextAtPhone.get(phone) ?? 0)) lastStormTextAtPhone.set(phone, t)
  }

  const templateCache: Record<string, any[]> = {}
  const stormAlertedThisRun = new Set<string>()
  let totalSent = 0

  for (const homeowner of (activeHomeowners ?? []) as any[]) {
    if (totalSent >= MAX_STORM_ALERTS_PER_RUN) break

    const profile = homeowner.profiles
    if (!profile || profile.subscription_status !== 'active') continue
    if (pmPhoneSet.has(normalizePhone(homeowner.phone))) continue // never text a contractor's own number
    if (confirmedSet.has(homeowner.id)) continue // already has a confirmed inspection — don't re-pitch or clobber it

    // TCPA hours are the homeowner's, resolved from their ZIP. A storm firing at
    // 8pm Mountain must not text an Eastern homeowner at 10pm.
    const quiet = isQuietHoursForZip(homeowner.zip_code)
    const queued = queuedByHomeowner.get(homeowner.id)
    let alerts = alertsByZip[homeowner.zip_code] ?? []
    const fromQueue = !quiet && !alerts.length && !!queued
    if (fromQueue) {
      // The storm is over; text about the one we queued overnight.
      alerts = [{
        id: queued.noaa_alert_id ?? '',
        type: queued.storm_type,
        headline: queued.headline ?? '',
        description: queued.description ?? '',
        severity: '',
        ends: queued.ends_at,
      }]
    }
    // Inside the window, a queued row is spent whatever happens below (sent,
    // deduped, or turned into a lead), so it can never text twice.
    if (!quiet && queued) consumedQueue.push(homeowner.id)
    if (!alerts.length) continue

    const alert = alerts[0]
    const alertId = alert.id || null

    // Also dedupe on specific NOAA alert ID (handles same alert recurring in feed)
    if (alertId && sentAlertSet.has(`${homeowner.id}:${alertId}`)) continue

    // 48h cooldown: one storm text per lingering storm system. It holds back the
    // TEXT only; a new storm inside the window still reaches the PM as a lead.
    const inCooldown = sentLast48hSet.has(homeowner.id) || sentLast48hPhones.has(homeowner.phone)
    const lastText = Math.max(lastStormTextAt.get(homeowner.id) ?? 0, lastStormTextAtPhone.get(homeowner.phone) ?? 0)
    const hailRetext = alerts.some(isSevereHail) && Date.now() - lastText >= HAIL_RETEXT_GAP_MS
    if (inCooldown && !hailRetext) {
      await leadOnce(homeowner, `Storm hit ${homeowner.name}'s area again (${homeowner.address}). They already got a storm text in the last 2 days, so no new text went out. Call ${homeowner.phone} to follow up.`)
      continue
    }

    // Reasons we can't text right now. None of them may drop the storm: the PM
    // gets the lead instead.
    const pausedUntil = homeowner.sms_paused_until ? Date.parse(homeowner.sms_paused_until) : NaN
    const cantText =
      smsBlocked ? 'texting is paused account-wide (SMS budget)'
      : pausedUntil > Date.now() ? 'they declined an inspection recently, so texts are paused'
      // sms_cap (default 1,000) is the included-tier / upsell trigger, NOT a wall —
      // keep sending past it (bumpSmsCount pings Justin once on the crossing). Only
      // the higher per-account runaway ceiling actually stops a single account from
      // draining the global budget and starving everyone else.
      : profile.sms_count_this_month >= PER_ACCOUNT_HARD_CEILING ? 'this account hit its monthly text limit'
      : null
    if (cantText) {
      await leadOnce(homeowner, `Storm hit ${homeowner.name}'s area (${homeowner.address}). No text went out because ${cantText}. Call ${homeowner.phone} to offer the free inspection.`)
      leadsInsteadOfText++
      continue
    }

    if (quiet) {
      // Too late/early to text: mark the lead now, queue the text for 8am their
      // time. ignoreDuplicates keeps the first storm of the night.
      const { data: inserted, error: queueErr } = await supabase.from('storm_text_queue').upsert({
        homeowner_id: homeowner.id,
        roofer_id: homeowner.roofer_id,
        noaa_alert_id: alertId,
        storm_type: alert.type,
        headline: alert.headline,
        description: alert.description,
        ends_at: alert.ends ?? null,
      }, { onConflict: 'homeowner_id', ignoreDuplicates: true }).select('homeowner_id')
      if (queueErr) console.error(`[weather] could not queue overnight text for ${homeowner.id}:`, queueErr)
      if (inserted?.length) queuedTonight++
      await leadOnce(homeowner, queueErr
        ? `Storm hit ${homeowner.name}'s area (${homeowner.address}) after hours. We couldn't queue their text — call ${homeowner.phone} in the morning to offer the free inspection.`
        : `Storm hit ${homeowner.name}'s area (${homeowner.address}) after hours. They'll get your inspection text at 8am their time. Call: ${homeowner.phone}`,
        '⛈️ Storm lead')
      continue
    }


    if (!templateCache[profile.id]) {
      const { data: tmpl } = await supabase
        .from('sms_templates')
        .select('*')
        .eq('roofer_id', profile.id)
        .eq('active', true)
      templateCache[profile.id] = tmpl ?? []
    }

    const firstName = homeowner.name.split(' ')[0]
    const pmName = profile.pm_name ?? 'Your inspector'
    // Scheduling behavior is a per-homeowner choice made at add time:
    // auto_schedule = book the next open slot and text a time; false = out-of-market
    // lead (text that the PM will call + hand the PM a call task, no slot booked).
    // Working hours come from the roofer's Settings now. An old market row, if the
    // homeowner still points at one, wins so nobody's existing setup shifts under them.
    const effectiveMarket =
      (await getMarketById(supabase, homeowner.market_id)) ?? (await getRooferSchedule(supabase, profile.id))
    // Working hours are the roofer's, so slot math runs in the roofer's zone,
    // derived from where their homeowners actually are. A Texas contractor's 8-5
    // is Central, not Phoenix. The same zone formats the time we text out, so the
    // offer can never name an hour the stored slot doesn't mean.
    const rooferTz = rooferTzCache[profile.id] ?? rooferTimezone(profile, homeowner.zip_code)
    const autoSchedule = homeowner.auto_schedule !== false

    let message: string
    let proposedSlot: Date | null = null
    // The homeowner's booking row as it was before this run touched it. If the
    // text then fails to send, it goes back exactly as it was: 2026-10-09 two
    // failed sends left 9am/10am offers "awaiting reply" that the homeowners never
    // saw, one of them clobbering a lead already handed to the PM to call.
    let priorBooking: any = null

    if (autoSchedule) {
      const { data: prior } = await supabase.from('pending_bookings')
        .select('homeowner_id, roofer_id, proposed_slot, slots, status')
        .eq('homeowner_id', homeowner.id)
        .maybeSingle()
      priorBooking = prior ?? null
      // Never offer a time while the weather is still going: the earliest slot is
      // after the latest-ending alert for this ZIP (and MIN_LEAD_HOURS from now).
      const endTimes = alerts.map((a: WeatherAlert) => Date.parse(a.ends ?? '')).filter((t: number) => !Number.isNaN(t))
      const stormEnd = endTimes.length ? new Date(Math.max(...endTimes)) : null
      // Reserve a unique slot BEFORE sending. The partial unique index on
      // (roofer_id, proposed_slot) makes a racing reservation fail with 23505;
      // on conflict we recompute the next open slot and retry — so two homeowners
      // can never be offered (or booked into) the same time, even across
      // overlapping cron runs.
      for (let attempt = 0; attempt < 6 && !proposedSlot; attempt++) {
        const slot = await getNextAvailableSlot(supabase, effectiveMarket, profile.id, rooferTz, stormEnd)
        const { error: reserveErr } = await supabase.from('pending_bookings').upsert({
          homeowner_id: homeowner.id,
          roofer_id: homeowner.roofer_id,
          proposed_slot: slot.toISOString(),
          slots: [slot.toISOString()],
          status: 'awaiting_ho_reply',
        }, { onConflict: 'homeowner_id' })
        if (!reserveErr) { proposedSlot = slot; break }
        if (reserveErr.code !== '23505') { console.error('slot reserve failed:', reserveErr); break }
        // 23505: slot just taken by a concurrent reservation — loop picks the next one
      }
    }

    if (proposedSlot) {
      const proposedTime = formatSlot(proposedSlot, rooferTz)
      if (profile.message_style) {
        try {
          message = await generateStormSms({
            firstName,
            pmName,
            companyName: profile.company_name ?? '',
            stormType: alert.type,
            zipCode: homeowner.zip_code,
            messageStyle: profile.message_style,
            proposedTime,
          })
        } catch {
          message = buildWeatherSms(pmName, homeowner.name, alert.type, proposedTime, profile.company_name ?? undefined)
        }
      } else {
        const templateBody = pickTemplate(templateCache[profile.id], alert.type)
        message = templateBody
          ? resolveTemplate(templateBody, {
              first_name: firstName,
              pm_name: pmName,
              company_name: profile.company_name ?? '',
              storm_type: alert.type.toLowerCase(),
              zip_code: homeowner.zip_code,
              proposed_time: proposedTime,
            })
          : buildWeatherSms(pmName, homeowner.name, alert.type, proposedTime, profile.company_name ?? undefined)
      }
    } else {
      // Out-of-market lead: the PM chose not to auto-book this homeowner. We still
      // text them (they consented) to say their contractor will call, and drop a
      // hot lead into the PM's call list. No slot reserved, no booking row created.
      message = buildOutOfMarketSms(pmName, homeowner.name, profile.company_name ?? undefined)
      // A queued overnight storm already handed the PM this lead last night.
      if (!fromQueue) await notifyRoofer(supabase, {
        roofer_id: homeowner.roofer_id,
        homeowner_id: homeowner.id,
        type: 'hot_lead',
        pushTitle: '⛈️ Storm lead',
        message: `Storm hit ${homeowner.name} at ${homeowner.address}. They got a text that you'll call to schedule — reach out to book their free inspection. Call: ${homeowner.phone}`,
      })
    }

    // Cap at 320 chars (2 SMS segments) to control costs
    if (message.length > 320) message = message.slice(0, 317) + '...'

    try {
      const msg = await twilio.messages.create({
        body: message,
        messagingServiceSid: process.env.TWILIO_MESSAGING_SERVICE_SID!,
        to: homeowner.phone,
      })

      await supabase.from('sms_logs').insert({
        roofer_id: homeowner.roofer_id,
        homeowner_id: homeowner.id,
        message,
        twilio_sid: msg.sid,
        direction: 'outbound',
        status: msg.status,
        message_type: 'storm_alert',
        noaa_alert_id: alertId,
      })

      // The PM sees every storm hit, not only the ones the homeowner answers.
      // Before 2026-11-01 a timed offer made no lead at all, so an unanswered or
      // carrier-filtered text left the PM blind until the 48h follow-up.
      // (Out-of-market already notified above; a queued storm notified overnight.)
      if (proposedSlot && !fromQueue) {
        await leadOnce(homeowner, `Storm hit ${homeowner.name}'s area (${homeowner.address}). We texted them an inspection offer for ${formatSlot(proposedSlot, rooferTz)}; you'll get an alert when they reply. Call: ${homeowner.phone}`, '⛈️ Storm lead')
      }

      // Timed offers reserve their slot above. Out-of-market leads create no
      // booking row — they live as a hot lead in the PM's call list instead.
      stormAlertedThisRun.add(homeowner.id)
      sentLast48hPhones.add(homeowner.phone)
      lastStormTextAtPhone.set(homeowner.phone, Date.now())
      await bumpSmsCount(supabase, profile.id, profile.sms_cap ?? 1000, profile.company_name ?? profile.pm_name ?? 'Account')
      totalSent++
    } catch (err) {
      console.error(`SMS failed to ${homeowner.phone}:`, err)
      // The out-of-market path already notified the PM above; everyone else would
      // otherwise vanish here, so hand the PM the lead.
      if (autoSchedule || fromQueue) {
        await leadOnce(homeowner, `Storm hit ${homeowner.name}'s area (${homeowner.address}), but their text failed to send. Call ${homeowner.phone} to offer the free inspection.`)
        leadsInsteadOfText++
      }
      // The homeowner never got the offer, so release the slot we reserved for it.
      if (proposedSlot) {
        try {
          if (priorBooking) {
            await supabase.from('pending_bookings').update({
              proposed_slot: priorBooking.proposed_slot,
              slots: priorBooking.slots,
              status: priorBooking.status,
            }).eq('homeowner_id', homeowner.id)
          } else {
            await supabase.from('pending_bookings').delete().eq('homeowner_id', homeowner.id)
          }
        } catch (restoreErr) {
          console.error(`slot release failed for ${homeowner.id}:`, restoreErr)
        }
      }
    }
  }

  // One call_needed per storm alert, not one per run. See alreadyNotifiedIds.
  let alreadyNotified = new Set<string>()
  if (pendingFollowUps.length > 0) {
    const { data: priorCallNeeded } = await supabase
      .from('notifications')
      .select('homeowner_id, created_at')
      .in('homeowner_id', pendingFollowUps.map(fu => fu.homeowner_id))
      .eq('type', 'call_needed')
      .gte('created_at', followUpStart)

    alreadyNotified = alreadyNotifiedIds(pendingFollowUps, priorCallNeeded ?? [])
  }

  // Process follow-ups now that we know who got a fresh storm alert this run.
  // Skip any homeowner who just received a new storm alert — it supersedes the follow-up.
  for (const fu of pendingFollowUps) {
    if (stormAlertedThisRun.has(fu.homeowner_id)) continue
    if (alreadyNotified.has(fu.homeowner_id)) continue
    await supabase.from('notifications').insert({
      roofer_id: fu.roofer_id,
      homeowner_id: fu.homeowner_id,
      type: 'call_needed',
      message: `${fu.name} got a storm alert 2 days ago and hasn't responded — give them a call. ${fu.phone}`,
    })
    // Release the slot we were holding for them (no reply after 2 days) so it
    // returns to the available pool. Only touches still-open holds.
    await supabase.from('pending_bookings')
      .update({ status: 'expired' })
      .eq('homeowner_id', fu.homeowner_id)
      .eq('status', 'awaiting_ho_reply')
  }

  if (consumedQueue.length) {
    const { error: consumeErr } = await supabase.from('storm_text_queue').delete().in('homeowner_id', consumedQueue)
    if (consumeErr) console.error('[weather] could not clear sent overnight texts from storm_text_queue:', consumeErr)
  }

  // Heartbeat: a run that got all the way through. The health check
  // (/api/cron/weather/health) alarms when this goes stale, so a cron that stops
  // firing, or runs that keep dying partway, can't look like clear skies.
  const { error: beatErr } = await supabase.from('rate_limit_events').insert({ action: 'cron_weather_done' })
  if (beatErr) console.error('[weather] heartbeat write failed:', beatErr)

  // Report blind ZIPs in the payload, not just the logs — the GitHub Actions
  // scheduler asserts on this, so a geocoder outage fails the run visibly
  // instead of returning a healthy-looking 200 with zero sends.
  return NextResponse.json({
    sent: totalSent,
    zips_checked: allZips.length,
    zips_blind: blindZips.length,
    blind_zips: blindZips,
    storms_detected: detected.length,
    warned_not_hit: warnedNotHit,
    hit_check_errors: hitData.errors,
    queued_for_morning: queuedTonight,
    leads_instead_of_text: leadsInsteadOfText,
    sms_blocked: smsBlocked,
  })
}
