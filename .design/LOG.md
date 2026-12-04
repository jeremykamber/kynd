# Design log

This file is the memory of the automated design steward. Every run appends one entry.
Entries are never rewritten; a later run that reverses an earlier decision adds a new entry
and says why.

Why this file exists:

- **No loops.** A run reads this before choosing surfaces, so it does not redo a fix that
  already landed.
- **Reasons survive.** A diff says what changed; this says which finding drove it.
- **Doubts stay visible.** A trade-off recorded here is a question for a later run that has
  more evidence. If the design moved on, that run should answer it explicitly.

How to read it: newest entries at the bottom. Each entry names the surfaces visited, which skill
found what, what changed, what was deliberately left alone, and what remains uncertain.

The steward's scope is driven by the diff: it audits the UI files that changed on `dev` since the
previous run. A week with no UI change produces no entry, because no agent runs.

<!-- Entries below this line are appended by the steward. -->
