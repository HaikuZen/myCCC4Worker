/**
 * Calorie estimates for a ride.
 */

import { smoothHeights, type RideStep } from './heights'

/** Share of the energy a rider burns that reaches the pedals. */
const MUSCLE_EFFICIENCY = 0.24
const GRAVITY = 9.81
const JOULES_PER_KCAL = 4184
const AIR_DENSITY = 1.2 // kg/m3
const RESTING_KCAL_PER_KG_HOUR = 1

/** Slower than this (m/s) counts as standing still. */
const MIN_MOVING_SPEED = 0.5
/** Speed is averaged over this much riding (seconds), because second-by-second GPS speed is noisy. */
const BLOCK_SECONDS = 30

interface Bike {
  rolling: number  // rolling resistance coefficient, for the tyres and the surface they are used on
  dragArea: number // m2, rider included
  weightKg: number // with bottles, clothes and bags
}

/** Typical values for each cycling type in the rider's profile. */
const BIKES: Record<string, Bike> = {
  road: { rolling: 0.005, dragArea: 0.36, weightKg: 11 },
  track: { rolling: 0.004, dragArea: 0.3, weightKg: 9 },
  gravel: { rolling: 0.007, dragArea: 0.42, weightKg: 13 },
  cyclocross: { rolling: 0.007, dragArea: 0.4, weightKg: 12 },
  touring: { rolling: 0.007, dragArea: 0.5, weightKg: 22 },
  commuting: { rolling: 0.008, dragArea: 0.55, weightKg: 18 },
  mountain: { rolling: 0.012, dragArea: 0.5, weightKg: 15 },
  bmx: { rolling: 0.012, dragArea: 0.55, weightKg: 13 }
}
const UNKNOWN_BIKE: Bike = { rolling: 0.008, dragArea: 0.5, weightKg: 15 }

/**
 * Calories from the work against rolling resistance, air and slopes, plus what the body burns at rest.
 * Descents that need no pedalling cost nothing extra, but give nothing back.
 */
export function caloriesFromEffort(ride: { weightKg: number; cyclingType?: string | null; startElevation?: number; steps: RideStep[] }) {
  const bike = BIKES[ride.cyclingType ?? ''] ?? UNKNOWN_BIKE
  const weight = (ride.weightKg + bike.weightKg) * GRAVITY
  const heights = smoothHeights(ride.steps, ride.startElevation)

  let movingSeconds = 0, work = 0, flatWork = 0
  let meters = 0, seconds = 0, climb = 0
  const closeBlock = () => {
    if (seconds === 0) return
    const speed = meters / seconds
    const flat = (weight * bike.rolling + AIR_DENSITY / 2 * bike.dragArea * speed ** 2) * meters
    flatWork += flat
    work += Math.max(0, flat + weight * climb)
    movingSeconds += seconds
    meters = seconds = climb = 0
  }
  ride.steps.forEach((step, i) => {
    if (!(step.seconds > 0) || step.meters / step.seconds < MIN_MOVING_SPEED) return
    meters += step.meters
    seconds += step.seconds
    climb += heights[i + 1] - heights[i]
    if (seconds >= BLOCK_SECONDS) closeBlock()
  })
  closeBlock()

  const kcal = (joules: number) => joules / JOULES_PER_KCAL / MUSCLE_EFFICIENCY
  const resting = RESTING_KCAL_PER_KG_HOUR * ride.weightKg * movingSeconds / 3600
  const total = Math.round(resting + kcal(work))
  // What the hills added compared with the same ride on the flat; a mostly downhill ride adds nothing
  const elevation = Math.max(0, total - Math.round(resting + kcal(flatWork)))
  return { base: total - elevation, elevation }
}

/** Calories from measured power: about 1 kcal burned per kJ at the pedals. */
export function caloriesFromPower(averageWatts: number, movingSeconds: number): number {
  return Math.round(averageWatts * movingSeconds / JOULES_PER_KCAL / MUSCLE_EFFICIENCY)
}
