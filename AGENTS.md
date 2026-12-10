# AGENTS.md: start here (for any AI coding agent)

You are working on **Thistle Flow (TF)**, a beta browser app for flow cytometry analysis (FCS files → compensation →
gating → statistics and figures). It is used by bench scientists in the TT lab at the University of Edinburgh. The
maintainer is the repository owner (GitHub `actinomycetes`).

Read these in order before changing anything:

1. **`CLAUDE.md`**: the project rules. It is the single source of truth for conventions, the release checklist,
   the Thistle suite contracts and the architecture map. It is written for Claude Code but applies to every agent.
2. **`docs/handoff/HANDOFF.md`**: the current state, open work, how the pieces fit, why things are the way they
   are, and the traps earlier agents fell into.
3. `help.html` § Version history: what users were told, release by release.

## Non-negotiables (details in CLAUDE.md)

- **Correctness first.** Statistics use compensated, untransformed values. Gates are tested in display (transformed)
  units. A population that cannot be measured is **blank, never 0**. Fixing a bug means writing the failing test first.
- **Every user-visible change is a release**: bump the version in all places, add a `help.html` history row, run
  `npm test` and `npm run test:e2e`, then push to `main` or open a PR. Releases are tagged by the workflow, never by hand.
  PRs merged without these steps leave the live site unversioned (this has happened, see HANDOFF.md).
- **Data never leaves the browser.** There is no network access at runtime, and the single-file build must work from `file://`.
- **Never** modify users' FCS files. Never name commercial analysis software in the UI, Help, README or code. Never
  port code from GPL or unknown-licence sources: write algorithms from their published descriptions and cite them.
- The README text between the `MAINTAINER SECTION` markers is the maintainer's. Keep it word for word.
- Saved files (`.tflow`) and the cross-app contracts (Thistle Plot, Thistle Notebook) must stay backwards compatible.

## Commands

```bash
npm test                 # unit tests, Node 18+, no install
npm install              # once, for the browser tests (see HANDOFF.md "Environment gotchas" in cloud containers)
npm run test:e2e         # Playwright end-to-end; TF_BROWSER=firefox|webkit for other engines (CI runs all three)
npm run build            # dist/thistle-flow.html (single file); fails on duplicate top-level names
npm start                # http://localhost:8080
npm run validate -- <folder>   # cross-check reading/compensation against flowio/flowutils (tools/validate/README.md)
```
