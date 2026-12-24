/// <reference types="vite/client" />
/**
 * Runs the real app against a throwaway local D1 database with two users,
 * and checks that neither can reach the other's rides.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { getPlatformProxy } from 'wrangler'
import app from '../index'
import schema from '../../schema.sql?raw'

const ALICE = 'alice-session'
const BOB = 'bob-session'
const ADMIN = 'admin-session'
const FAR_FUTURE = '2099-01-01T00:00:00.000Z'

let proxy: Awaited<ReturnType<typeof getPlatformProxy<{ DB: D1Database }>>>
let db: D1Database
let env: Record<string, unknown>

/** A short, recent ride, so it falls inside the monthly and 90-day windows. */
function gpx(lat: number, points = 20): string {
  const start = Date.now() - 60 * 60 * 1000
  const track = Array.from({ length: points }, (_, i) =>
    `<trkpt lat="${(lat + i * 0.001).toFixed(4)}" lon="9.1900"><ele>${100 + i}</ele><time>${new Date(start + i * 20_000).toISOString()}</time></trkpt>`
  ).join('')
  return `<?xml version="1.0"?><gpx version="1.1" creator="test" xmlns="http://www.topografix.com/GPX/1/1"><trk><name>t</name><trkseg>${track}</trkseg></trk></gpx>`
}

function call(path: string, session?: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers)
  if (session) headers.set('Cookie', `session_id=${session}`)
  return app.request(path, { ...init, headers }, env, proxy.ctx as any)
}

function send(path: string, session: string | undefined, name: string, content: string) {
  const body = new FormData()
  body.append('gpxFile', new File([content], name, { type: 'application/gpx+xml' }))
  return call(path, session, { method: 'POST', body })
}

function sendJson(path: string, session: string, body: unknown, method = 'POST') {
  return call(path, session, { method, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } })
}

async function rideId(filename: string, userId: number): Promise<number> {
  const row = await db.prepare('SELECT id FROM rides WHERE gpx_filename = ? AND user_id = ?').bind(filename, userId).first<{ id: number }>()
  return row!.id
}

beforeAll(async () => {
  proxy = await getPlatformProxy<{ DB: D1Database }>({ persist: false })
  db = proxy.env.DB
  env = { DB: db } // never the developer's own .dev.vars
  const statements = schema.replace(/^\s*--.*$/gm, '').split(';').map(sql => sql.trim()).filter(Boolean)
  await db.batch(statements.map(sql => db.prepare(sql)))
  // Keep uploads offline: no Overpass lookups.
  await db.prepare("UPDATE configuration SET value = 'false' WHERE key = 'terrain_enable_api'").run()
  const users: [number, string, string, number][] = [[1, 'Alice', ALICE, 0], [2, 'Bob', BOB, 0], [3, 'Admin', ADMIN, 1]]
  for (const [id, name, session, admin] of users) {
    await db.prepare('INSERT INTO users (id, google_id, email, email_hash, name, is_admin) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(id, `g${id}`, `u${id}`, `h${id}`, name, admin).run()
    await db.prepare('INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ?)').bind(session, id, FAR_FUTURE).run()
  }
  expect((await send('/upload', ALICE, 'alice.gpx', gpx(45))).status).toBe(200)
}, 30_000)

afterEach(() => {
  vi.restoreAllMocks()
  env = { DB: db }
})
afterAll(async () => { await proxy?.dispose() })

describe('rides belong to one user', () => {
  it('lets the owner download and analyse their ride', async () => {
    const id = await rideId('alice.gpx', 1)
    const file = await call(`/api/rides/${id}/gpx`, ALICE)
    expect(file.status).toBe(200)
    expect(await file.text()).toContain('lat="45.0000"')
    expect((await call(`/api/rides/${id}/analysis`, ALICE)).status).toBe(200)
  })

  it.each(['gpx', 'analysis'])('answers 404 on /%s for another user, an admin, and a missing ride alike', async (route) => {
    const id = await rideId('alice.gpx', 1)
    const missing = await call(`/api/rides/999999/${route}`, BOB)
    const missingBody = await missing.text()
    expect(missing.status).toBe(404)
    for (const session of [BOB, ADMIN]) {
      const response = await call(`/api/rides/${id}/${route}`, session)
      expect(response.status).toBe(404)
      expect(await response.text()).toBe(missingBody)
    }
  })

  it('keeps charts, monthly totals and trends separate', async () => {
    const mine = await (await call('/api/dashboard', ALICE)).json() as any
    expect(mine.chartData).toHaveLength(1)
    expect(mine.monthlyData).toHaveLength(1)
    expect(mine.trends).not.toBeNull()

    const theirs = await (await call('/api/dashboard', BOB)).json() as any
    expect(theirs.recentRides).toEqual([])
    expect(theirs.chartData).toEqual([])
    expect(theirs.monthlyData).toEqual([])
    expect(theirs.trends).toBeNull()

    expect(await (await call('/api/chart-data', ALICE)).json()).toHaveLength(1)
    expect(await (await call('/api/chart-data', BOB)).json()).toEqual([])
  })

  it("does not reveal or block on another user's upload", async () => {
    const check = (session: string) => sendJson('/api/check-duplicate', session, { filename: 'alice.gpx' })
    expect(await (await check(ALICE)).json()).toMatchObject({ isDuplicate: true })
    expect(await (await check(BOB)).json()).toEqual({ isDuplicate: false, existing: null })

    // Same name and same content as Alice's ride.
    const content = await (await call(`/api/rides/${await rideId('alice.gpx', 1)}/gpx`, ALICE)).text()
    expect((await send('/upload', BOB, 'alice.gpx', content)).status).toBe(200)

    // Each user's own duplicates are still caught, by name and by content.
    expect((await send('/upload', BOB, 'alice.gpx', content)).status).toBe(409)
    expect((await send('/upload', BOB, 'renamed.gpx', content)).status).toBe(409)
  })
})

describe('/api/analyze', () => {
  const count = async () => (await db.prepare('SELECT count(*) AS n FROM rides').first<{ n: number }>())!.n

  it('requires login and saves nothing without it', async () => {
    const before = await count()
    const response = await send('/api/analyze', undefined, 'anon.gpx', gpx(46))
    expect(response.status).toBe(302)
    expect(response.headers.get('Location')).toBe('/login')
    expect(await count()).toBe(before)
  })

  it('saves the ride under the signed-in user', async () => {
    expect((await send('/api/analyze', ALICE, 'cli.gpx', gpx(47))).status).toBe(200)
    expect(await rideId('cli.gpx', 1)).toBeGreaterThan(0)
  })

  it('still skips saving when asked', async () => {
    const before = await count()
    expect((await send('/api/analyze?skipSaveToDB', ALICE, 'skip.gpx', gpx(48))).status).toBe(200)
    expect(await count()).toBe(before)
  })
})

describe('rider weight', () => {
  const saved = async (name: string, userId: number) =>
    (await db.prepare('SELECT rider_weight, total_calories FROM rides WHERE gpx_filename = ? AND user_id = ?').bind(name, userId).first<{ rider_weight: number; total_calories: number }>())!

  it.each(['/upload', '/api/analyze'])('uses the admin default, then the profile, on %s', async (path) => {
    const tag = path.replace(/\W/g, ''), ride = path === '/upload' ? gpx(50, 40) : gpx(55, 60)
    await db.prepare('DELETE FROM profiles').run()
    await send(path, ALICE, `default-${tag}.gpx`, ride)
    expect((await saved(`default-${tag}.gpx`, 1)).rider_weight).toBe(75)

    expect((await sendJson('/api/profile', BOB, { weight: 100 }, 'PUT')).status).toBe(200)
    await send(path, BOB, `profile-${tag}.gpx`, ride)
    const [alice, bob] = [await saved(`default-${tag}.gpx`, 1), await saved(`profile-${tag}.gpx`, 2)]
    expect(bob.rider_weight).toBe(100)
    // More for a heavier rider, but not in proportion: the bike and the air don't change
    expect(bob.total_calories / alice.total_calories).toBeGreaterThan(1.1)
    expect(bob.total_calories / alice.total_calories).toBeLessThan(100 / 75)

    const { analysis } = await (await call(`/api/rides/${await rideId(`profile-${tag}.gpx`, 2)}/analysis`, BOB)).json() as any
    expect(analysis.summary.riderWeight).toBe(100)

    await sendJson('/api/profile', BOB, { weight: 100, cycling_type: 'mountain' }, 'PUT')
    const mountain = await (await call(`/api/rides/${await rideId(`profile-${tag}.gpx`, 2)}/analysis`, BOB)).json() as any
    expect(mountain.analysis.analysis.caloriesBurned.estimated).toBeGreaterThan(analysis.analysis.caloriesBurned.estimated)
  })
})

describe('terrain, the second stage of an upload', () => {
  const setApi = (on: boolean) => db.prepare("UPDATE configuration SET value = ? WHERE key = 'terrain_enable_api'").bind(String(on)).run()
  const terrain = async (id: number) => (await db.prepare('SELECT terrain_analysis FROM rides WHERE id = ?').bind(id).first<{ terrain_analysis: string | null }>())!.terrain_analysis
  const mapService = (answer: (query: string) => Response) => vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => answer((init?.body as URLSearchParams).get('data')!))
  /** Every point asked about is inside a forest. */
  const forest = (query: string) => {
    const count = { type: 'count', tags: {} }
    return Response.json({ elements: query.split('is_in(').slice(1).flatMap(() => [{ type: 'way', tags: { landuse: 'forest' } }, count, count, count]) })
  }

  afterEach(async () => { await setApi(false) })

  it('is not part of the upload', async () => {
    await setApi(true)
    const lookups = mapService(forest)
    const response = await send('/upload', ALICE, 'terrain.gpx', gpx(60, 80))
    const id = await rideId('terrain.gpx', 1)
    expect(await response.text()).toContain(`data-ride-id="${id}"`)
    expect(lookups).not.toHaveBeenCalled()
    expect(await terrain(id)).toBeNull()
  })

  it('saves nothing when the map service fails, so it can be retried', async () => {
    await setApi(true)
    await db.prepare("UPDATE configuration SET value = '1' WHERE key = 'terrain_max_retries'").run()
    mapService(() => new Response('busy', { status: 504 }))
    const id = await rideId('terrain.gpx', 1)
    expect((await call(`/api/rides/${id}/terrain`, ALICE, { method: 'POST' })).status).toBe(502)
    expect(await terrain(id)).toBeNull()
  })

  it('is refused for someone else\'s ride', async () => {
    await setApi(true)
    const lookups = mapService(forest)
    const id = await rideId('terrain.gpx', 1)
    expect((await call(`/api/rides/${id}/terrain`, BOB, { method: 'POST' })).status).toBe(404)
    expect((await call(`/api/rides/${id}/terrain`, undefined, { method: 'POST' })).status).toBe(302)
    expect(lookups).not.toHaveBeenCalled()
  })

  it('is worked out once, saved and shown with the ride', async () => {
    await setApi(true)
    env.OVERPASS_API_KEY = 'SECRET-map'
    const lookups = mapService(forest)
    const id = await rideId('terrain.gpx', 1)
    const first = await (await call(`/api/rides/${id}/terrain`, ALICE, { method: 'POST' })).json() as any
    expect(first.terrain.dominantTerrain).toBe('forest')
    const calls = lookups.mock.calls.length
    expect(calls).toBeGreaterThan(0)
    expect(new Headers(lookups.mock.calls[0][1]!.headers).get('X-API-Key')).toBe('SECRET-map')
    expect(await (await call(`/api/rides/${id}/terrain`, ALICE, { method: 'POST' })).json()).toEqual(first)
    expect(lookups).toHaveBeenCalledTimes(calls)
    const ride = await (await call(`/api/rides/${id}/analysis`, ALICE)).json() as any
    expect(ride.analysis.analysis.terrain).toEqual(first.terrain)
  }, 20_000)
})

describe('record editor', () => {
  const edit = async (path: string, changes: unknown) => {
    const response = await sendJson(`/api/database/table/${path}`, ADMIN, changes, 'PUT')
    return { ok: response.ok, ...await response.json() as any }
  }
  const row = (table: string, id: number) => db.prepare(`SELECT * FROM ${table} WHERE id = ?`).bind(id).first<any>()

  it('changes only the given field of a ride', async () => {
    const id = await rideId('alice.gpx', 1)
    const before = await row('rides', id)
    expect(await edit(`rides/${id}`, { rider_weight: '81.5' })).toMatchObject({ ok: true, changes: 1 })
    expect(await row('rides', id)).toEqual({ ...before, rider_weight: 81.5 })
  })

  it('dates the change where the table records it', async () => {
    await db.prepare("UPDATE users SET updated_at = '2024-01-01 00:00:00' WHERE id = 2").run()
    expect((await edit('users/2', { name: 'Bobby' })).ok).toBe(true)
    expect(await row('users', 2)).toMatchObject({ name: 'Bobby', is_admin: 0, picture: null })
    expect((await row('users', 2)).updated_at).not.toBe('2024-01-01 00:00:00')
  })

  it('stores a cleared optional field as empty, not as text', async () => {
    const id = await rideId('alice.gpx', 1)
    expect((await edit(`rides/${id}`, { humidity: '' })).ok).toBe(true)
    expect((await row('rides', id)).humidity).toBeNull()
  })

  it.each([
    ['the GPX file', { gpx_data: '<i>' }], ['the id', { id: 9 }], ['an unknown column', { 'name = name, is_admin': 1 }],
    ['text in a number', { distance: 'far' }], ['a required number left empty', { distance: '' }]
  ])('refuses %s', async (_, changes) => {
    const id = await rideId('alice.gpx', 1)
    const before = await row('rides', id)
    expect((await edit(`rides/${id}`, changes)).ok).toBe(false)
    expect(await row('rides', id)).toEqual(before)
  })

  it('says so when the record is gone', async () => {
    expect((await edit('rides/99999', { distance: 1 })).error).toContain('no longer exists')
  })
})

describe('SQL box', () => {
  const run = async (query: string) => {
    const response = await sendJson('/api/database/query', ADMIN, { query })
    return { ok: response.ok, ...await response.json() as any }
  }

  it('returns the rows', async () => {
    expect((await run("SELECT 'a' AS x, NULL AS y")).rows).toEqual([{ x: 'a', y: null }])
    expect((await run('SELECT id FROM rides WHERE id = -1')).rows).toEqual([])
  })

  it.each(['SELECT 1 AS x;', 'SELECT 1 AS x -- done; really', "SELECT 1 AS x WHERE ';' = ';'"])('accepts one query: %s', async (query) => {
    expect((await run(query)).rows).toEqual([{ x: 1 }])
  })

  it('describes a GPX file instead of sending it', async () => {
    const { rows } = await run('SELECT gpx_data FROM rides LIMIT 1')
    expect(rows[0].gpx_data).toMatch(/^\(file, \d+ bytes\)$/)
  })

  it.each([
    'DELETE FROM users',
    "SELECT 1; UPDATE users SET name = 'hacked'",
    "UPDATE users SET name = 'hacked'",
    "SELECT ';' AS a; UPDATE users SET name = 'hacked'",
    "SELECT 1 /* ' */; UPDATE users SET name = 'hacked' --'",
    "SELECT 1 -- '\n; UPDATE users SET name = 'hacked'",
    "SELECT 1 AS [']; UPDATE users SET name = 'hacked'"
  ])('changes nothing with: %s', async (query) => {
    const users = async () => (await db.prepare('SELECT * FROM users').all()).results
    const before = await users()
    await run(query)
    expect(await users()).toEqual(before)
  })
})

describe('database page', () => {
  it.each(['overview', 'info'])('reports the real database size on /%s', async (route) => {
    const { databaseSize } = await (await call(`/api/database/${route}`, ADMIN)).json() as any
    expect(databaseSize).toBeGreaterThan(0)
  })

  it('shows when data last changed, not today or the last sign-in', async () => {
    const lastModified = async () => (await (await call('/api/database/overview', ADMIN)).json() as any).lastModified
    await db.batch(['UPDATE rides SET created_at = ?', 'UPDATE configuration SET updated_at = ?', 'UPDATE users SET created_at = ?', 'UPDATE profiles SET updated_at = ?', 'UPDATE invitations SET created_at = ?']
      .map(sql => db.prepare(sql).bind('2024-01-02 03:04:05')))
    await db.prepare('UPDATE users SET last_login = ?, updated_at = ?').bind(FAR_FUTURE, FAR_FUTURE).run()
    expect(await lastModified()).toBe('2024-01-02T03:04:05Z')

    // Profiles store ISO dates, unlike the other tables.
    await sendJson('/api/profile', ALICE, { weight: 70 }, 'PUT')
    expect(Date.now() - Date.parse(await lastModified())).toBeLessThan(60_000)
  })
})

describe('logs', () => {
  function captureLogs() {
    const lines: string[] = []
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, method).mockImplementation((...args) => { lines.push(args.map(String).join(' ')) })
    }
    return () => lines.join('\n')
  }

  it('leaves out login codes, session ids and environment secrets', async () => {
    const logs = captureLogs()
    // Google must not be contacted from a test.
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('no', { status: 400 }))
    env = { DB: db, GOOGLE_CLIENT_SECRET: 'SECRET-client' }
    await db.prepare('INSERT INTO sessions (id, user_id, expires_at) VALUES (?, 1, ?)').bind('SECRET-session', FAR_FUTURE).run()
    await call('/auth/callback?code=SECRET-code')
    await call('/accept-invitation?token=SECRET-token')
    await call('/api/database/info', ADMIN)
    await call('/auth/logout', 'SECRET-session', { method: 'POST' })
    expect(logs()).toContain('/auth/callback')
    expect(logs()).not.toContain('SECRET')
  })

  it('leaves out invitation tokens and email credentials', async () => {
    const logs = captureLogs()
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ id: 'sent' }))
    env = { DB: db, EMAIL_PROVIDER: 'resend', RESEND_API_KEY: 'SECRET-resend', GOOGLE_CLIENT_SECRET: 'SECRET-client', GOOGLE_REFRESH_TOKEN: 'SECRET-refresh' }
    expect((await sendJson('/api/admin/invitations', ADMIN, { email: 'new@example.com', role: 'user' })).status).toBe(200)
    const { token } = (await db.prepare('SELECT token FROM invitations').first<{ token: string }>())!
    await call(`/accept-invitation?token=${token}`)
    expect(logs()).not.toContain('SECRET')
    expect(logs()).not.toContain(token.slice(0, 8))
  })

  it('leaves out configuration values, which can be API keys', async () => {
    const logs = captureLogs()
    expect((await sendJson('/api/configuration', ADMIN, { key: 'test_key', value: 'SECRET-added', value_type: 'string' })).status).toBeLessThan(300)
    expect((await sendJson('/api/configuration/test_key', ADMIN, { value: 'SECRET-updated', value_type: 'string' }, 'PUT')).status).toBe(200)
    expect(logs()).toContain('test_key')
    expect(logs()).not.toContain('SECRET')
  })

  it('leaves out where a ride was and its file name, from upload to terrain', async () => {
    const reading = { main: { temp: 12, humidity: 60, pressure: 1013 }, weather: [{ main: 'Clear', description: 'clear' }], wind: { speed: 3 }, dt: 1_700_000_000 }
    const day = { datetime: '2026-01-01', temp: 12, tempmin: 8, tempmax: 15, humidity: 60, windspeed: 9, pressure: 1013, conditions: 'Clear' }
    vi.spyOn(globalThis, 'fetch').mockImplementation(async url =>
      String(url).includes('openweathermap') ? Response.json({ ...reading, list: [reading] })
      : String(url).includes('visualcrossing') ? Response.json({ days: [day] })
      : new Response('busy', { status: 504 }))
    const useService = (name: string) => db.prepare("INSERT OR REPLACE INTO configuration (key, value) VALUES ('weather_provider', ?)").bind(name).run()
    env = { DB: db, WEATHER_API_KEY: 'key', VISUALCROSSING_KEY: 'key' }
    await db.prepare("UPDATE configuration SET value = 'true' WHERE key = 'terrain_enable_api'").run()
    await db.prepare("UPDATE configuration SET value = '1' WHERE key = 'terrain_max_retries'").run()
    const logs = captureLogs()

    const today = gpx(47.3111, 30)
    const older = today.replace(/<time>(.*?)<\/time>/g, (_, time) => `<time>${new Date(Date.parse(time) - 3 * 86_400_000).toISOString()}</time>`)
    for (const [name, content, service] of [['HomeStreet.gpx', today, 'openweathermap'], ['HomeStreet-old.gpx', older, 'visualcrossing']]) {
      await useService(service)
      expect((await send('/upload', ALICE, name, content)).status).toBe(200)
      expect((await send('/upload', ALICE, name, content)).status).toBe(409)
      const id = await rideId(name, 1)
      expect((await call(`/api/rides/${id}/analysis`, ALICE)).status).toBe(200)
      expect((await call(`/api/rides/${id}/terrain`, ALICE, { method: 'POST' })).status).toBe(502)
    }
    await db.prepare("UPDATE configuration SET value = 'false' WHERE key = 'terrain_enable_api'").run()

    expect(logs()).not.toMatch(/47\.3\d|9\.19/)
    expect(logs()).not.toContain('HomeStreet')
    expect(logs()).toContain('Weather: {')
    expect(logs()).toContain('Historical weather data retrieved successfully from VisualCrossing')
    expect(logs()).toContain('Analyzing terrain')
  }, 20_000)

  it('masks email addresses, including those in an email service\'s error', async () => {
    const logs = captureLogs()
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ error: { message: 'cannot send to rider.one@example.com' } }, { status: 403 }))
    env = { DB: db, EMAIL_PROVIDER: 'resend', RESEND_API_KEY: 'key' }
    await sendJson('/api/admin/invitations', ADMIN, { email: 'rider.one@example.com', role: 'user' })
    expect(logs()).toContain('Resend failed')
    expect(logs()).toContain('r***e@e***e.com')
    expect(logs()).not.toContain('rider.one')
  })
})
