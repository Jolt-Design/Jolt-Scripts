# jolt-scripts

A TypeScript CLI tool that provides DevOps automation commands for WordPress/Docker development and AWS deployment workflows.

## Commands

Commands are grouped as follows. Run `jolt --help` for the full list.

- **AWS** (`jolt aws ...`): ECS deploys and status, S3 sync, log tailing, CodeBuild, CloudFront invalidation.
- **Config** (`jolt config ...`): show the resolved config, list sites, create `.jolt.json`.
- **Database** (`jolt db ...`): dump, reset and wait for the local database.
- **Docker** (`jolt docker ...`, `jolt build`): build, tag, log in to ECR, push.
- **Hosting** (`jolt nexcess ...`, `jolt ssh`, `jolt rsync`): Nexcess deploys and server access.
- **Local development** (`jolt prepare`, `jolt cache flush`, `jolt worktree ...`): set up a checkout or a Git worktree and clear the cache.
- **Utilities** (`jolt cmd`, `jolt template`): run commands and files with placeholders resolved.
- **WordPress** (`jolt wp ...`): WP-CLI and WordPress updates.

## Help

- `jolt --help` lists the commands and `jolt <command> --help` describes one, with its options, requirements and examples.
- `jolt reference` prints the help for every command plus the shared concepts (config files, sites, templating, exit codes) in one go.
- `jolt --version` prints the installed version.
- [docs/agent-guide.md](docs/agent-guide.md) is shipped in the package for agents working in repos that use Jolt Scripts, at `node_modules/@joltdesign/scripts/docs/agent-guide.md`.

## Configuration

Jolt Scripts merges configuration from up to three layers, each overriding the one before it:

1. Global: `~/.config/jolt/config.json` (or `$XDG_CONFIG_HOME/jolt/config.json`), for settings on one machine
2. Repo: the first non-empty file out of `.jolt.json`, `./bin/.env` and `.env`
3. Local: `.jolt.local.json`, for settings in one checkout. Add it to the repo's `.gitignore`

Objects such as `sites` are merged key by key. Anything else, including arrays such as `prepareCommands`, is replaced.

### JSON Schema

A JSON schema is automatically generated from the Zod schema at `jolt-config.schema.json` for IDE autocompletion and validation. The schema is regenerated automatically when building the project. You can reference it in your `.jolt.json` file:

```json
{
  "$schema": "./node_modules/@joltdesign/scripts/jolt-config.schema.json",
  "imageName": "my-app",
  "awsRegion": "us-east-1",
  "ecsCluster": "production-cluster"
}
```

### Configuration Properties

The configuration supports the following properties:

#### AWS Configuration

- `awsRegion`: AWS region for operations (default: "eu-west-1")
- `ecsCluster`/`devEcsCluster`: ECS cluster names for production/development
- `ecsService`/`devEcsService`: ECS service names for production/development
- `codebuildProject`/`devCodebuildProject`: CodeBuild project names
- `cloudfrontDistribution`: CloudFront distribution ID

#### Docker Configuration

- `imageName`: Docker image name for production builds
- `devImageName`: Docker image name for development (overrides imageName + dev suffix)
- `buildPlatform`: Docker build platform (e.g., "linux/amd64")
- `buildContext`: Docker build context path (default: ".")
- `ecrBaseUrl`: ECR repository base URL

#### SSH & Deployment Configuration

- `sshAccount`/`devSshAccount`: SSH accounts for deployments (user@host format)
- `sshPort`: SSH port number (default: "22")
- `liveFolder`/`devFolder`: Remote folder paths for deployments
- `branch`/`devBranch`: Git branches for deployments
- `repo`: Git repository URL

#### Site-Specific Configuration

Use the `sites` object to define site-specific overrides:

```json
{
  "ecsCluster": "production-cluster",
  "sites": {
    "staging": {
      "ecsCluster": "staging-cluster",
      "ecsService": "my-app-staging"
    }
  }
}
```

#### Command Overrides

Override external tool commands:

- `dockerCommand`, `composeCommand`, `terraformCommand`
- `nodeCommand`, `yarnCommand`, `awsCommand`
- `sshCommand`, `rsyncCommand`, `gitCommand`, `gzipCommand`

#### Placeholders

Config values and command arguments can contain `{type:name}` placeholders, such as `{conf:themePath}`, `{tf:db_seeds_bucket}` or `{cmd:yarn}`. If a placeholder can't be resolved, it's left as written.

These come from the output of `docker compose config` for the current directory:

- `{compose:project}`: the project name
- `{compose:volume.db_data}`: the full name of the `db_data` volume
- `{compose:network.default}`: the full name of the `default` network

`{ssm:/path/to/parameter}` reads an AWS SSM parameter with `aws ssm get-parameter --with-decryption`, in `AWS_REGION` (default `eu-west-1`). Values are cached for the rest of the run. Values of `SecureString` parameters are replaced with `***` wherever Jolt Scripts prints the command it's running. The same goes for Terraform outputs marked `sensitive` that are read with `{tf:…}`.

#### WordPress Updates

`wpUpdates` configures `jolt wp update`:

- `doNotUpdate`: plugins and themes to skip
- `pluginFolder`, `themeFolder`, `wpRoot`: WordPress paths (defaults: `code/wp-content/plugins`, `code/wp-content/themes`, `code/`)
- `acfProLicense`: ACF Pro license key (default: `{ssm:/prod/sharedInfrastructure/acfPro/licenseKey}`)

ACF Pro only sends its license key with update checks when the key was activated on the current home URL, and under WP-CLI that's usually the live URL from the database. When ACF Pro is installed, `jolt wp update` re-saves the key against the WP-CLI home URL before checking plugins, and puts the original option back afterwards. If ACF's server says the key isn't activated on that URL, it activates it there. It uses `acfProLicense` if it resolves, otherwise the key already in the database.

#### Prepare Commands

Define preparation commands to run before builds:

```json
{
  "prepareCommands": [
    "yarn install",
    {
      "cmd": "yarn build",
      "name": "Build application",
      "timing": "normal",
      "fail": true,
      "worktree": "up"
    }
  ]
}
```

`worktree` also runs the command in a Git worktree, as part of `jolt worktree setup` or `jolt worktree up`.

#### Git Worktrees

`jolt worktree` runs a repo's site from a Git worktree beside the main checkout's. See `jolt worktree setup --help` and the other commands' help for details.

- `jolt worktree setup` writes a `compose.override.yml`, which needs to be in the repo's `.gitignore`, and installs what lint, builds and tests need
- `jolt worktree up` starts the site on the main checkout's database, cache and mail, or on its own copy of the database with `--copy-db`
- `jolt worktree list` shows each checkout's ports
- `jolt worktree down` removes the worktree's containers and drops its database copy

In a worktree, `jolt db` and `jolt cache` use the main checkout's containers, and the worktree's database copy if it has one. `jolt db reset` is refused there.

They use `wpContainer` and `wpCliContainer`. `--copy-db` also uses `dbRootPass` (default: `joltwprootpass`), which has to match the local database container's root password.
