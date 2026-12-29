# workspace-diff

A Claude Code pane that shows the git changes of every repository in a
workspace folder, for folders that hold several git projects side by side.

![The Workspace Diff pane, with a file's diff on the left and the changed files of three repositories on the right](docs/side-pane.png)

## Install

At the prompt of a terminal session:

```
/plugin install workspace-diff --marketplace dvelazquezl/workspace-diff
```

From a shell:

```bash
claude plugin install workspace-diff --marketplace dvelazquezl/workspace-diff
```

In the desktop app: click + next to the prompt box, then Plugins, Add
marketplace with `dvelazquezl/workspace-diff`, then Add plugin.

## Use

In a folder that holds two or more repositories, a bar above the prompt lists
the ones with changes and how many lines each adds and removes. Press
**Changes** for the whole list, or a repository to go straight to it. The bar
does not show in a home folder until you run the command.

![The bar above the prompt, listing three repositories with their added and removed line counts](docs/bar.png)

The command does the same, and can look elsewhere:

- `/workspace-diff` opens the pane on the folder the session runs in.
- `/workspace-diff ../other` (or an absolute path, or `~/code`) looks in another folder.

Press a repository to fold it, and a file to open its diff on the left with the
list on the right. **Previous** and **Next** step through the files, and
**Close file** gives the list the whole pane again. In a narrow pane the diff
takes the list's place. An open diff follows later changes. **Show**
switches between uncommitted changes (staged, unstaged and new files) and the
whole branch, compared with where it left `origin`'s default branch. Under each
repository is its branch and what it is compared with, such as
`my-feature → origin/main`. The pane
refreshes itself after Claude edits files or runs commands; press **Refresh**
after changes you make yourself.

## What it reads

It searches four folder levels deep, skipping hidden folders and ones such as
`node_modules`, `vendor` and `dist`. It does not look for more repositories
inside one it has found, apart from the workspace folder itself. It only reads:
it never stages, commits, fetches or changes a file. `git` must be installed.
