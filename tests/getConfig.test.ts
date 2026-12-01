import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs/promises')>()),
  readFile: vi.fn(),
}))

vi.mock('../src/utils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/utils.js')>()),
  fileExists: vi.fn(),
}))

const globalPath = path.join('/xdg', 'jolt', 'config.json')

async function load(files: Record<string, unknown>) {
  // getConfig() caches its result, so each test needs a fresh copy of the modules
  vi.resetModules()
  const utils = await import('../src/utils.js')
  const fs = await import('node:fs/promises')

  vi.mocked(utils.fileExists).mockImplementation(async (file) => String(file) in files)
  vi.mocked(fs.readFile).mockImplementation(async (file) => {
    const contents = files[String(file)]

    return Buffer.from(typeof contents === 'string' ? contents : JSON.stringify(contents))
  })

  const { default: getConfig, getSiteConfig } = await import('../src/Config.js')

  return { config: await getConfig(), getSiteConfig }
}

describe('getConfig', () => {
  beforeEach(() => {
    vi.stubEnv('XDG_CONFIG_HOME', '/xdg')
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('should return an empty config when there are no files', async () => {
    const { config } = await load({})

    expect(config.internalConfig).toEqual({})
    expect(config.configPaths).toEqual([])
  })

  it('should use only the first repo file', async () => {
    const { config } = await load({ '.jolt.json': { imageName: 'json' }, '.env': 'BRANCH=env' })

    expect(config.internalConfig).toEqual({ imageName: 'json' })
    expect(config.configPaths).toEqual([path.resolve('.jolt.json')])
  })

  it('should skip an empty repo file', async () => {
    const { config } = await load({ '.jolt.json': '', '.env': 'IMAGE_NAME=env' })

    expect(config.internalConfig).toEqual({ imageName: 'env' })
  })

  it('should let each layer override the one before it', async () => {
    const { config } = await load({
      [globalPath]: { imageName: 'global', branch: 'global', repo: 'global' },
      '.jolt.json': { imageName: 'repo', branch: 'repo' },
      '.jolt.local.json': { imageName: 'local' },
    })

    expect(config.internalConfig).toEqual({ imageName: 'local', branch: 'repo', repo: 'global' })
    expect(config.configPaths).toEqual([globalPath, '.jolt.json', '.jolt.local.json'].map((x) => path.resolve(x)))
  })

  it('should merge over a repo .env file', async () => {
    const { config } = await load({ '.env': 'IMAGE_NAME=env\nBRANCH=env', '.jolt.local.json': { branch: 'local' } })

    expect(config.internalConfig).toEqual({ imageName: 'env', branch: 'local' })
  })

  it('should merge objects and replace arrays', async () => {
    const { config } = await load({
      '.jolt.json': {
        prepareCommands: ['one', 'two'],
        sites: { eu: { branch: 'eu', repo: 'eu' }, au: { branch: 'au' } },
      },
      '.jolt.local.json': { prepareCommands: ['three'], sites: { eu: { branch: 'local' } } },
    })

    expect(config.internalConfig).toEqual({
      prepareCommands: ['three'],
      sites: { eu: { branch: 'local', repo: 'eu' }, au: { branch: 'au' } },
    })
  })

  it('should pass the merged config to site configs', async () => {
    const { getSiteConfig } = await load({
      '.jolt.json': { sites: { eu: { branch: 'eu' } } },
      '.jolt.local.json': { sites: { eu: { branch: 'local' } } },
    })
    const siteConfig = await getSiteConfig('eu')

    expect(await siteConfig.get('branch')).toBe('local')
    expect(siteConfig.configPaths).toHaveLength(2)
  })

  it('should use ~/.config when XDG_CONFIG_HOME is not set', async () => {
    vi.stubEnv('XDG_CONFIG_HOME', '')
    vi.stubEnv('HOME', '/home/test')
    const { config } = await load({ '/home/test/.config/jolt/config.json': { imageName: 'global' } })

    expect(config.internalConfig).toEqual({ imageName: 'global' })
  })
})
