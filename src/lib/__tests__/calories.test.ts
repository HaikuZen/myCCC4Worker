import { describe, expect, it } from 'vitest'
import { caloriesFromEffort, caloriesFromPower } from '../calories'
import { GPXParser } from '../gpx-parser'

/** A steady ride: one step every 10 seconds, with the height given by the distance ridden. */
const steady = (km: number, kmh: number, height = (_m: number) => 0) => {
  const meters = kmh / 3.6 * 10, count = Math.round(km * 1000 / meters)
  return { startElevation: height(0), steps: Array.from({ length: count }, (_, i) => ({ meters, seconds: 10, elevation: height((i + 1) * meters) })) }
}
const total = (ride: object) => {
  const { base, elevation } = caloriesFromEffort({ weightKg: 75, steps: [], ...ride })
  return base + elevation
}

/** Twenty minutes on a straight road, one point every 20 seconds. */
function gpx(power?: (i: number) => number) {
  const points = Array.from({ length: 61 }, (_, i) =>
    `<trkpt lat="${(45 + i * 0.001).toFixed(4)}" lon="9.19"><ele>100</ele><time>${new Date(1.7e12 + i * 20_000).toISOString()}</time>${power ? `<extensions><gpxtpx:TrackPointExtension><gpxtpx:power>${power(i)}</gpxtpx:power></gpxtpx:TrackPointExtension></extensions>` : ''}</trkpt>`)
  return `<?xml version="1.0"?><gpx version="1.1" creator="t" xmlns:gpxtpx="x"><trk><trkseg>${points.join('')}</trkseg></trk></gpx>`
}

async function analyse(xml: string, weight: number) {
  const parser = new GPXParser()
  const { analysis, summary } = await parser.extractCyclingData(await parser.parseFromText(xml), weight)
  return { ...analysis.caloriesBurned, summary }
}

describe('calories without power data', () => {
  it('matches the physics on the flat', () => {
    // 90 kg at 20 km/h: 7.06 N rolling + 9.26 N air = 90.7 W at the pedals, plus 75 kcal at rest
    expect(caloriesFromEffort({ weightKg: 75, ...steady(20, 20) }).elevation).toBe(0)
    expect(total(steady(20, 20)) / 400).toBeCloseTo(1, 1)
  })
  it('adds the work of lifting rider and bike', () => {
    // 500 m up over 10 km: 90 kg x 9.81 x 500 m / 4184 / 0.24 = 440, less the smoothing at the ends
    const { elevation } = caloriesFromEffort({ weightKg: 75, ...steady(10, 10, m => m * 0.05) })
    expect(elevation / 440).toBeCloseTo(1, 1)
  })
  it('costs only rest to coast downhill', () => {
    expect(total(steady(10, 30, m => 1000 - m * 0.06))).toBe(25)
  })
  it('counts hills once: up and down costs more than flat, but less than the climb alone', () => {
    const flat = total(steady(20, 15)), hilly = total(steady(20, 15, m => m < 10_000 ? m * 0.03 : 600 - m * 0.03))
    expect(hilly).toBeGreaterThan(flat)
    expect(hilly - flat).toBeLessThan(90 * 9.81 * 300 / 4184 / 0.24)
  })
  it('ignores GPS height noise and stops', () => {
    const smooth = steady(20, 20), noisy = steady(20, 20)
    noisy.steps.forEach((step, i) => { step.elevation = i % 2 ? 1 : -1 })
    expect(total(noisy) / total(smooth)).toBeCloseTo(1, 1)
    expect(total({ steps: [...smooth.steps, { meters: 1, seconds: 3600, elevation: 0 }] })).toBe(total(smooth))
  })
  it('copes with missing heights and times', () => {
    const { steps } = steady(20, 20)
    expect(total({ steps: steps.map(({ meters, seconds }) => ({ meters, seconds })) })).toBe(total({ steps }))
    expect(total({ steps: steps.map(step => ({ ...step, seconds: 0 })) })).toBe(0)
  })
  it('depends on the bike in the profile', () => {
    const on = (cyclingType?: string) => total({ cyclingType, ...steady(20, 20) })
    expect(on('road')).toBeLessThan(on('gravel'))
    expect(on('gravel')).toBeLessThan(on('mountain'))
    expect(on('something else')).toBe(on())
  })
  it('gives a heavier rider more for the same file', async () => {
    const [light, heavy] = await Promise.all([analyse(gpx(), 60), analyse(gpx(), 90)])
    expect(light.method).toBe('weight_speed_climb')
    expect(heavy.estimated / light.estimated).toBeGreaterThan(1.2)
  })
})

describe('calories from power', () => {
  it('is about 1 per kJ', () => {
    expect(caloriesFromPower(200, 3600) / 720).toBeCloseTo(1, 1)
  })
  it('ignores weight', async () => {
    const [light, heavy] = await Promise.all([analyse(gpx(() => 200), 60), analyse(gpx(() => 200), 90)])
    expect(light.method).toBe('power')
    expect(heavy.estimated).toBe(light.estimated)
  })
  it('counts coasting as zero power', async () => {
    const [steady, coasting] = await Promise.all([analyse(gpx(() => 200), 70), analyse(gpx(i => i % 2 ? 200 : 0), 70)])
    expect(coasting.estimated / steady.estimated).toBeCloseTo(0.5, 1)
  })
})
