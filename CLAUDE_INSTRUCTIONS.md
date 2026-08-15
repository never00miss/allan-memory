# Allan Memory - Claude Code Instructions (v2)

Copy the section below into your `~/.claude/CLAUDE.md` to enable knowledge graph memory.

---

# Allan Memory (MCP, v2)

Persistent project memory via MCP. Six tools: `register_project`, `recall`, `remember`, `refresh`,
`list`, `relate`.

## Recall First

**BEFORE** using Grep, Glob, Read, `ls`, `find`, or `cat`:

1. Call `recall({ query: "...", group_id: "[project]" })` FIRST
2. Hits found? → use them, skip the file operations
3. No hits? → explore with file tools → `remember` what you learned → answer

```
❌ WRONG: Grep → Read → answer
✅ RIGHT: recall → (if empty) Grep/Read → remember → answer
```

## Start of Session

```
register_project({
  group_id: "my-project",
  project_root: "/absolute/path/to/project"
})
```

## Reading recall output

`recall` returns compact text lines, not JSON. One block per hit:

Each block is `type  scope  [file[:lines]]  age  [marker]`, then the summary indented below:

```
2 hits · my-app

func  AuthService.login  src/services/auth.js:45-89  3h
  login(email, pass) → User|null | validates creds, calls hashPass()

file  src/config.js  2d  STALE → refresh({file_path:"src/config.js"})
  purpose: env config loader | exports: loadConfig()
```

- **The bare duration** (`3h`, `2d`, `2mo`) is how long ago the memory was written. Old is not
  wrong — it's context for judging whether a memory predates the work you're looking at.
- **No marker = fresh.** Trust it, don't re-read the file.
- **`STALE →`** the file changed after the memory was written. Run the exact `refresh()` call
  printed on the line, then trust the result.
- **`GONE`** the source file no longer exists — the memory describes moved or deleted code.
- **`── project-name ──`** headings appear when a query isn't scoped to one `group_id` and hits span
  projects. Use the project a hit sits under as the `group_id` for follow-ups.
- **`[group: other-proj]`** on a scoped query means the hit came from a different project.

## Remember After Read

```
remember({
  group_id: "my-project",
  type: "file",                          // file|func|api|arch|pattern|task|debug|note|index
  scope: "src/services/auth.js",
  content: "purpose: auth service | exports: login(), logout() | deps: jwt, redis",
  source_file: "src/services/auth.js",   // ← always, when the memory is about code
  source_lines: [45, 89]                 // optional
})
```

## Write Discipline

**One fact per memory, one memory per fact.** The anti-pattern, all from a single change:

```
❌ note logoTransparent          "An export from the logo_transparent.png file"
❌ note ./logo_transparent.png   "The source image file for the logoTransparent export"
❌ note src/Assets/index.js      "The file where logoTransparent is exported"

✅ note vyber-customer-frontend/Assets/logoTransparent  (source_file: src/Assets/index.js)
   "Added logoTransparent export (from logo_transparent.png) to src/Assets/index.js.
    Used by CBrandPanel.web.js with CSS filter brightness(0) invert(1). Why: user
    wanted a transparent logo, not logo.png."
```

**Always set `source_file`** when the memory describes code — without it the memory can never be
freshness-checked or refreshed. `file` and `func` memories are **rejected** without one.

**A memory must say something the name alone doesn't.** A summary that just restates the identifier
("A component for displaying a page header") is **rejected**. Say what it does, what it takes, and
what it calls: `"returns false when usage exceeds limit | calls fetchQuotaLimitFromService"`.

Both rules are enforced at write time — `remember()` throws and names the rule it hit.

**Relations are derived from what you store**, not guessed: `contains` (a func's `source_file`),
`imports` (a file's `deps:`), `calls` (the extractor's `calls` field), `handled_by` (line-range
overlap). Both endpoints must already be stored memories, so accurate `source_file` and `deps:` are
what build the graph.

**Use a stable `group_id`** — the repo name in kebab-case, never the current directory name.

## When Results Are Stale

```
refresh({ file_path: "src/services/auth.js", group_id: "my-project" })
```

## List What's Stored

```
list({ group_id: "my-project", type: "file" })
```

## Entity Types

| Type | Use For |
|------|---------|
| `file` | File summary |
| `func` | Function signature |
| `api` | API endpoint |
| `arch` | Architecture / decision |
| `pattern` | Code pattern |
| `task` | Task summary |
| `debug` | Debug session |
| `note` | General note |
| `index` | Project overview |

## Content Guidelines

- Max 5 lines; split into separate memories if longer
- Subject + verb + object
- Include identifiers (paths, names, routes, line numbers)
- Drop filler ("I discovered", "This file contains")
- For `debug`/`task`, always include the root cause and the gotcha, not just the fix

## Don't Save

- Third-party packages or framework docs (`react-router-dom`, `nodemon`) — anything derivable
  from `package.json` is not project knowledge
- Identifiers restated as prose
- Anything the repo already records (git history, file structure)
- Trivia, duplicates, secrets
