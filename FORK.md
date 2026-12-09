# brainage04/oh-my-pi

A fork of [can1357/oh-my-pi](https://github.com/can1357/oh-my-pi) that carries a few patches on top of each upstream release and publishes a prebuilt `omp-linux-x64` for Thomas's hosts.

## Branches and releases

- `local/patched-<upstream version>` holds one upstream release plus the fork's patches, for example `local/patched-19.4.8`.
- A release is tagged `v<upstream version>+bp.<n>`, for example `v19.4.8+bp.1`. `+bp.<n>` is semver build metadata, so the release compares equal to the upstream version. Releases up to `v19.1.1-bp.4` use `-bp.<n>`, which semver treats as a prerelease that sorts below upstream.
- Each release carries `omp-linux-x64`, `omp-browser-relay-extension.zip`, `LICENSE` and `SHA256SUMS`. `.github/workflows/fork-release.yml` builds them from a `v*+bp.*` tag push, or from a manual dispatch of a tag that already exists and points at the dispatched commit (the workflow never creates the tag: `GITHUB_TOKEN` cannot create one at a commit that changes workflow files).
- `app-update` on Thomas's hosts picks the newest tag by upstream version, then by `<n>`, and pins it in `modules/omp-release.json` of the nixos-config repo.

## Patches carried

- A discarded turn stays in the session journal instead of rewriting the whole file, and two rewrites requested together publish one journal body.
- `omp --restore` and `omp --resume` of a session file under a named profile's root activate that profile, and `omp --restore` skips a subagent whose run already delivered its result.
  - Drop the profile half once the release after upstream v19.4.9 ships: upstream `main` has it (87c59bc383, in no tag yet), and the fork's `profile-bootstrap.ts`, `session-profile.ts` and `dirs.ts` then conflict with upstream's `isSessionPathArg` version, so take upstream's.
- A session past the provider's image limit drops the oldest images a quarter of the limit at a time, so the prompt cache is not rewritten on every new image.
- GLM 4.7 and later on Z.ai hosts keep their earlier reasoning in context (`thinking.clear_thinking: false`), and DeepSeek reasoning models behind OpenRouter carry `reasoning_content` on every assistant turn.
- Idle prompt-cache warming keeps a 1-hour cache entry warm for 3 hours after the last request.
- Two diagnostics for a frozen transcript (A-3069): the log gets a `TUI dispatch link stalled` warning when a session-event handler runs for more than 5 seconds, and a `TSP: transcript changes unsent` debug line when transcript changes wait 10 seconds with no frame sent.
- A URL read moves on to the next user agent when one gets no response headers within 5 seconds, instead of waiting out the whole timeout (www.minecraft.net never answers `curl/8.0` or TextBot). The last user agent keeps the full timeout.
- Cache-miss markers name recorded request-boundary changes and leave unexplained losses as `unknown`. Billed empty, aborted and discarded attempts retain their transcript entries and costs.
- HTML exports embed the viewer generated with this fork.
- Mutating `todo` calls return open items, overall progress, and the active phase's count instead of repeating the full per-phase checklist. `op: "view"` keeps the full breakdown.
- Both full and compact hashline edit prompts tell models to copy `[PATH#TAG]` verbatim and combine all hunks for a file into one patch section.
