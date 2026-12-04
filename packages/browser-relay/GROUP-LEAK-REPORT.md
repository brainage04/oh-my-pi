# Saved omp tab groups

Thomas wants omp's Chrome relay to stop leaving saved tab groups behind, while preserving his own tabs and groups.

## Measured result

The current extension's normal ungroup-then-close path left no saved group in isolated Chrome 158.0.8127.88. Closing the last individual tab without ungrouping also left no saved group. Closing the entire grouped window retained a saved entry. Graceful Chrome shutdown and abrupt Chrome process death retained another saved entry after restart. The successful runs reproduced two distinct closed saved groups both titled `omp`.

`/home/thomas/agent-work/RelayComplaints/group-leak-repro/final-graceful.log` completed with exit 0. Its stages are:

- Lines 94-96: baseline had zero groups. Actual `groupRelayTabs` followed by actual `removeTab` returned to zero open groups and zero saved group records.
- Lines 97-98: direct `chrome.tabs.remove` of the final individual tab, without ungrouping, also returned to zero open and saved groups.
- Lines 99-100: actual `restoreRelayGroups`, replaying the native-disconnect cleanup handler, returned to zero open and saved groups. This did not kill a real native-host process.
- Lines 101-106: closing the whole grouped window left zero open groups and one saved group titled `omp`.
- Lines 107-112: creating another `omp` group, gracefully closing Chrome and restarting the fake profile left zero open groups and two saved group records. Both titles were `omp`, with distinct GUIDs and `hidden=false`.
- Lines 113-154: extension reload cleared session storage while a third `omp` group remained open and saved. Calling actual `removeTab` afterward deleted that third saved record. The two earlier closed records remained.
- Lines 155-156: calling actual `restoreRelayGroups` after reload and closure did not delete those two saved-only records. The fixture stopped its recorded child processes.

`/home/thomas/agent-work/RelayComplaints/group-leak-repro/crash-restart.log:107-115` completed with exit 0. After retaining one group by closing its window, the fixture created another group and sent SIGKILL to its recorded Chrome PID. Restarting that fake profile left zero open groups and two distinct saved records titled `omp`. This kills Chrome, not the omp caller or native relay.

The final reader copies only the fake saved-group LevelDB store into scratch, opens the copy with `classic-level` 3.0.0 and reads its current state, including deletion records and SST files. It does not count old title strings or modify the original database. `read-saved.mjs:6-8` and the three versioned protobuf schemas linked in `runtime-notes.txt:26-35` document the measurement. The unsigned profile reported sync disabled because it was not signed in (`final-graceful.log:92`). Local saved-group retention did not require account synchronization.

The source comment at `extension/worker/groups.ts:102-104` and its model-based test assume that closing an individual last tab preserves a saved group. The real-Chrome direct-close control contradicts that assumption for the tested version. The whole-window close is a different path.

The lost title after reload is a source-level recognition gap, but the runtime disproves the hypothesis that it alone makes a final individual-tab close leave a saved group. A title-persistence patch would not address the demonstrated whole-window and browser-shutdown retention.

## Baseline

Thomas deleted the existing groups in his Thomas profile at about 10:50 on 4 December 2026, according to his update relayed by Main. That is the clean baseline for any later owner-observed recurrence. This task has not listed, opened, moved or deleted any live tab or group.

The supplied screenshot shows Chrome's Tab groups menu and a group submenu with window-opening and bookmarks-bar actions. [INFERENCE] These are saved group entries rather than evidence that seven omp sessions still have live tabs. The screenshot does not identify which shutdown path created each entry. The groups have since been deleted by Thomas, so this investigation cannot attribute each old entry to a particular process.

Main's superseding instruction is to establish Chrome's actual saved-group behavior, inspect policy options and report the choices before changing code. Implicit grouping remains enabled. No production setting or policy changed.

## Source lifecycle

Source checkout: `/home/thomas/agent-work/OmpCacheMarker/repo`, starting commit `ed130cc2280fd7715354450f7f524c6b36e2882c`. `src/` below means `packages/coding-agent/src/`. `extension/` means `packages/browser-relay/extension/`.

- Creation: `src/tools/browser/relay/server.ts:54,70-72` defaults to an `omp` group colored cyan. `src/tools/browser/relay/bridge.ts:2311-2313` groups claimed, eligible, unpinned tabs that are not already in a user group. `extension/worker/groups.ts:65-83` reuses a group by title and window. It records the latest title in memory and `chrome.storage.session`, without a durable group owner.
- Normal session end: `src/session/agent-session.ts:7507-7519` invokes bounded owner cleanup. `src/tools/browser/tab-supervisor.ts:2065-2074` selects the session's tabs. `src/tools/browser/tab-worker.ts:4361-4362` closes owned, non-persistent pages and disconnects. The relay close reaches `extension/worker/tabs.ts:59-64`, which awaits `ungroupRelayTab` before removing the tab.
- Explicit relay tab close: `extension/worker/groups.ts:106-114` ungroups only when the tab's group title matches the remembered relay title. A missing title returns early. Ungroup errors are swallowed, after which `extension/worker/tabs.ts:60-63` still removes the tab. The installed 19.4.1 extension contains this path at `background.js:195-207,266`.
- Persistent handoff: `src/tools/browser/tab-supervisor.ts:2072-2073` retains the page. `src/tools/browser/tab-worker.ts:4361-4362` disconnects without closing it. Departing claims trigger reconciliation in `src/tools/browser/relay/bridge.ts:1191-1214,2330-2333`. The last claimant leaving sends an ungroup request. A remaining claimant keeps the group, and ungroup RPC errors are swallowed.
- omp caller crash or kill: the shared native relay follows the extension port, not one omp session (`src/tools/browser/relay/native-relay.ts:61-67,114-155`). CDP socket closure reaches `src/tools/browser/relay/server.ts:168-171` and `bridge.ts:1191-1214`. A surviving relay can reconcile the departing claimant. Killing one omp caller does not necessarily disconnect the extension.
- Native host loss: a surviving extension worker receives the port disconnect at `extension/worker/relay.ts:351-369`. `unlinked` calls the disconnect handler at lines 281-289. `extension/background.ts:65-67` starts `restoreRelayGroups`, which queries groups with the remembered title and ungroups their current tabs (`extension/worker/groups.ts:90-98`). This is best-effort, without a browser-shutdown guarantee.
- Browser restart or extension reload/update: `extension/worker/groups.ts:26-31,65-66` stores the title only in session storage. [Chrome's storage documentation](https://developer.chrome.com/docs/extensions/reference/api/storage#storage-areas) explicitly clears that storage on extension disable, reload, update and browser restart. The extension's reload command calls `chrome.runtime.reload()` directly (`extension/worker/relay.ts:197-200`). Startup calls `connectRelay`, without a group restore (`extension/background.ts:123`). Existing groups can therefore survive or restore without the remembered title. A later relay close can skip ungroup at `groups.ts:110-111`.
- Ordinary worker termination differs from extension reload: session storage can recover the title at `extension/worker/groups.ts:26-31`. This does not add a startup sweep. Reconnected bridge state starts with `grouped=false`, and an existing group ID prevents automatic adoption (`src/tools/browser/relay/bridge.ts:283-287,737-746,2311-2313`).
- External tab/window closure: `extension/worker/relay-events.ts:74-76` reports removal after it happens. It cannot perform a pre-close ungroup through that event. The isolated controls above distinguish a clean individual final-tab close from a whole-window close that retains a saved group.

The existing `packages/browser-relay/test/relay-groups.test.ts:12-48,53-75` uses a model of Chrome. It covers normal sequential closure and preserving differently titled user groups. It does not establish real Chrome save semantics or cover restart/reload title loss. The bridge reconnect test at `packages/coding-agent/test/tools/browser-relay-bridge.test.ts:377-415` supplies already-ungrouped tabs, rather than surviving groups.

## Saved-group API limits

[Chrome's tabGroups API](https://developer.chrome.com/docs/extensions/reference/api/tabGroups) exposes `get`, `move`, `query` and `update`, with no saved-state field, unsave operation or saved-group deletion method. Group IDs last one browser session. `restoreRelayGroups` can ungroup current tabs, but cannot delete a saved closed entry with no live tabs (`extension/worker/groups.ts:90-98`). A sweep by title would also risk dissolving user-created same-title groups. An owner registry could narrow open-group cleanup, but it would not create a public API for deleting saved closed groups.

## Enterprise policies

Policy evidence is preserved at `/home/thomas/agent-work/RelayComplaints/group-leak-policy/EVIDENCE.txt` with exact-version source files and an untruncated inventory of policy definitions.

- The isolated Chrome version is 158.0.8127.88. The downloaded public template archive reports 158.0.8127.108, so the exact .88 Chromium source definitions were also checked. The inventory contains one group-specific definition, `Sharing/TabGroupSharingSettings.yaml`. No supported policy dedicated to disabling local saved-group creation or deleting saved closed groups was found.
- [TabGroupSharingSettings at .88](https://github.com/chromium/chromium/blob/158.0.8127.88/components/policy/resources/templates/policy_definitions/Sharing/TabGroupSharingSettings.yaml) controls collaboration/sharing. It does not provide saved-group deletion or autosave control.
- [SyncTypesListDisabled at .88](https://github.com/chromium/chromium/blob/158.0.8127.88/components/policy/resources/templates/policy_definitions/Miscellaneous/SyncTypesListDisabled.yaml) excludes data types from synchronization. Its documented type is `tabs`. The [actual handler](https://github.com/chromium/chromium/blob/158.0.8127.88/components/sync/service/sync_policy_handler.cc#L24-L44) disables both ordinary-tab and saved-group synchronization when either type is selected. It only sets synchronization preferences at lines 106-126.
- Applying that synchronization policy would affect all ordinary tabs and all saved groups, including Thomas's gitlab/gitea and MC server dashboard groups. It is not an omp-only cleanup. It supplies no operation to delete local saved entries. No such policy was applied.
- The [local group service factory](https://github.com/chromium/chromium/blob/158.0.8127.88/chrome/browser/tab_group_sync/tab_group_sync_service_factory.cc#L95-L104) gates service creation on `IsTabGroupSyncEnabled`. That function [returns true on desktop](https://github.com/chromium/chromium/blob/158.0.8127.88/chrome/browser/tab_group_sync/feature_utils.cc#L30-L39), without consulting synchronization selection. Disabling tab synchronization does not switch off local group service creation through this gate.

## Options awaiting Thomas's choice

1. Keep current code after Thomas's one-time deletion and use the clean baseline to distinguish recurrence. Normal individual-tab cleanup worked in isolated Chrome. This is the lowest-risk choice, but closing a grouped window or Chrome during a task can create new saved entries. The investigation cannot label every old screenshot entry historical.
2. Consider a narrowly scoped cleanup change for controlled shutdown while the group's tabs still exist. It must preserve persistent handoffs and user groups, and it needs the demonstrated failing runtime case committed before implementation. Ungrouping after closure cannot reach a saved-only entry through the public extension API. A title-memory fix or a process-owner sweep does not by itself solve that limitation. No implementation is proposed for deployment yet.
3. Use a policy only if its broad synchronization or sharing effects are desired independently. No title-selective saved-group cleanup policy was found. The examined policies do not replace lifecycle cleanup.

Main will take the evidence and options to Thomas. [needs: owner-decision | The options change grouping behavior or synchronization for his other groups.]

## Scope and skips

- skip: production code changes, a failing-reproduction commit and installation. Main superseded the implementation request with an evidence-and-options decision before any code change.
- skip: removing default grouping. Main explicitly ruled that out during this investigation.
- skip: all live-profile tab/group enumeration, cleanup, browser restarts and desktop tests. The assignment reserves the live profile to Thomas.
- skip: verify-done. No git-tracked code or configuration changed under the revised scope.

## Reproduction scope

The fake extension bundles the inspected `groups.ts` and `tabs.ts` functions after stripping TypeScript and import/export syntax. It calls real Chrome APIs in a disposable profile on a private Xvfb display through nomad-heavy. It does not launch an omp client or a real native relay. Session teardown and caller/native-host process behavior are source traces, while the group-close and browser lifecycle operations listed above are runtime measurements.

The branch is `agent/relay-group-leak` in `brainage04/oh-my-pi`. Its only change from the starting commit is this report. It contains no investigation code or production changes. Reproduction scripts and evidence remain outside the repo under `/home/thomas/agent-work/RelayComplaints/group-leak-repro/`. There is nothing to install, switch or reload from this investigation.

`/home/thomas/agent-work/RelayComplaints/group-leak-repro/runtime-notes.txt:45-64` records the launch commands, pinned reader dependency, successful final runs, intermediate failures and cleanup. The final fixture runs completed and stopped their recorded children. Fake saved stores and decoded JSON remain as evidence, not as signed-in profiles. An earlier discovery job hung on an old endpoint and was cancelled by its recorded job ID. The fixture removes stale DevToolsActivePort before each launch to avoid that hang.

## Reviews and recommendation

Two independent reviewers checked the report, source traces, saved-state reader, final logs and policy evidence. Both returned “Verdict: clean, 0 P0, 0 P1, 0 P2, 0 P3.” Their verdicts and limits are saved at `/home/thomas/agent-work/RelayComplaints/GROUP-LEAK-REVIEWS.txt`. They approve the evidence-and-options report, not a production fix.

Keep current code and the clean baseline for now. Do not apply the broad synchronization policy or patch title persistence as a saved-group fix. The measured remaining cases involve closing an entire grouped window or Chrome while the group exists. Any preventive change needs Thomas's choice and a test for that actual path, rather than the already-clean individual-tab close.

Main stopped further measurements to prioritize work. No further variants ran after that instruction.
