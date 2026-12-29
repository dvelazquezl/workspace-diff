import { expect, mock, test } from 'claude-code/testing'

import type { UiPane } from 'claude-code'

import {
  parseChanges,
  parseUntracked,
  shorten,
  splitHunks,
  takeHunks,
} from '../hooks/parse'

const PANE = {
  plugin: 'workspace-diff',
  component: 'Pane',
  requestId: 'workspace-diff',
  props: {
    title: 'Workspace changes',
    isFocused: false,
    bodyColumns: 100,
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
      ':100644 100644 a b M',
      'a b.ts',
      ':100644 100644 a b R090',
      'old.ts',
      'new.ts',
      ':000000 000000 0 0 U',
      'c.ts',
      ':100644 100644 a 0 M',
      'c.ts',
      ':100644 100644 a b M',
      'p.png',
      '3\t1\ta b.ts',
      '2\t0\t',
      'old.ts',
      'new.ts',
      '4\t0\tc.ts',
      '-\t-\tp.png',
      '',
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

test('hunks are split with the unchanged lines between them', () => {
  const one = '@@ -4,2 +4,3 @@ setup()\n a\n+b\n c'
  const two = '@@ -20,1 +20,0 @@\n-x'
  expect(splitHunks(`${one}\n${two}`, 9)).toEqual([
    { source: one, skipped: 3, title: 'setup()' },
    { source: two, skipped: 14, title: '' },
  ])
  expect(splitHunks(`${one}\n${two}`, 1)).toHaveLength(1)
  expect(splitHunks('', 9)).toEqual([])
})

const BAND = {
  plugin: 'workspace-diff',
  component: 'AbovePrompt',
  requestId: 'band',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 10,
    bodyColumns: 100,
    scroll: { offset: 0, bodyRows: 10 },
    view: {},
  },
} as const

test('the pane lists two repositories and opens a file beside the list', async ($, on) => {
  const clock = mock.clock(on)
  mock.env(on, { HOME: '/home/me' })
  on('session.surfaces', () => ({ value: ['desktop'] }))
  on('command.register', () => ({ value: { command: 'workspace-diff' } }))
  let panes: UiPane[] = []
  on('ui.open', (_, e) => {
    const pane = { id: e.id, title: e.title ?? e.id }
    const others = panes.filter(one => one.id !== e.id)
    panes = [
      ...others.map(one => ({ ...one, isShown: false })),
      { ...pane, isShown: true, isFocused: false, isPlaced: true },
    ]

    return { value: { isPlaced: true } }
  })
  on('ui.close', (_, e) => {
    panes = panes.filter(one => one.id !== e.id)

    return { value: undefined }
  })
  on('ui.scroll', () => ({}))
  on('ui.panes', () => ({ value: panes }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: '/work' }))
  on('fs.list', (_, e) => ({
    value:
      e.path === '/work'
        ? [dir('api'), dir('web'), dir('node_modules')]
        : [dir('.git'), dir('src')],
  }))
  let isClean = false
  on('process.run', (_, e) => {
    const isWeb = e.init?.cwd === '/work/web'
    const args = e.argv.join(' ')
    const stdout = args.includes('--raw')
      ? isWeb || isClean
        ? ''
        : ':100644 100644 a b M\0src/a.ts\0' + '1\t0\tsrc/a.ts\0'
      : args.includes(' diff ')
        ? HUNK
        : args.includes('ls-files')
          ? isWeb || isClean
            ? ''
            : 'src/b.ts\0'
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

  await $.session.start({
    cwd: '/work',
    surface: 'desktop',
    isInteractive: true,
  })
  await clock.settle()
  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    // Drawn from the scan the start made, with no command run.
    const band = await $.ui.mount({ ...BAND, surface })
    expect(await band.find({ key: 'bar:web' })).toBeUndefined()
    expect((await band.find({ key: 'bar:api' }))?.text).toBe('api +1 −0')
    await band.press({ key: 'bar:api' })
    expect(panes.map(one => one.id)).toEqual(['workspace-diff'])
    await band.press({ key: 'all' })
    await band.unmount()
  }

  const ran = await $.command.run({
    command: 'workspace-diff',
    args: '',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 120 },
  })
  expect(ran.text).toBe('/work: 2 repositories, 1 with changes.')

  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(
      await ui.find({ type: 'Text', text: /2 files in 1 of 2/ }),
    ).toBeDefined()
    expect(
      await ui.find({ type: 'Text', text: /No changes: web/ }),
    ).toBeDefined()

    // The name comes first, its folder beside it.
    expect((await ui.find({ key: 'file:api:src/a.ts' }))?.text).toBe(
      'M a.ts  src',
    )

    // The diff opens in the same pane, and the list stays beside it.
    await ui.press({ key: 'file:api:src/a.ts' })
    expect(panes).toHaveLength(1)
    expect(await ui.find({ type: 'Code' })).toBeDefined()
    expect(await ui.find({ key: 'file:api:src/a.ts' })).toBeDefined()
    expect(
      await ui.find({
        type: 'Text',
        text: /api · modified · compared with HEAD/,
      }),
    ).toBeDefined()
    expect(await ui.find({ key: 'previous' })).toBeUndefined()
    await ui.press({ key: 'next' })
    expect(
      await ui.find({ type: 'Text', text: /api · new file/ }),
    ).toBeDefined()
    await ui.press({ key: 'previous' })
    expect(
      await ui.find({ type: 'Text', text: /api · modified/ }),
    ).toBeDefined()

    // Too narrow for both, the diff takes the list's place.
    await ui.redraw({ ...PANE.props, bodyColumns: 40 })
    expect(await ui.find({ type: 'Code' })).toBeDefined()
    expect(await ui.find({ key: 'file:api:src/a.ts' })).toBeUndefined()
    await ui.redraw({ ...PANE.props })

    // Once the change is gone the open file says so.
    isClean = true
    await ui.press({ key: 'refresh' })
    expect(await ui.find({ type: 'Code' })).toBeUndefined()
    expect(
      await ui.find({ type: 'Text', text: /no changes any more/ }),
    ).toBeDefined()
    isClean = false
    await ui.press({ key: 'refresh' })
    expect(await ui.find({ type: 'Code' })).toBeDefined()

    await ui.press({ key: 'close' })
    expect(await ui.find({ type: 'Code' })).toBeUndefined()

    await ui.press({ key: 'repo:api' })
    expect(await ui.find({ key: 'file:api:src/a.ts' })).toBeUndefined()
    await ui.press({ key: 'repo:api' })
    await ui.select({ key: 'base', value: 'branch' })
    expect(
      await ui.find({ type: 'Text', text: /compared with main/ }),
    ).toBeDefined()
    await ui.select({ key: 'base', value: 'head' })
    await ui.unmount()
  }
})
