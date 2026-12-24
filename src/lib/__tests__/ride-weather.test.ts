import { afterEach, describe, expect, it, vi } from 'vitest'
import { GPXParser } from '../gpx-parser'
import { WeatherService } from '../weather'

const HOUR = 3_600_000
const keys = { openweathermap: 'k', weatherapi: 'k', visualcrossing: 'k', weatherbit: 'k' }

/** The weather saved with a ride from `start` lasting `hours`. */
async function rideWeather(provider: keyof typeof keys, start: number, hours: number, apiKeys: Partial<typeof keys> = keys) {
  const points = Array.from({ length: 21 }, (_, i) =>
    `<trkpt lat="${45 + i * 0.01}" lon="9.19"><ele>100</ele><time>${new Date(start + i * hours * HOUR / 20).toISOString()}</time></trkpt>`).join('')
  const parser = new GPXParser()
  const gpx = await parser.parseFromText(`<?xml version="1.0"?><gpx version="1.1" creator="t"><trk><trkseg>${points}</trkseg></trk></gpx>`)
  return (await parser.extractCyclingData(gpx, 75, new WeatherService({ provider, apiKeys }))).analysis
}

/** Warmer by a degree each hour from midnight UTC; the day as a whole is hot and wet. */
const day = { datetime: '2026-07-01', temp: 30, tempmin: 0, tempmax: 47, humidity: 90, windspeed: 60, pressure: 990, visibility: 5, uvindex: 9, precipprob: 100, conditions: 'Rain' }
const hour = (midnight: number, i: number, extra = {}) =>
  ({ datetime: `${String(i % 24).padStart(2, '0')}:00:00`, datetimeEpoch: midnight / 1000 + i * 3600, temp: i, humidity: 50, windspeed: 10, pressure: 1010, precipprob: 0, conditions: 'Clear', ...extra })
const midnight = (daysAgo: number) => new Date(Date.now() - daysAgo * 24 * HOUR).setUTCHours(0, 0, 0, 0)

function answer(body: unknown, status = 200) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json(body, { status }))
}

afterEach(() => { vi.restoreAllMocks() })

describe('weather saved with a ride', () => {
  it('covers the hours of the ride, not the whole day', async () => {
    const start = midnight(10)
    answer({ days: [{ ...day, hours: Array.from({ length: 24 }, (_, i) => hour(start, i, i === 7 ? { conditions: 'Fog', precipprob: 100 } : {})) }] })
    // 05:30 to 07:30 touches the hours starting at 5, 6 and 7
    const { weather, hasWeatherData } = await rideWeather('visualcrossing', start + 5.5 * HOUR, 2)
    expect(hasWeatherData).toBe(true)
    expect(weather).toMatchObject({ temp: 6, humidity: 50, wind: 10, pressure: 1010, condition: 'Clear', precipitationChance: 100 })
  })

  it('follows a ride past midnight and asks for its exact times', async () => {
    const start = midnight(10)
    const lookup = answer({ days: [0, 24].map(from => ({ ...day, hours: Array.from({ length: 24 }, (_, i) => hour(start, from + i)) })) })
    const { weather } = await rideWeather('visualcrossing', start + 23 * HOUR, 1.5)
    expect(weather).toMatchObject({ temp: 24 }) // hours 23 and 24, averaged and rounded
    const from = start / 1000 + 23 * 3600
    expect(String(lookup.mock.calls[0][0])).toContain(`/${from}/${from + 5400}?`)
  })

  it('takes missing values from the day', async () => {
    const start = midnight(10)
    answer({ days: [{ ...day, hours: Array.from({ length: 24 }, (_, i) => hour(start, i, { pressure: null })) }] })
    expect((await rideWeather('visualcrossing', start + 5 * HOUR, 1)).weather).toMatchObject({ pressure: 990, humidity: 50 })
    answer({ days: [day] })
    expect((await rideWeather('visualcrossing', start + 5 * HOUR, 1)).weather).toMatchObject({ temp: 30, condition: 'Rain' })
  })

  it('works the same with WeatherAPI', async () => {
    const start = midnight(3)
    answer({ forecast: { forecastday: [{
      date: '2026-07-01',
      day: { avgtemp_c: 30, mintemp_c: 0, maxtemp_c: 47, condition: { text: 'Rain' }, avghumidity: 90, maxwind_kph: 60, avgvis_km: 5 },
      hour: Array.from({ length: 24 }, (_, i) => ({ time_epoch: start / 1000 + i * 3600, time: '2026-07-01 00:00', temp_c: i, wind_kph: 10, humidity: 50, pressure_mb: 1010, vis_km: 10, uv: 1, chance_of_rain: 0, condition: { text: 'Clear' } }))
    }] } })
    expect((await rideWeather('weatherapi', start + 5.5 * HOUR, 2)).weather).toMatchObject({ temp: 6, wind: 10, pressure: 1010, condition: 'Clear' })
  })

  it("never uses today's weather for a past ride", async () => {
    const lookup = answer({})
    const { weather, hasWeatherData } = await rideWeather('openweathermap', midnight(3) + 5 * HOUR, 1)
    expect([weather, hasWeatherData]).toEqual([undefined, false])
    expect(lookup).not.toHaveBeenCalled()
  })

  it('saves none rather than made-up weather when the service fails or has no key', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    answer({}, 500)
    for (const apiKeys of [keys, {}]) {
      for (const start of [Date.now() - 60_000, midnight(3) + 5 * HOUR]) {
        const { weather, hasWeatherData } = await rideWeather('visualcrossing', start, 0.01, apiKeys)
        expect([weather, hasWeatherData]).toEqual([undefined, false])
      }
    }
  })
})
