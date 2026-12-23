import { describe, expect, it } from 'vitest'
import { caloriesFromEffort, caloriesFromPower, cyclingMet } from '../calories'
import { GPXParser } from '../gpx-parser'

const ride = { weightKg: 70, distanceKm: 20.9, movingSeconds: 3600, climbMeters: 0 }

/** Twenty minutes on a straight road, one point every 20 seconds. */
function gpx(power?: (i: number) => number) {
  const points = Array.from({ length: 61 }, (_, i) =>
    `<trkpt lat="${(45 + i * 0.001).toFixed(4)}" lon="9.19"><ele>100</ele><time>${new Date(1.7e12 + i * 20_000).toISOString()}</time>${power ? `<extensions><gpxtpx:TrackPointExtension><gpxtpx:power>${power(i)}</gpxtpx:power></gpxtpx:TrackPointExtension></extensions>` : ''}</trkpt>`)
  return `<?xml version="1.0"?><gpx version="1.1" creator="t" xmlns:gpxtpx="x"><trk><trkseg>${points.join('')}</trkseg></trk></gpx>`
}

async function analyse(xml: string, weight: number) {
  const parser = new GPXParser()
  const { analysis, summary } = await parser.extractCyclingData(await parser.parseFromText(xml), weight, undefined, { enableApi: false })
  return { ...analysis.caloriesBurned, summary }
}

describe('calories without power data', () => {
  it('matches MET x weight x hours on the flat', () => {
    expect(caloriesFromEffort(ride)).toEqual({ base: 560, elevation: 0 })
  })
  it('doubles for twice the weight', () => {
    expect(caloriesFromEffort({ ...ride, weightKg: 140 }).base).toBe(1120)
  })
  it('adds the work of climbing', () => {
    expect(caloriesFromEffort({ ...ride, climbMeters: 500 }).elevation).toBe(342)
  })
  it('rises smoothly with speed and stops at the fastest listed value', () => {
    const mets = Array.from({ length: 60 }, (_, speed) => cyclingMet(speed))
    mets.slice(1).forEach((met, i) => expect(met).toBeGreaterThanOrEqual(mets[i]))
    expect(cyclingMet(80)).toBe(15.8)
  })
  it('gives a heavier rider more for the same file', async () => {
    const [light, heavy] = await Promise.all([analyse(gpx(), 60), analyse(gpx(), 90)])
    expect(light.method).toBe('weight_speed_climb')
    expect(heavy.estimated / light.estimated).toBeCloseTo(1.5, 1)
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
