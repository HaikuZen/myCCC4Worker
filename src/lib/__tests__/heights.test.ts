import { describe, expect, it } from 'vitest'
import { GPXParser } from '../gpx-parser'
import { climbing } from '../heights'

/** The summary of a 20 km ride with a point every 10 m, about, and its height given by the distance ridden. */
async function summary(height: (m: number) => number | undefined) {
  const points = Array.from({ length: 2001 }, (_, i) => {
    const ele = height(i * 10)
    return `<trkpt lat="${(45 + i * 10 / 111_195).toFixed(7)}" lon="9.19">${ele === undefined ? '' : `<ele>${ele.toFixed(2)}</ele>`}<time>${new Date(1.7e12 + i * 2000).toISOString()}</time></trkpt>`
  })
  const parser = new GPXParser()
  return (await parser.extractCyclingData(await parser.parseFromText(`<?xml version="1.0"?><gpx version="1.1" creator="t"><trk><trkseg>${points.join('')}</trkseg></trk></gpx>`), 75)).summary
}
/** Within 5% of the real figure */
const near = (value: number, real: number) => expect(Math.abs(value / real - 1), `${value} for ${real}`).toBeLessThan(0.05)

describe('climbing', () => {
  it('counts a gentle climb in full', async () => {
    const { elevationGain, elevationLoss } = await summary(m => 100 + m * 0.01)
    near(elevationGain, 200)
    expect(elevationLoss).toBeCloseTo(0)
  })
  it('adds up short hills, up and down', async () => {
    // Ten hills of 20 m, each 1 km up and 1 km down
    const { elevationGain, elevationLoss } = await summary(m => 100 + 20 * (1 - Math.abs(m % 2000 - 1000) / 1000))
    near(elevationGain, 200)
    near(-elevationLoss, 200)
  })
  it('does not climb on a flat road with noisy heights', async () => {
    const { elevationGain } = await summary(m => 100 + (m / 10 % 2 ? 1.5 : -1.5) + Math.sin(m / 700))
    expect(elevationGain).toBe(0)
  })
  it('gives 0 without heights, and skips missing ones', async () => {
    expect((await summary(() => undefined)).elevationGain).toBe(0)
    near((await summary(m => m % 500 < 300 ? 100 + m * 0.01 : undefined)).elevationGain, 200)
  })
  it('starts a new climb only after a real drop', () => {
    expect(climbing([0, 10, 8, 20])).toEqual({ gain: 20, loss: 0 })
    expect(climbing([0, 10, 5, 20])).toEqual({ gain: 25, loss: 5 })
    expect(climbing([10, 4, 6, 0])).toEqual({ gain: 0, loss: 10 })
    expect(climbing([5])).toEqual({ gain: 0, loss: 0 })
  })
})
