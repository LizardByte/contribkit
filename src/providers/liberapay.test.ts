import { afterEach, describe, expect, it, vi } from 'vitest'
import { fetchLiberapaySponsors } from './liberapay.js'

const header = 'pledge_date,patron_id,patron_username,patron_public_name,donation_currency,weekly_amount,patron_avatar_url\n'

afterEach(() => vi.unstubAllGlobals())

describe('fetchLiberapaySponsors', () => {
  it('returns no sponsors when the response has no body', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response(null, { status: 204 })))
    await expect(fetchLiberapaySponsors('demo')).resolves.toEqual([])
  })

  it('parses a single response chunk larger than 4 MiB without dropping rows', async () => {
    const avatar = `https://example.com/${'a'.repeat(1024)}`
    const row = `2026-01-02,1,alice,Alice,USD,5,${avatar}\n`
    const csv = header + row.repeat(4096) + '2026-01-03,2,bob,,USD,2,'
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response(csv)))

    const sponsors = await fetchLiberapaySponsors('demo')

    expect(sponsors).toHaveLength(4097)
    expect(sponsors[0].sponsor.avatarUrl).toBe(avatar)
    expect(sponsors.at(-1)?.sponsor.name).toBe('bob')
  })

  it('preserves quoted fields and UTF-8 characters split across chunks', async () => {
    const bytes = new TextEncoder().encode(`${header}\n2026-01-02,1, alice ,"Zoë, A.",EUR,5,`)
    const split = bytes.indexOf(0xC3) + 1
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.subarray(0, split))
        controller.enqueue(bytes.subarray(split))
        controller.close()
      },
    })
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(new Response(body))
      .mockResolvedValueOnce(Response.json({ eur: { inverseRate: 1.2 } })))

    const sponsors = await fetchLiberapaySponsors('demo')

    expect(sponsors).toHaveLength(1)
    expect(sponsors[0].sponsor).toMatchObject({ login: 'alice', name: 'Zoë, A.' })
    expect(sponsors[0].monthlyDollars).toBeCloseTo(26.07)
  })

  it('rejects malformed CSV through the provider promise', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response(`${header}2026-01-02,1,"unfinished`)))
    await expect(fetchLiberapaySponsors('demo')).rejects.toThrow('Parse Error')
  })

  it('still limits the size of an individual buffered row', async () => {
    const csv = `${header}2026-01-02,1,alice,"${'a'.repeat(4 * 1024 * 1024)}",USD,5,`
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response(csv)))
    await expect(fetchLiberapaySponsors('demo')).rejects.toThrow('maxBufferedBytes')
  })
})
