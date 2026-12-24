/**
 * Heights along a ride, and how much of it was uphill.
 */

/** Heights are averaged this far (meters) either side of a point, because GPS heights are noisy. */
const HEIGHT_SMOOTHING = 50
/** A rise or drop smaller than this (meters) is taken for noise. */
const MIN_CLIMB = 3

/** One recorded step of a ride: from one track point to the next. */
export interface RideStep {
  meters: number
  seconds: number
  /** Height at the end of the step, if recorded */
  elevation?: number
}

/** Height at the start and after every step, averaged over nearby points. Unrecorded heights are skipped. */
export function smoothHeights(steps: RideStep[], startElevation?: number): number[] {
  const distance = [0]
  for (const { meters } of steps) distance.push(distance[distance.length - 1] + meters)
  const recorded = [startElevation, ...steps.map(step => step.elevation)]

  const heights: number[] = []
  let from = 0, to = 0, sum = 0, count = 0, last = recorded.find(Number.isFinite) ?? 0
  for (const here of distance) {
    for (; to < distance.length && distance[to] <= here + HEIGHT_SMOOTHING; to++) {
      if (Number.isFinite(recorded[to])) { sum += recorded[to]!; count++ }
    }
    for (; distance[from] < here - HEIGHT_SMOOTHING; from++) {
      if (Number.isFinite(recorded[from])) { sum -= recorded[from]!; count-- }
    }
    if (count > 0) last = sum / count
    heights.push(last)
  }
  return heights
}

/**
 * Meters climbed and descended. The height has to turn by more than `minClimb` before
 * the direction changes, so gentle climbs count in full and small wobbles do not.
 */
export function climbing(heights: number[], minClimb = MIN_CLIMB): { gain: number; loss: number } {
  let gain = 0, loss = 0
  // The lowest and highest points since the last counted turn
  let low = heights[0], high = heights[0], direction = 0
  for (const height of heights) {
    if (direction >= 0 && height > high) high = height
    if (direction <= 0 && height < low) low = height
    if (direction >= 0 && high - height >= minClimb) {
      if (direction > 0) gain += high - low
      direction = -1
      low = height
    } else if (direction <= 0 && height - low >= minClimb) {
      if (direction < 0) loss += high - low
      direction = 1
      high = height
    }
  }
  if (direction > 0) gain += high - low
  if (direction < 0) loss += high - low
  return { gain, loss }
}
