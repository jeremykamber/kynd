# Automated refactor steward

A launchd job runs a refactoring pass on Kynd about every three days. It works in a throwaway
worktree branched from the latest `origin/dev`, verifies itself, and opens a pull request into
`dev`. It never merges and never touches the checkout a human works in. It never adds features.

Its one push to a shared branch is a fast-forward of `dev` up to `main` when `dev` has fallen
behind, described under [Why the base branch is a hard rule](#why-the-base-branch-is-a-hard-rule).
That push carries no new content.

The goal is one thing: **less complexity**. The steward reduces dependencies and obscurity so the
code is easier to change. It does not chase metrics, formatting, or comment volume.

## How it works

```text
launchd (daily 03:17, caffeinate)
  └─ scripts/refactor/run.sh
       1. deterministic gate ── nothing new? open PR? exit. no tokens spent.
       2. worktree from origin/dev + bun install   (the human checkout is untouched)
       3. metrics: crap scores, dependency-cruiser, import depth, layer leaks
       4. Pi run with both design books inlined in the prompt
       5. independent gates: bun run release, forbidden paths, test count
       6. push refactor/auto-<stamp>, open a PR into dev
       7. write local run state; the log entry travels on the branch
```

The books are inserted as raw text into the prompt, not referenced by path:

- *A Philosophy of Software Design* (Ousterhout) defines what good structure is.
- *Refactoring* (Fowler) defines the process: small steps, test after each, stop when unsure.

Both together are about 250k tokens. The default model has a 1M context, so the whole text fits
alongside the codebase work. Paths are set in `run.sh` (`REFACTOR_BOOK_PSD`, `REFACTOR_BOOK_FOWLER`).

## The pull request

Each run opens one PR into `dev`. The description is built from measurements, not from the model's
imagination:

| Section | Source |
| --- | --- |
| What changed | model, from `.refactor/work/result.json` |
| The design change | model, in plain English |
| Before / after graph | dependency-cruiser at the base commit and at the branch head, limited to the touched modules and one hop of context, rendered as Mermaid |
| Structural delta | module count, import edges, cycles, longest chain, assertions, change size |
| What did not change | the release gate result on the final commit |
| Where to start reading | model, two to four files in reading order |
| Trade-offs and doubts | the log entry |

The graph is measured. If the branch did not change module boundaries, the body says so instead of
showing two identical diagrams.

The prose comes from the model, so the prompt makes it read the global `writing` skill before it
writes `result.json`, then reread the three fields and split any sentence over twenty words.
`make-pr-body.py` prints a `style-warning:` line to the run log for each model-written sentence that
is still too long. It never rewrites the model's prose and never blocks the PR.

The job opens at most one steward PR at a time. While a PR is open, the daily fire exits with the
PR URL. Merge or close it to let the next run proceed.

## Schedule and sleep

The LaunchAgent fires **daily at 03:17 local time**. `run.sh` enforces the interval:
`REFACTOR_INTERVAL_HOURS` (default `72`).

Daily trigger plus an interval gate is deliberate. A `*/3` day-of-month cron expression drifts
across month boundaries, and a single fire every 72 h can land a minute early and skip a whole
cycle. With a daily trigger, a skipped day is retried the next day.

launchd runs a missed calendar fire once on wake, so a sleeping laptop still runs the job. The job
runs under `caffeinate -i -s`, so an open laptop does not idle-sleep during a run. A closed lid
still suspends the machine; the process resumes on wake. If the model call dies in that suspend,
the harness clears its attempt stamp so the next daily fire retries instead of waiting three days.

## Deterministic stop (no LLM call)

`run.sh` exits before starting Pi when any of these is true:

0. `origin/dev` is behind `origin/main`. A run based on a stale `dev` rebuilds work that already
   landed on `main`.
1. The last attempt is younger than the interval.
2. An open refactor PR exists.
3. `origin/dev` has no commits since the last recorded run.
4. Another run holds the lock.

Checks 0, 1 and 3 cost one `git fetch` and one `git log`. Check 2 costs one `gh pr list`.

The agent can also decide to stop. If the diff is docs-only, formatting-only, or offers no honest
target, it reports `no-op`, makes no commit, and no PR is opened.

## Why the base branch is a hard rule

Every run branches from `origin/dev` and every PR targets `dev`. `main` is promoted from `dev` by
a human; the steward never targets it.

This is not a preference. It once went wrong: a run's gate failed, the branch was left behind, and
the PR was opened into `main` by hand. `dev` then lacked that work, and the next run branched from
the stale `dev` and rebuilt the same seam, unaware that the earlier run's log entry already
recorded the decision. The two PRs fought over the same modules.

Three gates now make that impossible:

| Gate | Behaviour |
| --- | --- |
| **dev contains main** | If `origin/main` has commits `origin/dev` lacks, the run fast-forwards `dev` to `main` and continues. The fast-forward is checked with `merge-base`: it runs only when `dev` is a strict ancestor of `main`, so no commit can be lost. A divergent pair always stops before any token is spent, and the missing commits are logged. `REFACTOR_SYNC_DEV=0` turns the fast-forward off and makes the run stop instead. |
| **PR base is `dev`** | `--base` is one constant, and after creation the run reads the PR's real base back and corrects it if it is not `dev`. |
| **Any open refactor PR blocks** | The open-PR gate matches every `refactor/*` head and every open PR whose title says refactor, not only this job's own `refactor/auto-*` branches. |

`--force` still runs when `dev` is behind `main`, with a loud warning, because `--force` means a
human is watching and can check for duplicate work themselves.

The fast-forward is the one push this job makes to a shared branch, and it carries no new content:
it moves `dev` up to commits a human already merged to `main`. Stopping instead would leave the
same silent stall that caused the incident, where nothing runs and nobody notices. `dev` still
gains nothing the job wrote; every refactor commit still arrives through a reviewed PR.

## What is already in flight

`LOG.md` travels on the branch, so an unmerged branch is invisible to the next run. That is
deliberate while every branch reaches `dev`, and wrong when one is abandoned after a failed gate.

The briefing therefore carries a measured in-flight report, and the prompt tells the agent to read
it before choosing a target:

- every open pull request, with its base and head branch;
- every `refactor/auto-*` branch on the remote whose commits are not in `origin/dev`, with its
  newest `LOG.md` entry so the agent can see what it changed and why.

If the agent's best target would collide with an open PR, or repeat an unmerged steward branch, it
reports `no-op` and names the branch. It does not rebuild the work.

## Gates before a PR opens

The harness, not the agent, decides whether work is published. In order:

| Gate | Failure |
| --- | --- |
| Leftover edits are committed automatically, then counted | — |
| Forbidden paths untouched (`package.json`, `bun.lock`, `.env*`, `infra/`, `.github/`, `scripts/refactor/`, `next.config.ts`) | no PR, branch kept |
| Assertion count did not decrease in `test/` and `src/**/__tests__` | no PR, branch kept |
| `bun run build` and the full vitest suite, compared with the baseline failures recorded on the untouched base | new failure or build error: no PR, branch kept |
| `bun run lint` | advisory only |
| Rebase onto current `dev` succeeds, and `bun run release` passes again | no PR, branch kept |
| `gh pr create` | branch kept, error in the run log |

Nothing is deployed. Merging the PR is your decision.

## Records

| Path | Tracked | Purpose |
| --- | --- | --- |
| `.refactor/LOG.md` | yes, on the branch | One entry per run: smell, change, reason, alternatives, doubts, what was noticed but not fixed. Travels with the PR, so it reaches `dev` when you merge. |
| `.refactor/work/state.json` | no | Last processed `dev` SHA, last outcome, last PR URL. Machine-local; the gate reads it. |
| `.refactor/runs/<stamp>.log` | no | Full transcript of gates, builds, and the agent's final message. |
| `.refactor/runs/<stamp>-pr-body.md` | no | A copy of the PR description as opened. |
| `.refactor/work/in-flight.md` | no | The open-PR list and unmerged steward branches read into the briefing. |
| `.refactor/work/` | no | Generated briefing, metrics, raw diff, `result.json`, lock. |

`LOG.md` is the part that matters. A refactor without a recorded reason is treated as unfinished.
Because the log arrives with the PR, an unmerged branch is invisible to the next run by design: the
steward does not redo or pile up work. The in-flight report covers the case the design missed — a
branch that never merged still appears there, so its work is not silently rebuilt.

## Commands

```sh
# install or update the LaunchAgent
scripts/refactor/install-launchd.sh

# inspect it
scripts/refactor/install-launchd.sh --status
launchctl print gui/$(id -u)/com.kynd.refactor

# run now, ignoring the interval, PR and change gates
launchctl kickstart -k gui/$(id -u)/com.kynd.refactor
# or
scripts/refactor/run.sh --force

# build the worktree, metrics and briefing without starting the model
scripts/refactor/run.sh --dry-run --force

# stop it
scripts/refactor/install-launchd.sh --remove
```

Useful knobs (`run.sh`):

| Variable | Default | Meaning |
| --- | --- | --- |
| `REFACTOR_INTERVAL_HOURS` | `72` | Minimum hours between attempts |
| `REFACTOR_MODEL` | `opencode-go/deepseek-v4.1-flash` | Model with a context large enough for both books |
| `REFACTOR_AGENT_TIMEOUT` | `21600` | Seconds before the agent is terminated |
| `REFACTOR_PUBLISH` | `pr` | `never` pushes the branch only; `merge` merges to `dev` (opt-in) |
| `REFACTOR_METRICS_COVERAGE` | `1` | `0` skips the coverage run; CRAP then reports complexity only |
| `REFACTOR_SYNC_DEV` | `1` | `1` fast-forwards `dev` to `main` when `dev` is behind (only ever a fast-forward). `0` stops the run instead. |
| `REFACTOR_FETCH_ATTEMPTS` | `4` | How many times the first fetch tries before the run gives up. |
| `REFACTOR_FETCH_RETRY_DELAY` | `20` | Seconds between those tries. |

## The first fetch retries

launchd runs a missed 03:17 calendar fire the moment the machine wakes, and Wi-Fi is often not
associated yet. The first gate is a bare `git fetch`, so a few seconds without a route used to kill
the whole interval. That is visible in the run log: `ssh: connect to host github.com port 22:
Undefined error: 0`, followed by `git fetch origin failed`. It reads like a key problem and is not.

The fetch now tries `REFACTOR_FETCH_ATTEMPTS` times (default 4), `REFACTOR_FETCH_RETRY_DELAY`
seconds apart (default 20), about one minute in the worst case. A retry that succeeds is logged as
`git fetch succeeded on attempt 2/4`; the clean path prints nothing extra.

Each failure logs three probes next to the error, so the log itself answers *which* problem it was:

| Probe | Reads | Means when it fails |
| --- | --- | --- |
| `gateway:up` / `gateway:DOWN` | default route | The machine had no network at all — wait, then retry. |
| `dns:ok` / `dns:FAIL` | `github.com` resolves | The network is up but DNS is not. |
| `tcp22:ok` / `tcp22:FAIL` | connect to `github.com:22` | DNS is fine but SSH is blocked — firewall, VPN, or key. |

## When a run fails

The worktree stays at `.worktrees/refactor-<stamp>` and the branch stays at
`refactor/auto-<stamp>`. Read the run log and `$WORKTREE/.refactor/work/result.json`, then fix by
hand or delete both and let the next fire retry.

The interval gate uses a local attempt stamp, so a crash does not cause a retry storm. An agent
failure clears the stamp on purpose, so the next daily fire retries. `--force` overrides everything.

Worktrees older than 14 days are removed automatically at the start of a run.

## Tooling added for this job

Dev dependencies, used only by the metrics and PR steps:

- `dependency-cruiser` — coupling, instability, cycles, layer violations, and the PR graph.
- `@vitest/coverage-v8` — coverage JSON, which turns `crap` complexity numbers into CRAP scores.

`crap` itself is an external binary (`~/.local/bin/crap`, Python + lizard). When it is missing, the
run continues with complexity-only metrics.

`scripts/refactor/depth.ts` reports the longest import chain, fan-in, fan-out and cycles.
`scripts/refactor/compare-tests.py` separates a pre-existing test failure from a regression.
`scripts/refactor/make-pr-body.py` builds the PR description and its Mermaid graphs.

## Browser test isolation

The browser specs normally reuse any dev server on `3000/3001/3100/3207`. Under the steward that
would test whatever a human has running, not the branch. `run.sh` exports `E2E_PORTS`
(4310-4313 by default); `test/helpers/server.ts` then starts its own server and never reuses an
existing one. The same environment reaches the agent, so its own test runs are isolated too.

## Pre-existing failures

Some repositories start a run with a failing test. The metrics step records the failing test
identities on the untouched base commit. The release gate compares its own failures with that
baseline: a failure that exists on both sides is reported in the PR and does not block it, and any
new failure blocks it. If the baseline report is missing, the gate is strict: zero failures.
