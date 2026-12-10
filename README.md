# apple-lint

Static checks for Swift and SwiftUI code: main-thread stalls, idle wake-ups, Swift 6 isolation traps, keyboard
dismissal, broken iOS conventions, and tests that cannot retry. This repo is a published copy. Each `vX.Y.Z` tag is one release and never moves.

## What is here

| File                               | What it is                                                                                                       |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `bin/apple-lint.mjs`               | The linter: one file, no dependencies, Node 24                                                                   |
| `bin/launch.mjs`                   | Copy it to your repo as `scripts/apple-lint.mjs`. It downloads the pinned linter, checks its SHA-256 and runs it |
| `swiftlint/common.yml`             | SwiftLint rules for UI tests and unit tests                                                                      |
| `swiftlint/common-networking.yml`  | The same rules, with [DurableNetworking](https://github.com/jai/durable-networking)'s                            |
| `.github/workflows/apple-lint.yml` | A reusable workflow that runs your launcher on Linux                                                             |
| `IOS_CONVENTIONS.md`               | What people expect of every iPhone app: the checklist, its sources and its rules                                 |
| `SHA256SUMS`                       | The SHA-256 of the linter in this release                                                                        |

## Rules

| Rule                              | Flags                                                                                          |
| --------------------------------- | ---------------------------------------------------------------------------------------------- |
| `no-main-thread-sqlite`           | SQLite's C API in a View or `@MainActor` scope                                                 |
| `no-main-thread-sync-io`          | Synchronous file, process or network calls in a View or `@MainActor` scope                     |
| `no-main-thread-heavy-call`       | Calls your repo lists in `heavyCalls`, in a View or `@MainActor` scope                         |
| `no-blocking-wait`                | `Thread.sleep`, semaphores, `DispatchQueue.main.sync`, run-loop spinning, `waitUntilExit()`    |
| `no-raw-searchable-model-binding` | `.searchable(text:)` bound to anything but a local `@State` String or a debounced query        |
| `no-live-relative-timer-text`     | `Text` with `.relative`, `.timer` or `timerInterval:` outside widgets: it redraws every second |
| `no-raw-timeline-view`            | `TimelineView(.everyMinute)` and `.periodic`, which tick while the view is hidden              |
| `no-view-timer`                   | `Timer.publish` and `Timer.scheduledTimer` in a SwiftUI view                                   |
| `no-per-frame-keyboard-observer`  | Keyboard frame-change notifications in a view                                                  |
| `raw-keyboard-dismissal`          | Keyboard dismissal that does not go through your shared helper                                 |
| `missing-keyboard-dismissal`      | A scrollable container that can hold text input without that helper (opt in)                   |
| `no-floating-keyboard-toolbar`    | Keyboard toolbars and input accessory views                                                    |
| `system-callback-isolation`       | A main-actor closure or delegate method that the system calls off the main thread              |

These warn and do not fail, unless `ruleOverrides` sets `"severity": "error"`. [IOS_CONVENTIONS.md](IOS_CONVENTIONS.md)
has the reason for each:

| Rule                               | Flags                                                                         |
| ---------------------------------- | ----------------------------------------------------------------------------- |
| `no-navigation-reset-on-appear`    | A navigation path emptied when a screen appears or leaves, or on a tab change |
| `no-screen-identity-reset`         | `.id(token)` on a view whose token code sets to a new `UUID()`                |
| `tab-without-own-navigation-state` | A tab whose stack is shared, has no path, or goes away with the tab           |
| `refreshable-without-await`        | A pull to refresh whose action awaits nothing                                 |
| `no-hidden-back-button`            | A hidden Back button or a disabled back swipe                                 |
| `keyboard-traps-content`           | `.scrollDismissesKeyboard(.never)` and `.ignoresSafeArea(.keyboard)`          |
| `no-fixed-text-size`               | Fixed font sizes, and Dynamic Type stopped before its largest size            |
| `no-single-appearance-color`       | White backgrounds, black text and a forced light or dark scheme               |

The linter reads source text, not types. It sees a blocking call written in a main-actor scope. It does not see one
behind a function call, or slow code that is only an algorithm: cover those with counting tests.

## Set up a repo

1. Copy `bin/launch.mjs` to `scripts/apple-lint.mjs`.
2. Add `.apple-lint.json`, with the linter's SHA-256 from `SHA256SUMS`:

   ```json
   {
     "version": "vX.Y.Z",
     "sha256": "...",
     "roots": ["Sources"],
     "keyboardDismissHelper": ".dismissesKeyboard"
   }
   ```

3. In `.swiftlint.yml`:
   `parent_config: https://raw.githubusercontent.com/jai/apple-lint/vX.Y.Z/swiftlint/common.yml`
4. In a workflow: `uses: jai/apple-lint/.github/workflows/apple-lint.yml@vX.Y.Z`
5. Run `node scripts/apple-lint.mjs --init-baseline` if the repo has findings you cannot fix now.

The linter fails when these places name different versions.

## `.apple-lint.json`

| Key                          | Meaning                                                                                                                    |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `version`, `sha256`          | The pinned release                                                                                                         |
| `roots`                      | Source folders to check                                                                                                    |
| `exclude`                    | Paths to skip: `[{ "path": "**/Debug/**", "reason": "..." }]`                                                              |
| `viewDirs`                   | Folders where code counts as main-actor code unless it says otherwise                                                      |
| `widgetAllowlist`            | Paths where `no-live-relative-timer-text` does not apply: the system draws widgets itself                                  |
| `heavyCalls`                 | Calls too slow for the main actor: `[{ "call": "SearchIndex.build", "reason": "..." }]`                                    |
| `debouncedSearch`            | Debounced query types `.searchable` may bind to: `[{ "type": "SearchQuery", "property": "rawText" }]`                      |
| `keyboardDismissHelper`      | Your shared dismissal modifier, or a list of names                                                                         |
| `keyboardDismissHelperFiles` | The files that implement it                                                                                                |
| `keyboardInputContainers`    | Turns on `missing-keyboard-dismissal`. Your own scrollable containers beside `List`, `Form` and `ScrollView`; may be empty |
| `keyboardInputViews`         | Your own views that take text input                                                                                        |
| `ruleOverrides`              | By rule: `disabled`, `exclude` (paths) or `severity` (`"warn"` or `"error"`), each with a `reason`                         |

## Exceptions

On the line, or in the two comment lines above it:

```swift
// apple-lint: allow no-main-thread-sync-io: one small bundled file, read once at launch
let data = try Data(contentsOf: url)
```

A comment without a known rule and a reason fails. So does an override without a reason.

`apple-lint-baseline.json` counts the findings a repo had when it adopted a rule, by rule and file. It can only shrink:
a new finding fails, and so does a count that is now too high (`--update-baseline` lowers it).
