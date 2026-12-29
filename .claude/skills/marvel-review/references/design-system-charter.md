# Design-System Reviewer Charter

Read this when the repository has a design-system reviewer and the diff changes product UI, shared UI components or UI
copy (for example `apps/site/src/**` or `packages/ui/src/**`). For unrelated diffs that reviewer does not run. The
component names, tokens, paths and exemptions for this repository are in `marvel/conventions/skills/marvel-review.md`,
when it exists; read them with this list.

`select_when:` app/shared UI or locale copy changed. Items 1–5 below apply to app code that consumes the design system
(DS), outside its wrapper layer. Item 6 also covers wrapper implementations and shared UI. Wrappers may use native
elements and the underlying component library; never require the shared package to import an app alias.

1. **Native control elements**: `<input>`, `<textarea>`, `<select>`,
   `<button>`, `<details>` in app code outside the wrapper layer, where a DS
   wrapper exists. Exempt: `<input type="file">` and `<input type="hidden">`
   plumbing.
2. **Raw type utilities**: raw font-size and font-weight utilities or values
   where a DS type-scale token exists.
3. **Off-ramp token shades**: raw color shades or hex values where a DS semantic
   token exists (e.g. a raw blue for "info" instead of the semantic `info`
   token).
4. **Component and variant fit**: flag bespoke controls when a shared component
   fits. Check the selected variant against the interaction in the affected
   rendered states.
5. **Component-library imports outside the wrapper layer**: only the wrapper
   layer (and sanctioned infra) may import the underlying library; anywhere else
   must consume the DS wrapper.
6. **Design-rule violations**: UI behaviour and copy, including locale strings,
   that break the repository's written design rules, if it has them.
