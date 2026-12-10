## What changes for users

<!-- Plain words, as in the help.html history row. Write "None (tests/docs only)" if nothing changes for users. -->

## How

<!-- The approach, the files touched, and any saved-file, Thistle Plot or Thistle Notebook contract it touches (see CLAUDE.md). -->

## Checklist (CLAUDE.md "Release checklist")

- [ ] User-visible change: version bumped everywhere (`js/version.js`, `index.html` title + badge, `package.json`,
      `CITATION.cff`, `help.html` title, badge, beta note and "Known limitations of vX.Y.Z"), and a `help.html` history row
      added. Skip only for tests/docs/CI-only changes.
- [ ] Bug fix: a test that failed before the fix.
- [ ] New feature: a new unit or e2e test.
- [ ] `npm test` passes and `npm run test:e2e` passes (Chromium locally; CI runs Chromium, Firefox and WebKit).
- [ ] Saved `.tflow` files from earlier versions still open (or `FILE_FORMAT` bumped with a migration).
- [ ] CLAUDE.md updated if a convention, contract or pitfall changed.
- [ ] No commercial software named; README maintainer section untouched.
