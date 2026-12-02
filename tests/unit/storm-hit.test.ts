import { describe, it, expect } from 'vitest'
import { checkHit, gridIndex, milesBetween, type Field, type HitData } from '@/app/_lib/storm-hit'

// 0.01-degree lat/lon grid over Phoenix, north->south rows like MRMS.
function hailGrid(cells: [number, number, number][]): Field {
  const ni = 200, nj = 200
  const grid = { kind: 'latlon' as const, ni, nj, la1: 34.4, lo1: 360 - 113.0, di: 0.01, dj: 0.01, scan: 0 }
  const values = new Float32Array(ni * nj)
  for (const [lat, lon, mm] of cells) {
    const { i, j } = gridIndex(grid, { lat, lon })
    values[Math.round(j) * ni + Math.round(i)] = mm
  }
  return { grid, values }
}
function patch(lat: number, lon: number, mm: number): [number, number, number][] {
  const out: [number, number, number][] = []
  for (let a = -2; a <= 2; a++) for (let b = -2; b <= 2; b++) out.push([lat + a * 0.01, lon + b * 0.01, mm])
  return out
}
const home = { lat: 33.45, lon: -112.07 }
const empty: HitData = { hail: null, gusts: null, reports: [], errors: [] }

describe('checkHit', () => {
  it('a warning with no measurements is NOT a hit (the 2026-12-01 squall line)', () => {
    expect(checkHit(empty, home).hit).toBe(false)
  })

  it('3/4" radar hail over a solid patch at the home is a hit', () => {
    const r = checkHit({ ...empty, hail: hailGrid(patch(home.lat, home.lon, 20)) }, home)
    expect(r.hit).toBe(true)
    expect(r.hailInches).toBeGreaterThanOrEqual(0.75)
  })

  it('1/2" radar hail is not a hit', () => {
    expect(checkHit({ ...empty, hail: hailGrid(patch(home.lat, home.lon, 13)) }, home).hit).toBe(false)
  })

  it('a lone radar pixel (speckle) is ignored', () => {
    expect(checkHit({ ...empty, hail: hailGrid([[home.lat, home.lon, 40]]) }, home).hit).toBe(false)
  })

  it('a hail patch 10 miles away is not a hit', () => {
    expect(checkHit({ ...empty, hail: hailGrid(patch(home.lat + 0.15, home.lon, 30)) }, home).hit).toBe(false)
  })

  it('a measured 58+ mph gust within 5 miles is a hit; 6 miles is not', () => {
    const at = (dLat: number) => ({ point: { lat: home.lat + dLat, lon: home.lon }, kind: 'wind' as const, magnitude: 60, text: 'TSTM WND GST 60', at: '' })
    expect(milesBetween(home, at(0.07).point)).toBeLessThan(5)
    expect(checkHit({ ...empty, reports: [at(0.07)] }, home).hit).toBe(true)
    expect(checkHit({ ...empty, reports: [at(0.09)] }, home).hit).toBe(false)
  })

  it('a 50 mph measured gust is not a hit', () => {
    const rep = { point: home, kind: 'wind' as const, magnitude: 50, text: 'TSTM WND GST 50', at: '' }
    expect(checkHit({ ...empty, reports: [rep] }, home).hit).toBe(false)
  })

  it('NOAA wind analysis >= 58 mph at the home is a hit (closes the no-station gap)', () => {
    const g = hailGrid(patch(home.lat, home.lon, 26.5)) // 26.5 m/s = 59 mph
    expect(checkHit({ ...empty, gusts: [g] }, home).hit).toBe(true)
    const calm = hailGrid(patch(home.lat, home.lon, 20)) // 45 mph
    expect(checkHit({ ...empty, gusts: [calm] }, home).hit).toBe(false)
  })
})

describe('gridIndex (Lambert conformal, RTMA 2.5 km)', () => {
  // Grid header read from rtma2p5_ru 2026-12-02 05:30z. Terrain heights at these
  // indices matched Phoenix 336 m, Denver 1609 m, Flagstaff 2107 m.
  const grid = { kind: 'lcc' as const, nx: 2345, ny: 1597, la1: 19.228976, lo1: 233.723448, lov: 265, latin1: 25, latin2: 25, dx: 2539.703, dy: 2539.703, scan: 64, radius: 6371229 }
  it('puts the grid origin at (0, 0)', () => {
    const { i, j } = gridIndex(grid, { lat: grid.la1, lon: grid.lo1 - 360 })
    expect(Math.abs(i)).toBeLessThan(1e-6)
    expect(Math.abs(j)).toBeLessThan(1e-6)
  })
  it('places Phoenix where the live file had it', () => {
    const { i, j } = gridIndex(grid, { lat: 33.451, lon: -112.068 })
    expect(i).toBeCloseTo(659.14, 1)
    expect(j).toBeCloseTo(514.90, 1)
  })
})

import { brakeTrips, brakeReleased } from '@/app/_lib/storm-hit'
describe('safety brake', () => {
  it('trips on the 2026-12-01 shape (86 of 114 homeowners)', () => {
    expect(brakeTrips(86, 114)).toBe(true)
  })
  it('does not trip on a normal storm cell', () => {
    expect(brakeTrips(12, 114)).toBe(false) // under the 15-homeowner floor
    expect(brakeTrips(20, 114)).toBe(false) // 18%
  })
  it('does not trip for a tiny account base', () => {
    expect(brakeTrips(3, 4)).toBe(false)
  })
  it('release only counts for 12 hours', () => {
    const now = Date.parse('2026-12-02T12:00:00Z')
    expect(brakeReleased({ enabled: true, updated_at: '2026-12-02T06:00:00Z' }, now)).toBe(true)
    expect(brakeReleased({ enabled: true, updated_at: '2026-12-01T20:00:00Z' }, now)).toBe(false)
    expect(brakeReleased({ enabled: false, updated_at: '2026-12-02T11:00:00Z' }, now)).toBe(false)
    expect(brakeReleased(null, now)).toBe(false)
  })
})
