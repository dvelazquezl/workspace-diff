import { expect, mock, test } from 'claude-code/testing'

import { parseChanges, parseUntracked, shorten, takeHunks } from '../hooks/parse'

const PANE = {
  plugin: 'workspace-diff',
  component: 'Pane',
  requestId: 'workspace-diff',
  props: {
    title: 'Workspace changes',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

const dir = (name: string) =>
  ({ name, kind: 'dir', size: 0, mtimeMs: 0, isLink: false }) as const

const HUNK = '@@ -1,1 +1,2 @@\n one\n+two\n'

test('changes are read with renames, conflicts and binaries', () => {
  const files = parseChanges(
    [
      ':100644 100644 a b M', 'a b.ts',
      ':100644 100644 a b R090', 'old.ts', 'new.ts',
      ':000000 000000 0 0 U', 'c.ts',
      ':100644 100644 a 0 M', 'c.ts',
      ':100644 100644 a b M', 'p.png',
      '3\t1\ta b.ts', '2\t0\t', 'old.ts', 'new.ts', '4\t0\tc.ts', '-\t-\tp.png', '',
    ].join('\0'),
  )
  expect(files).toEqual([
    { path: 'a b.ts', status: 'M', added: 3, removed: 1 },
    { path: 'new.ts', status: 'R', from: 'old.ts', added: 2, removed: 0 },
    { path: 'c.ts', status: 'U', added: 4, removed: 0 },
    { path: 'p.png', status: 'M' },
  ])
  expect(parseUntracked('x.ts\0nested/\0')).toEqual([
    { path: 'x.ts', status: '?' },
  ])
})

test('a cut hunk is recounted, and control characters are dropped', () => {
  const cut = takeHunks('@@ -1,2 +1,4 @@\n a\r\n+b\u001b\n+c\n d\n', 5)
  expect(cut).toEqual({ diff: '@@ -1,1 +1,2 @@\n a\n+b', isCut: true })
  expect(takeHunks('diff --git a b\n--- a\n+++ b\n' + HUNK, 999).diff).toBe(
    HUNK.trimEnd(),
  )
  expect(shorten('packages/server/src/index.ts', 16)).toBe('…/src/index.ts')
})

test('the pane lists two repositories and opens a diff', async ($, on) => {
  mock.clock(on)
  on('command.register', () => ({ value: { command: 'workspace-diff' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: '/work' }))
  on('fs.list', (_, e) => ({
    value:
      e.path === '/work'
        ? [dir('api'), dir('web'), dir('node_modules')]
        : [dir('.git'), dir('src')],
  }))
  on('process.run', (_, e) => {
    const isWeb = e.init?.cwd === '/work/web'
    const args = e.argv.join(' ')
    const stdout = args.includes('--raw')
      ? isWeb
        ? ''
        : ':100644 100644 a b M\0src/a.ts\0' + '1\t0\tsrc/a.ts\0'
      : args.includes(' diff ')
        ? HUNK
        : args.includes('ls-files')
          ? ''
          : args.includes('symbolic-ref')
            ? 'main\n'
            : 'abc\n'

    return {
      value: {
        exitCode: 0,
        stdout,
        stderr: '',
        isStdoutTruncated: false,
        isStderrTruncated: false,
      },
    }
  })

  await $.session.start({ cwd: '/work', surface: 'desktop', isInteractive: true })
  const ran = await $.command.run({
    command: 'workspace-diff',
    args: '',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 120 },
  })
  expect(ran.text).toBe('/work: 2 repositories, 1 with changes.')

  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await ui.find({ type: 'Text', text: /1 file in 1 of 2/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /No changes: web/ })).toBeDefined()

    await ui.press({ key: 'file:api:src/a.ts' })
    expect(await ui.find({ type: 'Code' })).toBeDefined()
    await ui.press({ key: 'file:api:src/a.ts' })
    expect(await ui.find({ type: 'Code' })).toBeUndefined()

    await ui.press({ key: 'repo:api' })
    expect(await ui.find({ key: 'file:api:src/a.ts' })).toBeUndefined()
    await ui.press({ key: 'repo:api' })
    await ui.select({ key: 'base', value: 'branch' })
    expect(await ui.find({ type: 'Text', text: /compared with main/ })).toBeDefined()
    await ui.select({ key: 'base', value: 'head' })
    await ui.unmount()
  }
})
