import type { FileChange } from '../types'

/** Reads `git diff --raw --numstat -z`: every raw entry, then every count. */
export function parseChanges(out: string): FileChange[] {
  const parts = out.split('\0')
  const files = new Map<string, FileChange>()
  let i = 0

  while (i < parts.length) {
    const part = parts[i++] ?? ''
    if (part === '') continue

    if (part.startsWith(':')) {
      const status = (part.split(' ')[4] ?? 'M').charAt(0)
      const first = parts[i++] ?? ''
      const isMove = status === 'R' || status === 'C'
      const path = isMove ? (parts[i++] ?? '') : first
      // A conflicted file is listed twice; the conflict is what matters.
      if (files.get(path)?.status === 'U') continue
      files.set(path, isMove ? { path, status, from: first } : { path, status })
      continue
    }

    const counts = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(part)
    if (!counts) continue
    let path = counts[3] ?? ''
    if (path === '') {
      i++ // the old name of a rename
      path = parts[i++] ?? ''
    }
    const file = files.get(path)
    if (file && counts[1] !== '-') {
      file.added = Number(counts[1])
      file.removed = Number(counts[2])
    }
  }

  return [...files.values()]
}

/** Reads `git ls-files --others -z`; a nested repository ends in a slash. */
export function parseUntracked(out: string): FileChange[] {
  return out
    .split('\0')
    .filter(path => path !== '' && !path.endsWith('/'))
    .map(path => ({ path, status: '?' }))
}

const MAX_LINE = 2000

/** Text a surface will draw: no control characters but tab. */
export function clean(text: string): string {
  return text.replace(/[\u0000-\u0008\u000a-\u001f\u007f-\u009f]/g, '')
}

function cleanLine(line: string): string {
  const text = clean(line)

  return text.length > MAX_LINE
    ? text.slice(0, MAX_LINE).replace(/[\ud800-\udbff]$/, '') + '…'
    : text
}

/**
 * The hunks of a unified diff, at most about `max` characters of them. A hunk
 * that does not fit is cut and its header recounted, since one whose counts
 * are wrong does not parse.
 */
export function takeHunks(
  diff: string,
  max: number,
): { diff: string; isCut: boolean } {
  const lines = diff.split('\n')
  const out: string[] = []
  let size = 0
  let i = 0

  while (i < lines.length) {
    const head = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(
      (lines[i++] ?? '').replace(/\r$/, ''),
    )
    if (!head) continue

    let oldLeft = Number(head[2] ?? 1)
    let newLeft = Number(head[4] ?? 1)
    let oldCount = 0
    let newCount = 0
    let isCut = false
    const body: string[] = []

    while (i < lines.length && (oldLeft > 0 || newLeft > 0)) {
      const raw = lines[i] ?? ''
      if (raw.startsWith('\\')) {
        i++
        continue
      }
      const line = cleanLine(raw === '' ? ' ' : raw)
      if (size + line.length > max) {
        isCut = true
        break
      }
      size += line.length + 1
      i++
      body.push(line)
      if (!line.startsWith('+')) {
        oldLeft--
        oldCount++
      }
      if (!line.startsWith('-')) {
        newLeft--
        newCount++
      }
    }

    if (body.length > 0) {
      const title = cleanLine(head[5] ?? '')
      size += title.length + 40
      out.push(
        `@@ -${head[1]},${oldCount} +${head[3]},${newCount} @@${title}`,
        ...body,
      )
    }
    if (isCut) return { diff: out.join('\n'), isCut: true }
  }

  return { diff: out.join('\n'), isCut: false }
}

/** Keeps the end of a path, where the file's name is. */
export function shorten(path: string, max: number): string {
  const text = clean(path)
  if (text.length <= max) return text
  const tail = text.slice(text.length - max + 1).replace(/^[\udc00-\udfff]/, '')
  const slash = tail.indexOf('/')

  return (
    '…' + (slash >= 0 && slash < tail.length - 1 ? tail.slice(slash) : tail)
  )
}

export type Hunk = {
  /** The hunk whole, its header first. */
  source: string
  /** Unchanged lines between the hunk before, or the file's start, and it. */
  skipped: number
  /** The function or section git names in the header, or nothing. */
  title: string
}

/** Takes what `takeHunks` answers apart; past `max`, the last holds the rest. */
export function splitHunks(diff: string, max: number): Hunk[] {
  const hunks: Hunk[] = []
  let end = 1
  for (const source of diff === '' ? [] : diff.split(/\n(?=@@ )/)) {
    const last = hunks[hunks.length - 1]
    if (last && hunks.length >= max) {
      last.source += '\n' + source
      continue
    }
    const head = /^@@ -\d+,\d+ \+(\d+),(\d+) @@(.*)/.exec(source)
    const count = Number(head?.[2] ?? 0)
    // A hunk that only removes names the line before it.
    const start = Number(head?.[1] ?? 0) + (count === 0 ? 1 : 0)
    hunks.push({
      source,
      skipped: Math.max(0, start - end),
      title: (head?.[3] ?? '').trim(),
    })
    end = start + count
  }

  return hunks
}

/** A path as its folder, with the slash, and its name. */
export function splitPath(path: string): { folder: string; name: string } {
  const at = path.lastIndexOf('/') + 1

  return { folder: path.slice(0, at), name: path.slice(at) }
}
