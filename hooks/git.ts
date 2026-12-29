import type { EngineInterface } from 'claude-code'

import type { Base, Diff, FileChange, Repo, Scan } from '../types'
import { clean, parseChanges, parseUntracked, takeHunks } from './parse'

/** What a repository is compared with, where that is no branch. */
export const LAST_COMMIT = 'last commit'
export const NO_TARGET = 'no target branch'
export const NO_COMMITS = 'no commits yet'

const MAX_DEPTH = 4
const MAX_FOLDERS = 3000
const AT_ONCE = 8
const MAX_DIFF = 70_000

const SKIPPED = new Set([
  'node_modules',
  'bower_components',
  'vendor',
  'dist',
  'build',
  'out',
  'target',
  'venv',
  '__pycache__',
  'Pods',
])

async function mapSome<T, R>(
  list: readonly T[],
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = []
  for (let i = 0; i < list.length; i += AT_ONCE) {
    results.push(...(await Promise.all(list.slice(i, i + AT_ONCE).map(fn))))
  }

  return results
}

/**
 * The repositories under a folder, breadth first. The folder itself may be
 * one, and is still searched; one found beneath it is not searched further.
 */
async function findRepos(
  $: EngineInterface,
  root: string,
): Promise<{ names: string[]; isPartial: boolean }> {
  const names: string[] = []
  let level = ['']
  let seen = 0

  for (let depth = 0; depth <= MAX_DEPTH && level.length > 0; depth++) {
    if (seen + level.length > MAX_FOLDERS) {
      return { names: names.sort(), isPartial: true }
    }
    seen += level.length

    const next = await mapSome(level, async name => {
      // The workspace folder has to be readable; one beneath it need not be.
      const entries =
        name === ''
          ? await $.fs.list(root)
          : await $.fs.list(`${root}/${name}`).catch(() => [])
      // `.git` is a file in a worktree and in a submodule.
      const isRepo = entries.some(one => one.name === '.git')
      if (isRepo) names.push(name === '' ? '.' : name)
      if (isRepo && name !== '') return []

      return entries
        .filter(
          one =>
            one.kind === 'dir' &&
            !one.name.startsWith('.') &&
            !SKIPPED.has(one.name),
        )
        .map(one => (name === '' ? one.name : `${name}/${one.name}`))
    })
    level = next.flat()
  }

  return { names: names.sort(), isPartial: false }
}

/**
 * Runs git so that it only looks: no index refresh is written, and no
 * fsmonitor, pager or external diff a repository configures is started.
 */
async function git(
  $: EngineInterface,
  cwd: string,
  args: readonly string[],
  init: { stdin?: string; okCodes?: readonly number[] } = {},
): Promise<string> {
  const ran = await $.process.run(
    [
      'git',
      '--no-pager',
      '--literal-pathspecs',
      '-c',
      'core.fsmonitor=false',
      '-c',
      'core.quotePath=false',
      ...args,
    ],
    {
      cwd,
      env: { GIT_OPTIONAL_LOCKS: '0' },
      ...(init.stdin === undefined ? {} : { stdin: init.stdin }),
    },
  )
  if (!(init.okCodes ?? [0]).includes(ran.exitCode)) {
    throw new Error(
      ran.stderr.trim().split('\n')[0] || `git exited with ${ran.exitCode}`,
    )
  }

  return ran.stdout
}

const DIFF = ['diff', '--no-color', '--no-ext-diff', '--no-textconv']

async function tryGit(
  $: EngineInterface,
  cwd: string,
  args: readonly string[],
): Promise<string | undefined> {
  return git($, cwd, args).then(
    out => out.trim() || undefined,
    () => undefined,
  )
}

async function findBase(
  $: EngineInterface,
  path: string,
  base: Base,
): Promise<{ rev: string; label: string }> {
  const head = await tryGit($, path, ['rev-parse', '-q', '--verify', 'HEAD'])
  if (!head) {
    const rev = await git($, path, ['hash-object', '-t', 'tree', '--stdin'], {
      stdin: '',
    })

    return { rev: rev.trim(), label: NO_COMMITS }
  }
  if (base === 'branch') {
    const remote = await tryGit($, path, [
      'symbolic-ref',
      '-q',
      '--short',
      'refs/remotes/origin/HEAD',
    ])
    for (const name of [
      remote,
      'origin/main',
      'origin/master',
      'main',
      'master',
    ]) {
      const rev = name && (await tryGit($, path, ['merge-base', 'HEAD', name]))
      if (rev) return { rev, label: clean(name) }
    }
  }

  return { rev: head, label: base === 'branch' ? NO_TARGET : LAST_COMMIT }
}

async function readRepo(
  $: EngineInterface,
  root: string,
  name: string,
  base: Base,
): Promise<Repo> {
  const path = name === '.' ? root : `${root}/${name}`
  try {
    const [found, branch] = await Promise.all([
      findBase($, path, base),
      tryGit($, path, ['symbolic-ref', '-q', '--short', 'HEAD']),
    ])
    const [changes, untracked] = await Promise.all([
      git($, path, [
        ...DIFF,
        '--raw',
        '--numstat',
        '-z',
        '-M',
        found.rev,
        '--',
      ]),
      git($, path, ['ls-files', '--others', '--exclude-standard', '-z']),
    ])
    const tracked = parseChanges(changes)
    const known = new Set(tracked.map(file => file.path))
    const files: FileChange[] = [
      ...tracked,
      // Taken out of the index and still on disk: listed by both.
      ...parseUntracked(untracked).filter(file => !known.has(file.path)),
    ].sort((a, b) => (a.path < b.path ? -1 : 1))

    return {
      name,
      path,
      branch: clean(branch ?? 'detached HEAD'),
      baseRev: found.rev,
      baseLabel: found.label,
      files,
    }
  } catch (error) {
    return {
      name,
      path,
      branch: '',
      baseRev: '',
      baseLabel: '',
      files: [],
      error: clean(error instanceof Error ? error.message : String(error)),
    }
  }
}

export async function scanWorkspace(
  $: EngineInterface,
  root: string,
  base: Base,
  known: Scan | null = null,
): Promise<Scan> {
  // Searching the folders is the slow part, so a known list spares it.
  const { names, isPartial } = known
    ? { names: known.repos.map(repo => repo.name), isPartial: known.isPartial }
    : await findRepos($, root)

  return {
    root,
    repos: await mapSome(names, name => readRepo($, root, name, base)),
    isPartial,
  }
}

export async function readDiff(
  $: EngineInterface,
  repo: Repo,
  file: FileChange,
): Promise<Diff> {
  try {
    const out =
      file.status === '?'
        ? await git(
            $,
            repo.path,
            // `--no-index` exits 1 when the two differ, as they do here.
            [...DIFF, '--no-index', '--', '/dev/null', `./${file.path}`],
            { okCodes: [0, 1] },
          )
        : await git($, repo.path, [
            ...DIFF,
            '-M',
            repo.baseRev,
            '--',
            ...(file.from === undefined ? [] : [file.from]),
            file.path,
          ])
    const { diff, isCut } = takeHunks(out, MAX_DIFF)
    if (isCut) {
      return { diff, note: 'Long diff: only the first part is shown.' }
    }
    if (diff !== '') return { diff }

    return {
      diff,
      note: /^(Binary files|GIT binary patch)/m.test(out)
        ? 'Binary file.'
        : file.from !== undefined
          ? `Moved from ${clean(file.from)}, text unchanged.`
          : 'No text changes (an empty file, or only its mode changed).',
    }
  } catch (error) {
    return {
      diff: '',
      note: clean(error instanceof Error ? error.message : String(error)),
    }
  }
}
