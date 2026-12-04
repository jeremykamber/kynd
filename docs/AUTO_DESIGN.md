# Automated design steward

A launchd job runs a design pass on Kynd once a week. It works in a throwaway worktree branched
from the latest `origin/dev`, applies the five design skills in order to the UI that changed since
the last pass, verifies itself, and opens one pull request into `dev`. It never merges, never adds a
feature, and never touches the checkout a human works in.

The goal is one thing: **the interface keeps getting better without anyone scheduling it**. Every UI
change triggers an audit of that change; nobody has to remember to run the skills.

## The chain

The steward runs these in this order, in one agent session, applying each phase's fixes before the
next starts:

| Phase | Skill | What it hunts |
| --- | --- | --- |
| 1 | `break-ui` | worst-case data: long names, unbreakable emails, count of 1, zero items, huge lists, non-Latin text, emoji |
| 2 | `fix-layout-shift` | content that moves when the user did not move it, on a slow connection, at phone and desktop width |
| 3 | `mobile-native` | the platform tells that make a web app feel embedded rather than installed |
| 4 | `review-animations` | motion against a high craft bar; approval is earned |
| 5 | `emil-design-eng` | the invisible details: press, hover, focus, popover origin, tooltip timing, type, spacing |

The skills live in `.agents/skills` and are read from disk by the agent, not copied into the repo or
inlined into the prompt: they ship companion files (`CATALOG.md`, `STANDARDS.md`) and
`fix-layout-shift` ships a runnable `scripts/shifts.cjs`. `run.sh` refuses to start if any of the
five is missing. Five skills, not three: the chain is the one the design library prescribes.

Two repo rules ride along, because `AGENTS.md` requires them: `shadcn` before adding or
restructuring a component, and `verify-kynd` whenever the analysis report is touched.

## The trigger is the diff

A weekly schedule alone would re-audit the same screens forever. The real gate is the change:

```text
git diff --name-only <lastDesignSha>..origin/dev  |  ui files only
```

“UI files” means `src/components/`, `src/ui/`, `src/app/`, `src/styles/`, any `.css`/`.scss`, and the
Tailwind/PostCSS config. Tests and fixtures are excluded: a spec edit alone is not a reason to
re-audit the design.

If that list is empty, the job exits after one fetch and spends no tokens, and no log entry is
written. If it is not empty, the list becomes the run's scope: the agent audits those surfaces and
their immediate neighbours, not the whole app.

## How it works

```text
launchd (weekly 04:23, caffeinate)
  └─ scripts/design/run.sh
       1. deterministic gates: interval, open design PR, dev not behind main, UI changed?
       2. worktree from origin/dev + bun install
       3. baseline test report on the untouched tree
       4. briefing: scope list, skill paths, prior log, open PRs and unmerged branches
       5. one Pi run that applies the five phases
       6. independent gates: forbidden paths, assertions, build, full suite
       7. push design/auto-<stamp>, open a PR into dev
```

The rules shared with the refactor steward live in `scripts/steward/lib.sh` so the two cannot drift:
the fetch retry and its network probes, the `dev`/`main` sync gate, the in-flight report, the lock,
and the test gate. Each steward keeps its own policy — what to change, how to verify it, what the
prompt says — in its own `run.sh`.

It fires an hour after the refactor steward (04:23 against 03:17) so the two never build or test at
the same time, and it owns a different browser port range (`E2E_PORTS=4350-4353`).

## The pull request

One PR per run, into `dev`, at most one open at a time. The body is the agent's prose with a measured
header this harness writes:

| Part | Source |
| --- | --- |
| Branch base, head, assertion counts | measured after the gates |
| Gate results | the gates that actually ran |
| What was wrong | the agent |
| What changed, phase by phase | the agent |
| What I could not verify | the agent |
| Trade-offs | the agent |
| Where to start reading | the agent |

The agent writes `.design/work/pr-body.md` and `.design/work/result.json`. If the body is missing,
the PR still opens with a minimal body, so the findings are never lost to a formatting slip.

## Gates before a PR opens

The harness, not the agent, decides whether work is published.

| Gate | Failure |
| --- | --- |
| Leftover edits are committed automatically, then counted | — |
| Forbidden paths untouched (`.env*`, `infra/`, `.github/`, `scripts/`, `package.json`, `bun.lock`, `next.config.ts`, `.agents/`) | no PR, branch kept |
| Assertion count did not decrease in `test/` and `src/**/__tests__` | no PR, branch kept |
| `bun run build` and the full vitest suite, compared with the baseline recorded on the untouched base | new failure or build error: no PR, branch kept |
| `bun run lint` | advisory only |
| Rebase onto current `dev` succeeds, and the gate passes again | no PR, branch kept |

Nothing is deployed. Merging the PR is your decision.

## Deterministic stop (no LLM call)

`run.sh` exits before starting Pi when any of these is true:

0. `origin/dev` is behind `origin/main`. A run based on a stale `dev` rebuilds work that already
   landed on `main`.
1. The last attempt is younger than `DESIGN_INTERVAL_HOURS` (default 168).
2. An open design PR exists.
3. No UI file changed on `dev` since the last recorded run.
4. Another run holds the lock.

Checks 0–3 cost one `git fetch` and one `git log`. Check 2 costs one `gh pr list`.

A run that fails a gate does **not** advance the recorded dev SHA, so the next weekly fire retries
the same scope rather than skipping it.

## What is already in flight

The steward's log travels on the branch, so an unmerged branch is invisible to the next run. The
briefing therefore carries a measured in-flight report — every open PR, and every `design/auto-*`
branch whose commits are not in `dev`, with its newest log entry. The prompt tells the agent to
report `no-op` rather than collide with open work, and never to target `main`.

## Records

| Path | Tracked | Purpose |
| --- | --- | --- |
| `.design/LOG.md` | yes, on the branch | One entry per run: surfaces, findings per skill, what changed, what was deferred, doubts. Travels with the PR. |
| `.design/work/state.json` | no | Last processed `dev` SHA, last outcome, last PR URL. Machine-local; the gate reads it. |
| `.design/runs/<stamp>.log` | no | Full transcript of gates, builds, and the agent's final message. |
| `.design/runs/<stamp>-pr-body.md` | no | A copy of the PR description as opened. |

## Commands

```sh
# install or update the LaunchAgent
scripts/design/install-launchd.sh

# inspect it
scripts/design/install-launchd.sh --status
launchctl print gui/$(id -u)/com.kynd.design

# run now, ignoring the interval, PR and change gates
launchctl kickstart -k gui/$(id -u)/com.kynd.design
# or
scripts/design/run.sh --force

# build the worktree, scope and briefing without starting the model
scripts/design/run.sh --dry-run --force

# stop it
scripts/design/install-launchd.sh --remove
```

Useful knobs (`run.sh`):

| Variable | Default | Meaning |
| --- | --- | --- |
| `DESIGN_INTERVAL_HOURS` | `168` | Minimum hours between attempts (one week) |
| `DESIGN_MODEL` | `opencode-go/deepseek-v4.1-flash` | Model for the agent run |
| `DESIGN_AGENT_TIMEOUT` | `21600` | Seconds before the agent is terminated |
| `DESIGN_PUBLISH` | `pr` | `never` pushes the branch only |
| `DESIGN_SYNC_DEV` | `1` | `1` fast-forwards `dev` to `main` when `dev` is behind; `0` stops instead |
| `DESIGN_FETCH_ATTEMPTS` | `4` | How many times the first fetch tries |
| `DESIGN_FETCH_RETRY_DELAY` | `20` | Seconds between those tries |
| `DESIGN_SKILLS_DIR` | `$REPO_ROOT/.agents/skills` | Where the five skills are read from |

## When a run fails

The worktree stays at `.worktrees/design-<stamp>` and the branch stays at `design/auto-<stamp>`.
Read `.design/runs/<stamp>.log` and `$WORKTREE/.design/work/result.json`, then fix by hand or delete
both and let the next fire retry.

The interval gate uses a local attempt stamp, so a crash does not cause a retry storm. An agent
failure clears the stamp on purpose, so the next weekly fire retries.

## Why this is a sibling, not a mode of the refactor steward

The two jobs differ in what they may change, how they decide there is work, and what evidence they
must produce. A design fix has to show what a user now sees; a refactor has to show a measured
dependency graph. Folding them into one script would put two prompts, two gates and two publish
policies behind one flag.

They share exactly the rules that must never diverge, and nothing else. If a third steward appears,
that is the moment to look again at what else belongs in `scripts/steward/lib.sh` — not before.
