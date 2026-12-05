## What was wrong

Five defects a real user hits on their first pass through the product:

1. **Actions were unreachable on a phone.** The delete control on persona, batch and analysis cards, and the pencil that renames a batch or an analysis, are revealed on hover. In Tailwind v4 `hover:` compiles inside `@media (hover: hover)`, so on a touch device they never appeared. The controls existed and could not be tapped.
2. **Keyboard focus was invisible.** The focus ring drew from `--ring`, which was a surface tint (`oklch(0.25 0 0)`) drawn on a `0.145` background. Every shared button, input, textarea and select used it. `DESIGN.md` already recorded the problem and worked around it for the marketing page only.
3. **Real names and counts broke the layout.** An emoji-first name rendered a broken glyph in the avatar (`🦊 Fox` → `�F`). A 404 avatar showed the browser's broken-image icon. Four places printed "1 personas". A long batch name pushed the new-analysis batch selector past its card and off a 390px screen. A long first name overflowed the fixed-height "Chat with …" button.
4. **The first-run dashboard had an inert control floating over it.** "Run Analysis" was rendered disabled, before any persona exists, on top of the setup form's own fields.
5. **The motion baseline was off the design system.** `transition-all` on the shared button and progress bar, no press state, 300–500ms page and skeleton entrances, and Tailwind's stock easing rather than the expo curve `DESIGN.md` specifies. No `prefers-reduced-motion` handling existed anywhere.

## What changed, phase by phase

| Phase | Found | Changed |
| --- | --- | --- |
| `/break-ui` | Emoji names, empty names, broken avatar URLs, "1 personas" ×4, unbreakable batch label in the batch selector, long first name in a fixed-height button, a truncated URL with no title | Code-point-safe initials with a `?` fallback and an image error fallback; plural-aware counts; wrapping batch label; width-capped selector; buttons that grow instead of clipping; `title` on the truncated URL |
| `/fix-layout-shift` | Nothing worth fixing. Cold cache, Slow 4G, 4× CPU: `/dashboard`, `/dashboard/analyses` and `/dashboard/interviews` measured CLS 0.0000 at 320, 390 and 1440, with and without seeded personas and analyses. The marketing page measured 0.0027 at 1440 when the hero heading loses a line as Geist replaces the fallback font | Nothing. Replacing the hero's `14ch` measure with a fixed length would stop the shift and move where the heading breaks, which is a worse trade for 0.0027 |
| `/mobile-native` | Hover-revealed actions unreachable by touch; no tap baseline (highlight flash, double-tap wait, long-press text selection); 14px inputs zoom the page on iOS; no status-bar colour | `pointer-coarse` reveals the destructive and rename controls; tap highlight off, `touch-action: manipulation`, `user-select: none` on controls, `:active` feedback added; 16px fields under `(pointer: coarse)`; `themeColor` in the root viewport |
| `/review-animations` | `transition-all`, no press state, 300–500ms entrances, stock easing, no reduced-motion path, 300ms step-colour changes | Explicit transition property lists; `active:scale-[0.98]`; entrances at 150ms; `--ease-out` and `--default-transition-timing-function` set to the design system's curve; reduced motion drops entrances and press movement but keeps the opacity-only loading pulses |
| `/emil-design-eng` | Invisible focus ring; dead state in the dashboard shell; the disabled CTA | `--ring` is now `oklch(0.6 0.02 265)`, button ring 1px → 2px, `DESIGN.md` updated to match; removed the `showSetup` flag that was only ever set to false; the CTA renders only when a batch exists |

Three tests changed to describe the new behaviour, and none was weakened:

| Test | Before | After |
| --- | --- | --- |
| `DashboardClient.test.tsx` | asserted `1 personas` | asserts `1 persona`, asserts `1 personas` is absent, and a new case asserts `2 personas` |
| `FloatingAnalysisButton.test.tsx` | clicked the disabled button and asserted no navigation | asserts no run control renders without a batch |
| `dashboard-navigation.spec.ts` | asserted the CTA clears the tab bar | asserts no CTA renders on a fresh dashboard, and the tab bar sits inside the viewport |

New: `PersonaAvatar.test.tsx` covers emoji-first, no-space CJK, two-letter, whitespace-only names and a failed image.

## What I could not verify

- **Real hardware.** The touch work was checked in Chromium with `hasTouch` and a matching `(pointer: coarse)` query — the delete control and the rename pencil computed to `opacity: 1`, fields computed to 16px, the tap highlight computed to transparent, and no route overflowed at 320px. Sticky hover, tap latency, safe areas and the software keyboard only appear on a phone.
- **Safe areas.** `viewport-fit=cover` plus notch insets was not added. The bottom tab bar already pads for the home indicator; nothing handles a landscape notch, and enabling cover without insets is worse than leaving it off.
- **No layout-shift video.** No fix was applied, so there is nothing to film. The numbers above are PerformanceObserver runs from a throwaway script.
- **The full suite.** The affected unit files and three browser specs were run, plus a production `next build`. Not the whole suite end to end.
- **Live pipelines.** `scripts/verify-output.ts` was not run: no prompt, schema or pipeline changed. The report drive did run and passed.

Measured, not claimed:

```
npx tsc --noEmit                        clean
bun run build                           green (production build)
bunx vitest run <4 affected unit files> 39 passed
E2E_PORTS=4370... dashboard-navigation, artifact-analysis-detail,
                artifact-text-input     27 passed
E2E_PORTS=3215 bun scripts/verify-app   PASS report page, PASS sparse journey
```

## Trade-offs

- **16px fields on touch** contradict the 14px control size in the type scale. The alternative is iOS zooming the page on focus and never zooming back. Desktop is unaffected.
- **A visible focus ring on every control** is a visual change to surfaces nobody asked to restyle. Keyboard focus was previously undiscoverable.
- **The floating CTA now appears later.** A brand-new user no longer sees "Run Analysis" before creating a persona. The setup form explains the flow, and the CTA appears with the first batch.
- **The new default easing curve affects every transition in the app**, not only the ones edited here. It matches `DESIGN.md`, but components tuned against Tailwind's old curve now decelerate harder.
- **One small refactor rides along:** the `showSetup` flag was only ever set to false, so the effect that "reset" it never fired. Removing it clears a React lint error and is covered by the existing test file.

## Where to start reading

1. `src/app/globals.css` — the mobile baseline, the reduced-motion rule, `--ring` and the easing tokens. This is the app-wide part of the diff.
2. `src/lib/utils.ts` and `src/components/custom/InlineRenamable.tsx` — the two `pointer-coarse` reveals.
3. `src/components/custom/PersonaAvatar.tsx` — initials and image fallback, with its new test beside it.
4. `src/app/(app)/dashboard/analyses/page.tsx` — the analysis card metadata and the batch selector.
5. `src/components/custom/FloatingAnalysisButton.tsx` — one component, one behaviour, and the spec that asserts it.
6. `DESIGN.md` — three lines, so the document still describes the code.
