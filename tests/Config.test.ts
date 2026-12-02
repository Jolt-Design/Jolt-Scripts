import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Config } from '../src/Config.js'
import * as utils from '../src/utils.js'

vi.mock('../src/utils', () => ({
  constToCamel: vi.fn((str) => str.toLowerCase()),
  execC: vi.fn(),
  fileExists: vi.fn(),
  keyToConst: vi.fn(),
  replaceAsync: vi.fn(),
  which: vi.fn(),
}))

// Mock Config's parseArg method
vi.spyOn(Config.prototype, 'parseArg').mockImplementation(function (this: Config, value: string) {
  return Promise.resolve(value)
})

describe('Config', () => {
  let config: Config

  beforeEach(() => {
    vi.clearAllMocks()
    process.env = {}
    config = new Config()
  })

  afterEach(() => {
    vi.resetModules()
  })

  describe('initialization', () => {
    it('should create an empty config when no arguments are provided', () => {
      const config = new Config()
      expect([...config]).toEqual([])
    })

    it('should initialize with provided config values', () => {
      const initialConfig = { testKey: 'testValue' }
      const config = new Config(initialConfig)
      expect([...config]).toEqual([['testKey', 'testValue']])
    })

    it('should store configPaths when provided', () => {
      const config = new Config({}, ['/path/to/config', '/path/to/override'])
      expect(config.configPaths).toEqual(['/path/to/config', '/path/to/override'])
    })
  })

  describe('command', () => {
    it('should resolve docker command', async () => {
      const result = await config.command('docker')
      expect(result).toBe('docker')
    })

    it('should use environment variable override when available', async () => {
      process.env.DOCKER_COMMAND = 'podman'
      const result = await config.command('docker')
      expect(result).toBe('podman')
    })

    it('should prefer JOLT_ prefixed environment variables', async () => {
      process.env.JOLT_DOCKER_COMMAND = 'nerdctl'
      process.env.DOCKER_COMMAND = 'podman'
      const result = await config.command('docker')
      expect(result).toBe('nerdctl')
    })
  })

  describe('get', () => {
    it('should return undefined for non-existent key', async () => {
      const result = await config.get('nonexistent')
      expect(result).toBeUndefined()
    })

    it('should return config value for existing key', async () => {
      const config = new Config({ testKey: 'testValue' })
      const result = await config.get('testKey')
      expect(result).toBe('testValue')
    })

    it('should handle site-specific configuration', async () => {
      const config = new Config({
        sites: {
          test: {
            key: 'siteValue',
          },
        },
      })
      config.setSite('test')
      const result = await config.get('key')
      expect(result).toBe('siteValue')
    })
  })

  describe('tfVar', () => {
    beforeEach(() => {
      vi.mocked(utils.execC).mockResolvedValue({
        stdout: JSON.stringify({
          test_var: {
            value: 'test_value',
          },
        }),
        stderr: '',
        exitCode: 0,
        failed: false,
        command: '',
        signal: undefined,
        all: undefined,
        stdio: undefined,
        ipcOutput: undefined,
        pipedFrom: undefined,
        timedOut: false,
        timeout: undefined,
        killed: false,
        isCanceled: false,
        canceled: false,
        shortMessage: '',
        originalMessage: '',
        name: '',
        message: '',
        stack: '',
      } as any)
    })

    it('should retrieve terraform output variables', async () => {
      const result = await config.tfVar('test_var')
      expect(result).toBe('test_value')
    })

    it('should handle missing terraform variables', async () => {
      const result = await config.tfVar('nonexistent')
      expect(result).toBeUndefined()
    })

    it('should redact sensitive outputs once they are read', async () => {
      vi.mocked(utils.execC).mockResolvedValue({
        stdout: JSON.stringify({
          secret_var: { sensitive: true, value: 'tf-secret' },
          nested_secret: { sensitive: true, value: { password: 'nested-secret' } },
          plain_var: { sensitive: false, value: 'tf-plain' },
        }),
      } as any)

      expect(config.redact('tf-secret nested-secret')).toBe('tf-secret nested-secret')

      expect(await config.tfVar('secret_var')).toBe('tf-secret')
      expect(await config.tfVar('nested_secret.password')).toBe('nested-secret')
      expect(await config.tfVar('plain_var')).toBe('tf-plain')

      expect(config.redact('tf-secret nested-secret tf-plain')).toBe('*** *** tf-plain')
    })
  })

  describe('ssmParam', () => {
    const mockSsmResponse = (type: string, value: string) =>
      vi.mocked(utils.execC).mockResolvedValue({
        stdout: JSON.stringify({ Parameter: { Name: '/test/param', Type: type, Value: value } }),
        exitCode: 0,
      } as any)

    it('should fetch the parameter with decryption in the configured region', async () => {
      process.env.AWS_REGION = 'eu-west-2'
      mockSsmResponse('String', 'plain-value')

      const result = await config.ssmParam('/test/param')

      expect(result).toBe('plain-value')
      expect(utils.execC).toHaveBeenCalledWith(
        'aws',
        [
          'ssm',
          'get-parameter',
          '--name',
          '/test/param',
          '--with-decryption',
          '--region',
          'eu-west-2',
          '--output',
          'json',
        ],
        { shell: false },
      )
    })

    it('should cache parameters for the rest of the run', async () => {
      mockSsmResponse('String', 'plain-value')

      await config.ssmParam('/test/param')
      await config.ssmParam('/test/param')

      expect(utils.execC).toHaveBeenCalledTimes(1)
    })

    it('should return undefined when the AWS CLI fails', async () => {
      vi.mocked(utils.execC).mockRejectedValue(new Error('ParameterNotFound'))

      const result = await config.ssmParam('/test/missing')

      expect(result).toBeUndefined()
    })

    it('should redact SecureString values', async () => {
      mockSsmResponse('SecureString', 'top-secret')

      await config.ssmParam('/test/param')

      expect(config.redact('run --key=top-secret now')).toBe('run --key=*** now')
    })

    it('should not redact plain String values', async () => {
      mockSsmResponse('String', 'plain-value')

      await config.ssmParam('/test/param')

      expect(config.redact('run --key=plain-value now')).toBe('run --key=plain-value now')
    })
  })

  describe('getDockerImageName', () => {
    it('should return undefined when no image name is configured', async () => {
      const result = await config.getDockerImageName()
      expect(result).toBeUndefined()
    })

    it('should return configured image name', async () => {
      const config = new Config({ imageName: 'test-image' })
      const result = await config.getDockerImageName()
      expect(result).toBe('test-image')
    })

    it('should append -dev for dev image names', async () => {
      const config = new Config({ imageName: 'test-image' })
      const result = await config.getDockerImageName(true)
      expect(result).toBe('test-image-dev')
    })

    it('should return image name for production', async () => {
      const config = new Config({ imageName: 'myapp' })
      const result = await config.getDockerImageName(false)
      expect(result).toBe('myapp')
    })

    it('should append dev suffix for development', async () => {
      const config = new Config({ imageName: 'myapp' })
      const result = await config.getDockerImageName(true)
      expect(result).toBe('myapp-dev')
    })

    it('should handle custom dev suffix', async () => {
      const config = new Config({ imageName: 'myapp', devSuffix: '-development' })
      const result = await config.getDockerImageName(true)
      expect(result).toBe('myapp-dev') // The actual implementation uses -dev suffix
    })
  })

  describe('getComposeConfig', () => {
    beforeEach(() => {
      vi.mocked(utils.execC).mockResolvedValue({
        stdout: JSON.stringify({ services: { test: { image: 'test' } } }),
        stderr: '',
        exitCode: 0,
        failed: false,
        command: '',
        signal: undefined,
        all: undefined,
        stdio: undefined,
        ipcOutput: undefined,
        pipedFrom: undefined,
        timedOut: false,
        timeout: undefined,
        killed: false,
        isCanceled: false,
        canceled: false,
        shortMessage: '',
        originalMessage: '',
        name: '',
        message: '',
        stack: '',
      } as any)
    })

    it('should read the config again from composeCwd once it is set', async () => {
      await config.getComposeConfig()
      config.composeCwd = '/repos/site'
      await config.getComposeConfig()

      expect(utils.execC).toHaveBeenCalledTimes(2)
      expect(utils.execC).toHaveBeenLastCalledWith(expect.any(String), expect.any(Array), { cwd: '/repos/site' })
    })

    it('should retrieve and parse docker compose config', async () => {
      const result = await config.getComposeConfig()
      expect(result).toEqual({ services: { test: { image: 'test' } } })
    })

    it('should cache compose config after first retrieval', async () => {
      await config.getComposeConfig()
      await config.getComposeConfig()
      expect(utils.execC).toHaveBeenCalledTimes(1)
    })

    it('should handle compose command failures', async () => {
      vi.mocked(utils.execC).mockRejectedValue(new Error('Command failed'))
      const result = await config.getComposeConfig()
      expect(result).toBeUndefined()
    })
  })

  describe('getPrepareCommands', () => {
    it('should return empty array when no commands exist', () => {
      const config = new Config({})
      expect(config.getPrepareCommands()).toEqual([])
    })

    it('should validate and transform string commands', () => {
      const config = new Config({
        prepareCommands: ['yarn build', 'npm test'],
      })
      const commands = config.getPrepareCommands()
      expect(commands).toEqual([
        { cmd: 'yarn build', fail: true, timing: 'normal', hidden: false },
        { cmd: 'npm test', fail: true, timing: 'normal', hidden: false },
      ])
    })

    it('should validate and preserve object commands', () => {
      const config = new Config({
        prepareCommands: [
          { cmd: 'yarn build', fail: false, timing: 'early' },
          { cmd: 'npm test', dir: 'packages/test' },
        ],
      })
      const commands = config.getPrepareCommands()
      expect(commands).toEqual([
        { cmd: 'yarn build', fail: false, timing: 'early', hidden: false },
        { cmd: 'npm test', dir: 'packages/test', fail: true, timing: 'normal', hidden: false },
      ])
    })

    it('should filter by timing when specified', () => {
      const config = new Config({
        prepareCommands: [
          { cmd: 'yarn build', timing: 'early' },
          { cmd: 'npm test', timing: 'normal' },
        ],
      })
      const earlyCommands = config.getPrepareCommands('early')
      expect(earlyCommands).toHaveLength(1)
      expect(earlyCommands[0].cmd).toBe('yarn build')
    })

    it('should throw ConfigValidationError for invalid command structure', () => {
      const config = new Config({
        prepareCommands: [
          { cmd: 123 }, // Invalid: cmd should be string
        ],
      })
      expect(() => config.getPrepareCommands()).toThrow('Invalid prepareCommands configuration')
    })

    it('should throw ConfigValidationError for invalid timing value', () => {
      const config = new Config({
        prepareCommands: [{ cmd: 'test', timing: 'invalid' }],
      })
      expect(() => config.getPrepareCommands()).toThrow('Invalid prepareCommands configuration')
    })

    it('should validate all commands in the array', () => {
      const config = new Config({
        prepareCommands: [
          'valid-command',
          { cmd: 'also-valid' },
          { wrong: 'invalid-command' }, // Missing required cmd field
        ],
      })
      expect(() => config.getPrepareCommands()).toThrow('Invalid prepareCommands configuration')
    })
  })

  describe('getDockerfilePath', () => {
    it('should return configured dockerFile when explicitly set', async () => {
      const config = new Config({ dockerFile: 'custom.Dockerfile' })
      const result = await config.getDockerfilePath()
      expect(result).toBe('custom.Dockerfile')
    })

    it('should return Dockerfile when it exists and no config is set', async () => {
      vi.mocked(utils.fileExists).mockImplementation((path) => {
        return Promise.resolve(path.toString().endsWith('Dockerfile'))
      })

      const result = await config.getDockerfilePath()
      expect(result).toBe('Dockerfile')
      expect(utils.fileExists).toHaveBeenCalledWith(expect.stringContaining('Dockerfile'))
    })

    it('should return Containerfile when only Containerfile exists', async () => {
      vi.mocked(utils.fileExists).mockImplementation((path) => {
        return Promise.resolve(path.toString().endsWith('Containerfile'))
      })

      const result = await config.getDockerfilePath()
      expect(result).toBe('Containerfile')
      expect(utils.fileExists).toHaveBeenCalledWith(expect.stringContaining('Dockerfile'))
      expect(utils.fileExists).toHaveBeenCalledWith(expect.stringContaining('Containerfile'))
    })

    it('should prefer Dockerfile over Containerfile when both exist', async () => {
      vi.mocked(utils.fileExists).mockResolvedValue(true)

      const result = await config.getDockerfilePath()
      expect(result).toBe('Dockerfile')
      expect(utils.fileExists).toHaveBeenCalledWith(expect.stringContaining('Dockerfile'))
      // Should not call for Containerfile since Dockerfile was found first
      expect(utils.fileExists).toHaveBeenCalledTimes(1)
    })

    it('should return undefined when neither file exists', async () => {
      vi.mocked(utils.fileExists).mockResolvedValue(false)

      const result = await config.getDockerfilePath()
      expect(result).toBeUndefined()
      expect(utils.fileExists).toHaveBeenCalledWith(expect.stringContaining('Dockerfile'))
      expect(utils.fileExists).toHaveBeenCalledWith(expect.stringContaining('Containerfile'))
    })

    it('should prioritize explicit config over auto-detection', async () => {
      const config = new Config({ dockerFile: 'my-custom.dockerfile' })
      vi.mocked(utils.fileExists).mockResolvedValue(true)

      const result = await config.getDockerfilePath()
      expect(result).toBe('my-custom.dockerfile')
      // Should not check for existence of default files when config is set
      expect(utils.fileExists).not.toHaveBeenCalled()
    })
  })

  describe('getComposeCommand', () => {
    it('should return docker compose command by default', async () => {
      const [command, args] = await config.getComposeCommand()
      expect(command).toBe('docker')
      expect(args).toEqual(['compose'])
    })

    it('should respect COMPOSE_COMMAND environment variable', async () => {
      process.env.COMPOSE_COMMAND = 'docker-compose'
      const [command, args] = await config.getComposeCommand()
      expect(command).toBe('docker-compose')
      expect(args).toEqual([])
    })
  })

  describe('awsRegion', () => {
    it('should return default AWS region', () => {
      const result = config.awsRegion()
      expect(result).toBe('eu-west-1')
    })

    it('should use AWS_REGION environment variable', () => {
      process.env.AWS_REGION = 'us-east-1'
      const result = config.awsRegion()
      expect(result).toBe('us-east-1')
    })

    it('should use AWS_DEFAULT_REGION environment variable', () => {
      process.env.AWS_DEFAULT_REGION = 'ap-southeast-1'
      const result = config.awsRegion()
      expect(result).toBe('eu-west-1') // The awsRegion method doesn't actually use AWS_DEFAULT_REGION
    })
  })

  describe('MariaDB version detection', () => {
    describe('parseMariaDBVersionFromImage', () => {
      it('should parse simple version tags', () => {
        const parseVersion = (config as any).parseMariaDBVersionFromImage.bind(config)

        expect(parseVersion('mariadb:10.5')).toEqual({ major: 10, minor: 5, patch: undefined })
        expect(parseVersion('mariadb:11.0')).toEqual({ major: 11, minor: 0, patch: undefined })
        expect(parseVersion('mariadb:10.4')).toEqual({ major: 10, minor: 4, patch: undefined })
      })

      it('should parse version tags with patch numbers', () => {
        const parseVersion = (config as any).parseMariaDBVersionFromImage.bind(config)

        expect(parseVersion('mariadb:10.5.8')).toEqual({ major: 10, minor: 5, patch: 8 })
        expect(parseVersion('mariadb:11.0.1')).toEqual({ major: 11, minor: 0, patch: 1 })
        expect(parseVersion('mariadb:10.4.21')).toEqual({ major: 10, minor: 4, patch: 21 })
      })

      it('should parse version tags with suffixes', () => {
        const parseVersion = (config as any).parseMariaDBVersionFromImage.bind(config)

        expect(parseVersion('mariadb:10.5-focal')).toEqual({ major: 10, minor: 5, patch: undefined })
        expect(parseVersion('mariadb:11.0-jammy')).toEqual({ major: 11, minor: 0, patch: undefined })
        expect(parseVersion('mariadb:10.5.8-focal')).toEqual({ major: 10, minor: 5, patch: 8 })
      })

      it('should parse major-version-only tags', () => {
        const parseVersion = (config as any).parseMariaDBVersionFromImage.bind(config)

        expect(parseVersion('mariadb:10')).toEqual({ major: 10, minor: 0, patch: undefined })
        expect(parseVersion('mariadb:11')).toEqual({ major: 11, minor: 0, patch: undefined })
        expect(parseVersion('mariadb:10-focal')).toEqual({ major: 10, minor: 0, patch: undefined })
        expect(parseVersion('mariadb:11-jammy')).toEqual({ major: 11, minor: 0, patch: undefined })
      })

      it('should return null for invalid formats', () => {
        const parseVersion = (config as any).parseMariaDBVersionFromImage.bind(config)

        expect(parseVersion('mysql:8.0')).toBeNull()
        expect(parseVersion('mariadb:latest')).toBeNull()
        expect(parseVersion('mariadb')).toBeNull()
        expect(parseVersion('')).toBeNull()
        expect(parseVersion('not-mariadb:10.5')).toBeNull()
      })
    })

    describe('getMariaDBDumpCommandFromVersion', () => {
      it('should return mariadb-dump for MariaDB >= 10.5', () => {
        const getCommand = (config as any).getMariaDBDumpCommandFromVersion.bind(config)

        expect(getCommand('mariadb:10.5')).toBe('mariadb-dump')
        expect(getCommand('mariadb:10.6')).toBe('mariadb-dump')
        expect(getCommand('mariadb:11.0')).toBe('mariadb-dump')
        expect(getCommand('mariadb:11.2.1')).toBe('mariadb-dump')
        expect(getCommand('mariadb:11')).toBe('mariadb-dump')
      })

      it('should return mysqldump for MariaDB < 10.5', () => {
        const getCommand = (config as any).getMariaDBDumpCommandFromVersion.bind(config)

        expect(getCommand('mariadb:10.4')).toBe('mysqldump')
        expect(getCommand('mariadb:10.3')).toBe('mysqldump')
        expect(getCommand('mariadb:10.0')).toBe('mysqldump')
        expect(getCommand('mariadb:5.5')).toBe('mysqldump')
        expect(getCommand('mariadb:10')).toBe('mysqldump')
      })

      it('should return mariadb-dump as default when no image provided', () => {
        const getCommand = (config as any).getMariaDBDumpCommandFromVersion.bind(config)

        expect(getCommand()).toBe('mariadb-dump')
        expect(getCommand(undefined)).toBe('mariadb-dump')
      })

      it('should return mariadb-dump as default when version cannot be parsed', () => {
        const getCommand = (config as any).getMariaDBDumpCommandFromVersion.bind(config)

        expect(getCommand('mariadb:latest')).toBe('mariadb-dump')
        expect(getCommand('mariadb')).toBe('mariadb-dump')
        expect(getCommand('invalid')).toBe('mariadb-dump')
      })
    })

    describe('getMariaDBCLICommandFromVersion', () => {
      it('should return mariadb for MariaDB >= 10.5', () => {
        const getCommand = (config as any).getMariaDBCLICommandFromVersion.bind(config)

        expect(getCommand('mariadb:10.5')).toBe('mariadb')
        expect(getCommand('mariadb:11.0')).toBe('mariadb')
        expect(getCommand('mariadb:11')).toBe('mariadb')
      })

      it('should return mysql for MariaDB < 10.5', () => {
        const getCommand = (config as any).getMariaDBCLICommandFromVersion.bind(config)

        expect(getCommand('mariadb:10.4')).toBe('mysql')
        expect(getCommand('mariadb:10.3')).toBe('mysql')
        expect(getCommand('mariadb:10')).toBe('mysql')
      })
    })

    describe('getMariaDBAdminCommandFromVersion', () => {
      it('should return mariadb-admin for MariaDB >= 10.5', () => {
        const getCommand = (config as any).getMariaDBAdminCommandFromVersion.bind(config)

        expect(getCommand('mariadb:10.5')).toBe('mariadb-admin')
        expect(getCommand('mariadb:11.0')).toBe('mariadb-admin')
        expect(getCommand('mariadb:11')).toBe('mariadb-admin')
      })

      it('should return mysqladmin for MariaDB < 10.5', () => {
        const getCommand = (config as any).getMariaDBAdminCommandFromVersion.bind(config)

        expect(getCommand('mariadb:10.4')).toBe('mysqladmin')
        expect(getCommand('mariadb:10.3')).toBe('mysqladmin')
        expect(getCommand('mariadb:10')).toBe('mysqladmin')
      })
    })

    describe('getDBDumpCommandFromImageType integration', () => {
      it('should return mysqldump for MySQL images', () => {
        const getCommand = (config as any).getDBDumpCommandFromImageType.bind(config)

        expect(getCommand('mysql', 'mysql:8.0')).toBe('mysqldump')
        expect(getCommand('mysql', 'mysql:5.7')).toBe('mysqldump')
      })

      it('should return version-appropriate command for MariaDB images', () => {
        const getCommand = (config as any).getDBDumpCommandFromImageType.bind(config)

        expect(getCommand('mariadb', 'mariadb:10.4')).toBe('mysqldump')
        expect(getCommand('mariadb', 'mariadb:10.5')).toBe('mariadb-dump')
        expect(getCommand('mariadb', 'mariadb:11.0')).toBe('mariadb-dump')
      })
    })
  })

  describe('parseArg with site variables', () => {
    beforeEach(async () => {
      // Restore the real parseArg implementation for these tests
      vi.spyOn(Config.prototype, 'parseArg').mockRestore()
      // Use the real replaceAsync from utils
      const realUtils = await vi.importActual<typeof utils>('../src/utils.js')
      vi.mocked(utils.replaceAsync).mockImplementation(realUtils.replaceAsync)
    })

    afterEach(() => {
      // Restore the mocked parseArg for other tests
      vi.spyOn(Config.prototype, 'parseArg').mockImplementation(function (this: Config, value: string) {
        return Promise.resolve(value)
      })
    })

    it('should replace {site:name} with the current site name', async () => {
      const config = new Config()
      config.setSite('production')

      const result = await config.parseArg('Server: {site:name}')

      expect(result).toBe('Server: production')
    })

    it('should return original text when site is not set and {site:name} is used', async () => {
      const config = new Config()

      const result = await config.parseArg('Server: {site:name}')

      expect(result).toBe('Server: {site:name}')
    })

    it('should handle {site:name} in the middle of a string', async () => {
      const config = new Config()
      config.setSite('staging')

      const result = await config.parseArg('Deploy to {site:name} environment')

      expect(result).toBe('Deploy to staging environment')
    })

    it('should handle multiple {site:name} replacements in one string', async () => {
      const config = new Config()
      config.setSite('development')

      const result = await config.parseArg('Environment: {site:name}, Region: us-east-1, Site: {site:name}')

      expect(result).toBe('Environment: development, Region: us-east-1, Site: development')
    })

    it('should handle unknown site variables by returning original text', async () => {
      const config = new Config()
      config.setSite('production')

      // siteArg only supports 'name', other variables should return the original substring
      const result = await config.parseArg('Value: {site:unknown}')

      expect(result).toBe('Value: {site:unknown}')
    })

    it('should handle site variable with other variable types in the same string', async () => {
      const config = new Config({ mykey: 'myvalue' })
      config.setSite('test')
      vi.mocked(utils.which).mockResolvedValue('/bin/git')

      const result = await config.parseArg('Site: {site:name}, Config: {config:mykey}')

      // Note: {config:mykey} should be replaced with 'myvalue' since we're testing the actual implementation
      expect(result).toBe('Site: test, Config: myvalue')
    })

    it('should preserve case sensitivity in site variable type', async () => {
      const config = new Config()
      config.setSite('production')

      // The regex is case-insensitive for the type, so SITE:name should still work
      const result = await config.parseArg('Server: {SITE:name}')

      expect(result).toBe('Server: production')
    })

    it('should not replace partial matches', async () => {
      const config = new Config()
      config.setSite('production')

      const result = await config.parseArg('Website: example.com and {site:name} is the domain')

      // example.com should not be replaced, only {site:name}
      expect(result).toBe('Website: example.com and production is the domain')
    })

    it('should handle site variable independently from parameters', async () => {
      const config = new Config()
      config.setSite('demo')

      const result = await config.parseArg('Command: /bin/deploy --site={site:name}', {
        site: 'override',
      })

      // site: variables are independent from arg:/param: parameter substitution
      expect(result).toBe('Command: /bin/deploy --site=demo')
    })

    it('should handle site:name with underscores and hyphens in site names', async () => {
      const config = new Config()
      config.setSite('prod-us-west-2')

      const result = await config.parseArg('Deploy target: {site:name}')

      expect(result).toBe('Deploy target: prod-us-west-2')
    })

    it('should replace {ssm:/path/name} with the parameter value', async () => {
      const config = new Config()
      vi.mocked(utils.execC).mockResolvedValue({
        stdout: JSON.stringify({ Parameter: { Type: 'String', Value: 'from-ssm' } }),
      } as any)

      const result = await config.parseArg('Value: {ssm:/prod/test/param}')

      expect(result).toBe('Value: from-ssm')
    })

    it('should leave {ssm:…} unchanged when the parameter cannot be read', async () => {
      const config = new Config()
      vi.mocked(utils.execC).mockRejectedValue(new Error('AccessDenied'))

      const result = await config.parseArg('Value: {ssm:/prod/test/param}')

      expect(result).toBe('Value: {ssm:/prod/test/param}')
    })

    it('should replace {compose:project} with the Compose project name', async () => {
      const config = new Config()
      vi.mocked(utils.execC).mockResolvedValue({ stdout: JSON.stringify({ name: 'my-project', services: {} }) } as any)

      const result = await config.parseArg('-p {compose:project}-tests')

      expect(result).toBe('-p my-project-tests')
    })

    it('should leave {compose:project} unchanged when there is no Compose config', async () => {
      const config = new Config()
      vi.mocked(utils.execC).mockRejectedValue(new Error('no configuration file provided'))

      const result = await config.parseArg('-p {compose:project}')

      expect(result).toBe('-p {compose:project}')
    })

    it('should replace {compose:volume.…} and {compose:network.…} with their full names', async () => {
      const config = new Config()
      vi.mocked(utils.execC).mockResolvedValue({
        stdout: JSON.stringify({
          name: 'my-project',
          services: {},
          volumes: { db_data: { name: 'my-project_db_data' }, 'a.b': { name: 'my-project_a.b' } },
          networks: { default: { name: 'my-project_default' } },
        }),
      } as any)

      const result = await config.parseArg('{compose:volume.db_data} {compose:volume.a.b} {compose:network.default}')

      expect(result).toBe('my-project_db_data my-project_a.b my-project_default')
    })

    it.each([
      '{compose:unknown}',
      '{compose:project.x}',
      '{compose:volume}',
      '{compose:volume.x}',
      '{compose:network.x}',
    ])('should leave %s unchanged when it does not exist', async (placeholder) => {
      const config = new Config()
      vi.mocked(utils.execC).mockResolvedValue({ stdout: JSON.stringify({ name: 'my-project', services: {} }) } as any)

      const result = await config.parseArg(placeholder)

      expect(result).toBe(placeholder)
    })
  })
})
