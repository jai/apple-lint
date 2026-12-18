#!/usr/bin/env node
// apple-lint: static checks for Swift and SwiftUI code that stalls the main thread, wakes the CPU for nothing, traps
// under Swift 6, dismisses the keyboard in its own way, breaks an iOS convention, rebuilds what the platform owns
// (notification removal and loudness, categories, Live Activity staleness) or writes an interval as a number outside
// the repo's frequency files. No dependencies: Node 24 runs this file.
//
// Each repo has an .apple-lint.json (README.md lists its keys). `apple-lint --list-rules` prints the rules.
// A justified exception is a comment on the line, or in the two comment lines above it:
//   // apple-lint: allow <rule>: <reason>
import { existsSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
const MIN_REASON = 5;
const UI_TEST_MAX_WAIT_SECONDS = 20;

/** Set to the release tag when the pack is published. */
export const VERSION = "v1.5.0";
export const CONFIG_FILE = ".apple-lint.json";
export const BASELINE_FILE = "apple-lint-baseline.json";

/** Every rule and what it protects. */
export const RULES = {
  "no-main-thread-sqlite": "SQLite's C API in a View or @MainActor scope",
  "no-main-thread-sync-io":
    "synchronous disk, process or network I/O in a View or @MainActor scope",
  "no-main-thread-heavy-call":
    "a call the repo lists as too slow for the main actor (heavyCalls), such as an index build",
  "no-blocking-wait": "a wait that blocks its OS thread, anywhere in app or package source",
  "no-raw-searchable-model-binding":
    ".searchable(text:) bound to something other than local @State or a debounced query",
  "no-live-relative-timer-text":
    "Text that redraws every second outside WidgetKit and Live Activities",
  "no-raw-timeline-view":
    "TimelineView on a schedule that keeps ticking while the view is covered or away",
  "no-view-timer": "Timer.publish or Timer.scheduledTimer in a SwiftUI view",
  "no-per-frame-keyboard-observer":
    "a keyboard frame-change observer in a view: it fires on every frame of a drag",
  "raw-keyboard-dismissal": "keyboard dismissal that does not go through the repo's shared helper",
  "missing-keyboard-dismissal":
    "a scrollable container that can hold text input without the shared dismissal helper",
  "no-floating-keyboard-toolbar":
    "a keyboard toolbar or input accessory that floats over the content",
  "system-callback-isolation":
    "a main-actor closure or delegate method that the system calls off the main thread",
  "no-navigation-reset-on-appear":
    "a navigation path emptied when a screen appears or leaves, or when the tab changes",
  "no-screen-identity-reset":
    "a screen given a new UUID() as its id, which throws away its stack, scroll position and drafts",
  "no-display-name-key": "a title, name or label used as a ForEach ID or as a dictionary key",
  "tab-without-own-navigation-state":
    "a tab whose navigation stack is shared, has no path, or goes away with the tab",
  "refreshable-without-await": "a pull to refresh that ends before its work does",
  "no-hidden-back-button": "a hidden Back button or a disabled back swipe",
  "keyboard-traps-content": "a keyboard that a scroll cannot dismiss, or that covers the content",
  "no-fixed-text-size": "text that does not follow Dynamic Type, or stops before its largest sizes",
  "no-single-appearance-color": "a colour or scheme that is right only in light mode",
  "notification-removal-outside-guard":
    "removing delivered or pending notifications outside the repo's one guarded removal path",
  "no-alert-audio-loop":
    "the app playing its own looping or background sound to get attention, beside the notification's own",
  "notification-categories-replace":
    "setNotificationCategories without reading the registered set first, which drops the categories other targets added",
  "live-activity-without-stale-date":
    "Live Activity content with no stale date, so the Lock Screen keeps showing it as current",
  "literal-interval":
    "a network, refresh or wake-up interval written as a number outside the repo's frequency files",
  "ui-test-no-fixed-sleep":
    "fixed sleeps or run-loop spinning (Thread.sleep, sleep, usleep, Task.sleep, RunLoop.current.run) in UI tests",
  "ui-test-no-multi-launch":
    "launching the app inside a loop or more than once in a single UI test",
  "ui-test-skip-before-launch":
    "XCTSkip / XCTSkipIf / XCTSkipUnless called after launching the app in the same UI test",
  "ui-test-no-success-screenshot":
    "XCTAttachment(screenshot:) or keepScreenshot in UI tests outside allowlisted visual capture",
  "ui-test-bounded-wait":
    "UI test wait timeout or limit constant over 20s, or waitForExistence/appears() inside a loop",
  "ui-test-no-animates-true": "animates: true in UI tests without an explicit allowlist reason",
  "invalid-opt-out": "an apple-lint comment without a known rule and a reason",
};

/** The iOS conventions (IOS_CONVENTIONS.md). They warn unless a repo's ruleOverrides set `severity: "error"`. */
export const WARN_BY_DEFAULT = new Set([
  "no-navigation-reset-on-appear",
  "no-screen-identity-reset",
  "tab-without-own-navigation-state",
  "refreshable-without-await",
  "no-hidden-back-button",
  "keyboard-traps-content",
  "no-fixed-text-size",
  "no-single-appearance-color",
]);

/** @typedef {{ rule: string, line: number, message: string }} Finding */
/**
 * @typedef {object} Scope
 * @property {boolean} main runs on the main actor
 * @property {boolean} isolated `main` comes from the code, not from a viewDirs guess
 * @property {boolean} view inside a SwiftUI view
 * @property {boolean} uiLayer inside any view, SwiftUI or platform
 * @property {boolean} noteDelegate a main-actor type that is the notification-centre delegate
 * @property {boolean} fits inside ViewThatFits
 */

// ---- Source text ----------------------------------------------------------------------------------------------------

/**
 * Blanks comments and the text of string literals, character for character, so offsets and lines stay the same.
 * String interpolations are code, so they stay.
 * @param {string} source
 * @returns {string}
 */
export function blankCommentsAndStrings(source) {
  const out = source.split("");
  const blank = (from, to) => {
    for (let k = from; k < Math.min(to, out.length); k += 1) if (out[k] !== "\n") out[k] = " ";
  };
  /** @type {{ quotes: number, hashes: number, parens: number }[]} strings whose interpolation is open */
  const open = [];
  let i = 0;

  /** Reads string text from `i` until the string closes or an interpolation opens. */
  const readString = (string) => {
    const start = i;
    const hashes = "#".repeat(string.hashes);
    const close = '"'.repeat(string.quotes) + hashes;
    while (i < source.length) {
      if (source.startsWith(`\\${hashes}`, i)) {
        const escaped = i + 1 + string.hashes;
        if (source[escaped] === "(") {
          blank(start, i);
          i = escaped + 1;
          open.push({ ...string, parens: 0 });
          return;
        }
        i = escaped + 1;
      } else if (source.startsWith(close, i)) {
        blank(start, i);
        i += close.length;
        return;
      } else if (string.quotes === 1 && source[i] === "\n") {
        blank(start, i);
        return;
      } else {
        i += 1;
      }
    }
    blank(start, i);
  };

  while (i < source.length) {
    if (source.startsWith("//", i)) {
      const end = source.indexOf("\n", i);
      const stop = end < 0 ? source.length : end;
      blank(i, stop);
      i = stop;
      continue;
    }
    if (source.startsWith("/*", i)) {
      const start = i;
      let depth = 0;
      do {
        if (source.startsWith("/*", i)) {
          depth += 1;
          i += 2;
        } else if (source.startsWith("*/", i)) {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      } while (depth > 0 && i < source.length);
      blank(start, i);
      continue;
    }
    const literal = /^(#*)("""|")/.exec(source.slice(i, i + 16));
    if (literal) {
      i += literal[0].length;
      readString({ quotes: literal[2].length, hashes: literal[1].length, parens: 0 });
      continue;
    }
    const inner = open.at(-1);
    if (inner && source[i] === "(") inner.parens += 1;
    if (inner && source[i] === ")") {
      if (inner.parens === 0) {
        open.pop();
        i += 1;
        readString(inner);
        continue;
      }
      inner.parens -= 1;
    }
    i += 1;
  }
  return out.join("");
}

/** @param {string} text @returns {(offset: number) => number} 1-based line of an offset */
function lineFinder(text) {
  const starts = [0];
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
  return (offset) => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (starts[mid] <= offset) low = mid;
      else high = mid - 1;
    }
    return low + 1;
  };
}

const CLOSERS = { "(": ")", "{": "}", "[": "]" };

/** @returns {number} the offset of the bracket that closes the one at `open`, or -1 */
function closing(text, open) {
  const opener = text[open];
  const closer = CLOSERS[opener];
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === opener) depth += 1;
    else if (text[i] === closer && (depth -= 1) === 0) return i;
  }
  return -1;
}

/** @returns {number} the offset of the bracket that opens the one at `close`, or -1 */
function opening(text, close) {
  const closer = text[close];
  const opener = closer === ")" ? "(" : closer === "]" ? "[" : "{";
  let depth = 0;
  for (let i = close; i >= 0; i -= 1) {
    if (text[i] === closer) depth += 1;
    else if (text[i] === opener && (depth -= 1) === 0) return i;
  }
  return -1;
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const skipSpace = (text, at) => {
  let i = at;
  while (i < text.length && /\s/.test(text[i])) i += 1;
  return i;
};

/** The arguments of the call whose "(" is at `open`, with the text inside nested brackets blanked. */
function topLevelArguments(text, open) {
  const close = closing(text, open);
  let depth = 0;
  let out = "";
  for (const ch of text.slice(open + 1, close < 0 ? text.length : close)) {
    if ("([{".includes(ch)) depth += 1;
    out += depth === 0 ? ch : " ";
    if (")]}".includes(ch)) depth -= 1;
  }
  return out;
}

// ---- Stable identity ------------------------------------------------------------------------------------------------

const DISPLAY_KEY_PATH = /^\\\w*(?:\s*\.\s*\w+)*\s*\.\s*(?:title|name|label)$/;
const DISPLAY_MEMBER =
  /^(?:\$\d+|[a-z_]\w*)(?:[?!]?\s*\.\s*\w+)*[?!]?\s*\.\s*(?:title|name|label)(?:\s*\.\s*(?:lowercased|uppercased|trimmingCharacters|folding)\([^)]*\))*$/;

function argumentAt(code, open, top, from) {
  const comma = top.indexOf(",", from);
  return code.slice(open + 1 + from, open + 1 + (comma < 0 ? top.length : comma)).trim();
}

function labelledArgument(code, open, top, label) {
  const match = new RegExp("(?:^|,)\\s*" + label + "\\s*:\\s*").exec(top);
  if (!match) return "";
  // The blanks after the colon can include the whole expression, such as an inline closure.
  return argumentAt(code, open, top, match.index + match[0].indexOf(":") + 1);
}

function closureResult(code, open) {
  if (code[open] !== "{") return "";
  const end = closing(code, open);
  if (end < 0) return "";
  const body = code
    .slice(open + 1, end)
    .trim()
    .replace(/^[^{}\n;]*?\bin\s+/, "");
  const surface = topLevelArguments("{" + body + "}", 0);
  const explicitReturn = [...surface.matchAll(/(?:^|[;\n])\s*return\b/g)].at(-1);
  return explicitReturn ? body.slice(explicitReturn.index + explicitReturn[0].length).trim() : body;
}

function tupleUsesDisplayKey(expression, open) {
  const top = topLevelArguments(expression, open);
  return (
    top.includes(",") &&
    DISPLAY_MEMBER.test(argumentAt(expression, open, top, 0).replace(/^\w+\s*:\s*/, ""))
  );
}

function lastMapResult(expression) {
  const outer = topLevelArguments("(" + expression + ")", 0);
  const map = [...outer.matchAll(/\.\s*(?:map|compactMap|flatMap)\b/g)].at(-1);
  if (!map) return "";
  const open = skipSpace(expression, map.index + map[0].length);
  if (expression[open] !== "(") return closureResult(expression, open);
  const arg = argumentAt(expression, open, topLevelArguments(expression, open), 0);
  return arg.startsWith("{") ? closureResult(arg, 0) : arg;
}

function pairsUseDisplayKey(expression) {
  const zip = /^zip\s*\(/.exec(expression);
  if (zip) {
    const open = zip[0].length - 1;
    const keys = lastMapResult(
      argumentAt(expression, open, topLevelArguments(expression, open), 0),
    );
    return DISPLAY_KEY_PATH.test(keys) || DISPLAY_MEMBER.test(keys);
  }
  if (expression.startsWith("[")) {
    const elements = topLevelArguments(expression, 0);
    for (const delimiter of elements.matchAll(/^|,/g)) {
      const open = skipSpace(expression, delimiter.index + delimiter[0].length + 1);
      if (expression[open] === "(" && tupleUsesDisplayKey(expression, open)) return true;
    }
  }
  const result = lastMapResult(expression);
  if (result.startsWith("(")) return tupleUsesDisplayKey(result, 0);
  return result !== "" && pairsUseDisplayKey(result);
}

function findDisplayNameKeys(code, report) {
  const flag = (at) =>
    report(
      "no-display-name-key",
      at,
      "titles, names and labels can change or repeat: use a stable source ID",
    );
  for (const call of code.matchAll(/\bForEach\s*\(/g)) {
    const open = call.index + call[0].length - 1;
    if (DISPLAY_KEY_PATH.test(labelledArgument(code, open, topLevelArguments(code, open), "id")))
      flag(call.index);
  }
  for (const call of code.matchAll(
    /\bDictionary(?:\s*<(?:[^<>{}\n]|<[^<>{}\n]*>)+>)?\s*\(|\]\s*\(/g,
  )) {
    const open = call.index + call[0].length - 1;
    const top = topLevelArguments(code, open);
    const start = call[0].startsWith("]") ? opening(code, call.index) : call.index;
    if (start < 0 || (call[0].startsWith("]") && !topLevelArguments(code, start).includes(":")))
      continue;
    if (/^\s*grouping\s*:/.test(top)) {
      const by = labelledArgument(code, open, top, "by");
      const key = by.startsWith("{")
        ? closureResult(by, 0)
        : by || closureResult(code, skipSpace(code, closing(code, open) + 1));
      if (DISPLAY_KEY_PATH.test(key) || DISPLAY_MEMBER.test(key)) flag(start);
    } else if (
      pairsUseDisplayKey(
        labelledArgument(code, open, top, "uniqueKeysWithValues") || argumentAt(code, open, top, 0),
      )
    ) {
      flag(start);
    }
  }
  for (const key of code.matchAll(
    /\[\s*([^\[\],:\n]+?)\s*(?:\]\s*(?:=(?!=)|[+-]=)|,\s*default\s*:)/g,
  )) {
    if (DISPLAY_MEMBER.test(key[1].trim())) flag(key.index + key[0].indexOf(key[1]));
  }
  for (const key of code.matchAll(/[\[,]\s*([^\[\],:\n]+?)\s*:/g)) {
    if (DISPLAY_MEMBER.test(key[1].trim())) flag(key.index + key[0].indexOf(key[1]));
  }
}

// ---- Scopes ---------------------------------------------------------------------------------------------------------

const MODIFIER =
  "(?:@[\\w.]+(?:\\([^)]*\\))?|(?:public|private|fileprivate|internal|open|package|final|indirect|static|class|override|" +
  "mutating|nonmutating|convenience|required|nonisolated|isolated|lazy|weak|unowned|optional|dynamic|prefix|postfix|" +
  "infix|distributed|consuming|borrowing|sending)(?:\\(\\w+\\))?)";
const TYPE_DECLARATION = new RegExp(
  `^((?:${MODIFIER}\\s+)*)(struct|class|enum|actor|extension|protocol)\\s+(?!func\\b|var\\b|let\\b|subscript\\b)([\\w.]+)([\\s\\S]*)$`,
);
const MEMBER_DECLARATION = new RegExp(
  `^((?:${MODIFIER}\\s+)*)(func|init|deinit|subscript|var|let)\\b([\\s\\S]*)$`,
);
const ATTRIBUTES_ONLY = new RegExp(`^(?:${MODIFIER}\\s*)+$`);
const SWIFTUI_TYPE =
  /\b(?:View|ViewModifier|App|Scene|ToolbarContent|\w*ViewRepresentable|\w*ViewControllerRepresentable)\b/;
const PLATFORM_TYPE =
  /\b(?:UI|NS)\w*(?:View|ViewController|Control|Button|Label|Window|Cell|TextField|WindowController|ApplicationDelegate|SceneDelegate)\b/;

/**
 * The last statement in `text`: where the statement that owns the next "{" begins. A newline ends a statement unless
 * a bracket is open, the line before asks for more, or the line after carries on.
 */
function lastStatement(text) {
  const lines = text.replace(/^[ \t]*#(?:if|else|elseif|endif)\b.*$/gm, "").split("\n");
  let statement = "";
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line) continue;
    if (statement) {
      let depth = 0;
      for (const ch of statement) depth += "([".includes(ch) ? 1 : ")]".includes(ch) ? -1 : 0;
      const carriesOn =
        depth < 0 ||
        /^(?:[.,:)\]]|->|where\b|async\b|throws\b|rethrows\b|\?|&&|\|\|)/.test(statement) ||
        /(?:[,([:=&|?<]|->|\btry|\bawait|\breturn|\bin)$/.test(line) ||
        ATTRIBUTES_ONLY.test(line);
      if (!carriesOn) break;
    }
    statement = statement ? `${line}\n${statement}` : line;
  }
  return statement;
}

/** The callee that takes the closure opened after `statement`, without arguments: `DispatchQueue.main.async`. */
function calleeOf(statement) {
  // Inside an open "(", the closure is an argument of that call; otherwise it trails the last call.
  let end = statement.length;
  let depth = 0;
  for (let i = statement.length - 1; i >= 0; i -= 1) {
    if (")]".includes(statement[i])) depth += 1;
    else if ("([".includes(statement[i]) && (depth -= 1) < 0) {
      end = i;
      break;
    }
  }
  let name = "";
  for (let i = end - 1; i >= 0;) {
    const ch = statement[i];
    if (/[\w.?!]/.test(ch)) {
      name = ch + name;
      i -= 1;
    } else if (ch === ")" || ch === "]") {
      i = opening(statement, i) - 1;
    } else if (/\s/.test(ch) && (name === "" || name.startsWith("."))) {
      i -= 1;
    } else {
      break;
    }
  }
  return name.replace(/[?!]/g, "");
}

/** The attributes of a closure signature (`{ @MainActor [weak self] value in`), or "" when the brace has none. */
function closureAttributes(body) {
  return /^\s*((?:@\w+\s+|\[[^\]]*\]\s*)+)[^{}\n]*?\bin\b/.exec(body)?.[1] ?? "";
}

const BACKGROUND_QUEUE =
  /(?:\bDispatchQueue\.global|\bDispatchQueue|[qQ]ueue)\.(?:async|sync|asyncAfter|addOperation)$/;
const MAIN_QUEUE =
  /\b(?:DispatchQueue|OperationQueue)\.main\.(?:async|sync|asyncAfter|addOperation)$/;

/**
 * Which scope a "{" opens.
 * @returns {{ scope: Scope, declares?: { name: string, view: boolean, main: boolean }, closure: boolean, member?: string,
 *   callee: string }}
 */
function classify(statement, body, parent, inViewDir, types) {
  const callee = calleeOf(statement);
  const inner = { ...parent, noteDelegate: false };

  const type = TYPE_DECLARATION.exec(statement);
  if (type) {
    const [, modifiers, kind, path, rest] = type;
    const name = path.split(".").at(-1);
    let tail = rest.replace(/\bwhere\b[\s\S]*$/, "");
    for (let before = ""; before !== tail;) {
      before = tail;
      tail = tail.replace(/<[^<>]*>/g, " ");
    }
    const conforms = tail.includes(":") ? tail.slice(tail.indexOf(":") + 1) : "";
    const known = kind === "extension" ? types.get(name) : undefined;
    const isType = kind !== "actor" && kind !== "protocol";
    const nonisolated = /\bnonisolated\b/.test(modifiers);
    const view =
      isType &&
      (SWIFTUI_TYPE.test(conforms) ||
        (kind === "extension" && SWIFTUI_TYPE.test(name)) ||
        known?.view === true);
    const platform =
      isType &&
      (PLATFORM_TYPE.test(conforms) || (kind === "extension" && PLATFORM_TYPE.test(name)));
    const isolated =
      isType &&
      !nonisolated &&
      (view || platform || /@MainActor\b/.test(modifiers) || known?.main === true);
    // A type in a view directory that no rule above places is taken to be main-actor code; a known non-view is not.
    const guessed = isType && !nonisolated && inViewDir && !known;
    return {
      callee,
      closure: false,
      declares: kind === "extension" ? undefined : { name, view, main: isolated },
      scope: {
        main: isolated || guessed,
        isolated,
        view: view || (guessed && kind === "extension"),
        uiLayer: view || platform || guessed,
        noteDelegate: isolated && /\bUNUserNotificationCenterDelegate\b/.test(conforms),
        fits: false,
      },
    };
  }

  const member = MEMBER_DECLARATION.exec(statement);
  // `var x = Task.detached {` is an expression, not a member's body.
  if (member && !/(?:^|[^=!<>])=(?![=>])/.test(member[3].replace(/\([\s\S]*\)/, ""))) {
    const [, modifiers, kind, rest] = member;
    const builds =
      /@ViewBuilder\b/.test(modifiers) || /(?::|->)\s*some\s+(?:SwiftUI\.)?View\s*$/.test(rest);
    const scope = { ...inner, view: parent.view || builds, uiLayer: parent.uiLayer || builds };
    if (/\bnonisolated\b(?!\()|@concurrent\b/.test(modifiers))
      Object.assign(scope, { main: false, isolated: false });
    else if (/@MainActor\b/.test(modifiers) || builds)
      Object.assign(scope, { main: true, isolated: true });
    return {
      callee: "",
      closure: false,
      member: kind === "func" ? /^\s*(\w+)/.exec(rest)?.[1] : undefined,
      scope,
    };
  }

  // A closure or a control-flow block.
  const attributes = closureAttributes(body);
  const scope = { ...inner, fits: parent.fits || callee === "ViewThatFits" };
  if (
    /@MainActor\b/.test(attributes) ||
    /\bMainActor\.(?:run|assumeIsolated)$/.test(callee) ||
    MAIN_QUEUE.test(callee)
  ) {
    Object.assign(scope, { main: true, isolated: true });
  } else if (
    /@Sendable\b|@concurrent\b/.test(attributes) ||
    /\bTask\.detached$/.test(callee) ||
    BACKGROUND_QUEUE.test(callee)
  ) {
    Object.assign(scope, { main: false, isolated: false });
  }
  return { callee, closure: true, scope };
}

/**
 * Walks every brace in `code`.
 * @param {string} code blanked source
 * @param {{ inViewDir: boolean, types: Map<string, { view: boolean, main: boolean }> }} context
 * @param {(opened: ReturnType<typeof classify> & { at: number, statement: string, parent: Scope }) => void} [onOpen]
 * @returns {(offset: number) => Scope}
 */
function walkScopes(code, { inViewDir, types }, onOpen) {
  /** @type {Scope} */
  const root = {
    main: inViewDir,
    isolated: false,
    view: false,
    uiLayer: inViewDir,
    noteDelegate: false,
    fits: false,
  };
  const stack = [{ scope: root, outer: "" }];
  const starts = [0];
  const scopes = [root];
  let header = "";
  for (let i = 0; i < code.length; i += 1) {
    const ch = code[i];
    if (ch === "{") {
      const parent = stack.at(-1).scope;
      const statement = lastStatement(header);
      const opened = classify(statement, code.slice(i + 1, i + 240), parent, inViewDir, types);
      onOpen?.({ ...opened, at: i, statement, parent });
      // Inside an open "(", what comes after the closing brace still belongs to this statement.
      let depth = 0;
      for (const c of statement) depth += c === "(" ? 1 : c === ")" ? -1 : 0;
      stack.push({ scope: opened.scope, outer: depth > 0 ? statement : "" });
      header = "";
      starts.push(i + 1);
      scopes.push(opened.scope);
    } else if (ch === "}") {
      header = stack.length > 1 ? stack.pop().outer : "";
      starts.push(i + 1);
      scopes.push(stack.at(-1).scope);
    } else if (ch === ";") {
      header = "";
    } else {
      header += ch;
    }
  }
  return (offset) => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (starts[mid] <= offset) low = mid;
      else high = mid - 1;
    }
    return scopes[low];
  };
}

/** Types by name across all files, so an extension in another file keeps its type's isolation. A view wins a clash. */
export function collectTypes(codes) {
  const types = new Map();
  for (const code of codes) {
    walkScopes(code, { inViewDir: false, types: new Map() }, ({ declares }) => {
      if (!declares) return;
      const known = types.get(declares.name);
      types.set(declares.name, {
        view: declares.view || known?.view === true,
        main: declares.main || known?.main === true,
      });
    });
  }
  return types;
}

// ---- Rules ----------------------------------------------------------------------------------------------------------

/** Rules that are one pattern in one kind of scope. @type {{ rule: string, in?: keyof Scope, pattern: RegExp, message: string }[]} */
const PATTERNS = [
  {
    rule: "no-main-thread-sqlite",
    in: "main",
    pattern: /\bimport\s+SQLite3\b|\bsqlite3_\w+\s*\(/g,
    message:
      "SQLite runs synchronously and stalls the main thread: query it in an actor or Task.detached",
  },
  {
    rule: "no-main-thread-sync-io",
    in: "main",
    pattern:
      /\b(?:Data|NSData|String|NSString|UIImage|NSImage)\s*\(\s*contentsOf(?:File)?\s*:|\bFileHandle\s*\(\s*for(?:Reading|Writing|Updating)(?:From|AtPath)\s*:|\bFileManager\.default\s*\.\s*(?:contents|enumerator|subpaths)\s*\(|\.\s*(?:contentsOfDirectory|subpathsOfDirectory|attributesOfItem|createDirectory|createFile|copyItem|moveItem|removeItem|replaceItemAt)\s*\(\s*(?:at|atPath|withItemAt|\w+\s*,\s*withItemAt)\b/g,
    message: "synchronous file access stalls the main thread: do it in an actor or Task.detached",
  },
  {
    rule: "no-main-thread-sync-io",
    in: "main",
    // `write(to: defaults)` is a preference helper and `write(to: &text)` a text stream: neither is a file.
    pattern: /\.\s*write\s*\(\s*to(?:File)?\s*:(?!\s*(?:defaults\b|userDefaults\b|&))/g,
    message: "a synchronous file write stalls the main thread: do it in an actor or Task.detached",
  },
  {
    rule: "no-main-thread-sync-io",
    in: "main",
    pattern: /\b(?:Process|NSTask)\s*\(\s*\)/g,
    message: "starting a process blocks the main thread: run it in an actor or Task.detached",
  },
  {
    rule: "no-main-thread-sync-io",
    in: "main",
    pattern:
      /\bURLSession\.shared\.synchronous\w*|\bNSURLConnection\.sendSynchronousRequest\b|\bsynchronousDataTask\b/g,
    message: "a synchronous request blocks the main thread: use async networking",
  },
  {
    rule: "no-blocking-wait",
    pattern:
      /\bThread\.sleep\s*\(|(?<![.\w]|\bfunc\s)(?:(?:Darwin|Glibc)\.)?(?:usleep|nanosleep|sleep)\s*\(/g,
    message: "a sleep that blocks its OS thread: use `try await Task.sleep(for:)`",
  },
  {
    rule: "no-blocking-wait",
    pattern: /\bDispatchSemaphore\s*\(|[\w)\]]\.wait\(\s*(?:timeout:|wallTimeout:|\))/g,
    message:
      "a blocking wait starves its thread and can deadlock: use async/await or a continuation",
  },
  {
    rule: "no-blocking-wait",
    pattern: /\bDispatchQueue\.main\.sync\b/g,
    message: "DispatchQueue.main.sync deadlocks on the main thread: use @MainActor and await",
  },
  {
    rule: "no-blocking-wait",
    pattern: /\bRunLoop\.(?:main|current)\.run\b|\bCFRunLoopRun(?:InMode)?\s*\(/g,
    message: "spinning a run loop re-enters code and stalls: use async/await",
  },
  {
    rule: "no-blocking-wait",
    pattern: /\.waitUntilExit\s*\(/g,
    message:
      "waitUntilExit() blocks its thread until the process ends: resume a continuation from terminationHandler",
  },
  {
    rule: "no-view-timer",
    in: "view",
    pattern: /\bTimer\s*\.\s*(?:publish|scheduledTimer)\s*\(/g,
    message:
      "a Timer in a view keeps firing while the view is hidden: use a `.task` loop that stops with it",
  },
  {
    rule: "no-per-frame-keyboard-observer",
    in: "uiLayer",
    pattern: /\bkeyboard(?:Will|Did)ChangeFrameNotification\b/g,
    message:
      "fires up to 120 times a second while the keyboard is dragged: observe keyboardWillShow and keyboardWillHide",
  },
];

const ISOLATION_FIX = "start the closure with `@Sendable`, or pass a nonisolated function";

/** Calls whose completion handler the system runs on a queue of its own. */
const SYSTEM_CALLBACK =
  /(?:^|\.)(?:ASWebAuthenticationSession|loadItem|loadObject|loadDataRepresentation|loadFileRepresentation|loadInPlaceFileRepresentation)$|\bUNUserNotificationCenter\.current\.(?:add|requestAuthorization|getNotificationSettings|getNotificationCategories|getPendingNotificationRequests|getDeliveredNotifications|setBadgeCount)$/;

/** SwiftUI calls these closures while it updates the view graph, which can run off the main thread. */
const GRAPH_CLOSURE =
  /(?:^|\.)(?:transaction|transformEnvironment|transformPreference|onScrollGeometryChange|containerRelativeFrame)$/;

/**
 * Whether the closure opened after `statement` is the one SwiftUI runs during the update: the first trailing closure or
 * the last unlabelled argument, and for onScrollGeometryChange only its transform (`of:`), never `action:`.
 */
function isGraphClosure(callee, statement) {
  const name = callee.split(".").at(-1);
  let depth = 0;
  let open = -1;
  for (let i = statement.length - 1; i >= 0; i -= 1) {
    if (")]".includes(statement[i])) depth += 1;
    else if ("([".includes(statement[i]) && (depth -= 1) < 0) {
      open = i;
      break;
    }
  }
  if (open < 0) {
    const tail = statement.trimEnd();
    if (/\w+\s*:$/.test(tail)) return false;
    if (name !== "onScrollGeometryChange") return true;
    // With the transform given as `of:`, the trailing closure is the action.
    const args = tail.endsWith(")") ? tail.slice(opening(tail, tail.length - 1)) : "";
    return !/[(,]\s*of\s*:/.test(args);
  }
  let segment = statement.slice(open + 1);
  depth = 0;
  for (let i = segment.length - 1; i >= 0; i -= 1) {
    if (")]}".includes(segment[i])) depth += 1;
    else if ("([{".includes(segment[i])) depth -= 1;
    else if (segment[i] === "," && depth === 0) {
      segment = segment.slice(i + 1);
      break;
    }
  }
  const label = /^\s*(\w+)\s*:\s*$/.exec(segment)?.[1];
  if (name === "onScrollGeometryChange") return label === "of";
  return label === undefined && segment.trim() === "";
}

const TEXT_INPUTS = ["TextField", "SecureField", "TextEditor"];
const SCROLLABLES = ["ScrollView", "List", "Form"];

const callTo = (names) => new RegExp(`\\b(?:${names.join("|")})\\s*\\(`);

/**
 * All findings in one file, before opt-outs.
 * @param {string} code blanked source
 * @param {(offset: number) => number} lineAt
 * @param {Config} config
 * @param {{ path: string, types: Map<string, { view: boolean, main: boolean }> }} file
 * @returns {Finding[]}
 */
function findAll(code, lineAt, config, { path, types }) {
  /** @type {Finding[]} */
  const findings = [];
  const report = (rule, offset, message) => findings.push({ rule, line: lineAt(offset), message });
  if (isUITestPath(path, config)) {
    findUITestBreaks(code, report);
    return findings;
  }
  findDisplayNameKeys(code, report);
  const inViewDir = config.viewDirs.some((dir) =>
    path.startsWith(dir.endsWith("/") ? dir : `${dir}/`),
  );

  const scopeAt = walkScopes(code, { inViewDir, types }, (opened) => {
    const { callee, closure, member, parent, statement, at } = opened;
    if (member === "userNotificationCenter" && parent.noteDelegate && opened.scope.main) {
      report(
        "system-callback-isolation",
        at,
        "the system may call this delegate method off the main thread, where a main-actor method traps: mark it nonisolated",
      );
    }
    if (
      !closure ||
      !parent.isolated ||
      /@Sendable\b/.test(closureAttributes(code.slice(at + 1, at + 240)))
    )
      return;
    if (SYSTEM_CALLBACK.test(callee)) {
      const name = callee.split(".").at(-1);
      report(
        "system-callback-isolation",
        at,
        `${name} calls back off the main thread, where a main-actor closure traps: ${ISOLATION_FIX}`,
      );
    } else if (callee === "Canvas" && /\brendersAsynchronously\s*:\s*true\b/.test(statement)) {
      report(
        "system-callback-isolation",
        at,
        `an asynchronous Canvas draws off the main thread, where a main-actor closure traps: ${ISOLATION_FIX}`,
      );
    } else if (callee === "ForEach" && parent.fits) {
      report(
        "system-callback-isolation",
        at,
        `SwiftUI can measure ViewThatFits' rows on its render thread, where a main-actor closure traps: ${ISOLATION_FIX}`,
      );
    } else if (parent.view && GRAPH_CLOSURE.test(callee) && isGraphClosure(callee, statement)) {
      const name = callee.split(".").at(-1);
      report(
        "system-callback-isolation",
        at,
        `SwiftUI runs ${name}'s closure while it updates the view graph, which can be off the main thread, where a main-actor closure traps: ${ISOLATION_FIX}`,
      );
    }
  });

  for (const { rule, in: where, pattern, message } of PATTERNS) {
    for (const match of code.matchAll(pattern)) {
      if (where && !scopeAt(match.index)[where]) continue;
      // `await sleep(...)` and `await group.wait()` suspend; they do not block.
      const line = code.slice(code.lastIndexOf("\n", match.index) + 1, match.index);
      if (rule === "no-blocking-wait" && /\bawait\s[^;{}]*$/.test(line)) continue;
      report(rule, match.index, message);
    }
  }
  for (const { call, reason } of config.heavyCalls) {
    const start = call.startsWith(".") ? "" : "(?<![\\w.])";
    for (const match of code.matchAll(new RegExp(`${start}${escapeRegExp(call)}\\s*\\(`, "g"))) {
      const scope = scopeAt(match.index);
      if (scope.main && !/\bfunc\s+$/.test(code.slice(0, match.index).slice(-8))) {
        report(
          "no-main-thread-heavy-call",
          match.index,
          `${call}(...) on the main actor: ${reason}`,
        );
      }
    }
  }

  // Text that redraws every second.
  if (!config.widgetAllowlist.some((glob) => matchesGlob(path, glob))) {
    for (const match of code.matchAll(/\bText\s*\(/g)) {
      const args = topLevelArguments(code, match.index + match[0].length - 1);
      if (/\bstyle\s*:\s*\.(?:relative|timer)\b|\btimerInterval\s*:/.test(args)) {
        report(
          "no-live-relative-timer-text",
          match.index,
          "redraws every second: format the elapsed time once a minute instead",
        );
      }
    }
  }
  for (const match of code.matchAll(
    /\bTimelineView\s*\(\s*(?:\.(?:everyMinute|periodic)\b|(?:EveryMinute|Periodic)TimelineSchedule\b)/g,
  )) {
    report(
      "no-raw-timeline-view",
      match.index,
      "keeps ticking while the view is covered or away: use a schedule that pauses",
    );
  }

  findSearchBindings(code, config, report);
  if (config.keyboardDismissHelper) findKeyboardDismissal(code, config, path, report);
  findConventionBreaks(phoneCode(code), report);
  findStandardBreaks(code, config, path, report);
  if (config.frequencyFiles !== undefined) findLiteralIntervals(code, config, path, report);
  return findings;
}

// ---- Platform standards: notifications, alert sound, Live Activities -------------------------------------------------

const REMOVAL_CALL =
  /(?<![\w])(removeDeliveredNotifications|removePendingNotificationRequests|removeAllDeliveredNotifications|removeAllPendingNotificationRequests)\s*\(/g;
const CATEGORIES_SET = /(?<![\w])setNotificationCategories\s*\(/g;
const CATEGORIES_READ = /(?<![\w])(?:getNotificationCategories|notificationCategories)\s*[({]/;
const STALE_NIL = /(?<![\w])staleDate\s*:\s*nil\b/g;
const ACTIVITY_SHOWN = /\.\s*(?:update|request)\s*\(/;
const ACTIVITY_ENDED = /\.\s*end\s*\(/;
const LOOPING = /(?<![\w])numberOfLoops\s*=\s*(?!0(?![\w.]))[-\w(]/g;
const ALERT_FILE_NAME = /(?:alert|alarm|siren|notification|ringer)[^/]*$/i;
const ALERT_CODE =
  /\bimport\s+UserNotifications\b|\bUNUserNotificationCenter\b|\bUNNotification\w*\b/;
const ALERT_AUDIO =
  /(?<![\w])AVAudioEngine\s*\(|\bsetCategory\s*\(\s*(?:AVAudioSession\s*\.\s*Category\s*)?\.\s*playback\b/g;

const isDeclaration = (code, at) => /\bfunc\s+$/.test(code.slice(Math.max(0, at - 16), at));
const listed = (path, globs) => globs.some((glob) => matchesGlob(path, glob));

/**
 * Rules where the platform already owns the job. A cache or stale list must not wipe a live notification; the system,
 * not the app, decides how loud an alert is; launch must not drop the categories another target registered; and a
 * Live Activity needs a time after which the system marks it out of date.
 */
function findStandardBreaks(code, config, path, report) {
  if (!listed(path, config.notificationRemovalFiles)) {
    for (const match of code.matchAll(REMOVAL_CALL)) {
      if (isDeclaration(code, match.index)) continue;
      report(
        "notification-removal-outside-guard",
        match.index,
        `${match[1]} outside the guarded removal path (notificationRemovalFiles): only the data's owner, read fresh, may take a notification away`,
      );
    }
  }
  if (!listed(path, config.notificationCategoryFiles)) {
    for (const match of code.matchAll(CATEGORIES_SET)) {
      if (isDeclaration(code, match.index)) continue;
      if (CATEGORIES_READ.test(enclosingMember(code, match.index))) continue;
      report(
        "notification-categories-replace",
        match.index,
        "replaces every registered category, including those another target added: read notificationCategories() and merge",
      );
    }
  }
  for (const match of code.matchAll(STALE_NIL)) {
    const member = enclosingMember(code, match.index);
    if (ACTIVITY_ENDED.test(member) && !ACTIVITY_SHOWN.test(member)) continue;
    report(
      "live-activity-without-stale-date",
      match.index,
      "with no stale date the Lock Screen shows this as current for hours: set staleDate to when it stops being true",
    );
  }
  if (listed(path, config.alertAudioAllowlist)) return;
  for (const match of code.matchAll(LOOPING)) {
    report(
      "no-alert-audio-loop",
      match.index,
      "a looping player can ring with nothing on screen: let the notification's sound and interruption level do it",
    );
  }
  if (!ALERT_FILE_NAME.test(path) && !ALERT_CODE.test(code)) return;
  for (const match of code.matchAll(ALERT_AUDIO)) {
    report(
      "no-alert-audio-loop",
      match.index,
      "alert code playing its own audio ignores Focus and the ring switch: every sound comes with a notification",
    );
  }
}

const SETTINGS_FILE = /(?:^|\/)(?:project\.ya?ml|[^/]*Info\.plist)$/;

/** `audio` in UIBackgroundModes: XcodeGen's project.yml, or an Info.plist. One finding per `audio` entry. */
export function findBackgroundAudio(source) {
  const lines = source.split("\n");
  /** @type {Finding[]} */
  const findings = [];
  const flag = (index) => {
    const around = lines.slice(Math.max(0, index - 2), index + 1).join("\n");
    const allow = /\bapple-lint:\s*allow\s+no-alert-audio-loop\s*:\s*(.*?)\s*(?:-->)?\s*$/m.exec(
      around,
    );
    if (allow && allow[1].length >= MIN_REASON) return;
    findings.push({
      rule: "no-alert-audio-loop",
      line: index + 1,
      message:
        "the audio background mode keeps the app playing sound with nothing on screen: leave alert sound to notifications",
    });
  };
  lines.forEach((line, index) => {
    const yaml = /^(\s*)UIBackgroundModes\s*:\s*(.*)$/.exec(line);
    if (yaml) {
      const inline = /^\[([^\]]*)\]/.exec(yaml[2]);
      if (inline) {
        if (
          inline[1].split(",").some((mode) => mode.trim().replace(/^["']|["']$/g, "") === "audio")
        )
          flag(index);
        return;
      }
      for (let next = index + 1; next < lines.length; next += 1) {
        const item = /^(\s*)-\s*["']?([\w-]+)["']?\s*(?:#.*)?$/.exec(lines[next]);
        if (!item) {
          if (/^\s*(?:#.*)?$/.test(lines[next])) continue;
          break;
        }
        if (item[1].length < yaml[1].length) break;
        if (item[2] === "audio") flag(next);
      }
    }
    if (/<key>\s*UIBackgroundModes\s*<\/key>/.test(line)) {
      for (let next = index + 1; next < lines.length; next += 1) {
        if (/<string>\s*audio\s*<\/string>/.test(lines[next])) flag(next);
        if (/<\/array>|<array\s*\/>/.test(lines[next])) break;
      }
    }
  });
  return findings;
}

/** project.yml and Info.plist files up to four folders down, outside build and hidden folders. */
function settingsFiles(root, dir = "", depth = 0) {
  if (depth > 4) return [];
  return readdirSync(join(root, dir), { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : 1))
    .flatMap((entry) => {
      const path = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        return entry.name.startsWith(".") || BUILD_FOLDERS.has(entry.name)
          ? []
          : settingsFiles(root, path, depth + 1);
      }
      return entry.isFile() && SETTINGS_FILE.test(path) ? [path] : [];
    });
}

/** .searchable(text:) must be bound to a local @State String or to a debounced query's raw text. */
function findSearchBindings(code, config, report) {
  const calls = [...code.matchAll(/(?<![\w])searchable\s*\(/g)];
  if (calls.length === 0) return;
  const names = (pattern) => new Set([...code.matchAll(pattern)].map((match) => match[1]));
  const local = names(
    /@State\b[^\n=:]*\bvar\s+(\w+)\s*(?::\s*String\b(?!\?)|=\s*(?:"|String\s*\())/g,
  );
  for (const bound of names(/@Binding\b[^\n=:]*\bvar\s+(\w+)/g)) local.delete(bound);

  const debounced = config.debouncedSearch.map(({ type, property }) => {
    const queries = names(new RegExp(`\\b(\\w+)\\s*(?::\\s*${type}\\b|=\\s*${type}\\s*\\()`, "g"));
    for (const match of code.matchAll(/@Bindable\s+var\s+(\w+)\s*=\s*(\w+)\b/g)) {
      if (queries.has(match[2])) queries.add(match[1]);
    }
    return { queries, property };
  });

  for (const call of calls) {
    if (/\bfunc\s+$/.test(code.slice(Math.max(0, call.index - 8), call.index))) continue;
    const open = call.index + call[0].length - 1;
    const close = closing(code, open);
    const args = code.slice(open + 1, close < 0 ? code.length : close);
    const label = /(?:^|,)\s*text\s*:\s*/.exec(args);
    if (!label) continue;
    const from = label.index + label[0].length;
    let depth = 0;
    let to = from;
    for (; to < args.length; to += 1) {
      if ("([{".includes(args[to])) depth += 1;
      else if (")]}".includes(args[to])) depth -= 1;
      else if (args[to] === "," && depth === 0) break;
    }
    const binding = args.slice(from, to).replace(/\s+/g, " ").trim();
    const state = /^\$(\w+)$/.exec(binding)?.[1];
    const safe =
      (state && local.has(state)) ||
      debounced.some(({ queries, property }) => {
        const direct = new RegExp(`^\\$(\\w+)\\.${property}$`).exec(binding);
        const wrapped = new RegExp(
          `^Binding\\s*(?:\\(\\s*get:\\s*)?\\{\\s*(?:self\\.)?(\\w+)\\.${property}\\s*\\}\\s*,?\\s*set:\\s*\\{\\s*(?:self\\.)?\\1\\.${property}\\s*=\\s*\\$0\\s*\\}\\s*\\)?$`,
        ).exec(binding);
        const query = direct?.[1] ?? wrapped?.[1];
        return query !== undefined && queries.has(query);
      });
    if (!safe) {
      report(
        "no-raw-searchable-model-binding",
        call.index,
        `text: ${binding} can redraw a whole screen on each key: bind to a local @State String or a debounced query`,
      );
    }
  }
}

/** Keyboard dismissal goes through one helper per repo, so every screen dismisses the same way. */
function findKeyboardDismissal(code, config, path, report) {
  const helpers = [config.keyboardDismissHelper].flat();
  const use = `use ${helpers[0]}(...)`;
  for (const match of code.matchAll(
    /\bToolbarItem(?:Group)?\s*\([^)]*\bplacement\s*:\s*\.keyboard\b|\.inputAccessoryView\s*=|\bbarButtonSystemItem\s*:\s*\.done\b/g,
  )) {
    report(
      "no-floating-keyboard-toolbar",
      match.index,
      `floats over the content and reloads the input views: ${use}`,
    );
  }
  if (config.keyboardDismissHelperFiles.some((glob) => matchesGlob(path, glob))) return;

  for (const match of code.matchAll(
    /\.\s*(?:scrollDismissesKeyboard|dismissesKeyboard|endEditing)\s*\(|\bresignFirstResponder\b/g,
  )) {
    const called =
      /[\w.\s]*$/.exec(code.slice(Math.max(0, match.index - 80), match.index))[0] + match[0];
    const isHelper = helpers.some((helper) => called.replace(/[\s(]/g, "").endsWith(helper));
    if (!isHelper)
      report(
        "raw-keyboard-dismissal",
        match.index,
        `dismisses the keyboard in its own way: ${use}`,
      );
  }
  for (const match of code.matchAll(/\.\s*onTapGesture\b/g)) {
    let at = skipSpace(code, match.index + match[0].length);
    let body = "";
    if (code[at] === "(") {
      const close = closing(code, at);
      body = code.slice(at, close + 1);
      at = skipSpace(code, close + 1);
    }
    if (code[at] === "{") body += code.slice(at, closing(code, at) + 1);
    if (
      /\bdismissKeyboard\b|\w*Keyboard\.dismiss\b|\b(?:is)?(?:focused|writing|searchFocused|focus)\s*=\s*(?:false|nil)\b/i.test(
        body,
      )
    ) {
      report(
        "raw-keyboard-dismissal",
        match.index,
        `a tap gesture swallows taps on controls: ${use}`,
      );
    }
  }

  if (config.keyboardInputContainers === undefined) return;
  const inputs = [...TEXT_INPUTS, ...config.keyboardInputViews];
  const hasInput =
    callTo(inputs).test(code) ||
    /\.\s*searchable\s*\(|@FocusState\b|\bUIText(?:Field|View)\b/.test(code);
  const helped = new RegExp(`(?:${helpers.map(escapeRegExp).join("|")})\\s*\\(`);
  const containers = [...SCROLLABLES, ...config.keyboardInputContainers];
  for (const match of code.matchAll(new RegExp(`\\b(${containers.join("|")})\\b`, "g"))) {
    const name = match[1];
    const before = code.slice(Math.max(0, match.index - 40), match.index);
    if (
      /(?:\.|\b(?:struct|class|enum|protocol|typealias|extension|func|case|is|as[?!]?)\s|:|->|\[)\s*$/.test(
        before,
      )
    )
      continue;
    let at = skipSpace(code, match.index + name.length);
    if (code[at] !== "(" && code[at] !== "{") continue;
    if (code[at] === "(") {
      const close = closing(code, at);
      const args = code.slice(at, close);
      if (name === "ScrollView" && /\.horizontal\b/.test(args) && !/\.vertical\b/.test(args))
        continue;
      at = skipSpace(code, close + 1);
    }
    if (name === "ScrollView" && !hasInput) continue;
    if (code[at] === "{") at = closing(code, at) + 1;
    if (helped.test(chainedModifiers(code, at)) || helped.test(enclosingMember(code, match.index)))
      continue;
    report("missing-keyboard-dismissal", match.index, `${name} can hold text input: ${use} on it`);
  }
}

// The iOS conventions: what people expect of every iPhone app. IOS_CONVENTIONS.md has the guideline behind each rule.

/** Blanks what `#if` keeps out of an iPhone build. A condition this does not know stays, on both sides. */
export function phoneCode(code) {
  /** @type {{ keeps: boolean, done: boolean }[]} `done`: an earlier branch of this #if is the iPhone's */
  const open = [];
  return code
    .split("\n")
    .map((line) => {
      const directive = /^\s*#(if|elseif|else|endif)\b(.*)$/.exec(line);
      if (!directive) return open.every(({ keeps }) => keeps) ? line : " ".repeat(line.length);
      const [, kind, condition] = directive;
      if (kind === "endif") open.pop();
      else {
        const branch = kind === "if" ? { keeps: true, done: false } : open.pop();
        if (!branch) return line;
        const phone = kind === "else" ? true : isPhone(condition);
        open.push({ keeps: !branch.done && phone !== false, done: branch.done || phone === true });
      }
      return " ".repeat(line.length);
    })
    .join("\n");
}

/** Whether an `#if` condition holds on an iPhone: true, false, or undefined when the text does not say. */
function isPhone(condition) {
  if (condition.includes("||")) return undefined;
  const parts = condition.split("&&").map((part) => {
    const os = /^\s*(!?)\s*(?:os\((\w+)\)|canImport\((AppKit|Cocoa|UIKit)\))\s*$/.exec(part);
    if (!os) return undefined;
    return (os[2] === "iOS" || os[3] === "UIKit") !== (os[1] === "!");
  });
  if (parts.includes(false)) return false;
  return parts.includes(undefined) ? undefined : true;
}

/** Each "{" of `code` with the callee and statement that own it, and the braces around it, outermost first. */
function braceTree(code) {
  const blocks = [];
  const stack = [];
  walkScopes(code, { inViewDir: false, types: new Map() }, ({ at, callee, statement }) => {
    while (stack.length > 0 && stack.at(-1).end < at) stack.pop();
    const block = { at, end: closing(code, at), callee, statement, parents: [...stack] };
    if (block.end < 0) block.end = code.length;
    blocks.push(block);
    stack.push(block);
  });
  return blocks;
}

const SCREEN_EVENT = /\.(?:onAppear|onDisappear|task)$/;
const TAB_EVENT = /\.onChange$/;
const TAB_STATE =
  /\bof\s*:\s*[\w.$]*(?:selectedTab|currentTab|activeTab|tabSelection|scenePhase)\b/i;
const TAB_SWITCH =
  /\b(?:switch|if)\s+(?:self\.)?[\w.]*(?:selectedTab|currentTab|activeTab|tabSelection)\b/i;

/** What breaks an iOS convention in source. `code` is what an iPhone build compiles. */
function findConventionBreaks(code, report) {
  const blocks = /\b(?:NavigationStack|TabView|refreshable\w*|NavigationPath|UUID)\b/.test(code)
    ? braceTree(code)
    : [];
  const around = (offset) => blocks.filter(({ at, end }) => at < offset && offset < end);
  findNavigationResets(code, around, report);
  findIdentityResets(code, around, report);
  findTabStacks(code, blocks, around, report);
  findEarlyRefreshEnds(code, blocks, report);
  // A widget's canvas has one size, so a cap on its text is the only way to fit it.
  const isWidget = /\bimport\s+(?:WidgetKit|ActivityKit)\b/.test(code);
  for (const { rule, pattern, message } of CONVENTION_PATTERNS) {
    if (isWidget && rule === "no-fixed-text-size") continue;
    for (const match of code.matchAll(pattern)) report(rule, match.index, message);
  }
}

/** A path emptied by a screen coming or going: the person is put back at the root they did not ask for. */
function findNavigationResets(code, around, report) {
  const names = new Set();
  for (const [, bound] of code.matchAll(/\bNavigationStack\s*\(\s*path\s*:\s*\$?([\w.$]+)/g))
    names.add(bound.split(".").at(-1));
  for (const [, name] of code.matchAll(/\bvar\s+(\w+)\s*(?::\s*|=\s*)NavigationPath\b/g))
    names.add(name);
  if (names.size === 0) return;
  const path = `(?<![\\w$])(${[...names].join("|")})`;
  const reset = new RegExp(
    `${path}\\s*(?:=\\s*(?:NavigationPath\\s*\\(\\s*\\)|\\[\\s*\\]|\\.init\\s*\\(\\s*\\))(?!\\s*[.+])|` +
      `\\.\\s*removeAll\\s*\\(|\\.\\s*removeLast\\s*\\(\\s*(?:self\\.)?\\1\\.count\\s*\\))`,
    "g",
  );
  for (const match of code.matchAll(reset)) {
    if (/\b(?:var|let)\s+$/.test(code.slice(Math.max(0, match.index - 8), match.index))) continue;
    const event = around(match.index).find(
      ({ callee, statement }) =>
        SCREEN_EVENT.test(callee) ||
        (TAB_EVENT.test(callee) &&
          TAB_STATE.test(statement.slice(statement.lastIndexOf(".onChange")))),
    );
    if (event)
      report(
        "no-navigation-reset-on-appear",
        match.index,
        `empties ${match[1]} in ${event.callee.split(".").at(-1)}: a tab switch or a return to the app loses the place. Empty it on a tap on the selected tab`,
      );
  }
}

/** `.id(token)` with a token that code, not a button, sets to a new UUID(): SwiftUI then builds the screen again. */
function findIdentityResets(code, around, report) {
  for (const match of code.matchAll(/\.\s*id\s*\(\s*(?:self\.)?(\w+)\s*\)/g)) {
    const [, token] = match;
    if (!new RegExp(`@State\\b[^\\n=]*\\bvar\\s+${token}\\b`).test(code)) continue;
    const sets = [
      ...code.matchAll(
        new RegExp(`(?<!\\bvar\\s+)(?<![\\w.])(?:self\\.)?${token}\\s*=\\s*UUID\\s*\\(`, "g"),
      ),
    ];
    const asked = ({ index }) =>
      around(index).some(({ callee }) => /^(?:Button|.*\.onTapGesture)$/.test(callee));
    if (sets.some((set) => !asked(set)))
      report(
        "no-screen-identity-reset",
        match.index,
        `a new ${token} builds this view again and loses its navigation stack, scroll position and drafts: change its state instead`,
      );
  }
}

/** Each tab has a stack of its own, and a path for it that outlasts the tab's screen. */
function findTabStacks(code, blocks, around, report) {
  const rule = "tab-without-own-navigation-state";
  const paged = (tabs) => /\.page\b|PageTabViewStyle\b/.test(chainedModifiers(code, tabs.end + 1));
  const tabViews = blocks.filter((block) => block.callee === "TabView" && !paged(block));
  for (const tabs of tabViews) {
    if (tabs.parents.some(({ callee }) => callee === "NavigationStack"))
      report(
        rule,
        tabs.at,
        "a TabView inside a NavigationStack: every tab shares one stack. Give each tab its own",
      );
  }
  const used = new Map();
  for (const match of code.matchAll(/(?<![\w.])NavigationStack\s*([({])/g)) {
    const outer = around(match.index);
    const tabs = outer.find((block) => tabViews.includes(block));
    if (!tabs) {
      if (outer.some(({ statement }) => TAB_SWITCH.test(statement)))
        report(
          rule,
          match.index,
          "a stack built for the selected tab goes away with it: keep every tab's stack alive, in a TabView",
        );
      continue;
    }
    // A sheet's stack is the sheet's own.
    if (outer.some(({ callee }) => /\.(?:sheet|fullScreenCover|popover)$/.test(callee))) continue;
    const path = /^\(\s*path\s*:\s*([^,)]+)/
      .exec(code.slice(match.index + match[0].length - 1))?.[1]
      .trim();
    if (!path) {
      report(
        rule,
        match.index,
        "a tab's stack without `path:`: the app cannot put its screens back when the tab is rebuilt (under More, after a relaunch). Keep a path for each tab",
      );
      continue;
    }
    const seen = used.get(tabs) ?? used.set(tabs, new Set()).get(tabs);
    if (seen.has(path))
      report(rule, match.index, `two tabs share the path ${path}: give each its own`);
    seen.add(path);
  }
}

/** The spinner stays until the action returns: one that awaits nothing ends it at once. */
function findEarlyRefreshEnds(code, blocks, report) {
  for (const block of blocks) {
    if (!/\.refreshable\w*$/.test(block.callee)) continue;
    let body = code.slice(block.at + 1, block.end);
    // What an unstructured task awaits, the refresh does not.
    for (const { at, end, callee, parents } of blocks) {
      if (!parents.includes(block) || !/(?:^|\.)Task(?:\.detached)?$/.test(callee)) continue;
      body = `${body.slice(0, at - block.at - 1)}${" ".repeat(end - at + 1)}${body.slice(end - block.at)}`;
    }
    if (!/\bawait\b/.test(body))
      report(
        "refreshable-without-await",
        block.at,
        "the refresh awaits nothing, so its spinner leaves before the new content: await the load",
      );
  }
}

const BELOW_LARGEST = "(?:xSmall|small|medium|large|xLarge|xxLarge|xxxLarge|accessibility[1-4])";

/** @type {{ rule: string, pattern: RegExp, message: string }[]} */
const CONVENTION_PATTERNS = [
  {
    rule: "no-hidden-back-button",
    pattern: /\.\s*navigationBarBackButtonHidden\s*\((?!\s*false\s*\))/g,
    message: "hiding Back also turns the back swipe off: keep the system's button",
  },
  {
    rule: "no-hidden-back-button",
    pattern:
      /\bhidesBackButton\s*=\s*true\b|\bsetHidesBackButton\s*\(\s*true\b|\binteractivePopGestureRecognizer\s*\??\s*\.\s*isEnabled\s*=\s*false\b/g,
    message: "people swipe from the edge to go back on every pushed screen: keep it on",
  },
  {
    rule: "keyboard-traps-content",
    pattern: /\.\s*scrollDismissesKeyboard\s*\(\s*(?:ScrollDismissesKeyboardMode)?\.never\b/g,
    message: "a scroll no longer puts the keyboard away: use .interactively or .immediately",
  },
  {
    rule: "keyboard-traps-content",
    pattern: /\.\s*(?:ignoresSafeArea|edgesIgnoringSafeArea)\s*\(\s*\.keyboard\b/g,
    message:
      "the keyboard covers what ignores its safe area: the focused field has to stay in sight",
  },
  {
    rule: "no-fixed-text-size",
    pattern:
      /\.\s*system\s*\(\s*size\s*:\s*\d[\d.]*|\.\s*custom\s*\([^()]*\bfixedSize\s*:|(?<!\bscaledFont\s*\(\s*for\s*:\s*)\bUIFont\s*\.\s*(?:systemFont|boldSystemFont|italicSystemFont|monospacedSystemFont)\s*\(\s*ofSize\s*:\s*\d/g,
    message:
      "a fixed size ignores Dynamic Type: use a text style, or scale the size with @ScaledMetric",
  },
  {
    rule: "no-fixed-text-size",
    pattern: new RegExp(
      `\\.\\s*dynamicTypeSize\\s*\\(\\s*(?:[\\w.]*\\s*\\.\\.\\.\\s*(?:DynamicTypeSize)?\\.${BELOW_LARGEST}|(?:DynamicTypeSize)?\\.${BELOW_LARGEST})\\s*\\)`,
      "g",
    ),
    message: "stops the text before the largest Dynamic Type size: let the layout stack instead",
  },
  {
    rule: "no-single-appearance-color",
    pattern:
      /\.\s*background\s*\(\s*(?:Color)?\.(?:white|black)\b(?!\s*\.\s*opacity)|\.\s*(?:foregroundStyle|foregroundColor)\s*\(\s*(?:Color)?\.black\s*\)|\b(?:backgroundColor\s*=\s*(?:UIColor)?\.(?:white|black)|textColor\s*=\s*(?:UIColor)?\.black)\b/g,
    message: "the same in dark mode, where it can be unreadable: use a semantic or asset colour",
  },
  {
    rule: "no-single-appearance-color",
    pattern:
      /\.\s*preferredColorScheme\s*\(\s*(?:ColorScheme)?\.(?:light|dark)\b|\boverrideUserInterfaceStyle\s*=\s*\.(?:light|dark)\b/g,
    message: "people choose light or dark for the whole phone: follow it",
  },
];

/** The modifiers chained after an expression that ends at `from`. */
function chainedModifiers(code, from) {
  let i = skipSpace(code, from);
  while (code[i] === ".") {
    i = skipSpace(code, i + 1 + /^\w*/.exec(code.slice(i + 1, i + 80))[0].length);
    while (code[i] === "(" || code[i] === "{") {
      const close = closing(code, i);
      if (close < 0) return code.slice(from);
      i = skipSpace(code, close + 1);
      const label = /^\w+\s*:\s*\{/.exec(code.slice(i, i + 80));
      if (label) i += label[0].length - 1;
    }
  }
  return code.slice(from, i);
}

/** The body of the innermost func or var around `offset`. */
function enclosingMember(code, offset) {
  const braces = [];
  for (let i = 0; i < offset; i += 1) {
    if (code[i] === "{") braces.push(i);
    else if (code[i] === "}") braces.pop();
  }
  for (const brace of braces.reverse()) {
    const header = code.slice(
      Math.max(code.lastIndexOf("{", brace - 1), code.lastIndexOf("}", brace - 1)) + 1,
      brace,
    );
    const member = MEMBER_DECLARATION.exec(lastStatement(header));
    if (member && !/(?:^|[^=!<>])=(?![=>])/.test(member[3].replace(/\([\s\S]*\)/, ""))) {
      return code.slice(brace, closing(code, brace) + 1);
    }
  }
  return "";
}

// ---- Intervals ------------------------------------------------------------------------------------------------------

/**
 * A number in any form Swift writes one: `15`, `0.5`, `1e-3`, `250_000_000`, `0x10`, `0x1p-2`, `0o17`, `0b1010`. A
 * literal is a number, or a product or quotient of numbers: `15 * 60`.
 */
const NUMBER = String.raw`(?:0x[\da-fA-F][\da-fA-F_]*(?:\.[\da-fA-F][\da-fA-F_]*)?(?:[pP][+-]?\d[\d_]*)?|0o[0-7][0-7_]*|0b[01][01_]*|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d[\d_]*)?)(?![\w.])`;
const LITERAL = String.raw`${NUMBER}(?:\s*[*/]\s*${NUMBER})*`;
/**
 * The literal is the whole value: the argument, the sum or the statement ends after it. A next line that starts with a
 * binary operator, `.member`, `as` or `is` carries the expression on, so the literal is only part of it.
 */
const ENDS = String.raw`(?=[ \t]*(?:[,)\]};]|\n(?![ \t\n]*(?:\.[A-Za-z_]|[-+*/%&|^<>=?!~.]+(?:[ \t\n]|$)|(?:as|is)\b))|$))`;
const interval = (source) => new RegExp(source.replace("LITERAL", `(?<literal>${LITERAL})`), "dg");

/** Intervals that need no look at the call around them. */
const INTERVAL_SHAPES = [
  // `x / .seconds(1)`, `x / (Duration.seconds(1))` and `x / Swift.Duration.seconds(1)` convert a Duration to a
  // number; they set no interval.
  {
    what: "a Duration",
    pattern: interval(
      String.raw`(?<!\/[\s(]*(?:(?:Swift\s*\.\s*)?Duration\s*)?)\.\s*(?:seconds|milliseconds|microseconds|nanoseconds)\s*\(\s*LITERAL\s*\)`,
    ),
  },
  {
    what: "a sleep",
    pattern: interval(String.raw`\bsleep\s*\(\s*nanoseconds\s*:\s*LITERAL${ENDS}`),
  },
  {
    what: "a delay",
    pattern: interval(
      String.raw`\basyncAfter\s*\(\s*(?:deadline|wallDeadline)\s*:\s*(?:DispatchTime|DispatchWallTime)?\s*\.\s*now\s*\(\s*\)\s*\+\s*LITERAL${ENDS}`,
    ),
  },
  {
    what: "a timer's tolerance",
    pattern: interval(String.raw`\.\s*tolerance\s*=\s*LITERAL${ENDS}`),
  },
  {
    what: "a timeout",
    pattern: interval(
      String.raw`\btimeoutInterval(?:ForRequest|ForResource)?\s*(?::|=(?!=))\s*LITERAL${ENDS}`,
    ),
  },
  {
    what: "a stored interval",
    pattern: interval(
      String.raw`\b(?:let|var)\s+\w+\s*:\s*(?:TimeInterval|Duration)\s*=\s*LITERAL${ENDS}`,
    ),
  },
];

/** Paths that are not app code: tests and debug folders. */
const NOT_APP_CODE = ["**/Tests/**", "**/*Tests/**", "**/*Tests.swift", "**/Debug/**"];

/** The value of one Swift number: decimal, exponent, hexadecimal (with a `p` exponent), octal or binary. */
const numberValue = (text) => {
  const plain = text.replaceAll("_", "");
  const hex = /^0x([\da-f]+)(?:\.([\da-f]+))?(?:p([+-]?\d+))?$/i.exec(plain);
  if (!hex) return Number(plain);
  const fraction = hex[2] ? Number.parseInt(hex[2], 16) / 16 ** hex[2].length : 0;
  return (Number.parseInt(hex[1], 16) + fraction) * 2 ** Number(hex[3] ?? 0);
};

const literalValue = (literal) => {
  const [first, ...rest] = literal.split(/\s*([*/])\s*/);
  let value = numberValue(first);
  for (let i = 0; i < rest.length; i += 2)
    value = rest[i] === "*" ? value * numberValue(rest[i + 1]) : value / numberValue(rest[i + 1]);
  return value;
};

const isZero = (literal) => literalValue(literal) === 0;

/**
 * Whether an `#if` condition holds only in debug builds. Only a plain one counts: `DEBUG`, or an `&&` chain of names
 * that has `DEBUG` in it. A condition with `(`, `)`, `!` or `||` is not sure, so its branch is checked.
 */
const debugOnly = (condition) => {
  const plain = condition.replace(/\s+/g, "");
  const names = plain.split("&&");
  return !/[()!|]/.test(plain) && names.every(Boolean) && names.includes("DEBUG");
};
/** `!DEBUG` and nothing else: the branches after it run only in debug builds. */
const releaseOnly = (condition) => condition.replace(/\s+/g, "") === "!DEBUG";

/**
 * `code` with what only debug builds compile blanked: a branch whose condition is debug-only, and every branch after
 * an `#if !DEBUG` or `#elseif !DEBUG`. Every other branch is checked.
 */
function withoutDebugBranches(code) {
  /** @type {{ blank: boolean, restDebug: boolean }[]} `restDebug`: the later branches run only in debug builds */
  const open = [];
  return code
    .split("\n")
    .map((line) => {
      const directive = /^\s*#(if|elseif|else|endif)\b(.*)$/.exec(line);
      if (!directive) return open.some(({ blank }) => blank) ? " ".repeat(line.length) : line;
      const [, kind, condition] = directive;
      const branch = open.at(-1);
      if (kind === "endif") open.pop();
      else if (kind === "if")
        open.push({ blank: debugOnly(condition), restDebug: releaseOnly(condition) });
      else if (branch) {
        branch.blank = branch.restDebug || (kind === "elseif" && debugOnly(condition));
        if (kind === "elseif" && releaseOnly(condition)) branch.restDebug = true;
      }
      return line;
    })
    .join("\n");
}

/** `code` with the bodies of `#Preview { … }` and of `PreviewProvider` types blanked. */
function withoutPreviews(code) {
  let out = code;
  const previews = [
    ...[...code.matchAll(/#Preview\b/g)].map((match) => {
      let at = skipSpace(code, match.index + match[0].length);
      if (code[at] === "(") at = skipSpace(code, closing(code, at) + 1);
      return { from: match.index, at };
    }),
    ...[
      ...code.matchAll(
        /\b(?:struct|enum|class|extension)\s+[\w.]+\s*(?:<[^{>]*>\s*)?:[^{]*\bPreviewProvider\b[^{]*\{/g,
      ),
    ].map((match) => ({ from: match.index, at: match.index + match[0].length - 1 })),
  ];
  for (const { from, at } of previews) {
    if (code[at] !== "{") continue;
    const end = closing(code, at);
    const stop = end < 0 ? code.length : end + 1;
    out = out.slice(0, from) + code.slice(from, stop).replace(/[^\n]/g, " ") + out.slice(stop);
  }
  return out;
}

/**
 * Intervals written as numbers outside the repo's frequency files (`frequencyFiles`): a poll's sleep, a retry's wait,
 * a timer, a timeout, a timeline's refresh. Kept in those files, the app's rates can be read in one place, and a new
 * loop cannot add one unseen. A zero is a start value, not an interval.
 */
function findLiteralIntervals(blanked, config, path, report) {
  if (listed(path, config.frequencyFiles) || listed(path, NOT_APP_CODE)) return;
  const code = withoutPreviews(withoutDebugBranches(blanked));
  const reported = new Set();
  const flag = (what, at, literal) => {
    if (isZero(literal) || reported.has(at)) return;
    reported.add(at);
    report(
      "literal-interval",
      at,
      `${what} written as ${literal.replace(/\s+/g, " ")}: name it in the frequency files (frequencyFiles), so the app's intervals stay in one table`,
    );
  };
  for (const { what, pattern } of INTERVAL_SHAPES) {
    for (const match of code.matchAll(pattern)) {
      flag(what, match.indices.groups.literal[0], match.groups.literal);
    }
  }
  /** A labelled argument of the call whose "(" ends `match`, written as a number. */
  const argument = (what, match, labels) => {
    const open = match.index + match[0].length - 1;
    const args = topLevelArguments(code, open);
    const label = interval(String.raw`(?:^|,)\s*(?:${labels})\s*:\s*LITERAL\s*(?=,|$)`);
    for (const found of args.matchAll(label))
      flag(what, open + 1 + found.indices.groups.literal[0], found.groups.literal);
  };
  for (const match of code.matchAll(
    /(?<![\w.])Timer\s*(?:\.\s*(?:scheduledTimer|publish)\s*)?\(/g,
  )) {
    argument("a timer", match, "timeInterval|withTimeInterval|every|interval");
  }
  for (const match of code.matchAll(/(?:\.\s*periodic|\bPeriodicTimelineSchedule)\s*\(/g)) {
    argument("a timeline's period", match, "by");
  }
  if (config.intervalSchedules.length > 0) {
    const schedules = new RegExp(
      `(?<![\\w.])(?:${config.intervalSchedules.map(escapeRegExp).join("|")})\\s*\\(`,
      "g",
    );
    for (const match of code.matchAll(schedules)) argument("a schedule", match, "interval");
  }
  // A widget's or complication's next refresh: `.after(entry.date.addingTimeInterval(900))`.
  for (const match of code.matchAll(/\.\s*after\s*\(/g)) {
    const open = match.index + match[0].length - 1;
    const close = closing(code, open);
    const args = code.slice(open + 1, close < 0 ? code.length : close);
    const pattern = interval(String.raw`\baddingTimeInterval\s*\(\s*LITERAL\s*\)`);
    for (const found of args.matchAll(pattern))
      flag("a refresh", open + 1 + found.indices.groups.literal[0], found.groups.literal);
  }
}

// ---- UI tests -------------------------------------------------------------------------------------------------------

const UI_TEST_PATH = /(?:^|\/)\w*(?:UITests|E2ETests)\//;
const UI_LOOP_HEADER = /^(?:(?:\w+\s*:\s*)?(?:for|while|repeat))(?:\s|$)/;
const UI_FIXED_SLEEP =
  /\b(?:Thread|Task)\s*\.\s*sleep\s*\(|\bRunLoop\s*\.\s*(?:current|main)\s*\.\s*run\s*\(|(?<![.\w]|\bfunc\s)(?:(?:Darwin|Glibc)\.)?(?:usleep|nanosleep|sleep)\s*\(/g;
const UI_DIRECT_LAUNCH = /\.\s*launch\s*\(/g;
const UI_SKIP_CALL = /\bXCTSkip(?:If|Unless)?\s*\(/g;
const UI_SCREENSHOT_ATTACHMENT = /\bXCTAttachment\s*\(\s*screenshot\s*:/g;
const UI_KEEP_SCREENSHOT = /(?<![\w])keepScreenshot\s*\(/g;
const UI_ANIMATES_TRUE = /\banimates\s*:\s*true\b/g;
const UI_TIMEOUT_CALL = /\b(?:waitFor(?:Non)?Existence|XCTWaiter\s*\.\s*wait)\s*\(/g;
const UI_LOOP_WAIT_CALL = /\.\s*(?:appears|disappears|waitFor(?:Non)?Existence)\s*\(/g;
const UI_WAIT_CONSTANT = new RegExp(
  String.raw`\b(?:let|var)\s+(\w+)\s*(?::\s*([\w.]+)\s*)?=\s*(?<literal>${LITERAL})${ENDS}`,
  "dg",
);
const FULL_LITERAL = new RegExp(`^${LITERAL}$`);

function isUITestPath(path, config) {
  return (
    UI_TEST_PATH.test(path) ||
    config.uiTestRoots.some((dir) => path.startsWith(dir.endsWith("/") ? dir : `${dir}/`))
  );
}

/**
 * Structural checks for UI test suites (`*UITests` / `*E2ETests` or `uiTestRoots`): bans fixed sleeps,
 * multi-launch tests and looped launches, XCTSkip after launch, success-path screenshots, unbounded waits
 * (>20s or waits inside loops), and `animates: true`.
 */
function findUITestBreaks(code, report) {
  const blocks = braceTree(code);
  const funcBlocks = [];
  const typeBlocks = [];
  for (const block of blocks) {
    const trimmed = block.statement.trim();
    block.isLoop = UI_LOOP_HEADER.test(trimmed);
    const member = MEMBER_DECLARATION.exec(block.statement);
    if (
      member &&
      member[2] === "func" &&
      !/(?:^|[^=!<>])=(?![=>])/.test(member[3].replace(/\([\s\S]*\)/, ""))
    ) {
      const name = /^\s*(\w+)/.exec(member[3])?.[1];
      if (name) {
        block.funcName = name;
        funcBlocks.push(block);
      }
    }
    const type = TYPE_DECLARATION.exec(block.statement);
    if (type) {
      block.typeName = type[3].split(".").at(-1);
      typeBlocks.push(block);
    }
  }

  const enclosingBlocks = (offset) => blocks.filter(({ at, end }) => at < offset && offset < end);
  const enclosingFunc = (offset) => {
    let inner;
    for (const fn of funcBlocks) {
      if (fn.at < offset && offset < fn.end) inner = fn;
    }
    return inner;
  };
  const enclosingType = (offset) => {
    let inner;
    for (const t of typeBlocks) {
      if (t.at < offset && offset < t.end) inner = t;
    }
    return inner;
  };
  const inLoopWithinFunc = (offset) => {
    const fn = enclosingFunc(offset);
    return enclosingBlocks(offset).some(
      (block) => block.isLoop && (!fn || (block.at > fn.at && block.end < fn.end)),
    );
  };

  // 1. ui-test-no-fixed-sleep
  for (const match of code.matchAll(UI_FIXED_SLEEP)) {
    if (isDeclaration(code, match.index)) continue;
    report(
      "ui-test-no-fixed-sleep",
      match.index,
      "do not use fixed sleeps or RunLoop spinning in UI tests: wait on an observable UI element or state transition",
    );
  }

  // 2 & 3. ui-test-no-multi-launch & ui-test-skip-before-launch
  const directLaunches = [...code.matchAll(UI_DIRECT_LAUNCH)].filter(
    (match) => !isDeclaration(code, match.index),
  );
  // Intra-file 1-hop helper tracking: a non-test helper func in this file that directly calls `.launch(`.
  const launchHelpers = new Set();
  for (const match of directLaunches) {
    const fn = enclosingFunc(match.index);
    if (fn && fn.funcName !== "launch" && !fn.funcName.startsWith("test")) {
      launchHelpers.add(fn.funcName);
    }
  }
  const helperLaunches = [];
  if (launchHelpers.size > 0) {
    const helperPattern = new RegExp(
      `(?<![.\\w])(?:(?:self|Self)\\s*\\.\\s*)?(${[...launchHelpers].map(escapeRegExp).join("|")})\\s*\\(`,
      "g",
    );
    for (const match of code.matchAll(helperPattern)) {
      if (isDeclaration(code, match.index)) continue;
      const fn = enclosingFunc(match.index);
      if (fn && fn.funcName === match[1]) continue;
      helperLaunches.push(match);
    }
  }

  const allLaunches = [...directLaunches, ...helperLaunches].sort((a, b) => a.index - b.index);
  const launchesByFunc = new Map();
  const flaggedLoopLaunches = new Set();
  for (const match of allLaunches) {
    if (inLoopWithinFunc(match.index)) {
      flaggedLoopLaunches.add(match.index);
      report(
        "ui-test-no-multi-launch",
        match.index,
        "do not launch the app inside a loop: launch once per test or split into separate tests",
      );
    }
    const fn = enclosingFunc(match.index);
    if (fn) {
      const list = launchesByFunc.get(fn) ?? [];
      list.push(match.index);
      launchesByFunc.set(fn, list);
    }
  }
  for (const [fn, offsets] of launchesByFunc.entries()) {
    if (!fn.funcName.startsWith("test") || offsets.length <= 1) continue;
    for (const offset of offsets.slice(1)) {
      if (flaggedLoopLaunches.has(offset)) continue;
      report(
        "ui-test-no-multi-launch",
        offset,
        `${fn.funcName} launches the app more than once: split into separate tests or allowlist a persistence relaunch test`,
      );
    }
  }

  for (const match of code.matchAll(UI_SKIP_CALL)) {
    const fn = enclosingFunc(match.index);
    if (!fn) continue;
    const launches = launchesByFunc.get(fn);
    if (launches && launches.length > 0 && launches[0] < match.index) {
      report(
        "ui-test-skip-before-launch",
        match.index,
        "call XCTSkip / XCTSkipIf / XCTSkipUnless before launching the app so skipped tests do not pay launch cost",
      );
    }
  }

  // 4. ui-test-no-success-screenshot
  for (const match of code.matchAll(UI_SCREENSHOT_ATTACHMENT)) {
    report(
      "ui-test-no-success-screenshot",
      match.index,
      "do not attach success-path screenshots in UI tests: capture screenshots only on failure or allowlist visual regression capture",
    );
  }
  for (const match of code.matchAll(UI_KEEP_SCREENSHOT)) {
    if (isDeclaration(code, match.index)) continue;
    report(
      "ui-test-no-success-screenshot",
      match.index,
      "do not call keepScreenshot in UI tests: capture screenshots only on failure or allowlist visual regression capture",
    );
  }

  // 5. ui-test-bounded-wait
  for (const match of code.matchAll(UI_TIMEOUT_CALL)) {
    const open = match.index + match[0].length - 1;
    const timeout = labelledArgument(code, open, topLevelArguments(code, open), "timeout");
    if (FULL_LITERAL.test(timeout)) {
      const value = literalValue(timeout);
      if (value > UI_TEST_MAX_WAIT_SECONDS) {
        report(
          "ui-test-bounded-wait",
          match.index,
          `wait timeout ${timeout.replace(/\s+/g, " ")}s exceeds ${UI_TEST_MAX_WAIT_SECONDS}s: keep UI waits bounded`,
        );
      }
    }
  }
  for (const match of code.matchAll(UI_WAIT_CONSTANT)) {
    const name = match[1];
    const typeName = match[2] ?? "";
    const literal = match.groups.literal;
    const value = literalValue(literal);
    if (value <= UI_TEST_MAX_WAIT_SECONDS) continue;
    const owner = enclosingType(match.index)?.typeName ?? "";
    const isWaitConstant =
      (/(?:^|\.)TimeInterval$/.test(typeName) && /(?:limit|timeout|wait|deadline)/i.test(name)) ||
      /(?:timeout|wait(?:limit|seconds|duration|time))/i.test(name) ||
      (!/(?:Tests|Suite)$/.test(owner) &&
        /(?:wait|timeout)/i.test(owner) &&
        /^(?:limit|timeout|wait\w*|max(?:Wait|Timeout|Seconds)\w*|seconds)$/i.test(name));
    if (isWaitConstant) {
      report(
        "ui-test-bounded-wait",
        match.indices.groups.literal[0],
        `UI wait limit ${name} = ${literal.replace(/\s+/g, " ")}s exceeds ${UI_TEST_MAX_WAIT_SECONDS}s: keep UI waits bounded`,
      );
    }
  }
  for (const match of code.matchAll(UI_LOOP_WAIT_CALL)) {
    if (isDeclaration(code, match.index)) continue;
    if (inLoopWithinFunc(match.index)) {
      report(
        "ui-test-bounded-wait",
        match.index,
        "do not call appears()/disappears()/waitForExistence() inside a loop: repeated waits multiply timeout stalls",
      );
    }
  }

  // 6. ui-test-no-animates-true
  for (const match of code.matchAll(UI_ANIMATES_TRUE)) {
    report(
      "ui-test-no-animates-true",
      match.index,
      "keep animations disabled in UI tests unless testing motion explicitly with an allow comment",
    );
  }
}

// ---- Opt-outs -------------------------------------------------------------------------------------------------------

/** Reads the apple-lint comments of a file: which rules each line allows, and the comments that say nothing. */
function readOptOuts(source, code) {
  const allowed = new Map();
  /** @type {Finding[]} */
  const invalid = [];
  const codeLines = code.split("\n");
  source.split("\n").forEach((line, index) => {
    const at = line.search(/\/\/.*\bapple-lint:/);
    // Not a comment when the code keeps the slashes' place: a string, which blanking leaves between its quotes.
    if (at < 0 || isInString(codeLines[index], at)) return;
    const match = /\bapple-lint:\s*allow\s+([\w-]+)\s*:\s*(.*?)\s*$/.exec(line);
    if (
      match &&
      match[1] in RULES &&
      match[1] !== "invalid-opt-out" &&
      match[2].length >= MIN_REASON
    ) {
      allowed.set(index + 1, (allowed.get(index + 1) ?? new Set()).add(match[1]));
    } else {
      invalid.push({
        rule: "invalid-opt-out",
        line: index + 1,
        message: `write \`// apple-lint: allow <rule>: <reason>\` with a known rule and a reason of ${MIN_REASON} or more characters`,
      });
    }
  });
  const lines = source.split("\n");
  const isAllowed = ({ rule, line }) => {
    if (allowed.get(line)?.has(rule)) return true;
    for (
      let above = line - 1;
      above >= line - 2 && /^\s*\/\//.test(lines[above - 1] ?? "");
      above -= 1
    ) {
      if (allowed.get(above)?.has(rule)) return true;
    }
    return false;
  };
  return { isAllowed, invalid };
}

/** Whether `column` of a blanked line lies inside a one-line string literal. */
function isInString(codeLine, column) {
  return (codeLine.slice(0, column).split('"').length - 1) % 2 === 1;
}

/**
 * The findings of one file.
 * @param {string} path repo-relative path
 * @param {string} source
 * @param {Partial<Config>} [options]
 * @param {Map<string, { view: boolean, main: boolean }>} [types]
 * @returns {Finding[]}
 */
export function checkSource(path, source, options = {}, types) {
  const config = { ...DEFAULTS, ...options };
  const code = blankCommentsAndStrings(source);
  const { isAllowed, invalid } = readOptOuts(source, code);
  const found = findAll(code, lineFinder(code), config, {
    path,
    types: types ?? collectTypes([code]),
  });
  return [...invalid, ...found.filter((finding) => !isAllowed(finding))].sort(
    (a, b) => a.line - b.line || a.rule.localeCompare(b.rule),
  );
}

// ---- Config ---------------------------------------------------------------------------------------------------------

/**
 * @typedef {object} Config
 * @property {string} version
 * @property {string} [sha256]
 * @property {string[]} roots
 * @property {string[]} uiTestRoots
 * @property {string[]} viewDirs
 * @property {string[]} widgetAllowlist
 * @property {{ path: string, reason: string }[]} exclude
 * @property {{ call: string, reason: string }[]} heavyCalls
 * @property {{ type: string, property: string }[]} debouncedSearch
 * @property {string | string[]} [keyboardDismissHelper]
 * @property {string[]} keyboardDismissHelperFiles
 * @property {string[]} keyboardInputViews
 * @property {string[]} [keyboardInputContainers]
 * @property {string[]} notificationRemovalFiles
 * @property {string[]} notificationCategoryFiles
 * @property {string[]} alertAudioAllowlist
 * @property {string[]} [frequencyFiles]
 * @property {string[]} intervalSchedules
 * @property {Record<string, { disabled?: boolean, exclude?: string[], severity?: string, reason?: string }>} ruleOverrides
 */

/** @type {Config} */
const DEFAULTS = {
  version: VERSION,
  roots: [],
  uiTestRoots: [],
  viewDirs: [],
  widgetAllowlist: [],
  exclude: [],
  heavyCalls: [],
  debouncedSearch: [],
  keyboardDismissHelperFiles: [],
  keyboardInputViews: [],
  notificationRemovalFiles: [],
  notificationCategoryFiles: [],
  alertAudioAllowlist: [],
  intervalSchedules: [],
  ruleOverrides: {},
};
const KEYS = new Set([
  ...Object.keys(DEFAULTS),
  "$schema",
  "sha256",
  "keyboardDismissHelper",
  "keyboardInputContainers",
  "frequencyFiles",
]);

export class ConfigError extends Error {}

const strings = (value) =>
  Array.isArray(value) && value.every((item) => typeof item === "string" && item !== "");
const hasReason = (entry) =>
  typeof entry?.reason === "string" && entry.reason.trim().length >= MIN_REASON;

/**
 * Checks a parsed .apple-lint.json and fills in its defaults.
 * @param {Record<string, unknown>} raw
 * @returns {Config}
 */
export function parseConfig(raw) {
  const problems = [];
  const config = /** @type {Config} */ ({ ...DEFAULTS, ...raw });
  for (const key of Object.keys(raw)) if (!KEYS.has(key)) problems.push(`unknown key "${key}"`);
  if (typeof raw.version !== "string")
    problems.push('"version" must name the release, such as "v1.0.0"');
  if (!strings(config.roots) || config.roots.length === 0)
    problems.push('"roots" must list the source folders to check');
  for (const key of [
    "uiTestRoots",
    "viewDirs",
    "widgetAllowlist",
    "keyboardDismissHelperFiles",
    "keyboardInputViews",
    "notificationRemovalFiles",
    "notificationCategoryFiles",
    "alertAudioAllowlist",
    "intervalSchedules",
  ]) {
    if (!strings(config[key])) problems.push(`"${key}" must be a list of strings`);
  }
  for (const key of ["keyboardInputContainers", "frequencyFiles"]) {
    if (config[key] !== undefined && !strings(config[key]))
      problems.push(`"${key}" must be a list of strings`);
  }
  const listOf = (key, fields) => {
    const list = config[key];
    const ok =
      Array.isArray(list) &&
      list.every((entry) => fields.every((field) => typeof entry?.[field] === "string"));
    if (!ok) problems.push(`"${key}" must list objects with ${fields.join(" and ")}`);
    else if (fields.includes("reason") && !list.every(hasReason)) {
      problems.push(`each "${key}" entry needs a reason of ${MIN_REASON} or more characters`);
    }
  };
  if (
    config.keyboardDismissHelper !== undefined &&
    !strings([config.keyboardDismissHelper].flat())
  ) {
    problems.push(
      '"keyboardDismissHelper" must be a name such as ".dismissesKeyboard", or a list of names',
    );
  }
  listOf("exclude", ["path", "reason"]);
  listOf("heavyCalls", ["call", "reason"]);
  listOf("debouncedSearch", ["type", "property"]);
  for (const [rule, override] of Object.entries(config.ruleOverrides)) {
    if (!(rule in RULES) || rule === "invalid-opt-out")
      problems.push(`ruleOverrides: unknown rule "${rule}"`);
    for (const key of Object.keys(override)) {
      if (!["disabled", "exclude", "severity", "reason"].includes(key))
        problems.push(`${rule}: unknown key "${key}"`);
    }
    if (override.severity !== undefined && !["warn", "error"].includes(override.severity)) {
      problems.push(`${rule}: "severity" is "warn" or "error"`);
    }
    if (override.exclude !== undefined && !strings(override.exclude))
      problems.push(`${rule}: "exclude" must list paths`);
    if (!hasReason(override))
      problems.push(`${rule}: an override needs a reason of ${MIN_REASON} or more characters`);
  }
  if (!config.keyboardDismissHelper && !config.ruleOverrides["raw-keyboard-dismissal"]?.disabled) {
    problems.push('set "keyboardDismissHelper", or disable "raw-keyboard-dismissal" with a reason');
  }
  if (problems.length > 0)
    throw new ConfigError(problems.map((problem) => `${CONFIG_FILE}: ${problem}`).join("\n"));
  return config;
}

/** `**` crosses folders, `*` stays in one. */
export function matchesGlob(path, glob) {
  const pattern = glob
    .split(/(\*\*\/?|\*)/)
    .map((part) => {
      if (part === "**/") return "(?:.*/)?";
      if (part === "**") return ".*";
      return part === "*" ? "[^/]*" : part.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
    })
    .join("");
  return new RegExp(`^${pattern}$`).test(path);
}

// ---- Repository -----------------------------------------------------------------------------------------------------

const BUILD_FOLDERS = new Set([".build", "build", "DerivedData", "node_modules", "Pods"]);

function swiftFiles(dir) {
  return readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : 1))
    .flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return BUILD_FOLDERS.has(entry.name) ? [] : swiftFiles(path);
      return entry.name.endsWith(".swift") ? [path] : [];
    });
}

/**
 * Checks every Swift file under the config's roots.
 * @param {string} root
 * @param {Config} config
 * @returns {{ files: number, errors: (Finding & { path: string })[], warnings: (Finding & { path: string })[] }}
 */
export function checkRepo(root, config) {
  const missing = [...config.roots, ...config.uiTestRoots].filter(
    (dir) => !existsSync(join(root, dir)),
  );
  if (missing.length > 0)
    throw new ConfigError(`${CONFIG_FILE}: roots that do not exist: ${missing.join(", ")}`);
  const seen = new Set();
  const files = [...config.roots, ...config.uiTestRoots]
    .flatMap((dir) => swiftFiles(join(root, dir)))
    .map((file) => ({
      path: relative(root, file).replaceAll("\\", "/"),
      source: readFileSync(file, "utf8"),
    }))
    .filter(({ path }) => {
      if (seen.has(path)) return false;
      seen.add(path);
      return !config.exclude.some((entry) => matchesGlob(path, entry.path));
    });
  const types = collectTypes(
    files
      .filter(({ path }) => !isUITestPath(path, config))
      .map(({ source }) => blankCommentsAndStrings(source)),
  );
  const errors = [];
  const warnings = [];
  const settings = settingsFiles(root)
    .filter((path) => !config.exclude.some((entry) => matchesGlob(path, entry.path)))
    .filter((path) => !listed(path, config.alertAudioAllowlist))
    .map((path) => ({
      path,
      findings: findBackgroundAudio(readFileSync(join(root, path), "utf8")),
    }));
  const checked = [
    ...files.map(({ path, source }) => ({
      path,
      findings: checkSource(path, source, config, types),
    })),
    ...settings,
  ];
  for (const { path, findings } of checked) {
    for (const finding of findings) {
      const override = config.ruleOverrides[finding.rule];
      if (override?.disabled || override?.exclude?.some((glob) => matchesGlob(path, glob)))
        continue;
      const severity = override?.severity ?? (WARN_BY_DEFAULT.has(finding.rule) ? "warn" : "error");
      (severity === "warn" ? warnings : errors).push({ path, ...finding });
    }
  }
  return { files: files.length, errors, warnings };
}

/** Files that name a version of this pack: workflows, and SwiftLint configs up to two folders down. */
export function pinFiles(root) {
  const list = (dir, pattern) =>
    existsSync(join(root, dir))
      ? readdirSync(join(root, dir), { withFileTypes: true })
          .filter((entry) => entry.isFile() && pattern.test(entry.name))
          .map((entry) => join(dir, entry.name))
      : [];
  const folders = readdirSync(root, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() && !entry.name.startsWith(".") && !BUILD_FOLDERS.has(entry.name),
    )
    .map((entry) => entry.name);
  return [
    list(".github/workflows", /\.ya?ml$/),
    ...[".", ...folders].map((dir) => list(dir, /^\.swiftlint.*\.yml$/)),
  ].flat();
}

export const PIN = /(\bapple-lint(?:\/\.github\/workflows\/apple-lint\.yml@|\/))(v\d+\.\d+\.\d+)/g;

/** Places in the repo that use another version of this pack than .apple-lint.json. */
export function versionDrift(root, version) {
  return pinFiles(root).flatMap((path) =>
    [...readFileSync(join(root, path), "utf8").matchAll(PIN)]
      .filter((match) => match[2] !== version)
      .map((match) => `${path} uses ${match[2]}; ${CONFIG_FILE} says ${version}`),
  );
}

/** Counts by rule and file: `{ rule: { path: count } }`. */
export function countFindings(findings) {
  const counts = {};
  for (const { rule, path } of findings) {
    counts[rule] ??= {};
    counts[rule][path] = (counts[rule][path] ?? 0) + 1;
  }
  return counts;
}

/**
 * Splits findings into new ones and known debt. The baseline may only shrink: a count that is too high also fails.
 * @param {(Finding & { path: string })[]} findings
 * @param {Record<string, Record<string, number>>} baseline
 */
export function applyBaseline(findings, baseline) {
  const counts = countFindings(findings);
  const fresh = findings.filter(
    ({ rule, path }) => counts[rule][path] > (baseline[rule]?.[path] ?? 0),
  );
  const stale = Object.entries(baseline).flatMap(([rule, paths]) =>
    Object.entries(paths)
      .filter(([path, count]) => (counts[rule]?.[path] ?? 0) < count)
      .map(([path, count]) => ({ rule, path, count, now: counts[rule]?.[path] ?? 0 })),
  );
  return { fresh, stale, known: findings.length - fresh.length };
}

const readJson = (path) => {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new ConfigError(`${path}: ${error.message}`);
  }
};

export function writeBaseline(path, counts) {
  const sorted = Object.fromEntries(
    Object.entries(counts)
      .sort()
      .map(([rule, paths]) => [rule, Object.fromEntries(Object.entries(paths).sort())]),
  );
  writeFileSync(path, `${JSON.stringify(sorted, null, 2)}\n`);
}

function main() {
  const { values } = parseArgs({
    options: {
      root: { type: "string", default: "." },
      "list-rules": { type: "boolean", default: false },
      "init-baseline": { type: "boolean", default: false },
      "update-baseline": { type: "boolean", default: false },
      version: { type: "boolean", default: false },
    },
  });
  if (values.version) return console.log(VERSION);
  if (values["list-rules"]) {
    for (const [rule, what] of Object.entries(RULES)) console.log(`${rule}: ${what}`);
    return;
  }
  const root = resolve(values.root);
  const config = parseConfig(readJson(join(root, CONFIG_FILE)));
  const drift =
    config.version === VERSION
      ? versionDrift(root, VERSION)
      : [`this is ${VERSION}; ${CONFIG_FILE} says ${config.version}`];
  const { files, errors, warnings } = checkRepo(root, config);

  const baselinePath = join(root, BASELINE_FILE);
  if (values["init-baseline"]) {
    if (existsSync(baselinePath))
      throw new ConfigError(`${BASELINE_FILE} exists: it can only shrink (--update-baseline)`);
    writeBaseline(baselinePath, countFindings(errors));
  }
  const baseline = existsSync(baselinePath) ? readJson(baselinePath) : {};
  let { fresh, stale, known } = applyBaseline(errors, baseline);
  if (values["update-baseline"]) {
    for (const { rule, path, now } of stale) {
      if (now > 0) baseline[rule][path] = now;
      else delete baseline[rule][path];
      if (Object.keys(baseline[rule]).length === 0) delete baseline[rule];
    }
    writeBaseline(baselinePath, baseline);
    stale = [];
  }

  for (const { path, line, rule, message } of warnings)
    console.log(`${path}:${line}: warning: [${rule}] ${message}`);
  for (const { path, line, rule, message } of fresh)
    console.error(`${path}:${line}: error: [${rule}] ${message}`);
  for (const { path, rule, count, now } of stale) {
    console.error(
      `${path}: error: [${rule}] ${BASELINE_FILE} allows ${count} and ${now} are left: run with --update-baseline`,
    );
  }
  for (const problem of drift) console.error(`error: [version] ${problem}`);
  const failures = fresh.length + stale.length + drift.length;
  const summary = `${files} Swift files, ${fresh.length} new, ${known} in the baseline, ${warnings.length} warnings`;
  if (failures > 0) {
    console.error(`apple-lint ${VERSION}: failed (${summary})`);
    if (fresh.length > 0)
      console.error(
        "A justified exception is `// apple-lint: allow <rule>: <reason>` on the line or just above it.",
      );
    process.exitCode = 1;
  } else {
    console.log(`apple-lint ${VERSION}: passed (${summary})`);
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    console.error(error.message);
    process.exitCode = 2;
  }
}
