import { afterEach, describe, expect, it, vi } from 'vitest'
import { TerrainService } from '../terrain-service'

const MAIN = 'https://main.test/', BACKUP = 'https://backup.test/'
const service = (options = {}) => new TerrainService({
  overpassApiUrl: MAIN, overpassApiUrlSecondary: BACKUP, sampleInterval: 1, batchSize: 2, apiDelay: 1, maxRetries: 1, ...options
})
/** Heading south-west, about 137 m between points. */
const route = (count: number) => Array.from({ length: count }, (_, i) => ({ lat: 45 - i * 0.001, lon: 9 - i * 0.001 }))

const area = (tags: Record<string, string>, size = 1) => ({ type: 'way', tags, bounds: { minlat: 0, minlon: 0, maxlat: size, maxlon: size } })
const forest = area({ landuse: 'forest' }), farmland = area({ landuse: 'farmland' }), water = area({ natural: 'water' })
const road = { type: 'way', tags: { highway: 'secondary', surface: 'asphalt' } }
const count = { type: 'count', tags: { total: '0' } }
const sentQuery = (init?: RequestInit) => (init!.body as URLSearchParams).get('data')!
type Place = { inside?: object[]; nearby?: object[]; roads?: object[] }

/** A map service that answers for each point asked about, given its place. */
function mapService(placeAt: (lat: number) => Place, broken: (url: string, call: number) => Response | undefined = () => undefined) {
  let call = 0
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const failure = broken(String(url), call++)
    if (failure) return failure
    const lats = [...sentQuery(init).matchAll(/is_in\(([\d.]+),/g)].map(match => Number(match[1]))
    return Response.json({ elements: lats.flatMap(lat => {
      const { inside = [], nearby = [], roads = [] } = placeAt(lat)
      return [...inside, count, ...nearby, count, ...roads, count]
    }) })
  })
}
const typeOf = async (place: Place) => {
  mapService(() => place)
  return (await service().analyzeRoute(route(2))).summary.dominantTerrain
}

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })

describe('terrain at a point', () => {
  it('is the smallest area containing it', async () => {
    expect(await typeOf({ inside: [area({ landuse: 'residential' }, 5), area({ leisure: 'park' }, 1)], nearby: [water] })).toBe('park')
  })
  it('is what is most common nearby when no area contains it', async () => {
    expect(await typeOf({ nearby: [water, farmland, farmland], roads: [road] })).toBe('rural')
  })
  it('is not "urban" just because the road is asphalt', async () => {
    expect(await typeOf({ inside: [forest], roads: [road] })).toBe('forest')
    expect(await typeOf({ roads: [road] })).toBe('rural')
  })
  it('is unknown when the map shows nothing', async () => {
    expect(await typeOf({})).toBe('unknown')
  })
})

describe('terrain along a route', () => {
  it('puts each type where it is and counts the whole distance', async () => {
    mapService(lat => ({ inside: [lat > 44.9965 ? forest : farmland] })) // the first 4 of 9 points
    const { segments, summary } = await service().analyzeRoute(route(9))
    expect(segments.map(s => [s.terrainType, s.startIndex, s.endIndex])).toEqual([['forest', 0, 4], ['rural', 4, 8]])
    expect(summary.terrainPercentages.forest).toBeCloseTo(50, 0)
    expect(segments[0].distance + segments[1].distance).toBeCloseTo(8 * 136.4, -1)
  })

  it('asks the main server, with a time limit in seconds', async () => {
    const lookups = mapService(() => ({ inside: [forest] }))
    await service({ apiTimeout: 15000 }).analyzeRoute(route(6))
    expect(lookups.mock.calls.map(([url]) => url)).toEqual([MAIN, MAIN, MAIN])
    expect(sentQuery(lookups.mock.calls[0][1])).toContain('[timeout:13]')
    expect(new Headers(lookups.mock.calls[0][1]!.headers).get('User-Agent')).toBeTruthy()
  })

  it.each([
    ['refuses', () => new Response('busy', { status: 429 })],
    ['sends an error page', () => new Response('<html>')],
    ['runs out of time', () => Response.json({ elements: [forest, count], remark: 'runtime error: Query timed out' })]
  ])('uses the backup when the main server %s', async (_, failure) => {
    vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 500 })
    const lookups = mapService(() => ({ inside: [forest] }), url => url === MAIN ? failure() : undefined)
    expect((await service().analyzeRoute(route(2))).summary.dominantTerrain).toBe('forest')
    expect(lookups.mock.calls.map(([url]) => url)).toEqual([MAIN, BACKUP])
  })

  it('asks overpass.ch first when there is a key, and never gives the key to the backup', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 500 })
    const lookups = mapService(() => ({ inside: [forest] }), url => url === MAIN ? undefined : new Response('busy', { status: 503 }))
    expect((await service({ overpassApiKey: 'test-key' }).analyzeRoute(route(2))).summary.dominantTerrain).toBe('forest')
    expect(lookups.mock.calls.map(([url, init]) => [url, new Headers(init!.headers).get('X-API-Key')]))
      .toEqual([['https://api.overpass.ch/v1/interpreter', 'test-key'], [MAIN, null]])
    expect(sentQuery(lookups.mock.calls[0][1])).not.toContain('test-key')
  })

  it('gives no result when part of the route is missing', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 500 })
    mapService(() => ({ inside: [forest] }), (_, call) => call > 0 ? new Response('busy', { status: 504 }) : undefined)
    expect((await service().analyzeRoute(route(4))).segments).toEqual([])
  })
})
