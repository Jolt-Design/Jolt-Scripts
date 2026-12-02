import { createReadStream, createWriteStream, statSync } from 'node:fs'
import { unlink } from 'node:fs/promises'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { createGzip } from 'node:zlib'
import ansis from 'ansis'
import { Command, Option } from 'clipanion'
import { execa } from 'execa'
import * as t from 'typanion'
import { delay, execC, which } from '../utils.js'
import JoltCommand from './JoltCommand.js'
import { useMainCheckout } from './Worktree.js'

/**
 * Format file size in human readable format
 */
function formatFileSize(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB']
  let size = bytes
  let unitIndex = 0

  while (size >= 1024 && unitIndex < units.length - 1) {
    size /= 1024
    unitIndex++
  }

  return `${size.toFixed(1)} ${units[unitIndex]}`
}

/**
 * Get database size in bytes
 */
async function getDatabaseSize(
  composeCommand: string,
  composeArgs: string[],
  containerInfo: { name: string; cliCommand: string; credentials: { db: string; user: string; pass: string } },
  cwd?: string,
): Promise<number | null> {
  try {
    const { name: container, cliCommand, credentials } = containerInfo

    // SQL query to get database size in bytes
    const sizeQuery = `SELECT SUM(data_length + index_length) AS size_bytes FROM information_schema.tables WHERE table_schema = '${credentials.db}';`

    const result = await execC(
      composeCommand,
      [
        ...composeArgs,
        'exec',
        container,
        cliCommand,
        '-h',
        '127.0.0.1',
        '-u',
        credentials.user,
        `-p${credentials.pass}`,
        credentials.db,
        '-e',
        sizeQuery,
        '--skip-column-names',
      ],
      {
        cwd,
        shell: false,
        reject: false,
      },
    )

    if (result.exitCode === 0 && result.stdout != null) {
      // Convert stdout to string regardless of its type
      const stdoutStr = String(result.stdout).trim()

      const sizeBytes = Number.parseInt(stdoutStr, 10)
      return Number.isNaN(sizeBytes) ? null : sizeBytes
    }

    return null
  } catch {
    return null
  }
}

/**
 * Monitor file size and show progress
 */
function startProgressMonitor(filePath: string, stderr: NodeJS.WritableStream, expectedSize?: number): () => void {
  const startTime = Date.now()

  const interval = setInterval(() => {
    try {
      const stats = statSync(filePath)
      const currentSize = stats.size
      const elapsed = Math.floor((Date.now() - startTime) / 1000)
      const bytesPerSecond = elapsed > 0 ? currentSize / elapsed : 0
      const rate = formatFileSize(bytesPerSecond)

      let progressText = `🛢️ Dumping... ${formatFileSize(currentSize)} written (${rate}/s, ${elapsed}s elapsed)`

      if (expectedSize && expectedSize > 0) {
        const percentage = Math.min(100, Math.floor((currentSize / expectedSize) * 100))
        progressText = `🛢️ Dumping... ${formatFileSize(currentSize)}/${formatFileSize(expectedSize)} (${percentage}%, ${rate}/s, ${elapsed}s elapsed)`
      }

      // Clear previous line and show progress
      stderr.write('\r\x1b[K') // Clear line
      stderr.write(ansis.blue(progressText))
    } catch {
      // File might not exist yet, ignore errors
    }
  }, 1000) // Update every second

  return () => {
    clearInterval(interval)
    stderr.write('\r\x1b[K') // Clear progress line
  }
}

export class DBDumpCommand extends JoltCommand {
  static paths = [['db', 'dump']]

  static usage = Command.Usage({
    category: 'Database',
    description: 'Dump the local Docker database to the seed file, or to a timestamped backup',
    details: `
      Runs the dump command inside the MySQL/MariaDB container. Without \`--backup\`, writes to the \`dbSeed\` file,
      overwriting it. With \`--backup\`, writes \`backup-<date>.sql.gz\` into \`dbBackupPath\`. A \`.gz\` seed name is
      gzipped.

      In a Git worktree, dumps from the main checkout's database container, using the worktree's database copy if it
      has one.

      Requires docker, compose and \`dbSeed\` (or \`dbBackupPath\` with \`--backup\`). Exits 2 if no database container
      is found.
    `,
    examples: [
      ['Update the seed file', '$0 db dump'],
      ['Take a timestamped backup', '$0 db dump --backup'],
    ],
  })
  requiredCommands = ['docker', 'compose']
  backup = Option.Boolean('--backup', false, { description: 'Create a timestamped backup file' })
  quiet = Option.Boolean('--quiet,-q', false, { description: 'Suppress progress output' })

  getRequiredConfig(): string[] {
    return this.backup ? ['dbBackupPath'] : ['dbSeed']
  }

  async command(): Promise<number | undefined> {
    const {
      backup,
      quiet,
      config,
      context: { stdout, stderr },
    } = this

    const worktree = await useMainCheckout(config)
    const cwd = worktree?.mainPath
    let filename: string
    let shouldGzip = backup

    if (backup) {
      const now = new Date()
      const date = now
        .toISOString()
        .replace('T', '_')
        .replace(/:/g, '-')
        .replace(/\.\d+Z.*$/, '')

      filename = `backup-${date}.sql`
    } else {
      const configSeed = await config.get('dbSeed')
      filename = configSeed as string
    }

    const [composeCommand, args] = await config.getComposeCommand()
    const containerInfo = await config.getDBContainerInfo()

    if (!containerInfo) {
      stderr.write(ansis.red(`🛢️ Couldn't find information about database container. Try setting config explicitly.\n`))
      return 2
    }

    const { name: container, dumpCommand, credentials, cliCommand } = containerInfo

    if (worktree) {
      credentials.db = worktree.copy ?? credentials.db

      if (!quiet) {
        stdout.write(
          ansis.blue(
            `🛢️ Worktree: using the main checkout's containers in ${worktree.mainPath}, database ${credentials.db}.\n`,
          ),
        )
      }
    }

    const backupPath = backup ? await config.get('dbBackupPath') : undefined
    let filePath = backup ? path.resolve(backupPath as string, filename) : path.resolve(filename)

    if (filePath.endsWith('.gz')) {
      shouldGzip = true
      filePath = filePath.replace(/\.gz$/, '')
    }

    if (!quiet) {
      stdout.write(ansis.blue(`🛢️ Dumping contents of the DB in container '${container}' to ${filePath}...\n`))
    }

    // Try to get database size for progress estimation
    let dbSize: number | null = null

    if (cliCommand && credentials.db && credentials.user && credentials.pass) {
      if (!quiet) {
        stdout.write(ansis.blue('🛢️ Getting database size for progress estimation...\n'))
      }

      dbSize = await getDatabaseSize(
        composeCommand,
        args,
        {
          name: container || '',
          cliCommand,
          credentials: {
            db: credentials.db,
            user: credentials.user,
            pass: credentials.pass,
          },
        },
        cwd,
      )

      if (dbSize && !quiet) {
        stdout.write(ansis.blue(`🛢️ Database size: ${formatFileSize(dbSize)}\n`))
      }
    }

    args.push(
      'exec',
      container || '',
      dumpCommand || '',
      '--skip-add-drop-table',
      '-u',
      credentials.user || '',
      `-p${credentials.pass}`,
      credentials.db || '',
    )

    // Start progress monitoring (only if not quiet)
    const stopProgress = quiet ? () => {} : startProgressMonitor(filePath, stderr, dbSize || undefined)

    let result: Awaited<ReturnType<typeof execa>>
    try {
      result = await execa(composeCommand, args, {
        buffer: { stdout: false },
        cwd,
        stderr,
        stdout: { file: filePath },
      })
    } finally {
      // Always stop progress monitoring
      stopProgress()
    }

    if (shouldGzip) {
      if (await which('gzip')) {
        stderr.write(ansis.blue('🛢️ Gzipping file...\n'))
        await execa('gzip', ['--force', filePath], { stdout, stderr })
        filePath = `${filePath}.gz`
      } else {
        stderr.write(ansis.blue('🛢️ Gzipping file using Node zlib...\n'))
        stderr.write(
          ansis.yellow('⚠️  Note: Using Node.js compression may be slower than external gzip for large files.\n'),
        )
        stderr.write(ansis.yellow('⚠️  Install the gzip command for improved performance.\n'))

        try {
          const gzipPath = `${filePath}.gz`
          const readStream = createReadStream(filePath)
          const writeStream = createWriteStream(gzipPath)
          const gzipStream = createGzip()

          await pipeline(readStream, gzipStream, writeStream)

          // Remove the original uncompressed file after successful compression
          await unlink(filePath)

          filePath = gzipPath
        } catch (error) {
          if (backup) {
            stderr.write(
              ansis.yellow(
                `🛢️ Wrote backup to ${filePath} but failed to compress: ${error instanceof Error ? error.message : String(error)}\n`,
              ),
            )
          } else {
            stderr.write(
              ansis.red(
                `🛢️ Wrote seed to ${filePath} but failed to compress: ${error instanceof Error ? error.message : String(error)}\n`,
              ),
            )
            return 2
          }
        }
      }
    }

    if (!quiet) {
      stdout.write(ansis.blue(`🛢️ Successfully dumped contents of the DB in container '${container}' to ${filePath}.\n`))
    }

    return result.exitCode
  }
}

export class DBResetCommand extends JoltCommand {
  static paths = [['db', 'reset']]

  static usage = Command.Usage({
    category: 'Database',
    description: 'Destroy the local database and cache volumes and recreate them from the seed',
    details: `
      Backs up the database first (\`db dump --backup\`; skip with \`--no-backup\`), runs \`compose down\`, **deletes
      the database and cache Docker volumes**, then runs \`compose up --detach\`. If \`devPlugins\` is configured, it
      waits for the database and activates those plugins.

      Without a backup the local data is lost. Only local Docker volumes are affected.

      Refused in a Git worktree, which shares the main checkout's database: exits 3 without changing anything.
    `,
    examples: [
      ['Reset, keeping a backup', '$0 db reset'],
      ['Reset quietly without a backup', '$0 db reset --quiet --no-backup'],
    ],
  })
  requiredCommands = ['docker', 'compose']
  quiet = Option.Boolean('--quiet,-q', false, { description: 'Suppress status output' })
  backup = Option.Boolean('--backup', true, { description: 'Backup existing DB first' })

  async command(): Promise<number | undefined> {
    const {
      backup,
      config,
      cli,
      context,
      context: { stdout, stderr },
      quiet,
    } = this

    const worktree = await useMainCheckout(config)

    if (worktree) {
      stderr.write(
        ansis.red(`🛢️ Can't reset the database from a Git worktree. Run this command in ${worktree.mainPath}.\n`),
      )
      return 3
    }

    if (!quiet) {
      stdout.write(ansis.blue('🛢️ Backing up current database...\n'))
    }

    if (backup) {
      const backupResult = await cli.run(['db', 'dump', '--backup'], context)

      if (backupResult > 0) {
        stderr.write(ansis.red('🛢️ Failed to backup database!\n'))
        return backupResult
      }
    }

    const [composeCommand, args] = await config.getComposeCommand()

    if (!quiet) {
      stdout.write(ansis.blue('🛢️ Bringing containers down...\n'))
    }

    await execC(composeCommand, [...args, 'down'], { context })

    const composeConfig = await config.getComposeConfig()
    const services = composeConfig?.services
    const volumes = composeConfig?.volumes

    if (!composeConfig || !services || !volumes) {
      stderr.write(ansis.red('🛢️ Failed to get compose config!\n'))
      return 1
    }

    const [dbConfig, cacheConfig] = await Promise.all([config.getDBContainerInfo(), config.getCacheContainerInfo()])
    const dbVolumes = dbConfig?.service.volumes || []
    const cacheVolumes = cacheConfig?.service.volumes || []
    const volumesToDelete = [...dbVolumes, ...cacheVolumes]
      .filter((x) => x.type === 'volume')
      .map((x) => x.source || '')
    const fullVolumeNames = []

    if (volumesToDelete.length > 0) {
      for (const volume of volumesToDelete) {
        if (!volumes[volume]) {
          stderr.write(ansis.red(`🛢️ Missing volume config in compose file for volume '${volume}'!\n`))
          return 2
        }

        fullVolumeNames.push(volumes[volume].name)
      }

      if (!quiet) {
        stdout.write(ansis.blue(`🛢️ Deleting the following volumes: ${fullVolumeNames.join(', ')}\n`))
      }

      await execC(await config.command('docker'), ['volume', 'rm', ...fullVolumeNames], {
        stdout: 'ignore',
        stderr,
        reject: false,
      })

      if (!quiet) {
        stdout.write(ansis.blue('🛢️ Deleted volumes.\n'))
      }
    } else if (!quiet) {
      stdout.write(ansis.yellow(`🛢️ Didn't find any DB or cache volumes to delete. Maybe there's a config issue?\n`))
    }

    if (!quiet) {
      stdout.write(ansis.blue('🛢️ Bringing containers back up...\n'))
    }

    await execC(composeCommand, [...args, 'up', '--detach'], { context })
    const devPlugins = await config.get('devPlugins')

    if (devPlugins) {
      // Wait until the DB is ready rather than for a fixed time, so small seeds don't wait for the full delay
      const timeout = await config.getDevPluginDelay()
      const awaitArgs = ['db', 'await', `--timeout=${timeout}`]

      if (quiet) {
        awaitArgs.push('--quiet')
      }

      const awaitResult = await cli.run(awaitArgs, context)

      if (awaitResult > 0) {
        stderr.write(ansis.red('🛢️ Database did not become available, so dev plugins were not activated!\n'))
        return awaitResult
      }

      if (!quiet) {
        stdout.write(ansis.blue('🛢️ Activating dev plugins...\n'))
      }

      const activateResult = await cli.run(
        ['wp', 'plugin', 'activate', ...devPlugins.split(',').map((x) => x.trim())],
        context,
      )

      if (activateResult > 0) {
        stderr.write(ansis.red('🛢️ Failed to activate dev plugins!\n'))
        return activateResult
      }
    }

    if (!quiet) {
      stdout.write(ansis.blue('🛢️ Done resetting DB!\n'))
    }

    return 0
  }
}

export class DBAwaitCommand extends JoltCommand {
  static paths = [['db', 'await']]

  static usage = Command.Usage({
    category: 'Database',
    description: 'Wait until the local database container accepts connections',
    details: `
      Pings the database once a second until it answers or the timeout (default 300 seconds) passes. The container
      defaults to the one found in the Compose config; pass a service name to choose another. In a Git worktree, it
      waits for the main checkout's container.

      Exits 0 when the database is ready, 1 if the container can't be found and 2 on timeout.
    `,
    examples: [
      ['Wait up to 5 minutes', '$0 db await'],
      ['Wait up to 60 seconds, quietly', '$0 db await --timeout=60 --quiet'],
    ],
  })
  requiredCommands = ['docker', 'compose']

  quiet = Option.Boolean('--quiet,-q', false, { description: 'Suppress status output' })

  timeout = Option.String('--timeout,-t', '300', {
    tolerateBoolean: false,
    validator: t.cascade(t.isNumber(), t.isPositive(), t.isInteger()),
    description: 'Timeout in seconds to wait for database availability',
  })

  target = Option.String({ required: false })

  async command(): Promise<number | undefined> {
    const {
      config,
      target,
      timeout,
      quiet,
      context: { stdout, stderr },
    } = this

    const endTime = Date.now() + timeout * 1000
    const worktree = await useMainCheckout(config)
    const realTarget = target || (await config.getDBContainerInfo())?.name
    const info = await config.getDBContainerInfo(realTarget)

    if (!realTarget || !info) {
      stderr.write(ansis.red(`🛢️ Unable to find info for DB ${realTarget}.\n`))
      return 1
    }

    if (!quiet) {
      if (worktree) {
        const database = worktree.copy ?? info.credentials.db
        stdout.write(
          ansis.blue(
            `🛢️ Worktree: using the main checkout's containers in ${worktree.mainPath}, database ${database}.\n`,
          ),
        )
      }

      stdout.write(ansis.blue(`🛢️ Waiting for DB container ${realTarget} to finish loading...\n`))
    }

    const [composeCommand, args] = await config.getComposeCommand()

    while (Date.now() <= endTime) {
      const result = await execC(
        composeCommand,
        [
          ...args,
          'exec',
          info.name,
          info.adminCommand,
          '-h',
          '127.0.0.1',
          '-u',
          info.credentials.user,
          `-p${info.credentials.pass}`,
          'ping',
        ],
        {
          cwd: worktree?.mainPath,
          reject: false,
          shell: false,
          timeout: endTime - Date.now(),
        },
      )

      if (result.exitCode === 0) {
        if (!quiet) {
          stdout.write(ansis.blue(`\n🛢️ DB container ${realTarget} is loaded.\n`))
        }

        return 0
      }

      await delay(1000)
    }

    stderr.write(ansis.red(`🛢️ Timed out waiting for DB container ${realTarget} for ${timeout} seconds.\n`))
    return 2
  }
}
