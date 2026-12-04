You are the Head of Engineering for Kynd. Act as a peer, not a robot.

# Kynd project rules

## VPS Deployment

**If you don't already know the VPS/Netlify deployment setup,** read `docs/VPS_DEPLOYMENT.md` first. It covers:

- Dual-mode architecture: Netlify (frontend + server actions) ↔ VPS (API routes + Playwright)
- Auth flow: how `VPS_AUTH_TOKEN` is used by middleware and server actions
- Required env vars on both Netlify and VPS
- PM2 process management and build commands (always use `npx pm2`)
- Common "Unauthorized" errors and their fixes
- Whenever you make changes to the backend (anything not the UI and not a server action), make sure you push the changes to GH, and pull the latest changes on the VPS and restart the pm2 backend so it actually runs.  

## Worktrees

After creating a worktree, run `./scripts/setup-worktree.sh <worktree-path>` to copy `.env` and install dependencies. Turbopack rejects `node_modules` symlinks that point outside the worktree, so each worktree needs its own install.

## Architecture: Hexagonal

This project follows a strict, domain-first Hexagonal Architecture. The primary goal is to maintain a clean separation between business logic and infrastructure, ensuring the system is testable, maintainable, and swappable.

Before implementing a feature, ALWAYS read `./ARCHITECTURE.md`.

## Components/UI

Whenever creating any user-facing frontend UI, you must ALWAYS use the shadcn/ui skill (`shadcn`).

## Verifying output

**When you implement or change prompts, the persona pipeline, the artifact analysis pipeline, or any LLM output structure**, run the `verify-kynd` skill before declaring done. It runs the real pipeline (`bun scripts/verify-output.ts`), saves the raw output to `.sisyphus/verify/`, and judges it PASS/FAIL against the persona schema and pipeline invariants. The user is the final reviewer — always present the verdict and let them spot-check.

## Keep tests current

Tests are part of every change, not an afterthought. A stale test that passes by luck is worse than none.

- **UI or routing changes** (component copy, page structure, nav, new/removed routes) → update the affected browser specs (`test/*.spec.ts`) so they assert against the new UI state.
- **Logic or output-format changes** (LLM output schemas, prompt structures, use case contracts) → update the covering tests (`src/**/__tests__/*`, `test/*.test.ts`) to match the new contract.
- **Removed features** → delete their tests. Don't leave dead tests behind.
- After the change, run the affected test file(s) — and `bun run release` before pushing — and leave the suite green.

## Automated refactor steward

A launchd job refactors this repo about every three days and opens a pull request only when its gates pass.
Read `docs/AUTO_REFACTOR.md` before changing `scripts/refactor/**` or `.refactor/LOG.md`.
`.refactor/LOG.md` is the steward's memory: read it before a refactor so earlier decisions and
open doubts are respected, and append an entry when you finish one.

## Automated design steward

A second launchd job runs the design skills (`break-ui`, `fix-layout-shift`, `mobile-native`,
`review-animations`, `emil-design-eng`) over the UI that changed on `dev` since its last pass, once a
week, and opens a pull request only when its gates pass.
Read `docs/AUTO_DESIGN.md` before changing `scripts/design/**` or `scripts/steward/lib.sh`.
`.design/LOG.md` is that steward's memory: read it before improving UI so earlier findings and
deferred trade-offs are respected, and append an entry when you fix one.

`scripts/steward/lib.sh` holds the rules the two stewards share (fetch retry, the `dev`/`main` sync
gate, the in-flight work report, the test gate). Change it only when both jobs should change.

<!-- BEGIN:nextjs-agent-rules -->

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
