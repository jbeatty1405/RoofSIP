import { describe, it, expect } from 'vitest'
import { stormLeadAlreadySent } from '@/app/_lib/storm-dedup'

const PHX = 'America/Phoenix'

describe('stormLeadAlreadySent', () => {
  it('blocks the 12/01 midnight repeat (11:50pm then 12:00am MST)', () => {
    expect(stormLeadAlreadySent(new Date('2026-12-02T06:50:06Z'), new Date('2026-12-02T07:00:10Z'), PHX)).toBe(true)
  })

  it('blocks a repeat earlier the same local day', () => {
    expect(stormLeadAlreadySent(new Date('2026-12-02T15:00:00Z'), new Date('2026-12-03T05:00:00Z'), PHX)).toBe(true)
  })

  it('allows a new storm the next day, more than 12h later', () => {
    expect(stormLeadAlreadySent(new Date('2026-12-02T06:50:00Z'), new Date('2026-12-03T01:00:00Z'), PHX)).toBe(false)
  })

  it('blocks across UTC midnight (5pm Phoenix) on the same local day', () => {
    expect(stormLeadAlreadySent(new Date('2026-12-01T22:18:00Z'), new Date('2026-12-02T00:54:00Z'), PHX)).toBe(true)
  })
})
