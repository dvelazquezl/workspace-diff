import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, RenderSurface } from 'claude-code'

import type { Base, FileChange, OpenFile, Repo, Scan, View } from '../types'
import {
  LAST_COMMIT,
  NO_COMMITS,
  NO_TARGET,
  readDiff,
  scanWorkspace,
} from './git'
import { clean, shorten, splitHunks, splitPath } from './parse'

const PANE = 'workspace-diff'
const TITLE = 'Workspace Diff'
const PAGE = 100
const SETTLE_MS = 800
/** The same with no pane open, when only the bar's counts are at stake. */
const IDLE_SETTLE_MS = 3000
const MAX_HUNKS = 100
const MAX_CHIPS = 6
/** Cells across, below which a diff takes the list's place. */
const MIN_SPLIT = 56
/** Cells asked of a terminal's dock; other surfaces have a width of their own. */
const COLUMNS = 140

const FIRST_VIEW: View = { root: '', base: 'head', collapsed: [], limits: {} }

const scan = atom({ plugin: 'workspace-diff', key: 'scan' } as const, null, {
  shape: 'scan-1',
})
const view = atom(
  { plugin: 'workspace-diff', key: 'view' } as const,
  FIRST_VIEW,
  { shape: 'view-1' },
)
const open = atom({ plugin: 'workspace-diff', key: 'open' } as const, null, {
  shape: 'open-3',
})
const busy = atom({ plugin: 'workspace-diff', key: 'busy' } as const, false, {
  shape: 'busy-1',
})

/** Tools that leave the files as they were. */
const READERS = new Set(['Read', 'Glob', 'Grep', 'WebFetch', 'WebSearch'])

const STATUS_COLOR: Record<string, string> = {
  '?': 'success',
  A: 'success',
  D: 'error',
  U: 'error',
}

const STATUS_NAME: Record<string, string> = {
  '?': 'new file',
  A: 'added',
  C: 'copied',
  D: 'deleted',
  M: 'modified',
  R: 'renamed',
  T: 'type changed',
  U: 'conflict',
}

/** A faint bar that suits light and dark; a terminal takes no alpha. */
function tint(surface: RenderSurface): { backgroundColor?: string } {
  return surface === 'terminal' ? {} : { backgroundColor: '#8080801f' }
}

function repoLabel(root: string, name: string): string {
  return clean(name === '.' ? (root.split('/').pop() ?? '.') : name)
}

/** A branch and its target, as a pull request shows them. */
function comparison(branch: string, target: string): string {
  switch (target) {
    case LAST_COMMIT:
      return `${branch} · compared with its last commit`
    case NO_TARGET:
      return `${branch} · no target branch found, compared with its last commit`
    case NO_COMMITS:
      return `${branch} · no commits yet`
    default:
      return `${branch} → ${target}`
  }
}

function sum(files: readonly FileChange[], key: 'added' | 'removed'): number {
  return files.reduce((total, file) => total + (file[key] ?? 0), 0)
}

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`
}

async function resolveRoot($: EngineInterface, asked: string): Promise<string> {
  let path = asked.trim().replace(/^(["'])(.*)\1$/, '$2')
  if (path === '~' || /^~[\\/]/.test(path)) {
    const home = (await $.env.get('HOME')) ?? (await $.env.get('USERPROFILE'))
    path = (home ?? '~') + path.slice(1)
  }
  if (!/^([\\/]|[A-Za-z]:[\\/])/.test(path)) {
    path = `${await $.session.cwd()}/${path}`
  }

  // Folded here so `..` names a folder in the pane.
  const parts: string[] = []
  for (const part of path.split(/[\\/]/)) {
    if (part === '..') parts.pop()
    else if (part !== '.' && part !== '') parts.push(part)
  }

  return (/^[A-Za-z]:/.test(path) ? '' : '/') + parts.join('/')
}

let running: Promise<void> | undefined
let isStale = false
let isWaiting = false
let isSearchDue = false

async function scanOnce($: EngineInterface): Promise<void> {
  const asked = await read($, view)
  const root = asked.root || (await resolveRoot($, ''))
  const before = await read($, scan)
  const known = !isSearchDue && before?.root === root ? before : null
  isSearchDue = false
  const found = await scanWorkspace($, root, asked.base, known)
  await update($, scan, () => found)

  const shown = await read($, open)
  const repo = found.repos.find(one => one.path === shown?.repoPath)
  // One git just failed on is left as it is.
  if (!shown || !repo || repo.error !== undefined) return
  const file = repo.files.find(one => one.path === shown.file.path)
  const fresh = file
    ? await loadFile($, repo, file)
    : {
        ...shown,
        file: { path: shown.file.path, status: '' },
        branch: repo.branch,
        baseLabel: repo.baseLabel,
        diff: '',
        note: 'This file has no changes any more.',
      }
  // The person may have opened another meanwhile: theirs stays.
  await update($, open, now => (now && isSame(now, shown) ? fresh : now))
}

/**
 * One scan at a time; an ask during one has it run once more. `counts` keeps
 * to the repositories already found.
 */
function refresh(
  $: EngineInterface,
  scope: 'search' | 'counts' = 'search',
): Promise<void> {
  isStale = true
  if (scope === 'search') isSearchDue = true
  running ??= (async () => {
    await update($, busy, () => true)
    try {
      while (isStale) {
        isStale = false
        await scanOnce($)
      }
    } finally {
      running = undefined
      await update($, busy, () => false)
    }
  })()

  return running
}

/** The bar is for a workspace: one repository has the app's own Changes. */
function hasBar(found: Scan | null): found is Scan {
  return found !== null && found.repos.length > 1
}

/** The first scan, for the bar: nobody asked, so not of a home folder. */
async function scanUnasked($: EngineInterface): Promise<void> {
  if ((await $.session.surfaces()).length === 0) return
  const asked = await read($, view)
  if (asked.root === '') {
    const root = await resolveRoot($, '')
    const home = (await $.env.get('HOME')) ?? (await $.env.get('USERPROFILE'))
    if (root === '/' || (home && root === (await resolveRoot($, home)))) return
  }
  await refresh($)
}

async function refreshSoon(
  $: EngineInterface,
  scope: 'search' | 'counts',
): Promise<void> {
  if (scope === 'search') isSearchDue = true
  if (isWaiting) return
  isWaiting = true
  const panes = await $.ui.panes().catch(() => [])
  const isOpen = panes.some(pane => pane.id === PANE)
  if (!isOpen && !hasBar(await read($, scan))) {
    isWaiting = false
    return
  }
  $.clock.after(isOpen ? SETTLE_MS : IDLE_SETTLE_MS, () => {
    isWaiting = false
    void refresh($, 'counts').catch(() => undefined)
  })
}

function isSame(one: OpenFile, other: OpenFile): boolean {
  return one.repoPath === other.repoPath && one.file.path === other.file.path
}

async function loadFile(
  $: EngineInterface,
  repo: Repo,
  file: FileChange,
): Promise<OpenFile> {
  return {
    repoName: repo.name,
    repoPath: repo.path,
    branch: repo.branch,
    baseLabel: repo.baseLabel,
    file,
    ...(await readDiff($, repo, file)),
  }
}

/**
 * Closes a pane that is open behind another, ahead of opening it: a second
 * open need not bring it to the front.
 */
async function closeHidden($: EngineInterface, id: string): Promise<void> {
  const before = (await $.ui.panes()).find(pane => pane.id === id)
  if (before && !before.isShown) await $.ui.close({ id })
}

/** Opens the list from the bar: on one repository, or with all unfolded. */
async function openList($: EngineInterface, only?: string): Promise<void> {
  const found = await read($, scan)
  const names = found?.repos.map(repo => repo.name) ?? []
  await update($, view, now => ({
    ...now,
    collapsed: only === undefined ? [] : names.filter(name => name !== only),
  }))
  if (only !== undefined) {
    await update($, open, now => (now?.repoName === only ? now : null))
  }
  await closeHidden($, PANE)
  await $.ui.open({ id: PANE, title: TITLE, focus: true, columns: COLUMNS })
  void refresh($).catch(() => undefined)
}

let opening = 0

/** Shows a file beside the list, from its top. */
async function openFile(
  $: EngineInterface,
  repo: Repo,
  file: FileChange,
): Promise<void> {
  const mine = ++opening
  const loaded = await loadFile($, repo, file)
  // A press on another file while this one loaded wins.
  if (mine !== opening) return
  await update($, open, () => loaded)
  await $.ui.scroll({ to: 'start', in: PANE }).catch(() => undefined)
}

async function closeFile($: EngineInterface): Promise<void> {
  opening++
  await update($, open, () => null)
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'workspace-diff',
      description:
        'Show the git changes of every repository in this folder, or in the folder you name',
    })
    void scanUnasked($).catch(() => undefined)

    return next(e)
  })

  // An app joins after the session has started.
  on('session.attach', async ($, e, next) => {
    const attached = await next(e)
    if ((await read($, scan)) === null) {
      void scanUnasked($).catch(() => undefined)
    }

    return attached
  })

  on('command.run', { command: 'workspace-diff' }, async ($, e) => {
    const before = await read($, view)
    const root =
      e.args.trim() === '' ? before.root : await resolveRoot($, e.args)
    if (root !== before.root) {
      await update($, scan, () => null)
      await closeFile($)
      await update($, view, now => ({
        ...now,
        root,
        collapsed: [],
        limits: {},
      }))
    }
    await $.ui.open({ id: PANE, title: TITLE, columns: COLUMNS })
    try {
      await refresh($)
    } catch (error) {
      // Back to the folder that worked, so Refresh is not stuck on this one.
      await update($, view, now => ({ ...now, root: before.root }))
      const why = error instanceof Error ? error.message : String(error)

      return { text: `Could not read ${root || 'this folder'}: ${why}` }
    }
    const found = await read($, scan)
    const repos = found?.repos ?? []
    const changed = repos.filter(repo => repo.files.length > 0).length

    return {
      text: `${found?.root}: ${plural(repos.length, 'repository', 'repositories')}, ${changed} with changes.`,
    }
  })

  on('tool.call', async ($, e, next) => {
    const ran = await next(e)
    if (!READERS.has(e.tool)) void refreshSoon($, 'counts')

    return ran
  })

  on('turn.complete', async ($, e, next) => {
    void refreshSoon($, 'search')

    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const found = await read($, scan)
    if (e.props.hasSurvey || !hasBar(found)) return next(e)
    const { Box, Button, Text } = $.ui.resolve(e)
    const changed = found.repos.filter(repo => repo.files.length > 0)
    const shown = changed.slice(0, MAX_CHIPS)
    const rest = changed.length - shown.length

    return (
      <Box gap={1} flexWrap="wrap" alignItems="center">
        <Button key="all" onPress={() => openList($)}>
          Changes
        </Button>
        {changed.length === 0 && (
          <Text dimColor>
            {`None in ${plural(found.repos.length, 'repository', 'repositories')}`}
          </Text>
        )}
        {shown.map(repo => {
          const added = sum(repo.files, 'added')
          const removed = sum(repo.files, 'removed')
          const name = shorten(repoLabel(found.root, repo.name), 24)

          return (
            <Button
              key={`bar:${repo.name}`}
              plain
              onPress={() => openList($, repo.name)}
            >
              <Text>{name}</Text>
              {/* New and binary files alone have no counted lines. */}
              {added + removed === 0 ? (
                <Text dimColor>{` ${plural(repo.files.length, 'file')}`}</Text>
              ) : (
                <Text>
                  <Text color="success">{` +${added}`}</Text>
                  <Text color="error">{` −${removed}`}</Text>
                </Text>
              )}
            </Button>
          )
        })}
        {rest > 0 && (
          <Button key="rest" plain dimColor onPress={() => openList($)}>
            {`+${rest} more`}
          </Button>
        )}
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Select, Code } = $.ui.resolve(e)
    const [found, look, shown, isBusy] = await Promise.all([
      read($, scan),
      read($, view),
      read($, open),
      read($, busy),
    ])
    const columns = e.props.bodyColumns
    const isSplit = shown !== null && columns >= MIN_SPLIT
    // What a row's counts and status leave for its name and folder.
    const room = Math.max(
      12,
      Math.floor(isSplit ? columns * 0.36 : columns) - 16,
    )
    const bar = tint(e.surface)

    if (!found) {
      return (
        <Box flexDirection="column" gap={1}>
          <Text dimColor>
            {isBusy ? 'Looking for repositories…' : 'Nothing loaded yet.'}
          </Text>
          {!isBusy && (
            <Button key="refresh" onPress={() => refresh($)}>
              Scan this folder
            </Button>
          )}
        </Box>
      )
    }

    const listed = found.repos.filter(
      repo => repo.files.length > 0 || repo.error !== undefined,
    )
    const unchanged = found.repos.filter(repo => !listed.includes(repo))
    const files = listed.flatMap(repo => repo.files)

    const counts = (some: readonly FileChange[]) => (
      <Box gap={1} flexShrink={0}>
        <Text color="success">+{sum(some, 'added')}</Text>
        <Text color="error">−{sum(some, 'removed')}</Text>
      </Box>
    )

    const fileRow = (repo: Repo, file: FileChange) => {
      const { folder, name } = splitPath(clean(file.path))
      const label = shorten(name, room)
      const left = room - label.length - 2
      const isShown =
        shown?.repoPath === repo.path && shown.file.path === file.path

      return (
        <Box
          justifyContent="space-between"
          gap={1}
          paddingLeft={2}
          paddingRight={1}
          {...(isShown ? bar : {})}
        >
          <Button
            key={`file:${repo.name}:${file.path}`}
            label={clean(file.path)}
            plain
            onPress={() => openFile($, repo, file)}
          >
            <Text color={STATUS_COLOR[file.status] ?? 'warning'} mono>
              {file.status === '?' ? 'N' : file.status}
            </Text>
            <Text weight={isShown ? 'bold' : 'regular'}>{` ${label}`}</Text>
            {folder !== '' && left >= 6 && (
              <Text dimColor>{`  ${shorten(folder.slice(0, -1), left)}`}</Text>
            )}
          </Button>
          {file.added === undefined ? (
            <Text dimColor>{file.status === '?' ? 'new' : 'binary'}</Text>
          ) : (
            counts([file])
          )}
        </Box>
      )
    }

    const repoBlock = (repo: Repo) => {
      const isClosed = look.collapsed.includes(repo.name)
      const limit = look.limits[repo.name] ?? PAGE
      const more = repo.files.length - limit

      return (
        <Box flexDirection="column">
          <Box justifyContent="space-between" gap={1} paddingX={1} {...bar}>
            <Button
              key={`repo:${repo.name}`}
              label={clean(repo.name)}
              plain
              onPress={() =>
                update($, view, now => ({
                  ...now,
                  collapsed: now.collapsed.includes(repo.name)
                    ? now.collapsed.filter(name => name !== repo.name)
                    : [...now.collapsed, repo.name],
                }))
              }
            >
              <Text weight="bold">
                {`${isClosed ? '▸' : '▾'} ${shorten(repoLabel(found.root, repo.name), room)}`}
              </Text>
              <Text dimColor>{`  ${plural(repo.files.length, 'file')}`}</Text>
            </Button>
            {counts(repo.files)}
          </Box>
          {repo.error === undefined ? (
            <Box paddingLeft={2}>
              <Text dimColor wrap="truncate-end">
                {comparison(repo.branch, repo.baseLabel)}
              </Text>
            </Box>
          ) : (
            <Box paddingLeft={2}>
              <Text color="error">{repo.error}</Text>
            </Box>
          )}
          {!isClosed &&
            repo.files.slice(0, limit).map(file => fileRow(repo, file))}
          {!isClosed && more > 0 && (
            <Box paddingLeft={2}>
              <Button
                key={`more:${repo.name}`}
                onPress={() =>
                  update($, view, now => ({
                    ...now,
                    limits: { ...now.limits, [repo.name]: limit + PAGE },
                  }))
                }
              >
                {`Show ${Math.min(more, PAGE)} more of ${more}`}
              </Button>
            </Box>
          )}
        </Box>
      )
    }

    // The files as listed, for stepping through them.
    const steps = listed
      .filter(repo => !look.collapsed.includes(repo.name))
      .flatMap(repo => repo.files.map(file => ({ repo, file })))
    const at = steps.findIndex(
      step =>
        step.repo.path === shown?.repoPath &&
        step.file.path === shown.file.path,
    )
    const before = at > 0 ? steps[at - 1] : undefined
    const after = steps[at + 1]

    const fileCard = (now: OpenFile) => {
      const { file } = now
      const { folder, name } = splitPath(clean(file.path))

      return (
        <Box flexDirection="column" gap={1}>
          <Box justifyContent="space-between" gap={1}>
            <Box gap={1}>
              {before && (
                <Button
                  key="previous"
                  hotkey="p"
                  onPress={() => openFile($, before.repo, before.file)}
                >
                  ‹ Previous
                </Button>
              )}
              {after && (
                <Button
                  key="next"
                  hotkey="n"
                  onPress={() => openFile($, after.repo, after.file)}
                >
                  Next ›
                </Button>
              )}
            </Box>
            <Button key="close" hotkey="x" onPress={() => closeFile($)}>
              {isSplit ? 'Close file' : 'All files'}
            </Button>
          </Box>
          {/* Outside a terminal each block of code is framed already; the panel
              carries on to the edge behind one that stays narrower. */}
          <Box
            flexDirection="column"
            {...(e.surface === 'terminal'
              ? { borderStyle: 'round', borderColor: 'promptBorder' }
              : { backgroundColor: '#8080800d' })}
          >
            <Box justifyContent="space-between" gap={1} paddingX={1} {...bar}>
              <Text>
                <Text weight="bold">{name}</Text>
                {folder !== '' && (
                  <Text dimColor>{`  ${folder.slice(0, -1)}`}</Text>
                )}
              </Text>
              {file.added !== undefined && counts([file])}
            </Box>
            {splitHunks(now.diff, MAX_HUNKS).map(hunk => (
              <Box flexDirection="column">
                {hunk.skipped > 0 && (
                  <Box paddingX={1} {...bar}>
                    <Text dimColor size="footnote" wrap="truncate-end">
                      {`⋯ ${plural(hunk.skipped, 'unchanged line')}`}
                    </Text>
                  </Box>
                )}
                {/* Code takes no width, so its Box is what asks for all of it. */}
                <Box flexDirection="column" width="100%" alignItems="stretch">
                  <Code
                    source={hunk.source}
                    path={clean(file.path)}
                    format="diff"
                  />
                </Box>
              </Box>
            ))}
            {now.note !== undefined && (
              <Box paddingX={1}>
                <Text dimColor>{now.note}</Text>
              </Box>
            )}
          </Box>
          <Text dimColor size="footnote">
            {[
              repoLabel(now.repoPath, now.repoName),
              STATUS_NAME[file.status],
              file.from === undefined ? undefined : `from ${clean(file.from)}`,
              comparison(now.branch, now.baseLabel),
            ]
              .filter(Boolean)
              .join(' · ')}
          </Text>
          {after && now.diff !== '' && (
            <Box>
              <Button
                key="next-below"
                onPress={() => openFile($, after.repo, after.file)}
              >
                {`Next: ${shorten(splitPath(clean(after.file.path)).name, 30)} ›`}
              </Button>
            </Box>
          )}
        </Box>
      )
    }

    const list = (
      <Box flexDirection="column" gap={1}>
        {listed.map(repoBlock)}
        {unchanged.length > 0 && (
          <Text dimColor>
            {`No changes: ${unchanged.map(repo => clean(repo.name)).join(', ')}`}
          </Text>
        )}
      </Box>
    )

    return (
      <Box flexDirection="column" gap={1}>
        <Box justifyContent="space-between" gap={1} flexWrap="wrap">
          <Select
            key="base"
            label="Show"
            value={look.base}
            options={[
              { value: 'head', label: 'Uncommitted changes' },
              { value: 'branch', label: 'Whole branch' },
            ]}
            onSelect={async value => {
              await update($, view, now => ({ ...now, base: value as Base }))
              await refresh($)
            }}
          />
          <Button key="refresh" hotkey="r" onPress={() => refresh($)}>
            {isBusy ? 'Refreshing…' : 'Refresh'}
          </Button>
        </Box>
        <Box justifyContent="space-between" gap={1}>
          <Text>
            {`${plural(files.length, 'file')} in ${listed.length} of ${plural(found.repos.length, 'repository', 'repositories')}`}
          </Text>
          {counts(files)}
        </Box>
        {found.repos.length === 0 && (
          <Text dimColor>
            {`No git repositories in ${clean(found.root)}. Run /workspace-diff <folder> to look somewhere else.`}
          </Text>
        )}
        {shown === null ? (
          list
        ) : isSplit ? (
          <Box gap={1} alignItems="flex-start">
            <Box
              flexDirection="column"
              width="62%"
              minWidth={0}
              flexGrow={1}
              flexShrink={1}
            >
              {fileCard(shown)}
            </Box>
            <Box flexDirection="column" width="36%" flexShrink={0}>
              {list}
            </Box>
          </Box>
        ) : (
          fileCard(shown)
        )}
        {found.isPartial && (
          <Text color="warning">
            This folder is very large, so some deeper repositories may be
            missing.
          </Text>
        )}
      </Box>
    )
  })
}
