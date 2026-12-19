# Publishing the VS Code extension

The extension is **not published** to the Visual Studio Marketplace or to Open VSX, and nothing in this repository publishes it. The release workflow ([`.github/workflows/release.yml`](../../.github/workflows/release.yml)) only builds the VSIX, writes its SHA-256 checksum and attaches both to a draft GitHub Release. This page lists what the owner has to decide and do before a first publication.

## Decisions that come first

| Decision | Now | Before publishing |
|---|---|---|
| Licence | `"license": "UNLICENSED"` in `package.json`, the same as the repository, which has no licence yet | Choose a licence, add a `LICENSE` file to `extensions/vscode`, add it to `FILES` in `scripts/package.mjs`, and set `license` to its SPDX identifier |
| Publisher | `"publisher": "devpilot"`, a placeholder that is not registered | Register a publisher and put its ID in `publisher`. The extension ID becomes `<publisher>.devpilot-vscode`, which the tests in `itest/` and `itest/shots.js` use too |
| Name and icon | `DevPilot`, `resources/icon.png` (256 × 256 PNG) | Check that the name and the icon may be used in public |
| `private: true` | Keeps npm from publishing the folder by accident | It is meant for npm, not for the Marketplace tools. If `vsce` refuses because of it, remove it in the publishing step only |

## Visual Studio Marketplace

1. Sign in at <https://marketplace.visualstudio.com/manage> with a Microsoft account and create the publisher. Its ID must match `publisher` in `package.json`.
2. In Azure DevOps (<https://dev.azure.com>), create a personal access token with the scope **Marketplace > Manage** and organisation **All accessible organizations**. Keep it in a password manager, never in the repository.
3. Install the publishing tool only where you publish, not in this repository: `npm install --global @vscode/vsce`.
4. `vsce login <publisher>` and paste the token.
5. Publish the VSIX that the release built and whose checksum you checked: `vsce publish --packagePath devpilot-vscode-<version>.vsix`.

The VSIX is built by `scripts/package.mjs`, not by `vsce package`. Its manifest carries the fields that `vsce` writes (identity, engine, categories, tags, icon, repository and support links, details and changelog). Whether the Marketplace accepts it unchanged has **not been tried**. If it refuses it, run `vsce ls` and `vsce package` in `extensions/vscode`, compare the file list with the one in the release VSIX (12 files: the manifest, `[Content_Types].xml`, `package.json`, `extension.js`, `README.md`, `CHANGELOG.md`, `lib/*` and `resources/*`), and publish the result of `vsce package` after the same checks.

## Open VSX

1. Create an account at <https://open-vsx.org> (it signs in with GitHub) and sign the publisher agreement in your profile.
2. Create an access token in the profile settings.
3. `npx ovsx create-namespace <publisher> -p <token>` once.
4. `npx ovsx publish devpilot-vscode-<version>.vsix -p <token>`.

## Checklist before each publication

- [ ] `version` in `package.json` raised, and `CHANGELOG.md` describes the change.
- [ ] `node --test tests/vscode-extension.test.mjs tests/install.test.mjs tests/package.test.mjs` passes.
- [ ] `node extensions/vscode/scripts/itest.mjs` passes: every scenario ran inside VS Code and no check failed. It needs a VS Code that can start a second window, so not one that is installing an update.
- [ ] The extension was installed from the VSIX into an isolated folder and listed: `code --install-extension <vsix> --extensions-dir <folder>` and `code --list-extensions --show-versions --extensions-dir <folder>`.
- [ ] It was tried by hand in a trusted and an untrusted workspace, in a folder without DevPilot and in a multi-root workspace.
- [ ] The screenshots in `assets/screenshots/vscode-sidebar-*.webp` show the current version (`node extensions/vscode/scripts/screenshots.mjs`).
- [ ] `README.md` uses only https links and images, because the Marketplace shows it outside this repository.
- [ ] The release workflow built the VSIX from the tagged commit after the Test workflow passed on main for that commit, and the SHA-256 of the file you publish matches `SHA256SUMS.txt` of the draft release.
- [ ] The draft GitHub Release is published first, so that the Marketplace page can link to it.

After publishing, install the extension from the Marketplace into a fresh profile (`code --user-data-dir <folder> --extensions-dir <folder> --install-extension <publisher>.devpilot-vscode`) and check that the DevPilot icon appears in the Activity Bar.
