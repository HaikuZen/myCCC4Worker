/**
 * Calorie estimates for a ride.
 */

/** Speed (km/h) to MET, from the 2011 Compendium of Physical Activities bicycling entries. */
const SPEED_METS: [speed: number, met: number][] = [
  [8.9, 3.5],
  [15.1, 5.8],
  [17.7, 6.8],
  [20.9, 8.0],
  [24.1, 10.0],
  [28.2, 12.0],
  [32.2, 15.8]
]

/** Share of the energy a rider burns that reaches the pedals. */
const MUSCLE_EFFICIENCY = 0.24
const GRAVITY = 9.81
const JOULES_PER_KCAL = 4184

/** MET for a speed, interpolated so that a small speed change never causes a jump. */
export function cyclingMet(speedKmh: number): number {
  const [slowest] = SPEED_METS
  if (speedKmh <= slowest[0]) return slowest[1]
  for (let i = 1; i < SPEED_METS.length; i++) {
    const [speed, met] = SPEED_METS[i]
    const [prevSpeed, prevMet] = SPEED_METS[i - 1]
    if (speedKmh <= speed) return prevMet + (met - prevMet) * (speedKmh - prevSpeed) / (speed - prevSpeed)
  }
  return SPEED_METS[SPEED_METS.length - 1][1]
}

/** Calories from weight, moving time and speed, plus the work of lifting the rider uphill. */
export function caloriesFromEffort(ride: { weightKg: number; distanceKm: number; movingSeconds: number; climbMeters: number }) {
  const hours = ride.movingSeconds / 3600
  const base = cyclingMet(ride.distanceKm / hours) * ride.weightKg * hours
  const elevation = ride.weightKg * GRAVITY * ride.climbMeters / JOULES_PER_KCAL / MUSCLE_EFFICIENCY
  return { base: Math.round(base), elevation: Math.round(elevation) }
}

/** Calories from measured power: about 1 kcal burned per kJ at the pedals. */
export function caloriesFromPower(averageWatts: number, movingSeconds: number): number {
  return Math.round(averageWatts * movingSeconds / JOULES_PER_KCAL / MUSCLE_EFFICIENCY)
}
