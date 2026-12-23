import { createLogger } from './logger'

const logger = createLogger('TerrainService')

/**
 * Terrain types that can be identified
 */
export type TerrainType = 
  | 'urban'           // Cities, towns, built-up areas
  | 'suburban'        // Residential areas, outskirts
  | 'rural'           // Countryside, farmland
  | 'forest'          // Wooded areas
  | 'mountain'        // High elevation, mountainous terrain
  | 'coastal'         // Near coastline, beaches
  | 'desert'          // Arid, sandy areas
  | 'grassland'       // Plains, meadows
  | 'wetland'         // Marshes, swamps
  | 'industrial'      // Industrial zones
  | 'park'            // Parks, recreational areas
  | 'water'           // Lakes, rivers (if riding along)
  | 'unknown'         // Unable to determine

/**
 * Terrain segment with type and characteristics
 */
export interface TerrainSegment {
  startIndex: number
  endIndex: number
  distance: number          // Distance in meters
  terrainType: TerrainType
  elevation: number         // Average elevation in meters
  confidence: number        // 0-1 confidence score
  characteristics?: {
    population?: number     // Population density if available
    landcover?: string      // Detailed land cover type
    slope?: number          // Average slope in degrees
  }
}

/**
 * Overall terrain analysis result
 */
export interface TerrainAnalysis {
  segments: TerrainSegment[]
  summary: {
    dominantTerrain: TerrainType
    terrainDistribution: Record<TerrainType, number> // Distance in meters per terrain type
    terrainPercentages: Record<TerrainType, number>  // Percentage of route per terrain type
  }
  elevationProfile: {
    min: number
    max: number
    range: number
    avgSlope: number
  }
}

/**
 * Point with coordinates and optional elevation
 */
interface RoutePoint {
  lat: number
  lon: number
  elevation?: number
}

interface OSMElement {
  type: 'way' | 'relation' | 'count'
  bounds?: { minlat: number; minlon: number; maxlat: number; maxlon: number }
  tags: Record<string, string>
}

/** What OpenStreetMap says about one point */
interface PointSurroundings {
  inside: OSMElement[]   // Areas containing the point
  nearby: OSMElement[]   // Areas within the query radius
  roads: OSMElement[]    // Roads at the point
}

/** Map tags that say what the land is like, by terrain type */
const AREA_TERRAIN: Record<string, Record<string, TerrainType>> = {
  landuse: {
    residential: 'suburban', commercial: 'urban', retail: 'urban', industrial: 'industrial',
    forest: 'forest', farmland: 'rural', farmyard: 'rural', orchard: 'rural', vineyard: 'rural', meadow: 'grassland'
  },
  natural: {
    wood: 'forest', water: 'water', beach: 'coastal', grassland: 'grassland', heath: 'grassland',
    wetland: 'wetland', sand: 'desert', dune: 'desert', bare_rock: 'mountain', scree: 'mountain', glacier: 'mountain'
  },
  leisure: { park: 'park' }
}
const AREA_FILTERS = Object.entries(AREA_TERRAIN).map(([key, values]) => `["${key}"~"^(${Object.keys(values).join('|')})$"]`)
const ROAD_RADIUS = 25 // meters
const KEYED_SERVER = 'https://api.overpass.ch/v1/interpreter'

/**
 * Configuration for terrain analysis
 */
export interface TerrainServiceConfig {
  // OpenStreetMap Overpass API (free, no key required)
  overpassApiUrl?: string
  overpassApiUrlSecondary?: string

  // overpass.ch key. With one, overpass.ch is asked first and overpassApiUrl becomes the backup
  overpassApiKey?: string

  // Cache TTL in seconds (default: 86400 = 1 day)
  cacheTtl?: number; 

  // Max retries for API calls (default: 3)  
  maxRetries?: number; 

  // OpenTopoData API (free, no key required)
  openTopoDataUrl?: string
  
  // Sample interval - analyze every N points (default: 10)
  sampleInterval?: number
  
  // Enable API calls (can be disabled for testing)
  enableApiCalls?: boolean
  
  // API request timeout in milliseconds (default: 15000)
  apiTimeout?: number
  
  // Delay between API requests in milliseconds (default: 1500)
  apiDelay?: number
  
  // Batch size for processing points (default: 5)
  batchSize?: number
  
  // Query radius in meters (default: 100)
  queryRadius?: number
}

/**
 * Service for analyzing terrain types along a route
 */
export class TerrainService {
  private config: TerrainServiceConfig
  private log = createLogger('TerrainService')

  constructor(config: TerrainServiceConfig = {}) {
    this.config = {
      overpassApiUrl: config.overpassApiUrl || 'https://overpass-api.de/api/interpreter',
      overpassApiUrlSecondary: config.overpassApiUrlSecondary || 'https://overpass.kumi.systems/api/interpreter',
      overpassApiKey: config.overpassApiKey,
      maxRetries: config.maxRetries || 3,
      openTopoDataUrl: config.openTopoDataUrl || 'https://api.opentopodata.org/v1',
      sampleInterval: config.sampleInterval || 10,
      enableApiCalls: config.enableApiCalls !== false,
      apiTimeout: config.apiTimeout || 15000,        // 15 seconds timeout
      apiDelay: config.apiDelay || 1500,             // 1.5 seconds between requests
      batchSize: config.batchSize || 5,              // Process 5 points at a time
      queryRadius: config.queryRadius || 100         // 100 meters radius
    }
  }

  /**
   * Analyze terrain along a route defined by track points
   */
  async analyzeRoute(points: RoutePoint[]): Promise<TerrainAnalysis> {
    if (points.length === 0) {
      return this.getEmptyAnalysis()
    }

    this.log.debug(`Point 0 ${JSON.stringify(points[0])} points`)
    this.log.info(`🗺️ Analyzing terrain for route with ${points.length} points`)

    // Sample points to reduce API calls
    const sampledPoints = this.samplePoints(points, this.config.sampleInterval!)
    this.log.info(`📍 Sampled ${sampledPoints.length} points over ${points.length} for terrain analysis`)

    if (!this.config.enableApiCalls) {
      return this.fallbackElevationAnalysis(points)
    }

    const terrainSegments: TerrainSegment[] = []
    const batchSize = this.config.batchSize!
    for (let i = 0; i < sampledPoints.length; i += batchSize) {
      if (i > 0) await this.sleep(this.config.apiDelay!) // Be gentle with the free map service

      const batch = await this.queryWithRetry(sampledPoints.slice(i, i + batchSize))
      // Without this part of the route the percentages would be wrong, so give no result
      if (!batch) return this.getEmptyAnalysis()

      batch.forEach((surroundings, k) => {
        const startIndex = (i + k) * this.config.sampleInterval!
        const endIndex = Math.min(startIndex + this.config.sampleInterval!, points.length - 1)
        if (startIndex >= endIndex) return // The last point ends the route: no distance follows it
        const { type, confidence } = this.classify(surroundings)
        terrainSegments.push({
          startIndex,
          endIndex,
          distance: this.calculateSegmentDistance(points, startIndex, endIndex),
          terrainType: type,
          elevation: points[startIndex].elevation || 0,
          confidence
        })
      })
    }

    // Merge similar adjacent segments
    const mergedSegments = this.mergeAdjacentSegments(terrainSegments)

    // Calculate summary statistics
    const summary = this.calculateSummary(mergedSegments, points)

    // Calculate elevation profile
    const elevationProfile = this.calculateElevationProfile(points)

    this.log.info(`✅ Terrain analysis complete: ${mergedSegments.length} segments identified`)
    this.log.info(`📊 Dominant terrain: ${summary.dominantTerrain}`)

    return {
      segments: mergedSegments,
      summary,
      elevationProfile
    }
  }

  /**
   * Look up a batch of points: the first server, then the backup if that fails, in turns.
   * Returns null when every attempt failed.
   */
  private async queryWithRetry(points: RoutePoint[]): Promise<PointSurroundings[] | null> {
    const { overpassApiKey, overpassApiUrl, overpassApiUrlSecondary } = this.config
    const servers = overpassApiKey ? [KEYED_SERVER, overpassApiUrl!] : [overpassApiUrl!, overpassApiUrlSecondary!]
    for (let attempt = 0; attempt <= this.config.maxRetries!; attempt++) {
      if (attempt > 0) await this.sleep(2 ** attempt * 1000) // 2s, 4s, 8s...
      try {
        return await this.queryOverpass(points, servers[attempt % 2])
      } catch (error) {
        this.log.warn(`Map lookup ${attempt + 1} failed: ${(error as Error).message}`)
      }
    }
    return null
  }

  /**
   * Ask OpenStreetMap what surrounds each point. The answer is one flat list, so every
   * part of the query ends with a count, which marks where the next part starts.
   */
  private async queryOverpass(points: RoutePoint[], server: string): Promise<PointSurroundings[]> {
    const timeout = this.config.apiTimeout!
    const query = `[out:json][timeout:${Math.max(1, Math.floor(timeout / 1000) - 2)}];` + points.map(({ lat, lon }) => {
      const inside = AREA_FILTERS.map(filter => `way(pivot.a)${filter};relation(pivot.a)${filter};`).join('')
      const nearby = AREA_FILTERS.map(filter => `way(around:${this.config.queryRadius},${lat},${lon})${filter};`).join('')
      return `is_in(${lat},${lon})->.a;(${inside});out tags bb;out count;(${nearby});out tags;out count;` +
        `way(around:${ROAD_RADIUS},${lat},${lon})["highway"];out tags;out count;`
    }).join('')

    const response = await fetch(server, {
      method: 'POST',
      // The main server answers 406 to a client that doesn't say what it is, and Workers send no name by default
      headers: {
        'User-Agent': 'cycling-terrain-lookup/1.0',
        ...(server === KEYED_SERVER && { 'X-API-Key': this.config.overpassApiKey! }) // never sent to another server
      },
      body: new URLSearchParams({ data: query }),
      signal: AbortSignal.timeout(timeout)
    })
    if (!response.ok) throw new Error(`status ${response.status}`)
    const { elements } = await response.json() as { elements: OSMElement[] }

    const parts: OSMElement[][] = [[]]
    for (const element of elements) {
      if (element.type === 'count') parts.push([])
      else parts[parts.length - 1].push(element)
    }
    // A server that runs out of time still answers "200 OK", but with part of the list
    if (parts.length !== points.length * 3 + 1) throw new Error('incomplete answer')
    return points.map((_, i) => ({ inside: parts[i * 3], nearby: parts[i * 3 + 1], roads: parts[i * 3 + 2] }))
  }

  /**
   * Terrain at a point: the smallest area around it, else what is most common nearby, else the road
   */
  private classify({ inside, nearby, roads }: PointSurroundings): { type: TerrainType; confidence: number } {
    const size = ({ bounds: b }: OSMElement) => b ? (b.maxlat - b.minlat) * (b.maxlon - b.minlon) : Infinity
    const [smallest] = [...inside].sort((a, b) => size(a) - size(b))
    if (smallest) return { type: this.areaTerrain(smallest.tags), confidence: 0.9 }

    if (nearby.length > 0) {
      const counts = new Map<TerrainType, number>()
      for (const { tags } of nearby) {
        const type = this.areaTerrain(tags)
        counts.set(type, (counts.get(type) ?? 0) + 1)
      }
      const [[type]] = [...counts].sort((a, b) => b[1] - a[1])
      return { type, confidence: 0.6 }
    }

    if (roads.length > 0) {
      const isStreet = roads.some(({ tags }) => ['residential', 'living_street'].includes(tags.highway))
      return { type: isStreet ? 'suburban' : 'rural', confidence: 0.4 }
    }
    return { type: 'unknown', confidence: 0.2 }
  }

  private areaTerrain(tags: Record<string, string>): TerrainType {
    for (const [key, values] of Object.entries(AREA_TERRAIN)) {
      if (values[tags[key]]) return values[tags[key]]
    }
    return 'unknown'
  }

  /**
   * Classify terrain based on elevation (fallback method)
   */
  private classifyByElevation(point: RoutePoint): { type: TerrainType; confidence: number } {
    if (!point.elevation) {
      return { type: 'unknown', confidence: 0.2 }
    }

    const elevation = point.elevation

    // Simple elevation-based classification
    if (elevation > 2000) {
      return { type: 'mountain', confidence: 0.7 }
    } else if (elevation > 1000) {
      return { type: 'mountain', confidence: 0.6 }
    } else if (elevation > 500) {
      return { type: 'rural', confidence: 0.5 }
    } else if (elevation < 50) {
      return { type: 'coastal', confidence: 0.4 }
    } else {
      return { type: 'rural', confidence: 0.4 }
    }
  }

  /**
   * Fallback elevation-based analysis when API calls fail or are disabled
   */
  private fallbackElevationAnalysis(points: RoutePoint[]): TerrainAnalysis {
    this.log.info('Using elevation-based terrain classification')
    
    const segments: TerrainSegment[] = []
    let currentTerrain: TerrainType = 'unknown'
    let segmentStart = 0

    for (let i = 0; i < points.length; i++) {
      const terrain = this.classifyByElevation(points[i])
      
      // Start new segment if terrain type changes
      if (terrain.type !== currentTerrain && i > 0) {
        segments.push({
          startIndex: segmentStart,
          endIndex: i - 1,
          distance: this.calculateSegmentDistance(points, segmentStart, i - 1),
          terrainType: currentTerrain,
          elevation: points[Math.floor((segmentStart + i - 1) / 2)].elevation || 0,
          confidence: 0.5
        })
        
        segmentStart = i
        currentTerrain = terrain.type
      } else if (i === 0) {
        currentTerrain = terrain.type
      }
    }

    // Add final segment
    if (segmentStart < points.length - 1) {
      segments.push({
        startIndex: segmentStart,
        endIndex: points.length - 1,
        distance: this.calculateSegmentDistance(points, segmentStart, points.length - 1),
        terrainType: currentTerrain,
        elevation: points[Math.floor((segmentStart + points.length - 1) / 2)].elevation || 0,
        confidence: 0.5
      })
    }

    const mergedSegments = this.mergeAdjacentSegments(segments)
    const summary = this.calculateSummary(mergedSegments, points)
    const elevationProfile = this.calculateElevationProfile(points)

    return {
      segments: mergedSegments,
      summary,
      elevationProfile
    }
  }

  /**
   * Sample points from route at regular intervals
   */
  private samplePoints(points: RoutePoint[], interval: number): RoutePoint[] {
    const sampled: RoutePoint[] = []
    for (let i = 0; i < points.length; i += interval) {
      sampled.push(points[i])
    }
    // Always include the last point
    if (sampled[sampled.length - 1] !== points[points.length - 1]) {
      sampled.push(points[points.length - 1])
    }
    return sampled
  }

  /**
   * Calculate distance between two points (Haversine formula)
   */
  private calculateDistance(p1: RoutePoint, p2: RoutePoint): number {
    const R = 6371000 // Earth's radius in meters
    const lat1 = p1.lat * Math.PI / 180
    const lat2 = p2.lat * Math.PI / 180
    const deltaLat = (p2.lat - p1.lat) * Math.PI / 180
    const deltaLon = (p2.lon - p1.lon) * Math.PI / 180

    const a = Math.sin(deltaLat / 2) * Math.sin(deltaLat / 2) +
              Math.cos(lat1) * Math.cos(lat2) *
              Math.sin(deltaLon / 2) * Math.sin(deltaLon / 2)
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))

    return R * c
  }

  /**
   * Calculate total distance of a segment
   */
  private calculateSegmentDistance(points: RoutePoint[], startIdx: number, endIdx: number): number {
    let distance = 0
    for (let i = startIdx; i < endIdx; i++) {
      distance += this.calculateDistance(points[i], points[i + 1])
    }
    return distance
  }

  /**
   * Merge adjacent segments with the same terrain type
   */
  private mergeAdjacentSegments(segments: TerrainSegment[]): TerrainSegment[] {
    if (segments.length <= 1) return segments

    const merged: TerrainSegment[] = []
    let current = segments[0]
    logger.debug(`Merging segments length=${segments.length}`)
    for (let i = 1; i < segments.length; i++) {
      if (segments[i].terrainType === current.terrainType) {
        // Merge with current segment
        current = {
          ...current,
          endIndex: segments[i].endIndex,
          distance: current.distance + segments[i].distance,
          elevation: (current.elevation + segments[i].elevation) / 2,
          confidence: (current.confidence + segments[i].confidence) / 2
        }
      } else {
        // Push current and start new segment
        merged.push(current)
        current = segments[i]
      }
    }
    merged.push(current)
    //logger.debug(`Merged to ${JSON.stringify(merged)} segments`)
    return merged
  }

  /**
   * Calculate summary statistics
   */
  private calculateSummary(segments: TerrainSegment[], points: RoutePoint[]): TerrainAnalysis['summary'] {
    const terrainDistribution: Record<string, number> = {}
    const terrainPercentages: Record<string, number> = {}
    
    let totalDistance = 0
    
    // Calculate total distance and distribution
    segments.forEach(segment => {
      const terrain = segment.terrainType
      terrainDistribution[terrain] = (terrainDistribution[terrain] || 0) + segment.distance
      totalDistance += segment.distance
    })

    // Calculate percentages
    Object.keys(terrainDistribution).forEach(terrain => {
      terrainPercentages[terrain] = totalDistance > 0 
        ? (terrainDistribution[terrain] / totalDistance) * 100 
        : 0
    })

    // Find dominant terrain
    let dominantTerrain: TerrainType = 'unknown'
    let maxDistance = 0
    Object.entries(terrainDistribution).forEach(([terrain, distance]) => {
      if (distance > maxDistance) {
        maxDistance = distance
        dominantTerrain = terrain as TerrainType
      }
    })

    return {
      dominantTerrain,
      terrainDistribution: terrainDistribution as Record<TerrainType, number>,
      terrainPercentages: terrainPercentages as Record<TerrainType, number>
    }
  }

  /**
   * Calculate elevation profile statistics
   */
  private calculateElevationProfile(points: RoutePoint[]): TerrainAnalysis['elevationProfile'] {
    const elevations = points.filter(p => p.elevation !== undefined).map(p => p.elevation!)
    
    if (elevations.length === 0) {
      return { min: 0, max: 0, range: 0, avgSlope: 0 }
    }

    const min = Math.min(...elevations)
    const max = Math.max(...elevations)
    const range = max - min

    // Calculate average slope
    let totalSlope = 0
    let slopeCount = 0
    for (let i = 1; i < points.length; i++) {
      if (points[i].elevation !== undefined && points[i - 1].elevation !== undefined) {
        const elevationChange = points[i].elevation! - points[i - 1].elevation!
        const distance = this.calculateDistance(points[i - 1], points[i])
        if (distance > 0) {
          totalSlope += Math.abs((elevationChange / distance) * 100)
          slopeCount++
        }
      }
    }
    const avgSlope = slopeCount > 0 ? totalSlope / slopeCount : 0

    return { min, max, range, avgSlope }
  }

  /**
   * Get empty analysis result
   */
  private getEmptyAnalysis(): TerrainAnalysis {
    return {
      segments: [],
      summary: {
        dominantTerrain: 'unknown',
        terrainDistribution: {},
        terrainPercentages: {}
      },
      elevationProfile: {
        min: 0,
        max: 0,
        range: 0,
        avgSlope: 0
      }
    }
  }

  /**
   * Sleep utility for rate limiting
   */
  private sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms))
  }
}

