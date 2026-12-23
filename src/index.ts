import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { logger as honoLogger, logger } from 'hono/logger'
import { GPXParser } from './lib/gpx-parser'
import { DatabaseService } from './lib/database-service'
import { createLogger } from './lib/logger'
import { WeatherService } from './lib/weather'
import { AuthService, User } from './lib/auth'
import { EmailService } from './lib/email-service'
import { GpxDataResult } from './lib/cycling-database'

type Bindings = {
  DB: D1Database
  ASSETS: { fetch: any }
  
  // Weather API Keys
  WEATHER_API_KEY?: string // Legacy: OpenWeatherMap key (for backwards compatibility)
  WEATHER_PROVIDER?: 'openweathermap' | 'weatherapi' | 'weatherbit' | 'visualcrossing'
  OPENWEATHERMAP_API_KEY?: string
  WEATHERAPI_KEY?: string
  WEATHERBIT_KEY?: string
  VISUALCROSSING_KEY?: string
  
  // Google OAuth
  GOOGLE_CLIENT_ID?: string
  GOOGLE_CLIENT_SECRET?: string
  JWT_SECRET?: string
  REDIRECT_URI?: string
  
  // Email Configuration
  FROM_EMAIL?: string
  FROM_NAME?: string
  APP_URL?: string
  EMAIL_PROVIDER?: 'mailchannels' | 'resend' | 'gmail'
  RESEND_API_KEY?: string
  OVERPASS_API_KEY?: string
  GMAIL_USER?: string
  GOOGLE_REFRESH_TOKEN?: string
}

// Styles for pages rendered here. Keep versions in step with web/*.html.
const FRONTEND_HEAD = `<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/daisyui@5.8.3/daisyui.css" integrity="sha384-eKV1g4TuJg6HKh6NpeD4nBYsDSSw7LCI34rU2Cw/GuaGpvg9T3yOBNIWqlTjGdKM" crossorigin="anonymous">
        <script src="https://cdn.jsdelivr.net/npm/@tailwindcss/browser@4.3.5/dist/index.global.js" integrity="sha384-t+qLIxS5zM/KF99/doWY+dxTsavdvgayaZt8A9ntLsUjEkiXzYl5M3Ij8zVFPL9j" crossorigin="anonymous"></script>
        <style type="text/tailwindcss">
            /* Lets Tailwind build utilities such as to-primary/80 from daisyUI's theme colors. */
            @theme reference inline {
                --color-primary: var(--color-primary);
                --color-primary-content: var(--color-primary-content);
                --color-secondary: var(--color-secondary);
                --color-secondary-content: var(--color-secondary-content);
                --color-accent: var(--color-accent);
                --color-accent-content: var(--color-accent-content);
                --color-neutral: var(--color-neutral);
                --color-neutral-content: var(--color-neutral-content);
                --color-base-100: var(--color-base-100);
                --color-base-200: var(--color-base-200);
                --color-base-300: var(--color-base-300);
                --color-base-content: var(--color-base-content);
                --color-info: var(--color-info);
                --color-info-content: var(--color-info-content);
                --color-success: var(--color-success);
                --color-success-content: var(--color-success-content);
                --color-warning: var(--color-warning);
                --color-warning-content: var(--color-warning-content);
                --color-error: var(--color-error);
                --color-error-content: var(--color-error-content);
            }
        </style>
        <link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/@fortawesome/fontawesome-free@7.3.1/css/all.min.css" integrity="sha384-qrALq7+6jBOZIQsNnT6xGkMDru64qD6uTlDra39xrt2SoXl4pO3FX6Roz/RpR/BS" crossorigin="anonymous">`

const app = new Hono<{ Bindings: Bindings; Variables: { user: User } }>()

// Enable logging
// Query strings are dropped: they carry OAuth codes and invitation tokens.
app.use('/*', honoLogger((line, ...rest) => console.log(line.replace(/\?\S*/, ''), ...rest)))

// Enable CORS
app.use('/*', cors())

// Initialize services
const gpxParser = new GPXParser()

// Helper function to create WeatherService with proper configuration
// Reads weather_provider from database (if present), API keys always from environment
async function createWeatherService(env: Bindings, db?: D1Database): Promise<WeatherService> {
  const log = createLogger('WeatherService:Factory')
  
  // API keys always come from environment variables
  const apiKeys = {
    openweathermap: env.OPENWEATHERMAP_API_KEY || env.WEATHER_API_KEY,
    weatherapi: env.WEATHERAPI_KEY,
    weatherbit: env.WEATHERBIT_KEY,
    visualcrossing: env.VISUALCROSSING_KEY
  }
  
  // Provider selection priority:
  // 1. Database configuration (weather_provider key)
  // 2. Environment variable (WEATHER_PROVIDER)
  // 3. Default to 'openweathermap'
  let provider: string = env.WEATHER_PROVIDER || 'openweathermap'
  
  // Try to get provider from database configuration if available
  if (db) {
    try {     
      const dbService = new DatabaseService(db)
      await dbService.initialize()
      
      // Get weather provider from database config
      const providerConfig = await dbService.getConfig('weather_provider')      
      if (providerConfig) {
        const dbProvider = providerConfig.toLowerCase().trim()        
        // Validate provider is one of the supported types
        const validProviders = ['openweathermap', 'weatherapi', 'weatherbit', 'visualcrossing']
        if (validProviders.includes(dbProvider)) {
          provider = dbProvider
          log.info(`Using weather provider from database: ${provider}`)
        } else {
          log.warn(`Invalid provider in database: ${dbProvider}, using ${provider}`)
        }
      }
    } catch (error) {
      log.warn('Could not read weather provider from database, using environment/default:', error)
    }
  }
  
  // Use OpenWeatherMap key for geocoding (it's free and reliable)
  const geocodingApiKey = apiKeys.openweathermap
  
  // Log selected configuration
  log.info(`Weather service configured with provider: ${provider}`)
  
  // Backwards compatibility: if only WEATHER_API_KEY is provided, use simple constructor
  if (env.WEATHER_API_KEY && !apiKeys.openweathermap) {
    return new WeatherService(env.WEATHER_API_KEY)
  }
  
  return new WeatherService({
    provider: provider as any,
    apiKeys,
    geocodingApiKey
  })
}

// Static files in web/ are served by Workers static assets (see "assets" in wrangler.jsonc)
// before requests reach this Worker, so they need no routes here.

// API Routes
app.get('/api/dashboard', requireAuth, async (c) => {
  try {
    const user = c.get('user') as User
    const userId = user?.id || null
    
    const dbService = new DatabaseService(c.env.DB)
    await dbService.initialize()
    
    const globalStats = await dbService.getGlobalStatistics(userId)
    const recentRides = await dbService.getRecentRides(5, userId)
    const chartData = await dbService.getChartData(user.id)
    const monthlyData = await dbService.getMonthlySummary(user.id)
    const trends = await dbService.getPerformanceTrends(user.id)
    
    return c.json({
      statistics: globalStats,
      recentRides,
      chartData,
      monthlyData,
      trends
    })
  } catch (error) {
    const log = createLogger('API:Dashboard')
    log.error('Error getting dashboard data:', error)
    return c.json({ error: (error as Error).message }, 500)
  }
})

app.get('/api/rides', requireAuth, async (c) => {
  try {
    const user = c.get('user') as User
    const userId = user?.id || null
    
    const dbService = new DatabaseService(c.env.DB)
    await dbService.initialize()
    
    const limit = parseInt(c.req.query('limit') || '10')
    const rides = await dbService.getRecentRides(limit, userId)
    return c.json(rides)
  } catch (error) {
    return c.json({ error: (error as Error).message }, 500)
  }
})

app.get('/api/chart-data', requireAuth, async (c) => {
  try {
    const dbService = new DatabaseService(c.env.DB)
    await dbService.initialize()
    
    const startDate = c.req.query('startDate')
    const endDate = c.req.query('endDate')
    const chartData = await dbService.getChartData(c.get('user').id, startDate, endDate)
    return c.json(chartData)
  } catch (error) {
    return c.json({ error: (error as Error).message }, 500)
  }
})

// GPX Upload endpoint
app.post('/upload', requireAuth, async (c) => {
  try {
    const userId = c.get('user').id
    const formData = await c.req.formData()
    const file = formData.get('gpxFile') as File
    
    if (!file) {
      return c.html(`
        <div class="alert alert-error">
          <i class="fas fa-exclamation-triangle mr-2"></i>
          <span>No file uploaded or invalid file type</span>
        </div>
      `, 400)
    }

    const fileName = file.name
    const fileContent = await file.text()
    
    // Initialize database service
    const dbService = new DatabaseService(c.env.DB)
    await dbService.initialize()
    
    // Check for duplicates
    const log = createLogger('Upload')
    log.info(`🔍 Checking for duplicate: ${fileName}`)
    const duplicateCheck = await dbService.checkDuplicateByFilename(fileName, userId)
    if (duplicateCheck) {
      log.warn('❌ Duplicate file detected by filename:', fileName)
      const errorMessage = `File "${fileName}" already exists in the database (uploaded on ${new Date(duplicateCheck.ride_date).toLocaleDateString('en-GB')}).`
      
      return c.html(`
        <div class="alert alert-warning">
          <i class="fas fa-exclamation-triangle mr-2"></i>
          <span>${errorMessage}</span>
        </div>
      `, 409)
    }
    const { riderWeight, cyclingType } = await dbService.getRider(userId)
    // Parse the GPX file from text content
    log.info('📋 Parsing GPX file:', fileName)
    const xmlData = await gpxParser.parseFromText(fileContent)
    
    // Initialize weather service with database config
    const weatherService = await createWeatherService(c.env, c.env.DB)
    
    // The terrain comes later, from /api/rides/:rideId/terrain, because it is slow
    const data = await gpxParser.extractCyclingData(xmlData, riderWeight, weatherService, cyclingType)
    log.info('✅ GPX file parsed successfully')
    
    // Do a content-based duplicate check
    const gpxDataForCheck = {
      distance: data.summary.distance,
      duration: data.summary.totalTime / 60, // Convert seconds to minutes
      startTime: data.summary.startTime
    }
    const contentDuplicateCheck = await dbService.checkForDuplicate(fileName, gpxDataForCheck, userId)
    
    if (contentDuplicateCheck.isDuplicate) {
      log.warn(`❌ Duplicate content detected: ${contentDuplicateCheck.type}`)
      const errorMessage = `A ride with similar content already exists: "${contentDuplicateCheck.existing.gpx_filename}" (${contentDuplicateCheck.existing.distance}km, ${Math.round(contentDuplicateCheck.existing.duration)} minutes).`
      
      return c.html(`
        <div class="alert alert-warning">
          <i class="fas fa-exclamation-triangle mr-2"></i>
          <span>${errorMessage}</span>
        </div>
      `, 409)
    }
    
    // Save to database
    log.info('💾 Saving to database...')
    const rideId = await dbService.saveGPXAnalysis(data, fileName, riderWeight, fileContent, userId)
    log.info(`✅ Saved ride analysis to database with ID: ${rideId} for user ${userId}`)
    
    const fileSize = (file.size / 1024).toFixed(1)
    return c.html(generateUploadResponse(data, fileName, fileSize, rideId))
    
  } catch (error) {
    const log = createLogger('Upload')
    log.error('Upload error:', error)
    return c.html(`
      <div class="alert alert-error">
        <i class="fas fa-exclamation-triangle mr-2"></i>
        <span>Error processing file: ${(error as Error).message}</span>
      </div>
    `, 500)
  }
})

// API endpoint for CLI integration
app.post('/api/analyze', requireAuth, async (c) => {
  const log = createLogger('API:Analyze')
  try {
    const formData = await c.req.formData()
    const file = formData.get('gpxFile') as File

    
    log.debug(`Received file: ${file ? file.name : 'none'}`) 
    
    const skipSaveToDB = c.req.query('skipSaveToDB') != null

    if (!file) {
      return c.json({ error: 'No file uploaded' }, 400)
    }
    
    const fileContent = await file.text()
    const xmlData = await gpxParser.parseFromText(fileContent) 
    
    // Initialize database service for config
    const dbService = new DatabaseService(c.env.DB)
    await dbService.initialize()
    
    // Initialize weather service with database config
    const weatherService = await createWeatherService(c.env, c.env.DB)
    
    const userId = c.get('user').id
    const { riderWeight, cyclingType } = await dbService.getRider(userId)
    const data = await gpxParser.extractCyclingData(xmlData, riderWeight, weatherService, cyclingType)
    
    if(!skipSaveToDB) 
      try {
       // Save to database (dbService already initialized above)
        await dbService.saveGPXAnalysis(data, file.name, riderWeight, fileContent, userId)
      } catch (dbError) {        
        log.warn('Failed to save to database:', dbError)
      }
    return c.json(data)
  } catch (error) {
    log.error('Error analyzing GPX file:', error) 
    return c.json({ error: (error as Error).message }, 500)
  }
})

// Data filtering endpoint
app.get('/filter-data', requireAuth, async (c) => {
  const startDate = c.req.query('startDate')
  const endDate = c.req.query('endDate')
  
  if (!startDate || !endDate) {
    return c.html(`
      <div class="alert alert-warning">
        <i class="fas fa-exclamation-triangle mr-2"></i>
        <span>Please select both start and end dates</span>
      </div>
    `, 400)
  }
  
  try {
    const user = c.get('user') as User
    const userId = user?.id || null
    
    const dbService = new DatabaseService(c.env.DB)
    await dbService.initialize()
    
    const filteredData = await dbService.getRidesInDateRange(startDate, endDate, undefined, userId)
    return c.html(generateFilteredDataFromDB(filteredData, startDate, endDate))
  } catch (error) {
    const log = createLogger('Filter')
    log.error('Error filtering data:', (error as Error).message)
    // Fallback to mock data
    const mockData = generateFilteredData(startDate, endDate)
    return c.html(mockData)
  }
})

// Database management routes
app.get('/api/database/overview', requireAuth, requireAdmin, async (c) => {
  try {
    const dbService = new DatabaseService(c.env.DB)    
    await dbService.initialize()
    
    const stats = await dbService.getGlobalStatistics()
    
    return c.json({
      totalRides: stats.totalRides || 0,
      databaseSize: await dbService.getDatabaseSize(),
      lastModified: await dbService.getLastModified()
    })
  } catch (error) {
    const log = createLogger('API:Database')
    log.error('Error getting database overview:', error)
    return c.json({ error: (error as Error).message }, 500)
  }
})

// Database table API endpoints
app.get('/api/database/table/:tableName', requireAuth, requireAdmin, async (c) => {
  try {
    const tableName = c.req.param('tableName')
    
    // Table validation is handled in DatabaseService.getTableData()
    const dbService = new DatabaseService(c.env.DB)
    await dbService.initialize()
    
    const data = await dbService.getTableData(tableName)
    return c.json(data)
  } catch (error) {
    const log = createLogger('API:Database:Table')
    log.error('Error getting table data:', error)
    return c.json({ error: (error as Error).message }, 500)
  }
})

app.put('/api/database/table/:tableName/:recordId', requireAuth, requireAdmin, async (c) => {
  try {
    const tableName = c.req.param('tableName')
    const recordId = c.req.param('recordId')
    const updateData = await c.req.json<any>()
    
    const dbService = new DatabaseService(c.env.DB)
    await dbService.initialize()
    
    const result = await dbService.updateRecord(tableName, recordId, updateData)
    return c.json({ success: true, changes: result.changes })
  } catch (error) {
    const log = createLogger('API:Database:Update')
    log.error('Error updating record:', error)
    return c.json({ error: (error as Error).message }, 500)
  }
})

app.delete('/api/database/table/:tableName/:recordId', requireAuth, requireAdmin, async (c) => {
  try {
    const tableName = c.req.param('tableName')
    const recordId = c.req.param('recordId')
    
    const dbService = new DatabaseService(c.env.DB)
    await dbService.initialize()
    
    const result = await dbService.deleteRecord(tableName, recordId)
    return c.json({ success: true, changes: result.changes })
  } catch (error) {
    const log = createLogger('API:Database:Delete')
    log.error('Error deleting record:', error)
    return c.json({ error: (error as Error).message }, 500)
  }
})

// Additional database management endpoints
app.post('/api/database/query', requireAuth, requireAdmin, async (c) => {
  try {
    const { query } = await c.req.json<any>()
    
    if (!query) {
      return c.json({ error: 'Query is required' }, 400)
    }
    
    // Basic safety check - prevent certain dangerous operations
    const lowerQuery = query.toLowerCase().trim()
    if (lowerQuery.includes('drop table') || lowerQuery.includes('drop database')) {
      return c.json({ error: 'DROP operations are not allowed' }, 400)
    }
    
    const dbService = new DatabaseService(c.env.DB)
    await dbService.initialize()
    
    const result = await dbService.executeQuery(query)
    return c.json(result)
  } catch (error) {
    const log = createLogger('API:Database:Query')
    log.error('Error executing query:', error)
    return c.json({ error: (error as Error).message }, 500)
  }
})

app.get('/api/database/export/:tableName', requireAuth, requireAdmin, async (c) => {
  try {
    const tableName = c.req.param('tableName')
    
    const dbService = new DatabaseService(c.env.DB)
    await dbService.initialize()
    
    const csv = await dbService.exportTableToCsv(tableName)
    
    return c.text(csv, 200, {
      'Content-Type': 'text/csv',
      'Content-Disposition': `attachment; filename="${tableName}_export.csv"`
    })
  } catch (error) {
    const log = createLogger('API:Database:Export')
    log.error('Error exporting table:', error)
    return c.json({ error: (error as Error).message }, 500)
  }
})

app.post('/api/database/cleanup', requireAuth, requireAdmin, async (c) => {
  try {
    const dbService = new DatabaseService(c.env.DB)
    await dbService.initialize()
    
    const result = await dbService.cleanupOrphanedRecords()
    return c.json({ deletedRecords: result.changes || 0 })
  } catch (error) {
    const log = createLogger('API:Database:Cleanup')
    log.error('Error during cleanup:', error)
    return c.json({ error: (error as Error).message }, 500)
  }
})

app.post('/api/database/optimize', requireAuth, requireAdmin, async (c) => {
  try {
    const dbService = new DatabaseService(c.env.DB)
    await dbService.initialize()
    
    await dbService.optimizeDatabase()
    return c.json({ success: true, message: 'Database optimized successfully' })
  } catch (error) {
    const log = createLogger('API:Database:Optimize')
    log.error('Error optimizing database:', error)
    return c.json({ error: (error as Error).message }, 500)
  }
})

app.post('/api/database/backup', requireAuth, requireAdmin, async (c) => {
  try {
    const dbService = new DatabaseService(c.env.DB)
    await dbService.initialize()
    
    const backupPath = await dbService.createBackup()
    
    // For Cloudflare Workers, we can't serve files directly
    // This would need to be handled differently in the cloud environment
    return c.json({ 
      success: true, 
      message: 'Backup created successfully',
      path: backupPath
    })
  } catch (error) {
    const log = createLogger('API:Database:Backup')
    log.error('Error creating backup:', error)
    return c.json({ error: (error as Error).message }, 500)
  }
})

app.get('/api/database/info', requireAuth, requireAdmin, async (c) => {
  try {
    const dbService = new DatabaseService(c.env.DB)
    await dbService.initialize()
    
    const info = await dbService.getDatabaseInfo()
    return c.json(info)
  } catch (error) {
    const log = createLogger('API:Database:Info')
    log.error('Error getting database info:', error)
    return c.json({ error: (error as Error).message }, 500)
  }
})

app.get('/api/database/initializeDefaultConfig', requireAuth, requireAdmin, async (c) => {
  try {
    const dbService = new DatabaseService(c.env.DB)
    await dbService.initialize()
    
    const defaults = await dbService.initializeDefaultConfig()
    return c.json(defaults)
  } catch (error) {
    const log = createLogger('API:Database:initializeDefaultConfig')
    log.error('Error getting database initializeDefaultConfig:', error)
    return c.json({ error: (error as Error).message }, 500)
  }
})

app.get('/api/database/initialize', requireAuth, requireAdmin, async (c) => {
  try {
    const dbService = new DatabaseService(c.env.DB)
    await dbService.initialize(true) // Force re-initialization
    
    const info = await dbService.getDatabaseInfo()
    return c.json(info)
  } catch (error) {
    const log = createLogger('API:Database:initialize')
    log.error('Error getting database initialize:', error)
    return c.json({ error: (error as Error).message }, 500)
  }
})

// Check for potential duplicates endpoint
app.post('/api/check-duplicate', requireAuth, async (c) => {
  try {
    const { filename } = await c.req.json<any>()
    
    if (!filename) {
      return c.json({ error: 'Filename is required' }, 400)
    }
    
    const dbService = new DatabaseService(c.env.DB)
    await dbService.initialize()
    
    const duplicate = await dbService.checkDuplicateByFilename(filename, c.get('user').id)
    return c.json({
      isDuplicate: !!duplicate,
      existing: duplicate || null
    })
  } catch (error) {
    const log = createLogger('API:CheckDuplicate')
    log.error('Error checking duplicate:', error)
    return c.json({ error: (error as Error).message }, 500)
  }
})

// Geocoding API endpoint
app.get('/api/geocode', async (c) => {
  const locationName = c.req.query('location')
  
  if (!locationName || locationName.length < 2) {
    return c.json({ error: 'Location parameter is required and must be at least 2 characters long' }, 400)
  }
  
  try {
    const log = createLogger('API:Geocode')
    //log.info(`🌍 Geocoding location: ${locationName}`)
    
    // Initialize weather service with database config
    const weatherService = await createWeatherService(c.env, c.env.DB)
    
    // Use the weather service to geocode the location
    const result = await weatherService.geocodeLocation(locationName)
    
    if (!result.success) {
      return c.json({ error: result.error }, 404)
    }
    
    return c.json(result)
  } catch (error) {
    const log = createLogger('API:Geocode')
    log.error('Error geocoding location:', error)
    return c.json({ error: `Geocoding failed: ${(error as Error).message}` }, 500)
  }
})

// Weather API endpoint
app.get('/api/weather', async (c) => {
  const lat = c.req.query('lat')
  const lon = c.req.query('lon')
  const location = c.req.query('location')
  
  if ((!lat || !lon) && !location) {
    return c.json({ error: 'Either coordinates (lat, lon) or location parameter is required' }, 400)
  }
  
  try {
    const log = createLogger('API:Weather')
    //log.info(`🌤️ Getting weather data for: ${location || `${lat},${lon}`}`)
    
    // Initialize weather service with database config
    const weatherService = await createWeatherService(c.env, c.env.DB)
    
    // Use the weather service to get weather data
    const result = await weatherService.getWeather({ lat, lon, location })
    
    if (!result.success) {
      return c.json({ error: result.error }, 400)
    }
    
    // Add provider information to the response
    const provider = weatherService.getProviderName()
    return c.json({ ...result, provider })
  } catch (error) {
    const log = createLogger('API:Weather')
    log.error('Error getting weather data:', error)
    return c.json({ error: `Weather API failed: ${(error as Error).message}` }, 500)
  }
})


// GPX download endpoint
app.get('/api/rides/:rideId/gpx', requireAuth, async (c) => {
  try {
    const rideId = parseInt(c.req.param('rideId'))
    
    if (isNaN(rideId)) {
      return c.json({ error: 'Invalid ride ID' }, 400)
    }
    
    const dbService = new DatabaseService(c.env.DB)
    await dbService.initialize()
    
    const gpxData = await dbService.getGpxData(rideId, c.get('user').id)
    
    if (!gpxData) {
      return c.json({ error: 'GPX data not found for this ride' }, 404)
    }
    
    // Get ride information for filename
    //const rides = await dbService.getRecentRides(1000) // Get all to find the specific one
    //const ride = rides.find(r => r.id === rideId)
    //const filename = ride?.filename || `ride_${rideId}.gpx`
    
    return c.text(gpxData.gpx_data || '', 200, {
      'Content-Type': 'application/gpx+xml',
      'Content-Disposition': `attachment; filename="${gpxData.gpx_filename}"` // Use original filename
    })
  } catch (error) {
    const log = createLogger('API:GPX:Download')
    log.error('Error downloading GPX file:', error)
    return c.json({ error: (error as Error).message }, 500)
  }
})

// Ride analysis endpoint
app.get('/api/rides/:rideId/analysis', requireAuth, async (c) => {
  const log = createLogger('API:Ride:Analysis')
  try {
    const rideId = parseInt(c.req.param('rideId'))
    
    if (isNaN(rideId)) {
      return c.json({ error: 'Invalid ride ID' }, 400)
    }
    
    const dbService = new DatabaseService(c.env.DB)
    await dbService.initialize()
    
    const gpxData = await dbService.getGpxData(rideId, c.get('user').id)
    
    if (!gpxData) {
      return c.json({ error: 'GPX data not found for this ride' }, 404)
    }
    
    // Re-analyze the GPX data to get comprehensive analysis
    const gpxParser = new GPXParser()
    const xmlData = await gpxParser.parseFromText(gpxData.gpx_data)
    const { riderWeight, cyclingType } = await dbService.getRider(c.get('user').id)
    
    // Initialize weather service with database config
    const weatherService = await createWeatherService(c.env, c.env.DB)
    
    const analysisData = await gpxParser.extractCyclingData(xmlData, riderWeight, weatherService, cyclingType)
    
    log.debug(`Re-analyzed data: ${JSON.stringify(gpxData.terrain_analysis)}`)

    analysisData.analysis.terrain = gpxParser.getTerrain(gpxData.terrain_analysis)
    //analysisData.analysis.terrain = gpxData.terrain_analysis
    // Get basic ride info from database
    //const rides = await dbService.getRecentRides(1000)
    //const rideInfo = rides.find(r => r.id === rideId)
    
    return c.json({
      rideId: rideId,
      rideInfo: gpxData.gpx_filename,
      analysis: analysisData
    })
  } catch (error) {    
    log.error('Error getting ride analysis:', error)
    return c.json({ error: (error as Error).message }, 500)
  }
})

// Second stage of an upload: work out the terrain, unless it is already saved
app.post('/api/rides/:rideId/terrain', requireAuth, async (c) => {
  const log = createLogger('API:Ride:Terrain')
  try {
    const rideId = parseInt(c.req.param('rideId'))
    if (isNaN(rideId)) return c.json({ error: 'Invalid ride ID' }, 400)

    const userId = c.get('user').id
    const dbService = new DatabaseService(c.env.DB)
    await dbService.initialize()

    const ride = await dbService.getGpxData(rideId, userId)
    if (!ride?.gpx_data) return c.json({ error: 'GPX data not found for this ride' }, 404)

    const saved = ride.terrain_analysis
    if (saved?.segments?.length) return c.json({ terrain: saved })

    const config = { ...await dbService.getTerrainConfig(), overpassApiKey: c.env.OVERPASS_API_KEY }
    if (!config.enabled) return c.json({ terrain: null })

    const gpxData = ride.gpx_data
    const analyze = async () => {
      const terrain = await gpxParser.analyzeTerrain(await gpxParser.parseFromText(gpxData), config)
      if (terrain) await dbService.saveTerrain(rideId, userId, terrain)
      return terrain
    }
    const work = analyze()
    c.executionCtx.waitUntil(work) // allows a little more time if the page is closed
    const terrain = await work
    return terrain ? c.json({ terrain }) : c.json({ error: 'The map service did not answer' }, 502)
  } catch (error) {
    log.error('Error analyzing terrain:', error)
    return c.json({ error: (error as Error).message }, 500)
  }
})

// Configuration API endpoints
app.get('/api/configuration', requireAuth, requireAdmin, async (c) => {
  
  try {    
    const dbService = new DatabaseService(c.env.DB)
    await dbService.initialize()
    
    const config = await dbService.getAllConfiguration()
    return c.json(config)
  } catch (error) {
    const log = createLogger('API:Config')
    log.error('Error getting configuration:', (error as Error).message)
    return c.json({ error: (error as Error).message }, 500)
  }
})

app.put('/api/configuration/:key', requireAuth, requireAdmin, async (c) => {
  try {
    const key = c.req.param('key')
    const { value, value_type } = await c.req.json<any>()
    
    if (!value && value !== false && value !== 0) {
      return c.json({ error: 'Value is required' }, 400)
    }
    
    const dbService = new DatabaseService(c.env.DB)
    await dbService.initialize()
    
    const result = await dbService.updateConfiguration(key, value, value_type)
    if (result.changes === 0) {
      return c.json({ error: 'Configuration key not found' }, 404)
    }
    
    return c.json({ success: true, message: 'Configuration updated successfully' })
  } catch (error) {
    const log = createLogger('API:Config:Update')
    log.error('Error updating configuration:', error)
    return c.json({ error: (error as Error).message }, 500)
  }
})

app.post('/api/configuration', requireAuth, requireAdmin, async (c) => {
  try {
    const { key, value, value_type, description, category } = await c.req.json<any>()
    
    if (!key || (!value && value !== false && value !== 0)) {
      return c.json({ error: 'Key and value are required' }, 400)
    }
    
    const dbService = new DatabaseService(c.env.DB)
    await dbService.initialize()
    
    await dbService.addConfiguration(key, value, value_type || 'string', description || '', category || 'general')
    return c.json({ success: true, message: 'Configuration added successfully' })
  } catch (error) {
    const log = createLogger('API:Config:Add')
    log.error('Error adding configuration:', error)
    return c.json({ error: (error as Error).message }, 500)
  }
})

app.delete('/api/configuration/:key', requireAuth, requireAdmin, async (c) => {
  try {
    const key = c.req.param('key')
    
    const dbService = new DatabaseService(c.env.DB)
    await dbService.initialize()
    
    const result = await dbService.deleteConfiguration(key)
    
    if (result.changes === 0) {
      return c.json({ error: 'Configuration key not found' }, 404)
    }
    
    return c.json({ success: true, message: 'Configuration deleted successfully' })
  } catch (error) {
    const log = createLogger('API:Config:Delete')
    log.error('Error deleting configuration:', error)
    return c.json({ error: (error as Error).message }, 500)
  }
})

// ============= PROFILE API ROUTES =============

// Get user profile
app.get('/api/profile', requireAuth, async (c) => {
  try {
    const user = c.get('user') as User
    const userId = user?.id
    
    if (!userId) {
      return c.json({ error: 'User not authenticated' }, 401)
    }
    
    const dbService = new DatabaseService(c.env.DB)
    await dbService.initialize()
    
    const profile = await dbService.getProfile(userId)
    
    if (!profile) {
      // Return empty profile if not exists yet
      return c.json({
        user_id: userId,
        nickname: null,
        weight: null,
        cycling_type: null
      })
    }
    
    return c.json(profile)
  } catch (error) {
    const log = createLogger('API:Profile:Get')
    log.error('Error getting profile:', error)
    return c.json({ error: (error as Error).message }, 500)
  }
})

// Update user profile
app.put('/api/profile', requireAuth, async (c) => {
  try {
    const user = c.get('user') as User
    const userId = user?.id
    
    if (!userId) {
      return c.json({ error: 'User not authenticated' }, 401)
    }
    
    const { nickname, weight, cycling_type } = await c.req.json<any>()
    
    const dbService = new DatabaseService(c.env.DB)
    await dbService.initialize()
    
    // Update or create profile
    const success = await dbService.updateProfile(
      userId,
      nickname,
      weight ? parseFloat(weight) : undefined,
      cycling_type
    )
    
    if (!success) {
      return c.json({ error: 'Failed to update profile' }, 500)
    }
    
    // Get updated profile
    const updatedProfile = await dbService.getProfile(userId)
    
    return c.json({
      success: true,
      message: 'Profile updated successfully',
      profile: updatedProfile
    })
  } catch (error) {
    const log = createLogger('API:Profile:Update')
    log.error('Error updating profile:', error)
    return c.json({ error: (error as Error).message }, 500)
  }
})

// ============= AUTHENTICATION ROUTES =============

// Authentication middleware
async function requireAuth(c: any, next: Function) {
  const log = createLogger('Auth:Middleware')
  try {
    const authService = createAuthService(c.env, c.req.url)
    const sessionId = authService.extractSessionFromCookie(c.req.header('Cookie'))
    const user = await authService.validateSession(sessionId)
   
    log.info(`Authenticated user: ${user ? user.id : 'none'}`)
   
    if (!user) {
      return c.redirect('/login')
    }
    
    c.set('user', user)
    await next()
  } catch (error) {    
    log.error('Authentication error:', error)
    return c.redirect('/login')
  }
}

// Admin middleware
async function requireAdmin(c: any, next: Function) {
  const user = c.get('user')
  if (!user || !user.is_admin) {
    return c.json({ error: 'Admin access required' }, 403)
  }
  await next()
}

// Create auth service helper
function createAuthService(env: Bindings, requestUrl?: string): AuthService {
  const log = createLogger('Auth:Service')
  // Determine redirect URI from environment variable or request URL
  let redirectUri = env.REDIRECT_URI || ''
  log.info(`Using redirect URI: ${redirectUri}`)
  // If no explicit redirect URI is set, construct from request URL
  if (!redirectUri && requestUrl) {
    const url = new URL(requestUrl)
    redirectUri = `${url.protocol}//${url.host}/auth/callback`
  }
  
  // Fallback for local development
  if (!redirectUri) {
    redirectUri = 'http://localhost:8787/auth/callback'
  }
  
  const config = {
    google_client_id: env.GOOGLE_CLIENT_ID || '',
    google_client_secret: env.GOOGLE_CLIENT_SECRET || '',
    redirect_uri: redirectUri,
    jwt_secret: env.JWT_SECRET || 'default-secret'
  }
  
  // Create DatabaseService for user operations
  const dbService = new DatabaseService(env.DB)
  
  return new AuthService(env.DB, config, dbService)
}

// Login page
app.get('/login', (c) => {
  const authService = createAuthService(c.env, c.req.url)
  const googleAuthUrl = authService.getGoogleAuthUrl()
  
  return c.html(`
    <!DOCTYPE html>
    <html lang="en" data-theme="light">
    <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Login - Cycling Calories Calculator</title>
        ${FRONTEND_HEAD}
    </head>
    <body class="bg-base-200 min-h-screen flex items-center justify-center">
        <div class="card w-96 bg-base-100 shadow-xl">
            <div class="card-body items-center text-center">
                <i class="fas fa-bicycle text-6xl text-primary mb-4"></i>
                <h2 class="card-title text-2xl mb-2">Welcome Back!</h2>
                <p class="text-base-content/70 mb-6">Sign in to access your cycling analytics</p>
                
                <div class="card-actions justify-center w-full">
                    <a href="${googleAuthUrl}" class="btn btn-primary btn-wide">
                        <i class="fa-brands fa-google mr-2"></i>
                        Sign in with Google
                    </a>
                </div>
                
                <div class="text-sm text-base-content/50 mt-4">
                    <p>We use Google OAuth for secure authentication.</p>
                    <p>No passwords stored on our servers.</p>
                </div>
            </div>
        </div>
    </body>
    </html>
  `)
})

// OAuth callback
app.get('/auth/callback', async (c) => {
  const log = createLogger('Auth:Callback')
  try {
    const code = c.req.query('code')
    const error = c.req.query('error')
    
    log.info(`OAuth callback received. Code: ${code ? 'present' : 'missing'}, Error: ${error}`)

    if (error) {
      log.error('OAuth error:', error)
      return c.redirect('/login?error=oauth_failed')
    }
    
    if (!code) {
      log.error('No authorization code received')
      return c.redirect('/login?error=no_code')
    }
    
    const authService = createAuthService(c.env, c.req.url)
    
    // Exchange code for token
    const accessToken = await authService.exchangeCodeForToken(code)
    
    // Get user info from Google
    const googleUser = await authService.getGoogleUserInfo(accessToken)
    
    // Initialize database service to check if user exists
    const dbService = new DatabaseService(c.env.DB)
    await dbService.initialize()
    
    // Find user in database (do NOT create if not exists)
    let user = await dbService.findUserByGoogleIdOrEmail(googleUser.id, googleUser.email)
    
    if (!user) {
      // User not found - check if they have a pending invitation
      const pendingInvitation = await dbService.findPendingInvitation(googleUser.email)
      
      if (pendingInvitation && !dbService.isInvitationExpired(pendingInvitation.expires_at)) {
        // User has valid pending invitation - create their account
        log.info(`Creating account for invited user: ${googleUser.email}`)
        user = await dbService.createUserFromGoogleData(googleUser)
        
        // Set admin role if invitation specifies it
        if (pendingInvitation.role === 'admin') {
          await dbService.updateUserRole(user.id, true)
          log.info(`Granted admin role to new user ${user.id}`)
        }
        
        // Mark invitation as accepted
        await dbService.acceptInvitation(pendingInvitation.id)
        log.info(`✅ Invitation auto-accepted for ${googleUser.email} during first login`)
      } else {
        // No valid invitation found - show invitation required page
        log.warn(`Login attempt by non-invited user: ${googleUser.email}`)
        return c.html(`
        <!DOCTYPE html>
        <html lang="en" data-theme="light">
        <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <title>Invitation Required - Cycling Calories Calculator</title>
            ${FRONTEND_HEAD}
        </head>
        <body class="bg-base-200 min-h-screen flex items-center justify-center">
            <div class="card w-96 bg-base-100 shadow-xl">
                <div class="card-body items-center text-center">
                    <i class="fas fa-envelope text-6xl text-warning mb-4"></i>
                    <h2 class="card-title text-2xl mb-2">Invitation Required</h2>
                    <p class="text-base-content/70 mb-2">Your Google account <strong>${googleUser.email}</strong> is not registered with this application.</p>
                    <p class="text-base-content/70 mb-6">This application is invite-only. Please contact an administrator to request access.</p>
                    
                    <div class="alert alert-info mb-4">
                        <i class="fas fa-info-circle"></i>
                        <div class="text-left">
                            <p class="font-semibold">How to get access:</p>
                            <ol class="list-decimal list-inside mt-2 space-y-1">
                                <li>Contact an administrator</li>
                                <li>Request an invitation for <strong>${googleUser.email}</strong></li>
                                <li>Check your email for the invitation link</li>
                                <li>Click the link to accept and gain access</li>
                            </ol>
                        </div>
                    </div>
                    
                    <div class="divider">Authentication Details</div>
                    
                    <div class="w-full bg-base-200 rounded-lg p-4 mb-4">
                        <div class="flex items-center gap-3">
                            ${googleUser.picture ? `<img src="${googleUser.picture}" alt="${googleUser.name}" class="w-12 h-12 rounded-full" />` : '<i class="fas fa-user-circle text-4xl text-base-content/50"></i>'}
                            <div class="text-left">
                                <p class="font-semibold">${googleUser.name}</p>
                                <p class="text-sm text-base-content/70">${googleUser.email}</p>
                            </div>
                        </div>
                    </div>
                    
                    <div class="card-actions flex-col w-full gap-2">
                        <a href="/login" class="btn btn-primary btn-wide">
                            <i class="fas fa-arrow-left mr-2"></i>
                            Back to Login
                        </a>
                        <a href="mailto:admin@example.com?subject=Access Request for Cycling Calories Calculator&body=Hello,%0D%0A%0D%0AI would like to request access to the Cycling Calories Calculator.%0D%0A%0D%0AMy email: ${googleUser.email}%0D%0AMy name: ${googleUser.name}%0D%0A%0D%0AThank you!" class="btn btn-ghost btn-sm">
                            <i class="fas fa-envelope mr-2"></i>
                            Contact Administrator
                        </a>
                    </div>
                </div>
            </div>
        </body>
        </html>
      `, 403)
      }
    }
    
    // User found (or was just created from invitation) - update last login and create session
    await dbService.updateUserLastLogin(user.id)
    
    // Create session
    const sessionId = await authService.createSession(user.id)
    
    // Set cookie and redirect
    const response = c.redirect('/')
    response.headers.set('Set-Cookie', authService.createSessionCookie(sessionId))
    
    log.info(`User ${user.email} authenticated successfully`)
    return response
  } catch (error) {
    log.error('OAuth callback error:', error)
    return c.redirect('/login?error=auth_failed')
  }
})

// Logout
app.post('/auth/logout', async (c) => {
  try {
    const authService = createAuthService(c.env, c.req.url)
    const sessionId = authService.extractSessionFromCookie(c.req.header('Cookie'))
    
    if (sessionId) {
      await authService.deleteSession(sessionId)
    }
    
    const response = c.redirect('/login')
    response.headers.set('Set-Cookie', authService.createLogoutCookie())
    return response
  } catch (error) {
    const log = createLogger('Auth:Logout')
    log.error('Logout error:', error)
    return c.redirect('/login')
  }
})

// Current user info API
app.get('/api/auth/user', async (c) => {
  try {
    const authService = createAuthService(c.env, c.req.url)
    const sessionId = authService.extractSessionFromCookie(c.req.header('Cookie'))
    const user = await authService.validateSession(sessionId)
    
    if (!user) {
      return c.json({ authenticated: false })
    }
    
    return c.json({ 
      authenticated: true, 
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        picture: user.picture,
        is_admin: user.is_admin
      }
    })
  } catch (error) {
    return c.json({ authenticated: false })
  }
})

// Helper functions
function generateUploadResponse(data: any, fileName: string, fileSize: string, rideId: number): string {
  const summary = data.summary
  const calories = data.analysis.caloriesBurned.estimated
  
  return `
    <div class="alert alert-success mb-4">
      <i class="fas fa-check-circle mr-2"></i>
      <span>GPX file "${fileName}" (${fileSize}KB) processed successfully!</span>
    </div>
    
    <div class="stats stats-vertical lg:stats-horizontal shadow-sm">
      <div class="stat bg-primary/10">
        <div class="stat-figure text-primary">
          <i class="fas fa-route text-2xl"></i>
        </div>
        <div class="stat-title">Distance</div>
        <div class="stat-value text-primary">${summary.distance.toFixed(1)} km</div>
        <div class="stat-desc">Total distance covered</div>
      </div>
      
      <div class="stat bg-secondary/10">
        <div class="stat-figure text-secondary">
          <i class="fas fa-fire text-2xl"></i>
        </div>
        <div class="stat-title">Calories</div>
        <div class="stat-value text-secondary">${calories}</div>
        <div class="stat-desc">Estimated calories burned</div>
      </div>
      
      <div class="stat bg-accent/10">
        <div class="stat-figure text-accent">
          <i class="fas fa-clock text-2xl"></i>
        </div>
        <div class="stat-title">Duration</div>
        <div class="stat-value text-accent">${formatTime(summary.totalTime)}</div>
        <div class="stat-desc">Total riding time</div>
      </div>
      
      <div class="stat bg-info/10">
        <div class="stat-figure text-info">
          <i class="fas fa-tachometer-alt text-2xl"></i>
        </div>
        <div class="stat-title">Avg Speed</div>
        <div class="stat-value text-info">${summary.avgSpeed.toFixed(1)} km/h</div>
        <div class="stat-desc">Average speed</div>
      </div>
    </div>
    <p id="uploadTerrainStatus" data-ride-id="${rideId}" class="text-sm text-base-content/70 mt-4"></p>
  `
}

function formatTime(seconds: number): string {
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  return hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`
}

function generateFilteredData(startDate: string, endDate: string): string {
  const start = new Date(startDate)
  const end = new Date(endDate)
  const daysDiff = Math.ceil((end.getTime() - start.getTime()) / (1000 * 60 * 60 * 24))
  
  const totalCalories = Math.floor(Math.random() * daysDiff * 500 + daysDiff * 200)
  const totalDistance = Math.floor(Math.random() * daysDiff * 30 + daysDiff * 10)
  const totalTime = (Math.random() * daysDiff * 2 + daysDiff * 0.5).toFixed(1)
  const avgSpeed = (totalDistance / parseFloat(totalTime)).toFixed(1)
  
  return `
    <div class="alert alert-info mb-6">
      <i class="fas fa-info-circle mr-2"></i>
      <span>Showing mock data from ${start.toLocaleDateString('en-GB')} to ${end.toLocaleDateString('en-GB')} (${daysDiff} days)</span>
    </div>
  `
}

function generateFilteredDataFromDB(filteredData: any, startDate: string, endDate: string): string {
    const start = new Date(startDate);
    const end = new Date(endDate);
    const daysDiff = Math.ceil((end - start) / (1000 * 60 * 60 * 24));
    
    const { summary } = filteredData;
    
    if (!summary || filteredData.rides.length === 0) {
        return `
            <div class="alert alert-info mb-6">
                <i class="fas fa-info-circle mr-2"></i>
                <span>No rides found from ${start.toLocaleDateString()} to ${end.toLocaleDateString()}</span>
            </div>
            
            <div class="text-center py-8">
                <i class="fas fa-bicycle text-6xl text-base-content/30 mb-4"></i>
                <p class="text-lg text-base-content/70">No cycling data available for the selected period</p>
                <p class="text-sm text-base-content/50">Upload some GPX files to see your progress!</p>
            </div>
        `;
    }
    
    return `
        <div class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
            <div class="stat bg-primary/10 rounded-lg">
                <div class="stat-figure text-primary">
                    <i class="fas fa-fire text-2xl"></i>
                </div>
                <div class="stat-title">Total Calories</div>
                <div class="stat-value text-primary">${parseInt(summary.totalCalories).toLocaleString()}</div>
                <div class="stat-desc">Burned in ${summary.count} ride${summary.count > 1 ? 's' : ''}</div>
            </div>
            
            <div class="stat bg-secondary/10 rounded-lg">
                <div class="stat-figure text-secondary">
                    <i class="fas fa-route text-2xl"></i>
                </div>
                <div class="stat-title">Total Distance</div>
                <div class="stat-value text-secondary">${summary.totalDistance} km</div>
                <div class="stat-desc">Kilometers covered</div>
            </div>
            
            <div class="stat bg-accent/10 rounded-lg">
                <div class="stat-figure text-accent">
                    <i class="fas fa-clock text-2xl"></i>
                </div>
                <div class="stat-title">Total Time</div>
                <div class="stat-value text-accent">${summary.totalTime}</div>
                <div class="stat-desc">Hours of cycling</div>
            </div>
            
            <div class="stat bg-info/10 rounded-lg">
                <div class="stat-figure text-info">
                    <i class="fas fa-tachometer-alt text-2xl"></i>
                </div>
                <div class="stat-title">Avg Speed</div>
                <div class="stat-value text-info">${summary.avgSpeed} km/h</div>
                <div class="stat-desc">Average speed</div>
            </div>
        </div>

        <div class="alert alert-success mb-6">
            <i class="fas fa-check-circle mr-2"></i>
            <span>Found ${summary.count} ride${summary.count > 1 ? 's' : ''} from ${start.toLocaleDateString()} to ${end.toLocaleDateString()}</span>
        </div>
        
        <!-- Recent Rides List -->
        <div class="card bg-base-50 mb-6">
            <div class="card-body">
                <h3 class="card-title mb-4">Rides in Selected Period</h3>
                <div class="overflow-x-auto">
                    <table class="table table-zebra w-full">
                        <thead>
                            <tr>
                                <th>Date</th>
                                <th>Distance</th>
                                <th>Duration</th>
                                <th>Calories</th>
                                <th>Avg Speed</th>
                                <th>Elevation</th>
                                <th>Analysis</th>
                            </tr>
                        </thead>
                        <tbody>
                            ${filteredData.rides.slice(0, 10).map(ride => `
                                <tr class="hover:bg-base-200 cursor-pointer transition-colors ride-row" 
                                    data-ride-id="${ride.id}" 
                                    onclick="console.log('Row clicked:', ${ride.id}); showRideAnalysis(${ride.id}, ${ride.filename ? `'${ride.filename}'` : 'null'})">
                                    <td>${ride.date}</td>
                                    <td>${ride.distance} km</td>
                                    <td>${ride.duration}</td>
                                    <td>${ride.calories} cal</td>
                                    <td>${ride.avgSpeed} km/h</td>
                                    <td>${ride.elevationGain} m</td>
                                    <td class="text-center">
                                        <i class="fas fa-chart-line text-primary hover:opacity-100 transition-opacity" title="View detailed analysis"></i>
                                    </td>
                                </tr>
                            `).join('')}
                        </tbody>
                    </table>
                </div>
                ${filteredData.rides.length > 10 ? `
                    <div class="text-center mt-4">
                        <span class="text-sm text-base-content/70">Showing 10 of ${filteredData.rides.length} rides</span>
                    </div>
                ` : ''}
            </div>
        </div>

        <div class="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <div class="card bg-base-50">
                <div class="card-body">
                    <h3 class="card-title">Calories Burned Over Time</h3>
                    <div class="chart-container">
                        <canvas id="caloriesChart"></canvas>
                    </div>
                </div>
            </div>
            
            <div class="card bg-base-50">
                <div class="card-body">
                    <h3 class="card-title">Distance Covered</h3>
                    <div class="chart-container">
                        <canvas id="distanceChart"></canvas>
                    </div>
                </div>
            </div>
        </div>
        
        <script>
            setTimeout(() => {
                if (typeof loadDatabaseChartData === 'function') {
                    // Load real data from database
                    fetch('/api/chart-data?startDate=${startDate}&endDate=${endDate}')
                        .then(response => response.json())
                        .then(data => loadDatabaseChartData(data))
                        .catch(() => {
                            // Fallback to sample data
                            if (typeof loadSampleChartData === 'function') {
                                loadSampleChartData();
                            }
                        });
                } else if (typeof loadSampleChartData === 'function') {
                    loadSampleChartData();
                }
            }, 100);
        </script>
    `;
}

// ============= INVITATION FUNCTIONS =============

/**
 * Generate a secure random token for invitations
 */
function generateInvitationToken(): string {
  const array = new Uint8Array(32)
  crypto.getRandomValues(array)
  return Array.from(array, byte => byte.toString(16).padStart(2, '0')).join('')
}

/**
 * Calculate expiration date (7 days from now)
 */
function getInvitationExpiration(): string {
  const date = new Date()
  date.setDate(date.getDate() + 7)
  return date.toISOString()
}

/**
 * Create email service helper
 */
function createEmailService(env: Bindings, requestUrl?: string): EmailService {
  const log = createLogger('EmailService')
  
  // Determine app URL from environment or request
  let appUrl = env.APP_URL || ''
  if (!appUrl && requestUrl) {
    const url = new URL(requestUrl)
    appUrl = `${url.protocol}//${url.host}`
  }
  
  // Fallback for local development
  if (!appUrl) {
    appUrl = 'http://localhost:8787'
  }
  
  // Determine email provider (default to resend)
  const provider = (env.EMAIL_PROVIDER || 'resend') as 'mailchannels' | 'resend' | 'gmail'
  
  const config = {
    from_email: env.FROM_EMAIL || 'noreply@haiku-zen.com',
    from_name: env.FROM_NAME || 'Cycling Calories Calculator',
    app_url: appUrl,
    provider: provider,
    resend_api_key: env.RESEND_API_KEY,
    // Gmail OAuth 2.0 configuration (uses existing Google OAuth credentials)
    google_client_id: env.GOOGLE_CLIENT_ID,
    google_client_secret: env.GOOGLE_CLIENT_SECRET,
    google_refresh_token: env.GOOGLE_REFRESH_TOKEN,
    gmail_user: env.GMAIL_USER || env.FROM_EMAIL
  }
  
  log.info(`Email service configured with provider: ${provider}`)
  
  return new EmailService(config)
}

// ============= ADMIN INVITATION ROUTES =============

// Send invitation endpoint
app.post('/api/admin/invitations', requireAuth, requireAdmin, async (c) => {
  const log = createLogger('API:Invitations')
  
  try {
    const user = c.get('user') as User
    const body = await c.req.json<any>()
    
    const { email, role, message } = body
    
    // Validate input
    if (!email || !email.trim()) {
      return c.json({ success: false, error: 'Email address is required' }, 400)
    }
    
    // Validate email format
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
    if (!emailRegex.test(email.trim())) {
      return c.json({ success: false, error: 'Invalid email address format' }, 400)
    }
    
    // Validate role
    const validRoles = ['user', 'admin']
    const invitationRole = role && validRoles.includes(role) ? role : 'user'
    
    log.info(`Admin ${user.email} (ID: ${user.id}) is inviting ${email} with role ${invitationRole}`)
    
    // Initialize database service
    const dbService = new DatabaseService(c.env.DB)
    await dbService.initialize()
    
    // Check if user already exists
    const existingUser = await dbService.findUserByEmail(email.trim())
    if (existingUser) {
      log.warn(`User with email ${email} already exists`)
      return c.json({ success: false, error: 'A user with this email address already exists' }, 409)
    }
    
    // Check for existing pending invitation
    const existingInvitation = await dbService.findPendingInvitation(email.trim())
    if (existingInvitation) {
      const expiresAt = new Date(existingInvitation.expires_at as string)
      if (expiresAt > new Date()) {
        log.warn(`Pending invitation already exists for ${email}`)
        return c.json({ 
          success: false, 
          error: 'An active invitation has already been sent to this email address' 
        }, 409)
      }
    }
    
    // Generate invitation token
    const token = generateInvitationToken()
    const expiresAt = getInvitationExpiration()
    
    // Store invitation in database
    const created = await dbService.createInvitation(
      email.trim(),
      token,
      invitationRole,
      message?.trim() || null,
      user.id,
      expiresAt
    )
    
    if (!created) {
      log.error('Failed to create invitation in database')
      return c.json({ success: false, error: 'Failed to create invitation' }, 500)
    }
    
    log.info('Invitation created')
    
    // Send invitation email
    const emailService = createEmailService(c.env, c.req.url)
    const emailSent = await emailService.sendInvitationEmail({
      to_email: email.trim(),
      to_name: email.split('@')[0],
      inviter_name: user.name,
      invitation_token: token,
      invitation_message: message?.trim(),
      role: invitationRole
    })
    
    if (!emailSent) {
      log.warn('Failed to send invitation email, but invitation was created')
      return c.json({ 
        success: true, 
        message: 'Invitation created, but email sending failed. Please check email configuration.',
        warning: true
      })
    }
    
    log.info(`✅ Invitation sent successfully to ${email}`)
    
    return c.json({ 
      success: true, 
      message: `Invitation sent successfully to ${email}` 
    })
    
  } catch (error) {
    log.error('Error sending invitation:', error)
    return c.json({ 
      success: false, 
      error: 'An error occurred while sending the invitation' 
    }, 500)
  }
})

// Get all invitations (admin only)
app.get('/api/admin/invitations', requireAuth, requireAdmin, async (c) => {
  const log = createLogger('API:Invitations:List')
  
  try {
    const dbService = new DatabaseService(c.env.DB)
    await dbService.initialize()
    
    const invitations = await dbService.getAllInvitations()
    
    return c.json({ success: true, invitations })
  } catch (error) {
    log.error('Error fetching invitations:', error)
    return c.json({ success: false, error: 'Failed to fetch invitations' }, 500)
  }
})

// Delete/revoke invitation (admin only)
app.delete('/api/admin/invitations/:id', requireAuth, requireAdmin, async (c) => {
  const log = createLogger('API:Invitations:Delete')
  const invitationId = parseInt(c.req.param('id'))
  
  try {
    const dbService = new DatabaseService(c.env.DB)
    await dbService.initialize()
    
    const deleted = await dbService.deleteInvitation(invitationId)
    
    if (deleted) {
      log.info(`Invitation ${invitationId} deleted`)
      return c.json({ success: true, message: 'Invitation deleted' })
    } else {
      return c.json({ success: false, error: 'Invitation not found' }, 404)
    }
  } catch (error) {
    log.error('Error deleting invitation:', error)
    return c.json({ success: false, error: 'Failed to delete invitation' }, 500)
  }
})

// Accept invitation endpoint - redirects to login where account will be auto-created
app.get('/accept-invitation', async (c) => {
  const log = createLogger('API:AcceptInvitation')
  
  try {
    const token = c.req.query('token')
    
    // Validate token parameter
    if (!token || token.trim() === '') {
      return c.html(`
        <!DOCTYPE html>
        <html lang="en" data-theme="light">
        <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <title>Invalid Invitation - Cycling Calories Calculator</title>
            ${FRONTEND_HEAD}
        </head>
        <body class="bg-base-200 min-h-screen flex items-center justify-center">
            <div class="card w-96 bg-base-100 shadow-xl">
                <div class="card-body items-center text-center">
                    <i class="fas fa-exclamation-triangle text-6xl text-error mb-4"></i>
                    <h2 class="card-title text-2xl mb-2">Invalid Invitation</h2>
                    <p class="text-base-content/70 mb-6">The invitation link is missing or invalid.</p>
                    <div class="card-actions">
                        <a href="/" class="btn btn-primary">Go to Home</a>
                    </div>
                </div>
            </div>
        </body>
        </html>
      `, 400)
    }
    
    const dbService = new DatabaseService(c.env.DB)
    await dbService.initialize()
    
    // Find invitation by token (including already accepted invitations for better UX)
    const invitation = await dbService.db
      .prepare('SELECT * FROM invitations WHERE token = ?')
      .bind(token)
      .first()
    
    if (!invitation) {
      log.warn('Invitation not found')
      return c.html(`
        <!DOCTYPE html>
        <html lang="en" data-theme="light">
        <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <title>Invitation Not Found - Cycling Calories Calculator</title>
            ${FRONTEND_HEAD}
        </head>
        <body class="bg-base-200 min-h-screen flex items-center justify-center">
            <div class="card w-96 bg-base-100 shadow-xl">
                <div class="card-body items-center text-center">
                    <i class="fas fa-times-circle text-6xl text-error mb-4"></i>
                    <h2 class="card-title text-2xl mb-2">Invitation Not Found</h2>
                    <p class="text-base-content/70 mb-6">This invitation link is invalid or has already been used.</p>
                    <div class="card-actions">
                        <a href="/" class="btn btn-primary">Go to Home</a>
                    </div>
                </div>
            </div>
        </body>
        </html>
      `, 404)
    }
    
    // Check invitation status
    if (invitation.status === 'accepted') {
      // Invitation already accepted - show success message and redirect to login
      log.info(`Invitation already accepted for: ${invitation.email}`)
      return c.html(`
        <!DOCTYPE html>
        <html lang="en" data-theme="light">
        <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <title>Already Accepted - Cycling Calories Calculator</title>
            ${FRONTEND_HEAD}
            <script>
                setTimeout(() => {
                    window.location.href = '/login';
                }, 3000);
            </script>
        </head>
        <body class="bg-base-200 min-h-screen flex items-center justify-center">
            <div class="card w-96 bg-base-100 shadow-xl">
                <div class="card-body items-center text-center">
                    <i class="fas fa-check-circle text-6xl text-success mb-4"></i>
                    <h2 class="card-title text-2xl mb-2">Invitation Already Accepted</h2>
                    <p class="text-base-content/70 mb-6">This invitation has already been accepted. Please sign in to access your account.</p>
                    <div class="alert alert-info mb-4">
                        <i class="fas fa-info-circle"></i>
                        <span>Redirecting to login in 3 seconds...</span>
                    </div>
                    <div class="card-actions">
                        <a href="/login" class="btn btn-primary btn-wide">
                            <i class="fa-brands fa-google mr-2"></i>
                            Sign In Now
                        </a>
                    </div>
                </div>
            </div>
        </body>
        </html>
      `, 200)
    }
    
    // Check if invitation has expired
    if (dbService.isInvitationExpired(invitation.expires_at)) {
      log.warn(`Invitation expired for email: ${invitation.email}`)
      return c.html(`
        <!DOCTYPE html>
        <html lang="en" data-theme="light">
        <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <title>Invitation Expired - Cycling Calories Calculator</title>
            ${FRONTEND_HEAD}
        </head>
        <body class="bg-base-200 min-h-screen flex items-center justify-center">
            <div class="card w-96 bg-base-100 shadow-xl">
                <div class="card-body items-center text-center">
                    <i class="fas fa-clock text-6xl text-warning mb-4"></i>
                    <h2 class="card-title text-2xl mb-2">Invitation Expired</h2>
                    <p class="text-base-content/70 mb-6">This invitation link has expired. Please contact an administrator for a new invitation.</p>
                    <div class="card-actions">
                        <a href="/" class="btn btn-primary">Go to Home</a>
                    </div>
                </div>
            </div>
        </body>
        </html>
      `, 410)
    }
    
    // Valid pending invitation found - redirect to login
    // The OAuth callback will automatically create the account when user signs in
    log.info(`Valid invitation found for: ${invitation.email}, redirecting to login`)
    
    return c.html(`
        <!DOCTYPE html>
        <html lang="en" data-theme="light">
        <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <title>Sign In Required - Cycling Calories Calculator</title>
            ${FRONTEND_HEAD}
        </head>
        <body class="bg-base-200 min-h-screen flex items-center justify-center">
            <div class="card w-96 bg-base-100 shadow-xl">
                <div class="card-body items-center text-center">
                    <i class="fas fa-envelope-open-text text-6xl text-success mb-4"></i>
                    <h2 class="card-title text-2xl mb-2">Welcome!</h2>
                    <p class="text-base-content/70 mb-2">You've been invited to join Cycling Calories Calculator.</p>
                    <p class="text-base-content/70 mb-6">Sign in with <strong>${invitation.email}</strong> to create your account and get started.</p>
                    
                    <div class="alert alert-info mb-4">
                        <i class="fas fa-info-circle"></i>
                        <div class="text-left">
                            <p class="font-semibold mb-1">What happens next:</p>
                            <ol class="list-decimal list-inside space-y-1">
                                <li>Click "Sign In with Google" below</li>
                                <li>Use your <strong>${invitation.email}</strong> account</li>
                                <li>Your account will be created automatically</li>
                                <li>Start tracking your cycling activities!</li>
                            </ol>
                        </div>
                    </div>
                    
                    ${invitation.role === 'admin' ? `
                    <div class="alert alert-success mb-4">
                        <i class="fas fa-star"></i>
                        <span><strong>Admin Access</strong> - You'll have administrator privileges!</span>
                    </div>
                    ` : ''}
                    
                    <div class="card-actions w-full">
                        <a href="/login" class="btn btn-primary btn-wide btn-lg">
                            <i class="fa-brands fa-google mr-2"></i>
                            Sign In with Google
                        </a>
                    </div>
                </div>
            </div>
        </body>
        </html>
      `, 200)
    
  } catch (error) {
    log.error('Error accepting invitation:', error)
    return c.html(`
      <!DOCTYPE html>
      <html lang="en" data-theme="light">
      <head>
          <meta charset="UTF-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <title>Error - Cycling Calories Calculator</title>
          ${FRONTEND_HEAD}
      </head>
      <body class="bg-base-200 min-h-screen flex items-center justify-center">
          <div class="card w-96 bg-base-100 shadow-xl">
              <div class="card-body items-center text-center">
                  <i class="fas fa-exclamation-circle text-6xl text-error mb-4"></i>
                  <h2 class="card-title text-2xl mb-2">An Error Occurred</h2>
                  <p class="text-base-content/70 mb-6">We couldn't process your invitation. Please try again or contact an administrator.</p>
                  <div class="card-actions">
                      <a href="/" class="btn btn-primary">Go to Home</a>
                  </div>
              </div>
          </div>
      </body>
      </html>
    `, 500)
  }
})

export default app
