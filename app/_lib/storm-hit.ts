// Did the storm actually reach THIS house?
//
// A warning polygon is not a hit. On 2026-12-01 one radar-only Severe Thunderstorm
// Warning for a squall line covered the whole Phoenix metro (Buckeye to Apache
// Junction) and every homeowner inside it was treated as hit. Justin's rule since:
// everyone in a warning is a PM lead, but the homeowner is TEXTED only when the
// storm is confirmed at their home:
//   - hail: NOAA MRMS radar hail size (MESH) >= 3/4" at the home. This also
//     triggers on its own, with no warning (NWS only warns at 1").
//   - wind: a measured gust >= 58 mph within 5 miles (NWS Local Storm Reports,
//     which include ASOS/AWOS station gusts), OR NOAA's RTMA gust analysis
//     >= 58 mph at the home (closes the night / no-station gap).
// We only know a homeowner's ZIP, so "at the home" = within GRID_RADIUS_MI of the
// ZIP's geocoded center.
//
// Every source fails CLOSED: if NOAA can't be read, nothing is confirmed, so the
// homeowner becomes a lead instead of a text.

import { inflateSync } from 'zlib'

export const HAIL_TEXT_INCHES = 0.75
export const WIND_TEXT_MPH = 58
export const REPORT_RADIUS_MI = 5
export const GRID_RADIUS_MI = 2

const MRMS_MESH_URL = 'https://mrms.ncep.noaa.gov/2D/MESH_Max_120min/MRMS_MESH_Max_120min.latest.grib2.gz'
const RTMA_BUCKET = 'https://noaa-rtma-pds.s3.amazonaws.com'
const RTMA_ANALYSES = 3 // latest 3 quarter-hour analyses (~45 min)
const LSR_URL = 'https://mesonet.agron.iastate.edu/geojson/lsr.geojson'
const LSR_LOOKBACK_MS = 3 * 3600 * 1000
const MPH_PER_MS = 2.236936
const MM_PER_INCH = 25.4

export type Point = { lat: number; lon: number }
export type HitResult = { hit: boolean; reason: string; hailInches: number; windMph: number }

// ---------------------------------------------------------------- GRIB2 (subset)
// Only what NOAA's two files use: grid template 3.0 (lat/lon) and 3.30 (Lambert
// conformal), data template 5.0 (simple) and 5.41 (PNG). No bitmap.

type Grid =
  | { kind: 'latlon'; ni: number; nj: number; la1: number; lo1: number; di: number; dj: number; scan: number }
  | { kind: 'lcc'; nx: number; ny: number; la1: number; lo1: number; lov: number; latin1: number; latin2: number; dx: number; dy: number; scan: number; radius: number }

export type Field = { grid: Grid; values: Float32Array }

// GRIB2 signed ints are sign-magnitude, not two's complement.
function sInt32(b: Buffer, o: number): number {
  const v = b.readUInt32BE(o)
  return v & 0x80000000 ? -(v & 0x7fffffff) : v
}
function sInt16(b: Buffer, o: number): number {
  const v = b.readUInt16BE(o)
  return v & 0x8000 ? -(v & 0x7fff) : v
}

export function decodeGrib2(buf: Buffer): Field {
  if (buf.toString('ascii', 0, 4) !== 'GRIB') throw new Error('not a GRIB2 message')
  let o = 16
  let grid: Grid | null = null
  let tmpl5 = -1, npts = 0, R = 0, E = 0, D = 0, nbits = 0
  let data: Buffer | null = null
  while (o < buf.length - 4) {
    if (buf.toString('ascii', o, o + 4) === '7777') break
    const len = buf.readUInt32BE(o)
    const sec = buf[o + 4]
    const s = buf.subarray(o, o + len)
    if (sec === 3) {
      const t = s.readUInt16BE(12)
      if (t === 0) {
        grid = {
          kind: 'latlon', ni: s.readUInt32BE(30), nj: s.readUInt32BE(34),
          la1: sInt32(s, 46) / 1e6, lo1: sInt32(s, 50) / 1e6,
          di: s.readUInt32BE(63) / 1e6, dj: s.readUInt32BE(67) / 1e6, scan: s[71],
        }
      } else if (t === 30) {
        const shape = s[14]
        grid = {
          kind: 'lcc', nx: s.readUInt32BE(30), ny: s.readUInt32BE(34),
          la1: sInt32(s, 38) / 1e6, lo1: sInt32(s, 42) / 1e6,
          lov: sInt32(s, 51) / 1e6, dx: s.readUInt32BE(55) / 1e3, dy: s.readUInt32BE(59) / 1e3,
          scan: s[64], latin1: sInt32(s, 65) / 1e6, latin2: sInt32(s, 69) / 1e6,
          radius: shape === 6 ? 6371229 : 6371229,
        }
      } else throw new Error(`unsupported grid template 3.${t}`)
    } else if (sec === 5) {
      npts = s.readUInt32BE(5); tmpl5 = s.readUInt16BE(9)
      R = s.readFloatBE(11); E = sInt16(s, 15); D = sInt16(s, 17); nbits = s[19]
    } else if (sec === 6) {
      if (s[5] !== 255) throw new Error('bitmaps not supported')
    } else if (sec === 7) {
      data = s.subarray(5)
    }
    o += len
  }
  if (!grid || !data) throw new Error('GRIB2 message missing grid or data')
  const scale = Math.pow(2, E), dec = Math.pow(10, -D)
  const values = new Float32Array(npts)
  if (nbits === 0) { values.fill(R * dec); return { grid, values } }

  let raw: (i: number) => number
  if (tmpl5 === 0) {
    const bits = data
    raw = (i) => {
      let bit = i * nbits, v = 0
      for (let k = 0; k < nbits; k++, bit++) v = (v << 1) | ((bits[bit >> 3] >> (7 - (bit & 7))) & 1)
      return v >>> 0
    }
  } else if (tmpl5 === 41) {
    const png = decodePng(data)
    raw = png
  } else throw new Error(`unsupported data template 5.${tmpl5}`)
  for (let i = 0; i < npts; i++) values[i] = (R + raw(i) * scale) * dec
  return { grid, values }
}

// Minimal PNG reader for GRIB2 template 5.41: one grayscale channel, 8 or 16 bit.
function decodePng(png: Buffer): (i: number) => number {
  let o = 8, width = 0, height = 0, depth = 0, color = 0
  const idat: Buffer[] = []
  while (o < png.length) {
    const len = png.readUInt32BE(o)
    const type = png.toString('ascii', o + 4, o + 8)
    const body = png.subarray(o + 8, o + 8 + len)
    if (type === 'IHDR') { width = body.readUInt32BE(0); height = body.readUInt32BE(4); depth = body[8]; color = body[9] }
    else if (type === 'IDAT') idat.push(body)
    else if (type === 'IEND') break
    o += 12 + len
  }
  if (color !== 0 || (depth !== 8 && depth !== 16)) throw new Error(`unsupported PNG (color ${color}, depth ${depth})`)
  const bpp = depth / 8
  const stride = width * bpp
  const inflated = inflateSync(Buffer.concat(idat))
  const out = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y++) {
    const f = inflated[y * (stride + 1)]
    const src = y * (stride + 1) + 1
    const dst = y * stride
    for (let x = 0; x < stride; x++) {
      const raw = inflated[src + x]
      const a = x >= bpp ? out[dst + x - bpp] : 0
      const b = y > 0 ? out[dst - stride + x] : 0
      const c = x >= bpp && y > 0 ? out[dst - stride + x - bpp] : 0
      let v: number
      switch (f) {
        case 0: v = raw; break
        case 1: v = raw + a; break
        case 2: v = raw + b; break
        case 3: v = raw + ((a + b) >> 1); break
        case 4: { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v = raw + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c); break }
        default: throw new Error(`bad PNG filter ${f}`)
      }
      out[dst + x] = v & 0xff
    }
  }
  return depth === 16 ? (i) => out.readUInt16BE(i * 2) : (i) => out[i]
}

// ---------------------------------------------------------------- grid lookup

/** Fractional (i, j) grid position of a point, where values[j * ni + i]. */
export function gridIndex(grid: Grid, p: Point): { i: number; j: number } {
  if (grid.kind === 'latlon') {
    const lon360 = (p.lon + 360) % 360
    const lo1 = (grid.lo1 + 360) % 360
    const i = (lon360 - lo1) / grid.di
    // scan bit 0x40 set = rows run south->north; clear = north->south (MRMS).
    const j = grid.scan & 0x40 ? (p.lat - grid.la1) / grid.dj : (grid.la1 - p.lat) / grid.dj
    return { i, j }
  }
  // Spherical Lambert conformal conic.
  const rad = Math.PI / 180
  const p1 = grid.latin1 * rad, p2 = grid.latin2 * rad
  const n = Math.abs(p1 - p2) < 1e-9
    ? Math.sin(p1)
    : Math.log(Math.cos(p1) / Math.cos(p2)) / Math.log(Math.tan(Math.PI / 4 + p2 / 2) / Math.tan(Math.PI / 4 + p1 / 2))
  const F = (Math.cos(p1) * Math.pow(Math.tan(Math.PI / 4 + p1 / 2), n)) / n
  const rho = (lat: number) => (grid.radius * F) / Math.pow(Math.tan(Math.PI / 4 + (lat * rad) / 2), n)
  const xy = (lat: number, lon: number) => {
    let dl = (lon - grid.lov) * rad
    while (dl > Math.PI) dl -= 2 * Math.PI
    while (dl < -Math.PI) dl += 2 * Math.PI
    const r = rho(lat)
    return { x: r * Math.sin(n * dl), y: -r * Math.cos(n * dl) }
  }
  const o = xy(grid.la1, grid.lo1)
  const q = xy(p.lat, p.lon)
  const i = (q.x - o.x) / grid.dx
  const j = grid.scan & 0x40 ? (q.y - o.y) / grid.dy : (o.y - q.y) / grid.dy
  return { i, j }
}

/** Largest value within radiusMi of the point (NaN when the point is off-grid).
 * `accept(index)` can veto individual cells (used to drop radar speckle). */
export function maxNear(field: Field, p: Point, radiusMi: number, accept?: (index: number) => boolean): number {
  const g = field.grid
  const ni = g.kind === 'latlon' ? g.ni : g.nx
  const nj = g.kind === 'latlon' ? g.nj : g.ny
  const { i, j } = gridIndex(g, p)
  const ci = Math.round(i), cj = Math.round(j)
  if (ci < 0 || cj < 0 || ci >= ni || cj >= nj) return NaN
  const km = radiusMi * 1.609344
  const stepI = g.kind === 'latlon' ? g.di * 111.32 * Math.cos((p.lat * Math.PI) / 180) : g.dx / 1000
  const stepJ = g.kind === 'latlon' ? g.dj * 110.57 : g.dy / 1000
  const ri = Math.ceil(km / stepI), rj = Math.ceil(km / stepJ)
  let best = -Infinity
  for (let dj = -rj; dj <= rj; dj++) {
    for (let di = -ri; di <= ri; di++) {
      if ((di * stepI) ** 2 + (dj * stepJ) ** 2 > km * km) continue
      const x = ci + di, y = cj + dj
      if (x < 0 || y < 0 || x >= ni || y >= nj) continue
      const v = field.values[y * ni + x]
      if (v > best && (!accept || accept(y * ni + x))) best = v
    }
  }
  return best
}

export function milesBetween(a: Point, b: Point): number {
  const rad = Math.PI / 180
  const dLat = (b.lat - a.lat) * rad, dLon = (b.lon - a.lon) * rad
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2
  return 2 * 3958.8 * Math.asin(Math.sqrt(h))
}

// ---------------------------------------------------------------- fetchers

async function fetchBuffer(url: string, init?: RequestInit): Promise<Buffer> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(20000), cache: 'no-store' })
  if (!res.ok) throw new Error(`${res.status} ${url}`)
  return Buffer.from(await res.arrayBuffer())
}

/** Latest MRMS radar hail size field (values in mm). */
export async function fetchRadarHail(): Promise<Field> {
  const { gunzipSync } = await import('zlib')
  return decodeGrib2(gunzipSync(await fetchBuffer(MRMS_MESH_URL)))
}

/** RTMA rapid-update 10 m gust analyses (m/s) for the last ~45 minutes. */
export async function fetchGustAnalyses(now = new Date()): Promise<Field[]> {
  const out: Field[] = []
  // Files land ~15-25 min after their valid time; walk back until we have enough.
  for (let back = 0; back < 8 && out.length < RTMA_ANALYSES; back++) {
    const t = new Date(Math.floor(now.getTime() / 900000) * 900000 - back * 900000)
    const day = t.toISOString().slice(0, 10).replace(/-/g, '')
    const hhmm = t.toISOString().slice(11, 16).replace(':', '')
    const base = `${RTMA_BUCKET}/rtma2p5_ru.${day}/rtma2p5_ru.t${hhmm}z.2dvaranl_ndfd.grb2`
    let idx: string
    try {
      const res = await fetch(`${base}.idx`, { signal: AbortSignal.timeout(10000), cache: 'no-store' })
      if (!res.ok) continue
      idx = await res.text()
    } catch { continue }
    const lines = idx.trim().split('\n')
    const k = lines.findIndex(l => l.includes(':GUST:10 m above ground:'))
    if (k < 0 || k + 1 >= lines.length) continue
    const start = Number(lines[k].split(':')[1])
    const end = Number(lines[k + 1].split(':')[1]) - 1
    out.push(decodeGrib2(await fetchBuffer(base, { headers: { Range: `bytes=${start}-${end}` } })))
  }
  if (!out.length) throw new Error('no RTMA gust analysis available')
  return out
}

export type StormReport = { point: Point; kind: 'hail' | 'wind'; magnitude: number; text: string; at: string }

/** NWS Local Storm Reports for the given states, last 3 hours. */
export async function fetchStormReports(states: string[], now = new Date()): Promise<StormReport[]> {
  const sts = new Date(now.getTime() - LSR_LOOKBACK_MS).toISOString().slice(0, 16) + 'Z'
  const ets = now.toISOString().slice(0, 16) + 'Z'
  const url = `${LSR_URL}?states=${states.join(',')}&sts=${sts}&ets=${ets}`
  const res = await fetch(url, { signal: AbortSignal.timeout(20000), cache: 'no-store' })
  if (!res.ok) throw new Error(`${res.status} ${url}`)
  const json: any = await res.json()
  const reports: StormReport[] = []
  for (const f of json.features ?? []) {
    const p = f.properties ?? {}
    const [lon, lat] = f.geometry?.coordinates ?? []
    if (typeof lat !== 'number' || typeof lon !== 'number') continue
    const type = String(p.typetext ?? '').toUpperCase()
    const mag = Number(p.magnitude)
    const text = `${p.typetext} ${p.magnitude ?? ''} ${p.city ?? ''} (${p.source ?? ''})`.trim()
    if (type.includes('HAIL')) reports.push({ point: { lat, lon }, kind: 'hail', magnitude: mag || 0, text, at: p.valid })
    // Gust reports carry mph; damage reports have no speed but mean damaging wind.
    else if (type.includes('WND') || type.includes('WIND')) {
      const dmg = type.includes('DMG') || type.includes('DAMAGE')
      reports.push({ point: { lat, lon }, kind: 'wind', magnitude: dmg ? Math.max(mag || 0, WIND_TEXT_MPH) : mag || 0, text, at: p.valid })
    }
  }
  return reports
}

// ---------------------------------------------------------------- decision

export type HitData = {
  hail: Field | null
  gusts: Field[] | null
  reports: StormReport[] | null
  errors: string[]
}

/** Load every source once per run. Each failure is recorded, never thrown. */
export async function loadHitData(states: string[], opts: { wind: boolean }): Promise<HitData> {
  const errors: string[] = []
  const [hail, gusts, reports] = await Promise.all([
    fetchRadarHail().catch(e => { errors.push(`radar hail: ${e.message}`); return null }),
    opts.wind ? fetchGustAnalyses().catch(e => { errors.push(`RTMA gust: ${e.message}`); return null }) : Promise.resolve(null),
    states.length ? fetchStormReports(states).catch(e => { errors.push(`storm reports: ${e.message}`); return null }) : Promise.resolve([]),
  ])
  return { hail, gusts, reports, errors }
}

// MRMS hail has speckle: on 2026-12-02 its biggest US value was a lone 1.6" pixel
// over Lake Michigan at midnight, plus thin streaks at the Canadian radar edges.
// A real hail core is a solid patch, so a cell only counts when at least 3 of its
// 4 neighbours also show hail (>= 10 mm). The real Verde Valley core that night
// had 3-4 such neighbours on every cell; the artifacts had 0-2.
const SPECKLE_NEIGHBOR_MM = 10
const SPECKLE_MIN_NEIGHBORS = 3
function solidHailCell(field: Field, index: number): boolean {
  const ni = field.grid.kind === 'latlon' ? field.grid.ni : field.grid.nx
  const x = index % ni
  let n = 0
  if (x > 0 && field.values[index - 1] >= SPECKLE_NEIGHBOR_MM) n++
  if (x < ni - 1 && field.values[index + 1] >= SPECKLE_NEIGHBOR_MM) n++
  if (field.values[index - ni] >= SPECKLE_NEIGHBOR_MM) n++
  if (field.values[index + ni] >= SPECKLE_NEIGHBOR_MM) n++
  return n >= SPECKLE_MIN_NEIGHBORS
}

export function radarHailInches(data: HitData, p: Point): number {
  if (!data.hail) return 0
  const hail = data.hail
  const mm = maxNear(hail, p, GRID_RADIUS_MI, (i) => solidHailCell(hail, i))
  return Number.isFinite(mm) && mm > 0 ? mm / MM_PER_INCH : 0
}

export function checkHit(data: HitData, p: Point): HitResult {
  const hailIn = radarHailInches(data, p)
  let windMph = 0
  for (const g of data.gusts ?? []) {
    const ms = maxNear(g, p, GRID_RADIUS_MI)
    if (Number.isFinite(ms)) windMph = Math.max(windMph, ms * MPH_PER_MS)
  }
  const near = (data.reports ?? []).filter(r => milesBetween(r.point, p) <= REPORT_RADIUS_MI)
  const hailReport = near.filter(r => r.kind === 'hail').sort((a, b) => b.magnitude - a.magnitude)[0]
  const windReport = near.filter(r => r.kind === 'wind').sort((a, b) => b.magnitude - a.magnitude)[0]
  const reportHail = hailReport?.magnitude ?? 0
  const reportWind = windReport?.magnitude ?? 0
  const result = (hit: boolean, reason: string): HitResult => ({
    hit, reason, hailInches: Math.max(hailIn, reportHail), windMph: Math.max(windMph, reportWind),
  })

  if (hailIn >= HAIL_TEXT_INCHES) return result(true, `radar shows ${hailIn.toFixed(2)}" hail at the home`)
  if (reportHail >= HAIL_TEXT_INCHES) return result(true, `storm report: ${hailReport!.text}`)
  if (reportWind >= WIND_TEXT_MPH) return result(true, `storm report within ${REPORT_RADIUS_MI} mi: ${windReport!.text}`)
  if (windMph >= WIND_TEXT_MPH) return result(true, `NOAA wind analysis shows ${Math.round(windMph)} mph gusts at the home`)
  return result(false, `no confirmed hit at the home (radar hail ${hailIn.toFixed(2)}", wind ${Math.round(Math.max(windMph, reportWind))} mph)`)
}

// ---------------------------------------------------------------- safety brake
// Last line of defence against the next mistake we haven't thought of. Real hail
// and wind hit a few miles; a run that "hits" a big share of the whole customer
// base at once is far more likely a bug or bad data than a real storm (12/01:
// one warning flagged 86 of 114 homeowners). Such a run sends NOTHING (no leads,
// no texts) and pages Justin. He releases it by setting app_flags
// storm_brake_release enabled=true (honoured for 12h from updated_at).
export const BRAKE_MIN_HOMEOWNERS = 15
export const BRAKE_SHARE = 0.25
export const BRAKE_RELEASE_MS = 12 * 3600 * 1000

export function brakeTrips(hitHomeowners: number, totalHomeowners: number): boolean {
  if (hitHomeowners < BRAKE_MIN_HOMEOWNERS || totalHomeowners <= 0) return false
  return hitHomeowners / totalHomeowners >= BRAKE_SHARE
}

export function brakeReleased(flag: { enabled?: boolean | null; updated_at?: string | null } | null, now = Date.now()): boolean {
  if (!flag?.enabled || !flag.updated_at) return false
  return now - Date.parse(flag.updated_at) < BRAKE_RELEASE_MS
}
