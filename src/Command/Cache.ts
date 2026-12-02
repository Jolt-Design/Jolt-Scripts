import ansis from 'ansis'
import { Command } from 'clipanion'
import { execC } from '../utils.js'
import JoltCommand from './JoltCommand.js'
import { useMainCheckout } from './Worktree.js'

export class CacheFlushCommand extends JoltCommand {
  static paths = [
    ['cache', 'flush'],
    ['cache', 'clean'],
    ['cache', 'clear'],
  ]

  static usage = Command.Usage({
    category: 'Local development',
    description: 'Flush the Redis/Valkey cache in the local Docker Compose stack',
    details: `
      Finds the Redis or Valkey service in the Compose config and runs \`flushall\` in it. Also available as
      \`cache clean\` and \`cache clear\`.

      In a Git worktree, flushes the main checkout's cache, which all its checkouts share.

      Requires docker and compose. Exits 1 if no cache container is found.
    `,
    examples: [['Flush the local cache', '$0 cache flush']],
  })

  requiredCommands = ['docker', 'compose']

  async command(): Promise<number | undefined> {
    const {
      config,
      context,
      context: { stdout, stderr },
    } = this

    const worktree = await useMainCheckout(config)
    const [composeCommand, args] = await config.getComposeCommand()
    const cacheInfo = await config.getCacheContainerInfo()

    if (!cacheInfo) {
      stderr.write(ansis.red("🗃️ Couldn't find a configured cache container.\n"))
      return 1
    }

    const { name: container, cliCommand } = cacheInfo

    if (worktree) {
      stdout.write(ansis.blue(`🗃️ Worktree: using the main checkout's containers in ${worktree.mainPath}.\n`))
    }

    stdout.write(ansis.blue(`🗃️ Clearing cache in container '${container}' using the ${cliCommand} command.\n`))
    args.push('exec', container, cliCommand, 'flushall')
    const result = await execC(composeCommand, args, { context, cwd: worktree?.mainPath })
    stdout.write(ansis.blue('🗃️ Cache cleared.\n'))
    return result.exitCode
  }
}
