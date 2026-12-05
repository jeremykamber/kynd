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

## 2026-12-05 — first run: the screens a new user meets

**Surfaces.** Marketing page and shell; dashboard shell, persona grid, persona
card, batch cards; analyses list, analysis card, new-analysis form; loading
skeletons; shared primitives (`button`, `progress`, `PersonaAvatar`), root
layout and `globals.css`.

**break-ui — what broke with real data.**

1. `PersonaAvatar` initials read `name.split(' ').map(part => part[0])`. A name
   that starts with an emoji is a surrogate pair, so `🦊 Fox` rendered `�F`.
   An empty name rendered an empty circle, and a 404 avatar URL showed the
   browser's broken-image glyph. Fixed: code-point-safe, letters-first initials
   with a `?` fallback, plus an `onError` fall back to initials. New unit test
   `src/components/custom/__tests__/PersonaAvatar.test.tsx`.
2. The persona card's "Chat with {first name}" button had a fixed `h-10`. A long
   first name wrapped and spilled out of the fixed height. Fixed: `min-h-10` and
   `break-words` on both card actions so the pair stays level.
3. "1 personas" in four places: the analyses card, the batch `<SelectItem>`, the
   dashboard batch card and the generation-complete dialog. Fixed with a
   `personaCount()` helper and inline plurals.
4. The new-analysis batch `SelectTrigger` is `w-fit` with nowrap content, so a
   long batch label pushed it past the card and off a 390px screen. Fixed:
   `w-full min-w-0` on that trigger only.
5. A truncated artifact URL had no way to read the rest. Fixed: `title`.
6. The floating "Run Analysis" CTA rendered disabled, floating over the setup
   form's own fields on a first run. Fixed: it is not rendered without a batch
   (and the covering spec now asserts that).

**fix-layout-shift — measured, nothing worth fixing.** Cold cache, Slow 4G,
4× CPU, at 320/390/1440: `/dashboard`, `/dashboard/analyses` and
`/dashboard/interviews` measured CLS 0.0000. The marketing page measured 0.0027
at 1440 because the hero `h1` loses one line when Geist replaces the fallback
font (the `14ch` measure resolves against the fallback's digit width). Left
alone deliberately: it is 40× below the 0.1 "good" threshold, and replacing `ch`
with a fixed length to stop it would change where the hero breaks. No video
recorded, because no fix was applied.

**mobile-native — five fixes, none verifiable without hardware.**

1. Every hover-revealed control was unreachable by touch: the delete control on
   persona, batch and analysis cards, and the rename pencil. In Tailwind v4
   `hover:` compiles behind `@media (hover: hover)`, so on a phone these stayed
   at `opacity-0`. Fixed: `pointer-coarse:opacity-100`, recorded in DESIGN.md.
2. No touch baseline in `globals.css`: the tap-highlight flash, the double-tap
   wait (no `touch-action: manipulation`), and long-press text selection on
   controls. Fixed, with an `:active` opacity so removing the highlight does not
   remove all feedback.
3. Inputs at 14px zoom the page on iOS focus and never zoom back. Fixed: 16px
   for `input, textarea, select` under `(pointer: coarse)` only, unlayered so
   the `text-sm` utility cannot beat it.
4. No `theme-color`, so the phone's status bar showed browser default. Fixed:
   `viewport` export in the root layout, `#090a0e` (the app background).
5. `Next`'s `no-img-element` on the avatar stays: the project has no `Avatar`
   primitive and adding one needs a dependency install (`package.json`,
   `bun.lock` are forbidden paths here).

**review-animations — four fixes, one of them app-wide.**

1. `transition-all` on the shared Button base and on the Progress indicator.
   Fixed: explicit property lists.
2. No press state on Button. Fixed: `active:scale-[0.98]`, disabled at 150ms.
3. Entrances ran 300–500ms; the standard is under 300ms for UI. Fixed: 150ms
   (the Tailwind default) on seven page and skeleton entrances.
4. `--ease-out` was Tailwind's weak stock curve while DESIGN.md specifies
   expo-out. Fixed by overriding both `--ease-out` and
   `--default-transition-timing-function`, because bare `transition-*` utilities
   read the latter. Verified in a production build: computed timing function is
   `cubic-bezier(0.16, 1, 0.3, 1)`.
5. No `prefers-reduced-motion` handling. Fixed for entrances and the press
   scale; the opacity-only loading pulses are kept on purpose, because removing
   them leaves a frozen screen with no loading signal.
6. `StepIndicator` colour transitions at 300ms → 150ms.

**emil-design-eng — the invisible one.** The focus ring was invisible
app-wide: `--ring` was `oklch(0.25 0 0)`, a surface tint, and every shared
control's `focus-visible:ring-ring` drew it against a `0.145` background.
DESIGN.md knew this ("too dark to read as focus") and answered it with a
marketing-only `focus-ring` utility. Fixed at the token: `--ring` is now
`oklch(0.6 0.02 265)`, Button ring 1px → 2px, and DESIGN.md updated. Also
removed dead state in `DashboardClient` (`showSetup` was only ever set false, so
the effect that "reset" it never fired) which cleared a React lint error.

**Deliberately not fixed.** The analysis detail page keeps its 500ms entrance
fade: that file carries pre-existing lint errors (`set-state-in-effect` on its
hydration gate, an `as any`) and dragging them into a design diff is a separate
job. `FlowDialog` and the debates page also keep 500ms; the dialog value is the
documented modal exception. Loading skeletons stay hand-rolled `animate-pulse`
divs rather than the shadcn `Skeleton` primitive — they are matched to the final
layout and swapping them is a refactor with no visible result. The 24×24
destructive control is still below the 44px touch-target guideline; enlarging it
needs a real-device pass to judge accidental taps.

**Doubt for the next run.** No fix was verified on real hardware. The
`pointer-coarse` reveal, the 16px inputs and the status-bar colour were checked
in Chromium with `hasTouch` and `(pointer: coarse)` matching, which is emulation,
not a phone. A hardware pass should also decide whether `viewport-fit=cover`
plus safe-area insets are worth it: the bottom tab bar already pads for the home
indicator, but nothing handles a landscape notch, and `viewport-fit=cover` was
left out because adding it without insets is worse than not adding it.
