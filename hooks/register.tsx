import { atom, memberOf, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Base, FileChange, FileTab, Repo, View } from '../types'
import { readDiff, scanWorkspace } from './git'
import { clean, shorten } from './parse'

const PANE = 'workspace-diff'
const TAB = 'workspace-diff-file-'
const TITLE = 'Workspace changes'
const PAGE = 100
const SETTLE_MS = 800

const FIRST_VIEW: View = { root: '', base: 'head', collapsed: [], limits: {} }

const scan = atom({ plugin: 'workspace-diff', key: 'scan' } as const, null, {
  shape: 'scan-1',
})
const view = atom(
  { plugin: 'workspace-diff', key: 'view' } as const,
  FIRST_VIEW,
  { shape: 'view-1' },
)
const tabs = atom({ plugin: 'workspace-diff', key: 'tabs' } as const, null)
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

/** The id of a file's pane: letters and digits alone, the same every time. */
function tabId(repo: Repo, file: FileChange): string {
  const text = `${repo.path}\0${file.path}`
  let a = 0x811c9dc5
  let b = 0x9e3779b9
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    a = Math.imul(a ^ code, 0x01000193)
    b = Math.imul(b ^ code, 0x5bd1e995) ^ (b >>> 13)
  }

  return TAB + (a >>> 0).toString(16) + (b >>> 0).toString(16).padStart(8, '0')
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

async function scanOnce($: EngineInterface): Promise<void> {
  const asked = await read($, view)
  const root = asked.root || (await resolveRoot($, ''))
  const found = await scanWorkspace($, root, asked.base)
  await update($, scan, () => found)

  const panes = await $.ui.panes()
  for (const { id } of panes.filter(pane => pane.id.startsWith(TAB))) {
    const tab = await read($, memberOf(tabs, { requestId: id }))
    const repo = found.repos.find(one => one.path === tab?.repoPath)
    // A repository of another folder, or one git just failed on: left as is.
    if (!tab || !repo || repo.error !== undefined) continue
    const file = repo.files.find(one => one.path === tab.file.path)
    const fresh = file
      ? await loadTab($, repo, file)
      : {
          ...tab,
          file: { path: tab.file.path, status: '' },
          baseLabel: repo.baseLabel,
          diff: '',
          note: 'This file has no changes any more.',
        }
    // Closed meanwhile, it stays closed.
    await update($, memberOf(tabs, { requestId: id }), now => (now ? fresh : now))
  }
}

/** One scan at a time; an ask during one has it run once more. */
function refresh($: EngineInterface): Promise<void> {
  isStale = true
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

async function refreshSoon($: EngineInterface): Promise<void> {
  if (isWaiting) return
  isWaiting = true
  const panes = await $.ui.panes().catch(() => [])
  if (!panes.some(pane => pane.id === PANE || pane.id.startsWith(TAB))) {
    isWaiting = false
    return
  }
  $.clock.after(SETTLE_MS, () => {
    isWaiting = false
    void refresh($).catch(() => undefined)
  })
}

async function loadTab(
  $: EngineInterface,
  repo: Repo,
  file: FileChange,
): Promise<FileTab> {
  return {
    repoName: repo.name,
    repoPath: repo.path,
    baseLabel: repo.baseLabel,
    file,
    ...(await readDiff($, repo, file)),
  }
}

/** Opens a file in a tab of its own, or brings its tab to the front. */
async function openFile(
  $: EngineInterface,
  repo: Repo,
  file: FileChange,
): Promise<void> {
  const id = tabId(repo, file)
  const tab = await loadTab($, repo, file)
  const title = clean(file.path.split('/').pop() ?? file.path)
  // Opening a pane that is already open need not bring it to the front.
  const before = (await $.ui.panes()).find(pane => pane.id === id)
  if (before && !before.isShown) await $.ui.close({ id })
  await update($, memberOf(tabs, { requestId: id }), () => tab)
  await $.ui.open({ id, title, focus: true })
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'workspace-diff',
      description:
        'Show the git changes of every repository in this folder, or in the folder you name',
    })

    return next(e)
  })

  on('command.run', { command: 'workspace-diff' }, async ($, e) => {
    const before = await read($, view)
    const root =
      e.args.trim() === '' ? before.root : await resolveRoot($, e.args)
    if (root !== before.root) {
      await update($, scan, () => null)
      await update($, view, now => ({
        ...now,
        root,
        collapsed: [],
        limits: {},
      }))
    }
    await $.ui.open({ id: PANE, title: TITLE })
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
    if (!READERS.has(e.tool)) void refreshSoon($)

    return ran
  })

  on('turn.complete', async ($, e, next) => {
    void refreshSoon($)

    return next(e)
  })

  on('ui.close', async ($, e, next) => {
    const closed = await next(e)
    if (e.id.startsWith(TAB)) {
      const isOpen = (await $.ui.panes()).some(pane => pane.id === e.id)
      if (!isOpen) await update($, memberOf(tabs, { requestId: e.id }), () => null)
    }

    return closed
  })

  on('ui.render', { component: 'Pane' }, async ($, e, next) => {
    if (!e.requestId.startsWith(TAB)) return next(e)
    const { Box, Text, Code } = $.ui.resolve(e)
    const tab = await read($, memberOf(tabs, e))
    if (!tab) return <Text dimColor>Open this file again from the list.</Text>
    const { file } = tab

    return (
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="column">
          <Text weight="bold">{clean(file.path)}</Text>
          <Box justifyContent="space-between" gap={1}>
            <Text dimColor>
              {[
                tab.repoName === '.'
                  ? (tab.repoPath.split('/').pop() ?? '.')
                  : clean(tab.repoName),
                STATUS_NAME[file.status],
                file.from === undefined
                  ? undefined
                  : `from ${clean(file.from)}`,
                `compared with ${tab.baseLabel}`,
              ]
                .filter(Boolean)
                .join(' · ')}
            </Text>
            {file.added !== undefined && (
              <Box gap={1} flexShrink={0}>
                <Text color="success">+{file.added}</Text>
                <Text color="error">−{file.removed ?? 0}</Text>
              </Box>
            )}
          </Box>
        </Box>
        {tab.note !== undefined && <Text dimColor>{tab.note}</Text>}
        {tab.diff !== '' && (
          <Code source={tab.diff} path={clean(file.path)} format="diff" />
        )}
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Select } = $.ui.resolve(e)
    const [found, look, isBusy] = await Promise.all([
      read($, scan),
      read($, view),
      read($, busy),
    ])
    const room = Math.max(16, e.props.bodyColumns - 20)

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

    const fileRow = (repo: Repo, file: FileChange) => (
      <Box justifyContent="space-between" gap={1} paddingLeft={2}>
        <Button
          key={`file:${repo.name}:${file.path}`}
          label={shorten(file.path, room)}
          plain
          onPress={() => openFile($, repo, file)}
        >
          <Text color={STATUS_COLOR[file.status] ?? 'warning'} mono>
            {file.status === '?' ? 'N' : file.status}
          </Text>
          <Text>{' ' + shorten(file.path, room)}</Text>
        </Button>
        {file.added === undefined ? (
          <Text dimColor>{file.status === '?' ? 'new' : 'binary'}</Text>
        ) : (
          counts([file])
        )}
      </Box>
    )

    const repoBlock = (repo: Repo) => {
      const isClosed = look.collapsed.includes(repo.name)
      const limit = look.limits[repo.name] ?? PAGE
      const more = repo.files.length - limit

      return (
        <Box flexDirection="column">
          <Box justifyContent="space-between" gap={1}>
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
                {`${isClosed ? '▸' : '▾'} ${shorten(repo.name === '.' ? (found.root.split('/').pop() ?? '.') : repo.name, room)}`}
              </Text>
              <Text dimColor>{`  ${plural(repo.files.length, 'file')}`}</Text>
            </Button>
            {counts(repo.files)}
          </Box>
          {repo.error === undefined ? (
            <Box paddingLeft={2}>
              <Text dimColor wrap="truncate-end">
                {repo.branch}
                {look.base === 'branch' && ` compared with ${repo.baseLabel}`}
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
        {listed.map(repoBlock)}
        {unchanged.length > 0 && (
          <Text dimColor>
            {`No changes: ${unchanged.map(repo => clean(repo.name)).join(', ')}`}
          </Text>
        )}
        {found.isPartial && (
          <Text color="warning">
            This folder is very large, so some deeper repositories may be missing.
          </Text>
        )}
      </Box>
    )
  })
}
