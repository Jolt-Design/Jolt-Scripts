import { access, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import dotenv from 'dotenv'
import resolvePath from 'object-resolve-path'
import { z } from 'zod'
import { ConfigValidationError } from './errors.js'
import { DEFAULT_ACF_PRO_LICENSE, PrepareCommandsSchema } from './schemas.js'
import type {
  CommandOverride,
  ComposeConfig,
  ConfigEntry,
  DBContainerInfo,
  InternalConfig,
  PackageJson,
  PrepareCommandConfig,
  PrepareTimingOption,
  TerraformOutputJson,
  WordPressConfig,
  WordPressUpdatesConfig,
} from './types/index.js'
import { constToCamel, execC, fileExists, keyToConst, replaceAsync, which } from './utils.js'

const dbImageRegex = /\b(?<type>mysql|mariadb)\b/i
const ARG_REGEX =
  /{(?<type>(?:arg|param|cmd|compose|db|tf|tofu|terraform|conf|config|git|site|ssm)):(?<variable>[a-z0-9_.[\]"/-]+)}/gi
const DEFAULT_DEV_PLUGIN_DELAY = 120

function parseEnvFile(env: Record<string, string>): InternalConfig {
  const parsed: InternalConfig = {}

  for (const [k, v] of Object.entries(env)) {
    parsed[constToCamel(k)] = v
  }

  return parsed
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function mergeConfig(base: Record<string, unknown>, override: Record<string, unknown>): Record<string, unknown> {
  const merged = { ...base }

  for (const [key, value] of Object.entries(override)) {
    const existing = merged[key]
    merged[key] = isPlainObject(existing) && isPlainObject(value) ? mergeConfig(existing, value) : value
  }

  return merged
}

export const DEFAULT_AWS_REGION = 'eu-west-1'

export class Config {
  private composeConfig: ComposeConfig | false | undefined
  private config: InternalConfig
  private _configPaths: string[]
  private site: string | undefined
  private tfCache: Record<string, string> | undefined
  private tfSensitiveKeys = new Set<string>()
  private ssmCache = new Map<string, Promise<string | undefined>>()
  private secretValues = new Set<string>()
  private packageJsonCache: PackageJson | false | undefined
  private parseArgCache = new Map<string, Promise<string>>()
  private commandOverrideCache = new Map<string, CommandOverride>()
  private wordPressConfigCache: WordPressConfig | null | undefined
  private _composeCwd: string | undefined

  /**
   * Where to run Compose, if not in the current directory
   */
  set composeCwd(cwd: string) {
    this._composeCwd = cwd
    this.composeConfig = undefined
    this.parseArgCache.clear()
  }

  get configPaths() {
    return this._configPaths
  }

  get internalConfig(): InternalConfig {
    return this.config
  }

  *[Symbol.iterator](): IterableIterator<[string, ConfigEntry]> {
    for (const entry of Object.entries(this.config)) {
      yield [entry[0], typeof entry[1] === 'string' ? entry[1] : JSON.stringify(entry[1])]
    }
  }

  constructor(config: InternalConfig = {}, configPaths: string[] = []) {
    this.config = config
    this._configPaths = configPaths.map((x) => path.resolve(x))
  }

  setSite(site: string) {
    this.site = site
    this.parseArgCache.clear()
  }

  async command(name: string): Promise<string> {
    return (await this.getCommandOverride(name)).command
  }

  async getCommandOverride(command: string): Promise<CommandOverride> {
    const cache = this.commandOverrideCache

    if (!cache.has(command)) {
      cache.set(command, await this.getCommandOverrideInternal(command))
    }

    return cache.get(command) as CommandOverride
  }

  private async getCommandOverrideInternal(command: string): Promise<CommandOverride> {
    let envVar: string
    let def: string

    switch (command) {
      case 'docker':
        def = 'docker'
        envVar = 'DOCKER_COMMAND'
        break
      case 'compose':
      case 'docker compose':
      case 'docker-compose':
      case 'docker_compose':
        def = 'docker compose'
        envVar = 'COMPOSE_COMMAND'
        break
      case 'tofu':
      case 'terraform':
        def = (await which('tofu')) ? 'tofu' : 'terraform'
        envVar = 'TERRAFORM_COMMAND'
        break
      case 'node':
        def = 'node'
        envVar = 'NODE_COMMAND'
        break
      case 'yarn':
        def = 'yarn'
        envVar = 'YARN_COMMAND'
        break
      case 'aws':
        def = 'aws'
        envVar = 'AWS_COMMAND'
        break
      case 'ssh':
        def = 'ssh'
        envVar = 'SSH_COMMAND'
        break
      case 'rsync':
        def = 'rsync'
        envVar = 'RSYNC_COMMAND'
        break
      case 'git':
        def = 'git'
        envVar = 'GIT_COMMAND'
        break
      case 'gzip':
        def = 'gzip'
        envVar = 'GZIP_COMMAND'
        break
      default:
        return { command, source: 'unknown', sourceType: 'unknown' }
    }

    const toTry = [`JOLT_${envVar}`, envVar]

    for (const varName of toTry) {
      if (process.env[varName]) {
        return {
          command: process.env[varName],
          source: varName,
          sourceType: 'env',
        }
      }
    }

    const configName = constToCamel(envVar)
    const configuredValue = await this.get(configName)

    if (configuredValue) {
      return {
        command: configuredValue,
        source: configName,
        sourceType: 'config',
      }
    }

    return {
      command: def,
      source: 'Default',
      sourceType: 'default',
    }
  }

  // TODO: Can we infer this automatically from the schema?
  async get(key: 'dockerBuildArgs'): Promise<Record<string, string> | undefined>
  async get(key: string): Promise<string | undefined>
  async get(key: string): Promise<string | Record<string, string> | undefined> {
    if (this.site) {
      if (this.config?.sites?.[this.site]?.[key] !== undefined) {
        return await this.cleanReturnValue(this.config?.sites?.[this.site]?.[key])
      }

      const capitalisedKey = key.charAt(0).toUpperCase() + key.slice(1)
      const keyToTry = `${this.site}${capitalisedKey}`

      if (this.config[keyToTry] !== undefined) {
        return await this.cleanReturnValue(this.config[keyToTry])
      }
    }

    return this.config[key] === undefined ? undefined : await this.cleanReturnValue(this.config[key])
  }

  has(key: string): boolean {
    if (this.site) {
      if (this.config?.sites?.[this.site]?.[key] !== undefined) {
        return true
      }

      const capitalisedKey = key.charAt(0).toUpperCase() + key.slice(1)
      const keyToTry = `${this.site}${capitalisedKey}`

      if (this.config[keyToTry] !== undefined) {
        return true
      }
    }

    return key in this.config
  }

  // biome-ignore lint/suspicious/noExplicitAny: the TF var could be anything
  async tfVar(key: string, throwOnFail = false, trySite = true): Promise<any> {
    if (trySite && this.site) {
      const siteResult = await this.tfVar(`${this.site}_${key}`, false, false)

      if (siteResult) {
        return siteResult
      }
    }

    if (this.tfCache === undefined) {
      try {
        const result = await execC(await this.command('tofu'), ['output', '-json'])
        const output = result.stdout?.toString()

        if (output !== undefined) {
          const cache = JSON.parse(output)

          if (typeof cache === 'object') {
            this.tfCache = this.parseTfJson(cache)
          }
        }
      } catch (e) {
        if (throwOnFail) {
          throw e
        }
      }
    }

    try {
      const value = this.tfCache ? resolvePath(this.tfCache, key) : undefined

      if (typeof value === 'string' && this.tfSensitiveKeys.has(key.split(/[.[]/)[0])) {
        this.addSecret(value)
      }

      return value
    } catch {
      return undefined
    }
  }

  awsRegion(): string {
    return process.env.AWS_REGION ?? DEFAULT_AWS_REGION
  }

  async ssmParam(name: string): Promise<string | undefined> {
    let promise = this.ssmCache.get(name)

    if (!promise) {
      promise = this.fetchSsmParam(name)
      this.ssmCache.set(name, promise)
    }

    return await promise
  }

  private async fetchSsmParam(name: string): Promise<string | undefined> {
    try {
      const result = await execC(
        await this.command('aws'),
        ['ssm', 'get-parameter', '--name', name, '--with-decryption', '--region', this.awsRegion(), '--output', 'json'],
        { shell: false },
      )

      const parameter = JSON.parse(String(result.stdout ?? '')).Parameter

      if (typeof parameter?.Value !== 'string') {
        return undefined
      }

      if (parameter.Type === 'SecureString') {
        this.addSecret(parameter.Value)
      }

      return parameter.Value
    } catch {
      return undefined
    }
  }

  addSecret(value: string): void {
    if (value) {
      this.secretValues.add(value)
    }
  }

  redact(text: string): string {
    let result = text

    for (const secret of this.secretValues) {
      result = result.split(secret).join('***')
    }

    return result
  }

  async getDockerImageName(isDev = false): Promise<string | undefined> {
    if (isDev) {
      if (this.has('devImageName')) {
        return await this.get('devImageName')
      }

      const tfDevImageName = await this.tfVar('dev_docker_image_name')

      if (tfDevImageName) {
        return tfDevImageName
      }

      if (this.has('imageName')) {
        return `${await this.get('imageName')}-dev`
      }

      const tfImageName = await this.tfVar('docker_image_name')

      if (tfImageName) {
        return `${tfImageName}-dev`
      }

      return undefined
    }

    if (this.has('imageName')) {
      return await this.get('imageName')
    }

    const tfImageName = await this.tfVar('docker_image_name')

    if (tfImageName) {
      return tfImageName
    }
  }

  async getRemoteRepo(isDev = false): Promise<string | undefined> {
    if (isDev) {
      if (this.has('devRemoteRepo')) {
        return await this.get('devRemoteRepo')
      }

      const tfDevEcrRepo = await this.tfVar('dev_ecr_url')

      if (tfDevEcrRepo) {
        return tfDevEcrRepo
      }

      return undefined
    }

    if (this.has('remoteRepo')) {
      return await this.get('remoteRepo')
    }

    const tfEcrRepo = await this.tfVar('ecr_url')

    if (tfEcrRepo) {
      return tfEcrRepo
    }
  }

  async getDockerfilePath(): Promise<string | undefined> {
    // First check if dockerFile is explicitly configured
    const configuredDockerFile = await this.get('dockerFile')

    if (configuredDockerFile) {
      return configuredDockerFile
    }

    // Auto-detect Dockerfile or Containerfile
    // Dockerfile takes precedence over Containerfile
    const dockerfilePath = path.resolve('Dockerfile')

    if (await fileExists(dockerfilePath)) {
      return 'Dockerfile'
    }

    const containerfilePath = path.resolve('Containerfile')

    if (await fileExists(containerfilePath)) {
      return 'Containerfile'
    }

    // Neither found
    return undefined
  }

  async getComposeConfig(throwOnFail = false): Promise<ComposeConfig | undefined> {
    if (this.composeConfig !== undefined) {
      return this.composeConfig || undefined
    }

    try {
      const result = await execC(await this.command('compose'), ["--profile='*'", 'config', '--format=json'], {
        cwd: this._composeCwd,
      })

      const output = result.stdout?.toString()

      if (output !== undefined) {
        const parsed = JSON.parse(output)
        this.composeConfig = parsed
        return parsed
      }
    } catch (e) {
      if (throwOnFail) {
        throw e
      }

      this.composeConfig = false
      return undefined
    }
  }

  async getComposeCommand(): Promise<[string, string[]]> {
    const command = await this.command('compose')
    const parts = command.split(' ')
    return [parts[0], parts.slice(1)]
  }

  async getCacheContainerInfo() {
    const composeConfig = await this.getComposeConfig()
    const services = composeConfig?.services
    let container = (await this.get('cacheContainer')) ?? (await this.get('redisContainer'))
    let type = ''

    if (!container && services) {
      for (const [serviceName, service] of Object.entries(services)) {
        const match = service.image?.match(/\b(?<type>redis|valkey)\b/i)

        if (match) {
          container = serviceName
          type = match.groups?.type ?? ''
          break
        }
      }
    }

    if (!container || !services) {
      return
    }

    if (!type) {
      const { image } = services[container]
      const match = image?.match(/\b(?<type>redis|valkey)\b/i)

      if (match) {
        type = match.groups?.type?.toLowerCase() ?? ''
      }

      if (!type) {
        return
      }
    }

    let cliCommand: string

    switch (type) {
      case 'redis':
        cliCommand = 'redis-cli'
        break
      case 'valkey':
        cliCommand = 'valkey-cli'
        break
      default:
        return
    }

    return { name: container, type, cliCommand, service: services[container] }
  }

  async getDBContainerInfo(container: string | undefined = undefined): Promise<DBContainerInfo | undefined> {
    const result: Partial<DBContainerInfo> = {}
    const composeConfig = await this.getComposeConfig()
    const services = composeConfig?.services

    if (container) {
      result.name = container
    } else if (this.has('dbContainer')) {
      result.name = (await this.get('dbContainer')) as string
    } else if (services) {
      for (const [serviceName, service] of Object.entries(services)) {
        const match = service.image?.match(dbImageRegex)

        if (match?.groups) {
          result.name = serviceName
          result.type = match.groups.type.toLowerCase() as DBContainerInfo['type']

          result.dumpCommand = this.getDBDumpCommandFromImageType(match.groups?.type, service.image || undefined)
          result.cliCommand = this.getDBCLICommandFromImageType(match.groups?.type, service.image || undefined)
          result.adminCommand = this.getAdminCLICommandFromImageType(match.groups?.type, service.image || undefined)

          result.credentials = {
            db: service.environment?.DB_NAME,
            user: service.environment?.DB_USER,
            pass: service.environment?.DB_PASS,
          }
        }
      }
    }

    if (!result.name) {
      return
    }

    if (this.has('dbDumpCommand')) {
      result.dumpCommand = await this.get('dbDumpCommand')
    } else if (services) {
      const image = services[result.name]?.image

      if (image) {
        const match = image.match(dbImageRegex)
        result.type = match?.groups?.type.toLowerCase() as DBContainerInfo['type']
        result.adminCommand = this.getAdminCLICommandFromImageType(match?.groups?.type as string, image)
        result.dumpCommand = this.getDBDumpCommandFromImageType(match?.groups?.type as string, image)
        result.cliCommand = this.getDBCLICommandFromImageType(match?.groups?.type as string, image)
      }
    }

    if (!result.dumpCommand) {
      return
    }

    if (!result.credentials) {
      result.credentials = {
        db: undefined,
        user: undefined,
        pass: undefined,
      }
    }

    if (this.has('dbName')) {
      result.credentials.db = await this.get('dbName')
    }

    if (this.has('dbUser')) {
      result.credentials.user = await this.get('dbUser')
    }

    if (this.has('dbPass')) {
      result.credentials.pass = await this.get('dbPass')
    }

    if (services) {
      result.service = services[result.name]

      const env = services[result.name]?.environment

      if (!env) {
        return
      }

      if (!result.credentials.db) {
        result.credentials.db = env?.MYSQL_DATABASE
      }

      if (!result.credentials.user) {
        result.credentials.user = env?.MYSQL_USER
      }

      if (!result.credentials.pass) {
        result.credentials.pass = env?.MYSQL_PASSWORD
      }
    }

    return result as DBContainerInfo
  }

  getPrepareCommands(timing: PrepareTimingOption | undefined = undefined): PrepareCommandConfig[] {
    if (!this.config.prepareCommands) {
      return []
    }

    try {
      const validatedCommands = PrepareCommandsSchema.parse(this.config.prepareCommands)
      const parsed: PrepareCommandConfig[] = validatedCommands.map((cmd) => {
        if (typeof cmd === 'string') {
          return { cmd, fail: true, timing: 'normal', hidden: false }
        }

        return cmd
      })

      if (timing) {
        return parsed.filter((cmd) => !cmd.timing || cmd.timing === timing)
      }

      return parsed
    } catch (error) {
      if (error instanceof z.ZodError) {
        const formattedErrors = error.issues
          .map((err: z.core.$ZodIssue) => {
            const path = err.path.join('.')
            return `${path ? `${path}: ` : ''}${err.message}`
          })
          .join('\n')
        throw new ConfigValidationError(`Invalid prepareCommands configuration:\n${formattedErrors}`)
      }
      throw error
    }
  }

  getWordPressUpdatesConfig(): WordPressUpdatesConfig | undefined {
    return this.config.wpUpdates
  }

  async loadWordPressConfig(): Promise<WordPressConfig | null> {
    if (this.wordPressConfigCache !== undefined) {
      return this.wordPressConfigCache
    }

    const wpUpdatesConfig = this.getWordPressUpdatesConfig()
    if (wpUpdatesConfig) {
      const config = {
        doNotUpdate: wpUpdatesConfig.doNotUpdate || [],
        pluginFolder: wpUpdatesConfig.pluginFolder || 'code/wp-content/plugins',
        themeFolder: wpUpdatesConfig.themeFolder || 'code/wp-content/themes',
        wpRoot: wpUpdatesConfig.wpRoot || 'code/',
        acfProLicense: wpUpdatesConfig.acfProLicense || DEFAULT_ACF_PRO_LICENSE,
      }

      this.wordPressConfigCache = config
      return config
    }

    // Fall back to legacy config file
    const legacyConfigPath = '.jolt-wp-updater.json'
    try {
      await access(legacyConfigPath)
      console.warn(`⚠️ Using legacy config file: ${legacyConfigPath}`)
      console.warn(`⚠️ Consider migrating to 'wpUpdates' in .jolt.json`)

      try {
        const contents = await readFile(legacyConfigPath, 'utf-8')
        const json = JSON.parse(contents)
        const config = {
          doNotUpdate: json.doNotUpdate || [],
          pluginFolder: json.pluginFolder || 'code/wp-content/plugins',
          themeFolder: json.themeFolder || 'code/wp-content/themes',
          wpRoot: json.wpRoot || 'code/',
          acfProLicense: json.acfProLicense || DEFAULT_ACF_PRO_LICENSE,
        }

        this.wordPressConfigCache = config
        return config
      } catch (error) {
        console.error(`Error reading legacy config: ${error}`)
        this.wordPressConfigCache = null
        return null
      }
    } catch {
      // File doesn't exist, continue to defaults
    }

    // Default config
    const defaultConfig = {
      doNotUpdate: [],
      pluginFolder: 'code/wp-content/plugins',
      themeFolder: 'code/wp-content/themes',
      wpRoot: 'code/',
      acfProLicense: DEFAULT_ACF_PRO_LICENSE,
    }

    this.wordPressConfigCache = defaultConfig
    return defaultConfig
  }

  asJson() {
    return JSON.stringify(this.getFlatSiteConfig())
  }

  asEnvVars(): Record<string, string> {
    const strings = Object.entries(this.getFlatSiteConfig()).filter(([_k, v]) => typeof v === 'string')
    return Object.fromEntries(strings.map(([k, v]) => [keyToConst(k), `"${v}"`]))
  }

  async parseArg(arg: string, params: Record<string, string> = {}): Promise<string> {
    // Create a cache key that includes both the arg and params for uniqueness
    const cacheKey = `${arg}::${JSON.stringify(params)}`

    if (this.parseArgCache.has(cacheKey)) {
      const cachedPromise = this.parseArgCache.get(cacheKey)

      if (cachedPromise) {
        return await cachedPromise
      }
    }

    const promise = replaceAsync(arg, ARG_REGEX, async (x, ...args) => await this.parseArgCallback(x, params, ...args))
    this.parseArgCache.set(cacheKey, promise)

    return await promise
  }

  private async parseArgCallback(
    substring: string,
    params: Record<string, string> = {},
    // biome-ignore lint/suspicious/noExplicitAny: this is the actual String.replace signature
    ...args: any[]
  ): Promise<string> {
    const type: string = args[0]
    const name: string = args[1]

    switch (type?.toLowerCase()) {
      case 'arg':
      case 'param':
        return params[name] ?? substring
      case 'cmd':
        return this.command(name)
      case 'compose':
        return (await this.composeVar(name)) ?? substring
      case 'db':
        return (await this.getDBConfigEntry(name)) ?? substring
      case 'tf':
      case 'tofu':
      case 'terraform':
        return (await this.tfVar(name)) ?? substring
      case 'conf':
      case 'config':
        return (await this.get(name)) ?? substring
      case 'git':
        return (await this.gitVar(name)) ?? substring
      case 'site':
        return (await this.siteArg(name)) ?? substring
      case 'ssm':
        return (await this.ssmParam(name)) ?? substring
    }

    return substring
  }

  async composeVar(name: string): Promise<string | undefined> {
    const composeConfig = await this.getComposeConfig()
    const [type, ...rest] = name.split('.')
    const key = rest.join('.')

    switch (type) {
      case 'project':
        return key ? undefined : composeConfig?.name
      case 'volume':
        return composeConfig?.volumes?.[key]?.name
      case 'network':
        return composeConfig?.networks?.[key]?.name
    }
  }

  async getDBConfigEntry(key: string): Promise<string | undefined> {
    const dbConfig = await this.getDBContainerInfo()

    switch (key) {
      case 'dumpCmd':
        return dbConfig?.dumpCommand
      case 'cliCmd':
        return dbConfig?.cliCommand
      case 'type':
        return dbConfig?.type
      case 'name':
        return dbConfig?.credentials.db
      case 'db':
      case 'user':
      case 'pass':
        return dbConfig?.credentials[key]
      case 'host':
        return dbConfig?.name
      default:
        return
    }
  }

  async getPackageJson(): Promise<PackageJson | undefined> {
    if (this.packageJsonCache === undefined) {
      const exists = await fileExists('package.json')

      if (exists) {
        const packageJsonContents = await readFile('package.json')

        try {
          const packageJson = JSON.parse(packageJsonContents.toString())

          if (typeof packageJson === 'object') {
            this.packageJsonCache = packageJson as PackageJson
          }
        } catch {}
      }

      if (!this.packageJsonCache) {
        this.packageJsonCache = false
      }
    }

    return this.packageJsonCache || undefined
  }

  async getDevPluginDelay(): Promise<number> {
    const delayString = await this.get('devPluginDelay')

    if (!delayString) {
      return DEFAULT_DEV_PLUGIN_DELAY
    }

    const delaySeconds = Number.parseInt(delayString, 10)

    return delaySeconds || DEFAULT_DEV_PLUGIN_DELAY
  }

  getSites(): Record<string, Record<string, string>> {
    return this.config.sites || {}
  }

  private getDBCLICommandFromImageType(type: string, image?: string): string | undefined {
    switch (type) {
      case 'mysql':
        return 'mysql'
      case 'mariadb':
        return this.getMariaDBCLICommandFromVersion(image)
    }
  }

  private getMariaDBCLICommandFromVersion(image?: string): string {
    if (!image) {
      // Default to newer command if no image specified
      return 'mariadb'
    }

    const version = this.parseMariaDBVersionFromImage(image)

    if (!version) {
      // Default to newer command if version can't be parsed
      return 'mariadb'
    }

    // For MariaDB < 10.5, use mysql for better compatibility
    // For MariaDB >= 10.5, use mariadb as it's the preferred command
    if (version.major < 10 || (version.major === 10 && version.minor < 5)) {
      return 'mysql'
    }

    return 'mariadb'
  }

  private getDBDumpCommandFromImageType(type: string, image?: string): string | undefined {
    switch (type) {
      case 'mysql':
        return 'mysqldump'
      case 'mariadb':
        return this.getMariaDBDumpCommandFromVersion(image)
    }
  }

  private getMariaDBDumpCommandFromVersion(image?: string): string {
    if (!image) {
      // Default to newer command if no image specified
      return 'mariadb-dump'
    }

    const version = this.parseMariaDBVersionFromImage(image)

    if (!version) {
      // Default to newer command if version can't be parsed
      return 'mariadb-dump'
    }

    // For MariaDB < 10.5, use mysqldump for better compatibility
    // For MariaDB >= 10.5, use mariadb-dump as it's the preferred command
    if (version.major < 10 || (version.major === 10 && version.minor < 5)) {
      return 'mysqldump'
    }

    return 'mariadb-dump'
  }

  private parseMariaDBVersionFromImage(image: string): { major: number; minor: number; patch?: number } | null {
    // Match various MariaDB image tag patterns:
    // mariadb:10, mariadb:10.5, mariadb:10.5.8, mariadb:10.5-focal, etc.
    // Use word boundary to ensure we match exactly "mariadb" and not "not-mariadb"
    const versionMatch = image.match(/(?:^|\/)\bmariadb:(\d+)(?:\.(\d+)(?:\.(\d+))?)?(?:-|$)/)

    if (!versionMatch) {
      return null
    }

    return {
      major: Number.parseInt(versionMatch[1], 10),
      minor: versionMatch[2] ? Number.parseInt(versionMatch[2], 10) : 0,
      patch: versionMatch[3] ? Number.parseInt(versionMatch[3], 10) : undefined,
    }
  }

  private getAdminCLICommandFromImageType(type: string, image?: string): string | undefined {
    switch (type) {
      case 'mysql':
        return 'mysqladmin'
      case 'mariadb':
        return this.getMariaDBAdminCommandFromVersion(image)
    }
  }

  private getMariaDBAdminCommandFromVersion(image?: string): string {
    if (!image) {
      // Default to newer command if no image specified
      return 'mariadb-admin'
    }

    const version = this.parseMariaDBVersionFromImage(image)

    if (!version) {
      // Default to newer command if version can't be parsed
      return 'mariadb-admin'
    }

    // For MariaDB < 10.5, use mysqladmin for better compatibility
    // For MariaDB >= 10.5, use mariadb-admin as it's the preferred command
    if (version.major < 10 || (version.major === 10 && version.minor < 5)) {
      return 'mysqladmin'
    }

    return 'mariadb-admin'
  }

  private parseTfJson(json: Record<string, TerraformOutputJson>) {
    const result: Record<string, string> = {}

    for (const [key, value] of Object.entries(json)) {
      result[key] = value.value

      if (value.sensitive) {
        this.tfSensitiveKeys.add(key)
      }
    }

    return result
  }

  private async gitVar(name: string): Promise<string | undefined> {
    const gitCommand = await this.command('git')

    if (!gitCommand) {
      return
    }

    switch (name) {
      case 'sha':
      case 'shortSha':
        return (await this.gitVar('longSha'))?.slice(0, 8)
      case 'longSha':
      case 'fullSha': {
        const commitShaResult = await execC(gitCommand, ['rev-parse', 'HEAD'], { shell: false, reject: false })

        if (commitShaResult.failed) {
          return
        }

        const sha = commitShaResult.stdout?.toString()

        if (sha) {
          return sha
        }
      }
    }
  }

  private async siteArg(name: string): Promise<string | undefined> {
    switch (name) {
      case 'name':
        return this.site ?? undefined
    }
  }

  private getFlatSiteConfig() {
    if (this.site) {
      return { ...(this.config.sites?.[this.site] || {}), ...this.config, sites: undefined }
    }

    const retVal = { ...this.config }
    delete retVal.sites

    if (this.config.sites) {
      for (const [siteName, siteConfig] of Object.entries(this.config.sites)) {
        for (const [k, v] of Object.entries(siteConfig)) {
          const capitalisedKey = k.replace(/^./, (x) => x.toUpperCase())
          retVal[`${siteName}${capitalisedKey}`] = v
        }
      }
    }

    return retVal
  }

  private async cleanReturnValue(
    val: string | Record<string, string> | undefined,
  ): Promise<string | Record<string, string> | undefined> {
    if (typeof val === 'undefined') {
      return {}
    }

    if (typeof val === 'string') {
      return await this.parseArg(val)
    }

    const entries = Object.entries(val)

    const parsedEntries = Promise.all(
      entries.map(async ([k, v]) => await Promise.all([this.parseArg(k), this.parseArg(v)])),
    )

    return Object.fromEntries(await parsedEntries)
  }
}

let cachedConfig: Config
const siteConfigCache = new Map<string, Config>()

async function readConfigFile(configPath: string): Promise<InternalConfig | undefined> {
  if (!(await fileExists(configPath))) {
    return
  }

  const contents = await readFile(configPath)

  if (contents.length === 0) {
    return
  }

  if (configPath.endsWith('.env')) {
    return parseEnvFile(dotenv.parse(contents))
  }

  if (configPath.endsWith('.json')) {
    return JSON.parse(contents.toString())
  }

  console.error(`Unknown config file type for path ${configPath}`)
  process.exit(10)
}

export default async function getConfig() {
  if (!cachedConfig) {
    const globalConfigDir = process.env.XDG_CONFIG_HOME || path.join(homedir(), '.config')

    const layers = [
      [path.join(globalConfigDir, 'jolt', 'config.json')],
      ['.jolt.json', './bin/.env', '.env'],
      ['.jolt.local.json'],
    ]

    let mergedConfig: InternalConfig = {}
    const configPaths: string[] = []

    for (const layer of layers) {
      for (const configPath of layer) {
        const layerConfig = await readConfigFile(configPath)

        if (layerConfig) {
          mergedConfig = mergeConfig(mergedConfig, layerConfig) as InternalConfig
          configPaths.push(configPath)
          break
        }
      }
    }

    cachedConfig = new Config(mergedConfig, configPaths)
  }

  return cachedConfig
}

/**
 * Get a site-specific cached config instance.
 * Each site gets its own Config instance to avoid race conditions in parallel execution,
 * but the instances are cached so multiple invocations for the same site reuse the same instance.
 */
export async function getSiteConfig(siteName: string): Promise<Config> {
  if (!siteConfigCache.has(siteName)) {
    // Get the base config first to read all config files
    const baseConfig = await getConfig()

    // Create a fresh instance for this site with the same parsed config
    const siteConfig = new Config(baseConfig.internalConfig, baseConfig.configPaths)

    siteConfig.setSite(siteName)
    siteConfigCache.set(siteName, siteConfig)
  }

  const config = siteConfigCache.get(siteName)

  if (!config) {
    throw new Error(`Site config should have been cached for ${siteName}`)
  }

  return config
}

export type { Config as ConfigType }
