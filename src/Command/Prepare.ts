import { readdir } from 'node:fs/promises'
import ansis from 'ansis'
import { Command, Option } from 'clipanion'
import * as t from 'typanion'
import getConfig, { type Config } from '../Config.js'
import { ConfigValidationError } from '../errors.js'
import type { PrepareCommandConfig, PrepareTimingOption } from '../types/index.js'
import { directoryExists, execC } from '../utils.js'
import JoltCommand from './JoltCommand.js'

async function shouldPrepareHusky(): Promise<boolean> {
  return await directoryExists('.husky')
}

export async function prepareHusky(config: Config, stdout: NodeJS.WritableStream): Promise<void> {
  if (!(await shouldPrepareHusky())) {
    return
  }

  stdout.write(ansis.white('  🐕 Preparing Husky hooks... '))

  const packageJson = await config.getPackageJson()

  const isHuskyInDeps = Boolean(packageJson?.dependencies?.husky || packageJson?.devDependencies?.husky)

  // Check if we're using Yarn 2+ by looking at packageManager field
  const isYarn2Plus = Boolean(
    packageJson?.packageManager?.startsWith('yarn@') &&
      // Extract version, handling both normal versions and SHA versions
      Number.parseInt(packageJson.packageManager.split('@')[1].split(/[+.]/)[0], 10) >= 2,
  )

  let huskyCommand: string
  let huskyArgs: string[]

  if (isHuskyInDeps) {
    huskyCommand = await config.command('yarn')
    huskyArgs = ['run', 'husky']
  } else if (isYarn2Plus) {
    huskyCommand = await config.command('yarn')
    huskyArgs = ['dlx', '--quiet', '--package', 'husky', 'husky']
  } else {
    huskyCommand = await config.command('npx')
    huskyArgs = ['--yes', '--prefer-offline', 'husky']
  }

  await execC(huskyCommand, huskyArgs)
  stdout.write(ansis.green('OK\n'))
}

async function shouldPrepareTofu(): Promise<boolean> {
  const files = await readdir('.')
  return Boolean(files.find((x) => x.match(/\.(tf|tofu)$/)))
}

async function shouldPrepareDbSeeds(): Promise<boolean> {
  const config = await getConfig()
  const packageJson = await config.getPackageJson()
  return Boolean(packageJson?.scripts?.['download-db-seeds'])
}

async function shouldPrepareDevPlugins(): Promise<boolean> {
  const config = await getConfig()
  const devPlugins = config.get('devPlugins')

  if (!devPlugins) {
    return false
  }

  const packageJson = await config.getPackageJson()
  const hasWpCommand = Boolean(packageJson?.scripts?.wp)
  return hasWpCommand
}

export async function runPrepareCommands(
  { cli, config, context }: JoltCommand,
  getCommands: (config: Config) => PrepareCommandConfig[],
): Promise<number> {
  const { stderr, stdout } = context
  let commands: PrepareCommandConfig[]

  try {
    commands = getCommands(config)
  } catch (error) {
    if (error instanceof ConfigValidationError) {
      stderr.write(ansis.red(`${error.message}\n`))
      return 1
    }

    throw error
  }

  for (const command of commands) {
    const name = command.name || command.cmd

    stdout.write(ansis.white(`  ➕ Running command from config: ${ansis.blue(name)}...\n`))

    const cwdArgs = command.dir ? ['--cwd', command.dir] : []
    const quietArgs = command.hidden ? ['--quiet'] : []
    const args = ['cmd', ...quietArgs, ...cwdArgs, command.cmd]
    const retval = await cli.run(args, context)

    if (command.hidden && retval === 0) {
      stdout.write(ansis.blue(`Running command: ${ansis.dim('[output hidden by configuration]')}\n`))
    }

    if (command.fail && retval > 0) {
      stderr.write(ansis.red(`Error running prepare step ${name}: Returned code ${retval}\n`))
      return retval
    }
  }

  return 0
}

export class PrepareCommand extends JoltCommand {
  static paths = [['prepare']]

  static usage = Command.Usage({
    category: 'Local development',
    description: 'Prepare a fresh checkout for development',
    details: `
      Runs, in order: \`early\` prepare commands from config; Husky hooks (if \`.husky\` exists); \`tofu init\` and
      \`tofu refresh\` (if there are .tf or .tofu files); \`yarn run download-db-seeds\` (if package.json has that
      script); starting the Compose stack, waiting for the DB and activating \`devPlugins\` (if configured and
      package.json has a \`wp\` script); then the \`normal\` prepare commands from config.

      Each built-in step can be skipped with its \`--no-*\` flag. A prepare command from config that has \`fail\` set
      stops the run with its exit code.
    `,
    examples: [
      ['Prepare everything', '$0 prepare'],
      ['Prepare without starting the stack or plugins', '$0 prepare --no-dev-plugins'],
    ],
  })

  devPlugins = Option.Boolean('--dev-plugins', true, { description: 'Install development plugins' })
  husky = Option.Boolean('--husky', true, { description: 'Install Husky Git hooks' })
  tofu = Option.Boolean('--tofu', true, { description: 'Install OpenTofu/Terraform' })
  dbSeeds = Option.Boolean('--download-db-seeds', true, { description: 'Download database seeds' })

  pluginDelay = Option.String('--plugin-delay', {
    required: false,
    validator: t.cascade(t.isNumber(), [t.isInteger(), t.isPositive()]),
    description: 'Delay in seconds between plugin installations',
  })

  async runPrepareCommands(timing: PrepareTimingOption): Promise<number> {
    return await runPrepareCommands(this, (config) => config.getPrepareCommands(timing))
  }

  async command(): Promise<number | undefined> {
    const {
      cli,
      config,
      context,
      context: { stdout },
      dbSeeds,
      devPlugins,
      husky,
      pluginDelay,
      tofu,
    } = this

    const indent = '  '

    stdout.write(ansis.blue.bold('📋 Preparing repo...\n'))

    const earlyExitCode = await this.runPrepareCommands('early')

    if (earlyExitCode > 0) {
      return earlyExitCode
    }

    if (husky) {
      await prepareHusky(config, stdout)
    }

    if (tofu && (await shouldPrepareTofu())) {
      stdout.write(ansis.white(`${indent}🌍 Preparing Terraform variables... `))
      const tofuCmd = await config.command('tofu')
      await execC(tofuCmd, ['init'])
      await execC(tofuCmd, ['refresh'])
      stdout.write(ansis.green('OK\n'))
    }

    if (dbSeeds && (await shouldPrepareDbSeeds())) {
      stdout.write(ansis.white(`${indent}🛢️  Downloading DB seeds... `))
      const yarn = await config.command('yarn')
      await execC(yarn, ['run', 'download-db-seeds'])
      stdout.write(ansis.green('OK\n'))
    }

    if (await shouldPrepareDevPlugins()) {
      if (devPlugins) {
        stdout.write(ansis.white(`${indent}🐳 Starting Compose stack...\n`))
        const [compose, args] = await config.getComposeCommand()
        await execC(compose, [...args, 'up', '--build', '-d'], { context })

        const delaySeconds = pluginDelay && pluginDelay > 0 ? pluginDelay : await config.getDevPluginDelay()
        stdout.write(ansis.white(`${indent}🕘 Waiting up to ${delaySeconds} seconds for DB to populate... `))
        await cli.run(['db', 'await', `--timeout=${delaySeconds}`, '--quiet'], context)
        stdout.write(ansis.green('OK\n'))

        stdout.write(ansis.white(`${indent}🔌 Activating dev plugins... `))
        const yarn = await config.command('yarn')
        await execC(yarn, ['run', 'wp', 'plugin', 'activate', await config.get('devPlugins')])
        stdout.write(ansis.green('OK\n'))
      } else {
        stdout.write(ansis.white(`${indent}🔌 Skipping dev plugins... ${ansis.yellow('SKIPPED')}\n`))
      }
    }

    const normalExitCode = await this.runPrepareCommands('normal')

    if (normalExitCode > 0) {
      return normalExitCode
    }

    stdout.write(ansis.blue.bold('\n📋 Repo prepared.\n'))
    return 0
  }
}
