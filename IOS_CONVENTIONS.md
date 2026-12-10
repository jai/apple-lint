# iOS conventions

What people expect of every iPhone app, as a short list to check. Each item names its source: Apple's
[Human Interface Guidelines](https://developer.apple.com/design/human-interface-guidelines) (HIG), read in December 2026, or
Apple's API documentation where the HIG does not say it.
**Lint** is a rule in `bin/apple-lint.mjs`, which reads source and warns. An item without one needs a UI test or a look at
the app.

## The checklist

1. **A tab keeps its screens.** Leave a tab with a screen open, come back, and the screen is still there. The same holds for
   a tab under More.
   - HIG: [Tab bars](https://developer.apple.com/design/human-interface-guidelines/tab-bars) ("preserving the current
     navigation state within each section"); its Best practices also say to avoid overflow tabs.
   - Lint: `no-navigation-reset-on-appear`, `no-screen-identity-reset`, `tab-without-own-navigation-state`
2. **A tap on the selected tab goes back to its root**, with the system's animation.
   - Not in the HIG. UIKit documents it for
     [UITabBarController](https://developer.apple.com/documentation/uikit/uitabbarcontroller): a tap shows the tab's root
     view "even if the tab was already selected".
3. **A second tap, at the root, scrolls to the top.**
   - Not in the HIG. Apple's own apps do it. The nearest guidance is
     [Gestures, Best practices](https://developer.apple.com/design/human-interface-guidelines/gestures#Best-practices):
     respond "in ways that are consistent with people's expectations".
4. **A swipe from the edge goes back on every pushed screen**, and Back stays in the top bar.
   - HIG: [Gestures, Custom gestures](https://developer.apple.com/design/human-interface-guidelines/gestures#Custom-gestures)
     (the side swipe supplements the Back button),
     [Toolbars](https://developer.apple.com/design/human-interface-guidelines/toolbars) ("Use the standard Back and Close
     buttons")
   - Lint: `no-hidden-back-button`
5. **The keyboard never covers the field in use.**
   - HIG: [Virtual keyboards](https://developer.apple.com/design/human-interface-guidelines/virtual-keyboards) (the keyboard
     layout guide keeps "important parts of your interface visible while the virtual keyboard is onscreen")
   - Lint: `keyboard-traps-content`
6. **A scroll puts the keyboard away**, and so does a tap outside the field where the app offers it.
   - Not in the HIG. SwiftUI documents the scroll as the default for
     [scrollDismissesKeyboard](<https://developer.apple.com/documentation/swiftui/view/scrolldismisseskeyboard(_:)>) since
     iOS 16, so a view without the modifier is right and only `.never` breaks it.
   - Lint: `keyboard-traps-content`
7. **A pull to refresh settles.** The spinner stays until the new content is there, then the list goes back to its top.
   - HIG: [Progress indicators, Refresh content
     controls](https://developer.apple.com/design/human-interface-guidelines/progress-indicators#Refresh-content-controls)
   - Lint: `refreshable-without-await`
8. **A sheet closes with a swipe down and shows the screen it came from.**
   - HIG: [Sheets](https://developer.apple.com/design/human-interface-guidelines/sheets) ("Support swiping to dismiss a
     sheet"; people "expect to return to the parent view")
9. **A banner, a link or a notification leads back to where the person was.**
   - HIG: [Modality, Best practices](https://developer.apple.com/design/human-interface-guidelines/modality#Best-practices)
     (people need to remember the context they were in)
10. **A return from the Home Screen keeps the place.**
    - HIG: [Launching, Best practices](https://developer.apple.com/design/human-interface-guidelines/launching#Best-practices)
      ("Restore the previous state when your app restarts"). Check both a trip to the
      Home Screen and a full restart.
    - Lint: `no-navigation-reset-on-appear`
11. **The largest text sizes fit:** nothing is cut off and nothing overlaps.
    - HIG: [Typography, Supporting Dynamic
      Type](https://developer.apple.com/design/human-interface-guidelines/typography#Supporting-Dynamic-Type)
    - Lint: `no-fixed-text-size`
12. **Light and dark both work**, with text that is easy to read in each.
    - HIG: [Dark Mode, Best practices](https://developer.apple.com/design/human-interface-guidelines/dark-mode#Best-practices)
      and [Dark Mode colors](https://developer.apple.com/design/human-interface-guidelines/dark-mode#Dark-Mode-colors) (a
      contrast of at least 4.5:1)
    - Lint: `no-single-appearance-color`
13. **Every control is large enough to tap and has a name for VoiceOver.**
    - HIG: [Buttons, Best practices](https://developer.apple.com/design/human-interface-guidelines/buttons#Best-practices)
      (at least 44x44 pt), [Accessibility](https://developer.apple.com/design/human-interface-guidelines/accessibility)

## The lint rules

They warn and never fail a build. To make one fail, set it in `.apple-lint.json`:
`"ruleOverrides": { "no-hidden-back-button": { "severity": "error", "reason": "..." } }`. A justified exception is the pack's
usual comment: `// apple-lint: allow <rule>: <reason>`. Code inside `#if os(macOS)` is not checked.

| Rule                               | Why it matters                                                                                                          |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `no-navigation-reset-on-appear`    | `onAppear`, `task` and a tab change also run on a return, so the person lands at the root. Reset on a tab tap instead   |
| `no-screen-identity-reset`         | A new `.id()` makes SwiftUI build the screen again: its stack, scroll position and drafts go. A button may ask for that |
| `tab-without-own-navigation-state` | One stack for all tabs, a shared path, or a stack in a `switch` over the selected tab cannot keep each tab's place      |
| `refreshable-without-await`        | The spinner lasts as long as the action. An action that starts a `Task` and returns hides it before the content is new  |
| `no-hidden-back-button`            | Hiding Back also turns the edge swipe off                                                                               |
| `keyboard-traps-content`           | `.never` keeps the keyboard up on a scroll; ignoring the keyboard's safe area puts the field under it                   |
| `no-fixed-text-size`               | A number for a size, or a cap on Dynamic Type, leaves out the people who need large text. Widgets are exempt            |
| `no-single-appearance-color`       | White behind text or black text is unreadable in one of the two appearances                                             |

The rules read one file at a time. They do not see a path that another file empties.
