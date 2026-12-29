/** What each repository is compared with. */
export type Base = 'head' | 'branch'

export type FileChange = {
  path: string
  /** Where a renamed or copied file came from. */
  from?: string
  /** Git's letter: M, A, D, R, C, T, U (conflict), or `?` for untracked. */
  status: string
  /** Absent for untracked and binary files. */
  added?: number
  removed?: number
}

export type Repo = {
  /** Relative to the workspace folder; `.` for the folder itself. */
  name: string
  path: string
  branch: string
  /** The commit or tree the files are compared with. */
  baseRev: string
  /** What `baseRev` is: a branch such as `origin/main`, or words where it is none. */
  baseLabel: string
  files: FileChange[]
  error?: string
}

export type Scan = {
  root: string
  repos: Repo[]
  /** True when the folder was too large to search whole. */
  isPartial: boolean
}

export type Diff = {
  /** Hunks alone, ready to draw; empty when `note` says why. */
  diff: string
  note?: string
}

/** The file shown beside the list. */
export type OpenFile = Diff & {
  repoName: string
  repoPath: string
  branch: string
  baseLabel: string
  file: FileChange
}

export type View = {
  /** The folder asked for; empty for the session's own. */
  root: string
  base: Base
  collapsed: string[]
  /** How many files a repository lists, where more than the default. */
  limits: Record<string, number>
}

declare module 'claude-code' {
  interface PluginState {
    'workspace-diff': {
      scan: Shaped<Scan | null>
      view: Shaped<View>
      open: Shaped<OpenFile | null>
      busy: Shaped<boolean>
    }
  }
}
