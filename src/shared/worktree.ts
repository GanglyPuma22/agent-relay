/** Which repository a git worktree belongs to, read from its `.git` file (no git call). */

/** The last part of a path, whichever slashes it uses. */
function lastPart(path: string): string {
  return path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? "";
}

/** The folder name of the repository whose shared .git dir this is: ".../hub/.git" and a bare ".../hub.git" are both "hub". */
export function repoNameOf(commonDir: string): string | undefined {
  const path = commonDir.replace(/[\\/]+$/, "");
  const name = lastPart(path);
  if (name !== ".git") return name.replace(/\.git$/i, "") || undefined;
  return lastPart(path.slice(0, -name.length)) || undefined;
}

/** The shared .git dir a worktree's `.git` file names, as written there; undefined for anything else (a submodule's points into modules/). */
export function commonDirOf(dotGitFile: string): string | undefined {
  const target = /^gitdir:[ \t]*(.+?)[ \t]*$/m.exec(dotGitFile)?.[1];
  return target === undefined ? undefined : /^(.+)[\\/]worktrees[\\/][^\\/]+[\\/]?$/.exec(target)?.[1];
}
