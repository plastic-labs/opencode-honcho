import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { isRecord } from "../core.js"

/**
 * OpenCode 2.x runs a slash command by expanding its template and sending the result through
 * `session.prompt`, the same hook a typed prompt arrives on, with no metadata saying it was a
 * command. This recognises those expansions so they are not saved as the user's words: it reads
 * the command templates from the same sources OpenCode's config command plugin does
 * (`packages/core/src/config/plugin/command.ts`, `config/discovery.ts`) and matches the prompt
 * against each template the way `evaluateTemplate` fills it in.
 */

const CONFIG_FILES = ["opencode.json", "opencode.jsonc"]
const COMMAND_DIRS = ["command", "commands"]

// A template with less fixed text than this can't be told apart from a typed prompt, so it is not
// matched: saving a command's expansion is the safer mistake than dropping something the user wrote.
const MIN_LITERAL_CHARS = 12
const PLACEHOLDER = /\$(?:ARGUMENTS|[1-9]\d*)/
const HOLE = /\$(?:ARGUMENTS|[1-9]\d*)|!`[^`]+`/g

/**
 * Built-in `/init` and `/review` (`packages/core/src/plugin/command/{initialize,review}.txt`): their
 * first lines, unchanged since the 2.x command registry landed. The texts run to several KB.
 */
const BUILTIN_OPENINGS = [
  "Create or update `AGENTS.md` for this repository.",
  "You are a code reviewer. Your job is to review code changes and provide actionable feedback.",
]
const BUILTIN_MIN_CHARS = 1500

const isSpace = (char: string | undefined) => char !== undefined && /\s/.test(char)

const skipSpace = (text: string, pos: number) => {
  while (pos < text.length && isSpace(text[pos])) pos++
  return pos
}

/**
 * Where one fixed piece of a template ends when it starts at `pos`, or -1. Its words must appear
 * in order with any whitespace (or none) between them, as `evaluateTemplate`'s trimmed output can.
 */
const matchWordsAt = (text: string, pos: number, words: string[]) => {
  for (let i = 0; i < words.length; i++) {
    if (i > 0) pos = skipSpace(text, pos)
    if (!text.startsWith(words[i], pos)) return -1
    pos += words[i].length
  }
  return pos
}

/** The earliest end of `words` matched at or after `from` for which `accept(end)` holds, or -1. */
const findWords = (text: string, from: number, words: string[], accept: (end: number) => boolean) => {
  let best = -1
  for (let start = text.indexOf(words[0], from); start >= 0; start = text.indexOf(words[0], start + 1)) {
    if (best >= 0 && start >= best) break
    const end = matchWordsAt(text, start, words)
    if (end >= 0 && accept(end) && (best < 0 || end < best)) best = end
  }
  return best
}

/** A test for whether a prompt is an expansion of one command template. */
export type TemplateMatcher = (prompt: string) => boolean

/**
 * What `evaluateTemplate` can produce from `template`: placeholders and `!\`cmd\`` output are
 * wildcards; whitespace is loose because the result is trimmed; a template without placeholders
 * gets any arguments appended after a blank line. Null when too little of the template is fixed
 * text to recognise it.
 *
 * The fixed pieces are matched in order without a regex, so a template with adjacent placeholders
 * (`$1$2$3`) can't make a long prompt backtrack: the work is bounded by prompt length times the
 * template's fixed text.
 */
export const compileTemplate = (template: string): TemplateMatcher | null => {
  const text = template.trim()
  const pieces = text.split(HOLE).map((part) => part.split(/\s+/).filter(Boolean))
  if (pieces.flat().join("").length < MIN_LITERAL_CHARS) return null
  const appendable = !PLACEHOLDER.test(text)
  const last = pieces.length - 1

  // What may follow the template's last fixed text: only whitespace, or (with no placeholders)
  // whitespace holding a blank line and then the appended arguments.
  const tailOk = (prompt: string, end: number) => {
    const after = skipSpace(prompt, end)
    if (after === prompt.length) return true
    return appendable && prompt.slice(end, after).includes("\n\n")
  }

  return (prompt: string) => {
    let pos = skipSpace(prompt, 0)
    for (let i = 0; i <= last; i++) {
      const words = pieces[i]
      const isLast = i === last
      if (words.length === 0) {
        // A hole at the very start or end: the wildcard takes whatever is there.
        if (isLast) return true
        continue
      }
      if (i === 0) {
        // The first fixed text is anchored at the start.
        pos = matchWordsAt(prompt, pos, words)
        if (pos < 0) return false
        if (isLast) return tailOk(prompt, pos)
        continue
      }
      // After a wildcard: the earliest end, and for the last piece one that ends the prompt.
      pos = findWords(prompt, pos, words, isLast ? (end) => tailOk(prompt, end) : () => true)
      if (pos < 0) return false
      if (isLast) return true
    }
    return true
  }
}

const readText = (file: string) => {
  try {
    return readFileSync(file, "utf-8")
  } catch {
    return null
  }
}

const isDirectory = (dir: string) => {
  try {
    return statSync(dir).isDirectory()
  } catch {
    return false
  }
}

// JSONC: drop comments outside strings, then trailing commas.
const parseJsonc = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    // fall through
  }
  let out = ""
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if (char === '"') {
      let j = i + 1
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1
      out += text.slice(i, j + 1)
      i = j
    } else if (char === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++
      out += "\n"
    } else if (char === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2)
      if (i < 0) break
      i++
    } else {
      out += char
    }
  }
  try {
    return JSON.parse(stripTrailingCommas(out))
  } catch {
    return null
  }
}

/** Drops a `,` that only whitespace separates from a `}` or `]`, skipping string contents. */
const stripTrailingCommas = (text: string) => {
  let out = ""
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if (char === '"') {
      let j = i + 1
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1
      out += text.slice(i, j + 1)
      i = j
    } else if (char === ",") {
      const next = skipSpace(text, i + 1)
      if (text[next] !== "}" && text[next] !== "]") out += char
    } else {
      out += char
    }
  }
  return out
}

/** `commands` (and the 1.x `command` key 2.x still reads) from one config document. */
const documentTemplates = (value: unknown): string[] => {
  if (!isRecord(value)) return []
  return [value.commands, value.command].flatMap((map) =>
    isRecord(map)
      ? Object.values(map).flatMap((command) =>
          isRecord(command) && typeof command.template === "string" ? [command.template] : [],
        )
      : [],
  )
}

const fileTemplates = (file: string) => {
  const text = readText(file)
  return text === null ? [] : documentTemplates(parseJsonc(text))
}

const markdownFiles = (dir: string, depth = 0): string[] => {
  if (depth > 8) return []
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return []
  }
  return entries.flatMap((name) => {
    const full = path.join(dir, name)
    if (isDirectory(full)) return markdownFiles(full, depth + 1)
    return name.endsWith(".md") ? [full] : []
  })
}

/** A command file's template: its body after the frontmatter, trimmed. */
const markdownTemplate = (content: string) =>
  content.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "").trim()

/** One config directory: its `opencode.json[c]` and its `{command,commands}/**\/*.md` files. */
const directoryTemplates = (dir: string) => [
  ...CONFIG_FILES.flatMap((name) => fileTemplates(path.join(dir, name))),
  ...COMMAND_DIRS.flatMap((sub) => markdownFiles(path.join(dir, sub)))
    .sort()
    .flatMap((file) => {
      const content = readText(file)
      return content === null ? [] : [markdownTemplate(content)]
    }),
]

const systemDirectory = () =>
  process.platform === "darwin"
    ? "/Library/Application Support/opencode"
    : process.platform === "win32"
      ? path.join(process.env.ProgramData || "C:\\ProgramData", "opencode")
      : "/etc/opencode"

const globalDirectory = () =>
  process.env.OPENCODE_CONFIG_DIR ||
  path.join(process.env.XDG_CONFIG_HOME || path.join(process.env.HOME || homedir(), ".config"), "opencode")

/** Every command template OpenCode 2.x would load for `directory`, as config discovery finds them. */
export const commandTemplates = (directory: string): string[] => {
  const templates = [...directoryTemplates(systemDirectory()), ...directoryTemplates(globalDirectory())]
  if (process.env.OPENCODE_CONFIG) templates.push(...fileTemplates(process.env.OPENCODE_CONFIG))
  // Project: every ancestor's opencode.json[c] and .opencode/ directory.
  for (let dir = path.resolve(directory); ; dir = path.dirname(dir)) {
    templates.push(...CONFIG_FILES.flatMap((name) => fileTemplates(path.join(dir, name))))
    const local = path.join(dir, ".opencode")
    if (local !== globalDirectory() && existsSync(local)) templates.push(...directoryTemplates(local))
    if (path.dirname(dir) === dir) break
  }
  if (process.env.OPENCODE_CONFIG_CONTENT) templates.push(...documentTemplates(parseJsonc(process.env.OPENCODE_CONFIG_CONTENT)))
  return templates
}

const REFRESH_MS = 5_000

/** A matcher for one plugin location, re-reading the command sources at most every few seconds. */
export const createCommandMatcher = (directory: string) => {
  let compiled: TemplateMatcher[] = []
  let loadedAt = 0
  return (prompt: string) => {
    if (Date.now() - loadedAt > REFRESH_MS) {
      compiled = commandTemplates(directory).flatMap((template) => compileTemplate(template) ?? [])
      loadedAt = Date.now()
    }
    const text = prompt.trim()
    if (text.length >= BUILTIN_MIN_CHARS && BUILTIN_OPENINGS.some((opening) => text.startsWith(opening))) return true
    return compiled.some((matches) => matches(text))
  }
}

/**
 * Sources of prompts OpenCode or a plugin generated rather than the user typed: `goal` from the
 * goal plugin, and the command kinds OpenCode's `Command.source` names (`command`, `mcp`,
 * `skill`) once it tags expanded prompts with them. An allowlist, so a source OpenCode might add
 * for typed prompts (say `tui`) never stops user messages from being saved.
 */
export const GENERATED_PROMPT_SOURCES: ReadonlySet<string> = new Set(["goal", "command", "mcp", "skill"])

/** A prompt to skip: an allowlisted `metadata.source`, or `metadata.schedule` from a scheduled run. */
export const isGeneratedPrompt = (metadata: unknown) =>
  isRecord(metadata) &&
  ((typeof metadata.source === "string" && GENERATED_PROMPT_SOURCES.has(metadata.source)) || metadata.schedule !== undefined)
