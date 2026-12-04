/**
 * Skill import: batch-create SKILL.md files from a local directory, a .zip
 * archive, or an http(s) URL serving either a zip archive or one raw SKILL.md.
 *
 * Import is a *creation* surface, not a write-to-a-path one. The existing
 * write routes stay exactly as they were — every one of them still only
 * mutates a path a fresh scan resolved for the name the panel displayed — so
 * the security model they implement is unchanged. This module's own boundary
 * is narrower than it first looks:
 *
 * - the only files it ever reads are `<dir>/<name>/SKILL.md`,
 *   `<dir>/<name>.md` (one level, the same convention the panel's scan uses),
 *   the archive the browser posted, or a user-named http(s) URL it fetches
 *   itself (zip archive or one raw markdown document);
 * - the only files it ever writes are `<skill root>/<name>/SKILL.md` under the
 *   documented user/project root, and only when that file does not exist yet;
 * - symbolic links in the source are skipped rather than followed, so an
 *   import cannot be pointed at content through a planted link;
 * - a candidate the official provider would not load (no name/description
 *   frontmatter, a name outside the official grammar) is skipped, so the
 *   panel never creates a skill the model cannot receive.
 *
 * Collisions resolve by the official source rank (the same table the list
 * route uses): importing into a root that is *weaker* than an existing
 * same-name skill would produce a file the model never receives, so that
 * candidate is reported as shadowed instead of written.
 */

import { existsSync } from 'node:fs'
import { lstat, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { inflateRawSync } from 'node:zlib'
import { isSkillName, rankOf, type SkillEntry } from './collect.ts'
import { parseFrontmatter } from './frontmatter.ts'
import { withIdentityEncoding } from './http.ts'

/** Hard bounds on one import, so a hostile archive cannot exhaust the host. */
export const IMPORT_LIMITS = {
  /** Largest archive the route accepts (a base64 body is larger on the wire). */
  archiveBytes: 4 * 1024 * 1024,
  /** Most entries one archive may carry. */
  entries: 512,
  /** Largest one imported SKILL.md (the same cap the create/edit routes use). */
  skillBytes: 64 * 1024,
  /** Largest total uncompressed skill text one import may produce. */
  totalBytes: 4 * 1024 * 1024,
} as const

/**
 * A failure caused by what the request supplied (a malformed archive, an
 * unreadable source directory), never by the host. The route maps it to 400 so
 * the user reads an actionable message instead of a generic server error.
 */
export class ImportRequestError extends Error {}

/** One source file found at an import source, before validation. */
export interface RawCandidate {
  /** Archive entry path, absolute file path or URL, reported back to the user. */
  origin: string
  /** The SKILL.md text, verbatim. */
  content: string
  /** Suggested name when the frontmatter declares none (a URL has no folder). */
  fallbackName?: string
}

/** Why a candidate was not imported. */
export type ImportSkipReason =
  | 'invalid-frontmatter'
  | 'invalid-name'
  | 'too-large'
  | 'duplicate'
  | 'exists'
  | 'shadowed'

/** The result for one candidate. */
export interface ImportOutcome {
  /** The skill name, or the origin when no valid name was found. */
  name: string
  /** Where the candidate was read from. */
  origin: string
  status: 'imported' | 'skipped'
  /** Why it was skipped (absent when imported). */
  reason?: ImportSkipReason
  /** The written SKILL.md path (imported only). */
  path?: string
}

/** A validated candidate ready to be written. */
export interface ImportCandidate {
  name: string
  content: string
  origin: string
}

/** One candidate's fate before any file is written. */
export interface ImportPlanItem {
  candidate: ImportCandidate
  decision: 'import' | 'skip'
  reason?: ImportSkipReason
}

/** The import result the route returns. */
export interface ImportReport {
  /** The source level the files were written into. */
  level: string
  /** Per-candidate outcomes, in source order. */
  outcomes: ImportOutcome[]
  /** How many files were created. */
  imported: number
  /** How many candidates were skipped. */
  skipped: number
}

/** The source of an import: a host directory, an archive the browser sent, or a URL. */
export type ImportSource =
  | { kind: 'directory'; path: string }
  | { kind: 'archive'; data: Buffer }
  | { kind: 'url'; url: string }

/** One decoded archive entry. */
export interface ArchiveEntry {
  path: string
  data: Buffer
}

/** Hard bounds on one URL fetch, so a slow or huge endpoint cannot hang the host. */
export const URL_IMPORT_LIMITS = {
  /** Whole-request timeout, including the body read. */
  timeoutMs: 20_000,
  /** Redirect hops followed before the request is rejected. */
  redirects: 5,
} as const

/** One fetched URL, already classified as an archive or a single markdown file. */
export interface FetchedImport {
  /** Final URL after redirects; the candidate origin reported to the user. */
  url: string
  kind: 'archive' | 'text'
  /** Archive bytes (kind === 'archive'). */
  data?: Buffer
  /** Raw markdown text (kind === 'text'). */
  text?: string
  /** Suggested skill name for a single markdown document. */
  fallbackName?: string
}

/**
 * Validate a user-entered import URL: absolute http(s), no embedded
 * credentials. The check runs in the route too, so a typo is answered before
 * any network work starts; this helper guards the fetch path itself.
 * @param raw - the URL text the user entered.
 * @returns the parsed URL.
 * @throws {ImportRequestError} when the URL is not a usable http(s) target.
 */
export function parseImportUrl(raw: string): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new ImportRequestError(`import URL is not absolute: ${raw}`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ImportRequestError('import URL must use http or https')
  }
  if (url.username !== '' || url.password !== '') {
    throw new ImportRequestError('import URL must not carry credentials')
  }
  return url
}

/** Redirect statuses the fetch loop follows. */
function isRedirect(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308
}

/**
 * Fetch a user-named URL and classify the body.
 *
 * Redirects are followed by hand (max 5) so every hop is re-validated, and the
 * body is capped at the archive limit. A body starting with `PK\x03\x04` is
 * treated as a zip whatever the content type says (many hosts serve archives as
 * `application/octet-stream`); an HTML page is rejected with a hint instead of
 * being imported as markdown.
 * @param raw - the absolute http(s) URL to fetch.
 * @returns the classified body.
 * @throws {ImportRequestError} on a bad URL, HTTP error, timeout or oversized body.
 */
/**
 * Read a fetched body while enforcing the import size cap.
 *
 * `arrayBuffer()` would buffer however much a hostile or misconfigured server
 * sends before anyone can compare it to the cap, so the body is consumed chunk
 * by chunk and the request is aborted the moment it passes the limit.
 */
async function readBodyCapped(
  response: Response,
  url: URL,
  controller: AbortController,
): Promise<Buffer> {
  const declared = Number(response.headers.get('content-length') ?? Number.NaN)
  if (Number.isFinite(declared) && declared > IMPORT_LIMITS.archiveBytes) {
    throw new ImportRequestError(`URL body exceeds the ${IMPORT_LIMITS.archiveBytes} byte import limit: ${url.href}`)
  }
  if (response.body === null) return Buffer.alloc(0)
  const reader = response.body.getReader()
  const chunks: Buffer[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > IMPORT_LIMITS.archiveBytes) {
        controller.abort()
        throw new ImportRequestError(`URL body exceeds the ${IMPORT_LIMITS.archiveBytes} byte import limit: ${url.href}`)
      }
      chunks.push(Buffer.from(value))
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined)
    throw error
  }
  return Buffer.concat(chunks)
}

export async function fetchImportUrl(raw: string): Promise<FetchedImport> {
  let current = parseImportUrl(raw)
  // One deadline for the whole fetch, redirects and body read included, so a
  // chain of slow hops cannot multiply the timeout.
  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort() }, URL_IMPORT_LIMITS.timeoutMs)
  try {
    for (let redirects = 0; ; redirects += 1) {
      let response: Response
      let bytes: Buffer
      try {
        // The host installs an undici proxy whose fetch loses automatic
        // decompression; ask for identity so a gzip body never arrives as
        // opaque bytes (see src/http.ts).
        response = await fetch(current, withIdentityEncoding({
          redirect: 'manual',
          signal: controller.signal,
          headers: {
            accept: 'application/zip, text/markdown, text/plain;q=0.9, */*;q=0.1',
            'user-agent': 'dsh-skill-center-url',
          },
        }))
        if (isRedirect(response.status)) {
          const location = response.headers.get('location')
          if (location === null || location === '') {
            throw new ImportRequestError(`import URL redirected without a Location header: ${current.href}`)
          }
          if (redirects >= URL_IMPORT_LIMITS.redirects) {
            throw new ImportRequestError(`import URL redirected more than ${URL_IMPORT_LIMITS.redirects} times`)
          }
          // Release the redirect body before walking to the next hop.
          await response.body?.cancel()
          current = parseImportUrl(new URL(location, current).toString())
          continue
        }
        if (!response.ok) {
          throw new ImportRequestError(`import URL responded with HTTP ${response.status}: ${current.href}`)
        }
        bytes = await readBodyCapped(response, current, controller)
      } catch (error) {
        if (error instanceof ImportRequestError) throw error
        const reason = controller.signal.aborted
          ? `timed out after ${URL_IMPORT_LIMITS.timeoutMs} ms`
          : error instanceof Error ? error.message : String(error)
        throw new ImportRequestError(`could not fetch ${current.href}: ${reason}`)
      }
      // The magic decides, not the content type: many file hosts serve a zip
      // as application/octet-stream, and some CDNs mislabel markdown.
      if (bytes.length >= 4 && bytes.readUInt32LE(0) === 0x04034b50) {
        return { url: current.href, kind: 'archive', data: bytes }
      }
      const contentType = (response.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase()
      if (contentType === 'text/html' || contentType === 'application/xhtml+xml') {
        throw new ImportRequestError(
          `import URL returned an HTML page; link to the raw .zip or SKILL.md instead: ${current.href}`,
        )
      }
      if (contentType === 'application/zip' || contentType === 'application/x-zip-compressed') {
        return { url: current.href, kind: 'archive', data: bytes }
      }
      const segment = current.pathname.split('/').filter(Boolean).pop() ?? ''
      return {
        url: current.href,
        kind: 'text',
        text: bytes.toString('utf8'),
        fallbackName: segment.replace(/\.md$/iu, ''),
      }
    }
  } finally {
    clearTimeout(timer)
  }
}
const EOCD_SIGNATURE = 0x06054b50
const CENTRAL_SIGNATURE = 0x02014b50
const LOCAL_SIGNATURE = 0x04034b50
/** The zip64 escape value in a 32-bit size/offset field. */
const ZIP64_MARKER = 0xffffffff
const EOCD_SIZE = 22
const MAX_COMMENT = 0xffff

/** The central-directory file name of a skill instruction file. */
const SKILL_FILE = 'skill.md'

/** Find the end-of-central-directory record, scanning back over the comment. */
function findEndOfCentralDirectory(archive: Buffer): number {
  const last = archive.length - EOCD_SIZE
  if (last < 0) return -1
  const first = Math.max(0, last - MAX_COMMENT)
  for (let offset = last; offset >= first; offset -= 1) {
    if (archive.readUInt32LE(offset) === EOCD_SIGNATURE) return offset
  }
  return -1
}

/**
 * Normalize one archive entry path and reject anything that could escape a
 * directory: absolute paths, drive letters and `..` segments. The import never
 * joins an entry path onto a filesystem path, but a reported origin must not
 * read like a path outside the archive either.
 */
function safeEntryPath(name: string): string | undefined {
  const normalized = name.replace(/\\/gu, '/')
  if (normalized === '' || normalized.startsWith('/')) return undefined
  if (/^[A-Za-z]:/u.test(normalized)) return undefined
  const segments = normalized.split('/')
  if (segments.some(segment => segment === '..')) return undefined
  return normalized
}

/**
 * Decode a zip archive into its file entries (stored and deflate methods).
 *
 * Only what a skills archive uses is supported; zip64, encrypted entries and
 * unknown compression methods are rejected with a message naming the problem,
 * so an unsupported archive fails loudly instead of importing half of itself.
 * @param archive - the raw archive bytes.
 * @returns every file entry, directories excluded.
 * @throws when the archive is malformed or uses an unsupported feature.
 */
export function readZipEntries(archive: Buffer): ArchiveEntry[] {
  if (archive.length < EOCD_SIZE) throw new ImportRequestError('not a zip archive: too short')
  const eocd = findEndOfCentralDirectory(archive)
  if (eocd < 0) throw new ImportRequestError('not a zip archive: no end-of-central-directory record')
  const total = archive.readUInt16LE(eocd + 10)
  const directorySize = archive.readUInt32LE(eocd + 12)
  const directoryOffset = archive.readUInt32LE(eocd + 16)
  if (total === 0xffff || directoryOffset === ZIP64_MARKER || directorySize === ZIP64_MARKER) {
    throw new ImportRequestError('unsupported zip archive: zip64 is not supported')
  }
  if (total > IMPORT_LIMITS.entries) {
    throw new ImportRequestError(`archive has more than ${IMPORT_LIMITS.entries} entries`)
  }
  const directoryEnd = directoryOffset + directorySize
  if (directoryOffset > archive.length || directoryEnd > archive.length) {
    throw new ImportRequestError('corrupt zip archive: central directory is out of range')
  }
  const entries: ArchiveEntry[] = []
  let totalBytes = 0
  let cursor = directoryOffset
  for (let index = 0; index < total; index += 1) {
    if (cursor + 46 > directoryEnd || archive.readUInt32LE(cursor) !== CENTRAL_SIGNATURE) {
      throw new ImportRequestError('corrupt zip archive: bad central directory entry')
    }
    const flags = archive.readUInt16LE(cursor + 8)
    const method = archive.readUInt16LE(cursor + 10)
    const compressedSize = archive.readUInt32LE(cursor + 20)
    const uncompressedSize = archive.readUInt32LE(cursor + 24)
    const nameLength = archive.readUInt16LE(cursor + 28)
    const extraLength = archive.readUInt16LE(cursor + 30)
    const commentLength = archive.readUInt16LE(cursor + 32)
    const localOffset = archive.readUInt32LE(cursor + 42)
    const nameStart = cursor + 46
    const nameEnd = nameStart + nameLength
    if (nameEnd > directoryEnd) throw new ImportRequestError('corrupt zip archive: truncated entry name')
    const rawName = archive.toString('utf8', nameStart, nameEnd)
    cursor = nameEnd + extraLength + commentLength
    if (compressedSize === ZIP64_MARKER || uncompressedSize === ZIP64_MARKER || localOffset === ZIP64_MARKER) {
      throw new ImportRequestError('unsupported zip archive: zip64 is not supported')
    }
    if (rawName.endsWith('/')) continue
    if ((flags & 0x1) !== 0) throw new ImportRequestError(`unsupported zip entry (encrypted): ${rawName}`)
    if (method !== 0 && method !== 8) {
      throw new ImportRequestError(`unsupported zip entry (compression method ${method}): ${rawName}`)
    }
    if (localOffset + 30 > archive.length || archive.readUInt32LE(localOffset) !== LOCAL_SIGNATURE) {
      throw new ImportRequestError(`corrupt zip archive: bad local header for ${rawName}`)
    }
    const localNameLength = archive.readUInt16LE(localOffset + 26)
    const localExtraLength = archive.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    const dataEnd = dataStart + compressedSize
    if (dataEnd > archive.length) {
      throw new ImportRequestError(`corrupt zip archive: truncated data for ${rawName}`)
    }
    const compressed = archive.subarray(dataStart, dataEnd)
    let data: Buffer
    if (method === 0) {
      data = Buffer.from(compressed)
    } else {
      try {
        data = inflateRawSync(compressed)
      } catch {
        throw new ImportRequestError(`corrupt zip archive: cannot inflate ${rawName}`)
      }
    }
    if (data.length > uncompressedSize) {
      throw new ImportRequestError(`corrupt zip archive: ${rawName} inflates past its declared size`)
    }
    totalBytes += data.length
    if (totalBytes > IMPORT_LIMITS.totalBytes) {
      throw new ImportRequestError(`archive expands past the ${IMPORT_LIMITS.totalBytes} byte import limit`)
    }
    const safe = safeEntryPath(rawName)
    if (safe === undefined) continue
    entries.push({ path: safe, data })
  }
  return entries
}

/**
 * Pull the SKILL.md candidates out of decoded archive entries. Nested layouts
 * (`<skill>/SKILL.md` at any depth, so a zipped folder of skills works) are
 * accepted; every other file in the archive is ignored rather than reported,
 * because an archive routinely carries READMEs and assets beside the skills.
 * @param entries - decoded archive entries.
 * @returns one candidate per SKILL.md, in archive order.
 */
export function candidatesFromArchive(entries: readonly ArchiveEntry[]): RawCandidate[] {
  const candidates: RawCandidate[] = []
  for (const entry of entries) {
    if (basename(entry.path).toLowerCase() !== SKILL_FILE) continue
    candidates.push({ origin: entry.path, content: entry.data.toString('utf8') })
  }
  return candidates
}

/**
 * Read the candidates of one host directory, one level deep: a skill
 * directory (`<name>/SKILL.md`) or a flattened `<name>.md`, the same two
 * shapes the panel's own scan accepts. Dot entries and symbolic links are
 * skipped — a link would let an import copy content the user did not point at,
 * and the panel's linked-skill rules have no meaning for a copy.
 * @param dir - absolute source directory.
 * @returns the candidates found, in directory order.
 * @throws when the path is not a readable directory.
 */
export async function candidatesFromDirectory(dir: string): Promise<RawCandidate[]> {
  let info
  try {
    info = await lstat(dir)
  } catch {
    throw new ImportRequestError(`import source is not a readable directory: ${dir}`)
  }
  if (!info.isDirectory()) throw new ImportRequestError(`import source is not a directory: ${dir}`)
  const entries = await readdir(dir, { withFileTypes: true })
  const candidates: RawCandidate[] = []
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) {
      const file = join(dir, entry.name, 'SKILL.md')
      if (!existsSync(file)) continue
      candidates.push({ origin: file, content: await readFile(file, 'utf8') })
      continue
    }
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue
    const file = join(dir, entry.name)
    candidates.push({ origin: file, content: await readFile(file, 'utf8') })
  }
  return candidates
}

/**
 * Validate one raw candidate the way the official provider accepts a skill:
 * the frontmatter must declare a non-empty description and a name inside the
 * official grammar. The skill's identity is the *frontmatter* name — that is
 * the name the registry loads and the model receives, so the imported
 * directory is named after it rather than after the source folder.
 * @param raw - the candidate text and where it came from.
 * @returns the validated candidate, or the reason it cannot be imported.
 */
export function parseCandidate(raw: RawCandidate): { candidate?: ImportCandidate; name: string; reason?: ImportSkipReason } {
  const fallbackName = raw.fallbackName ?? basename(dirname(raw.origin))
  if (Buffer.byteLength(raw.content, 'utf8') > IMPORT_LIMITS.skillBytes) {
    return { name: fallbackName, reason: 'too-large' }
  }
  const frontmatter = parseFrontmatter(raw.content)
  const declared = frontmatter.name ?? ''
  const name = declared === '' ? fallbackName : declared
  if (declared === '' || frontmatter.description === undefined || frontmatter.description === '') {
    return { name, reason: 'invalid-frontmatter' }
  }
  if (!isSkillName(declared)) return { name, reason: 'invalid-name' }
  return { name: declared, candidate: { name: declared, content: raw.content, origin: raw.origin } }
}

/**
 * Decide every candidate's fate before writing anything, so a conflict or a
 * duplicate cannot leave a half-applied import behind.
 *
 * Conflicts use the official source rank: a same-name skill at a *stronger*
 * source outranks the target root and the imported file would never be the
 * one the model receives (skipped as shadowed); a same-name skill at the
 * *same* source means the name is already taken in that root (skipped as
 * existing); a weaker source is shadowed by the import, so it is written.
 * @param candidates - validated candidates in source order.
 * @param existing - the skills a fresh collection just found.
 * @param targetLevel - the source level the import writes into.
 * @returns one plan item per candidate, in source order.
 */
export function planImport(
  candidates: readonly ImportCandidate[],
  existing: readonly SkillEntry[],
  targetLevel: string,
): ImportPlanItem[] {
  const targetRank = rankOf(targetLevel)
  const byName = new Map(existing.map(skill => [skill.name, skill]))
  const seen = new Set<string>()
  const plan: ImportPlanItem[] = []
  for (const candidate of candidates) {
    if (seen.has(candidate.name)) {
      plan.push({ candidate, decision: 'skip', reason: 'duplicate' })
      continue
    }
    seen.add(candidate.name)
    const current = byName.get(candidate.name)
    if (current !== undefined) {
      const currentRank = rankOf(current.level)
      if (currentRank < targetRank) {
        plan.push({ candidate, decision: 'skip', reason: 'shadowed' })
        continue
      }
      if (currentRank === targetRank) {
        plan.push({ candidate, decision: 'skip', reason: 'exists' })
        continue
      }
    }
    plan.push({ candidate, decision: 'import' })
  }
  return plan
}

/**
 * Write the planned candidates into one skill root. Every write is a new file:
 * an existing SKILL.md is never overwritten, and a failure after the first
 * file leaves the earlier imports in place (each one is individually valid and
 * the panel simply lists them — the report says which succeeded).
 * @param plan - the plan from planImport.
 * @param baseDir - the target skill root.
 * @returns one outcome per plan item, in plan order.
 */
export async function executeImport(plan: readonly ImportPlanItem[], baseDir: string): Promise<ImportOutcome[]> {
  const outcomes: ImportOutcome[] = []
  for (const item of plan) {
    const { candidate } = item
    if (item.decision === 'skip') {
      outcomes.push({ name: candidate.name, origin: candidate.origin, status: 'skipped', reason: item.reason })
      continue
    }
    const targetDir = join(baseDir, candidate.name)
    const target = join(targetDir, 'SKILL.md')
    if (existsSync(target)) {
      outcomes.push({ name: candidate.name, origin: candidate.origin, status: 'skipped', reason: 'exists' })
      continue
    }
    // The name is a validated kebab-case skill name, so this can only ever
    // create one directory directly under the target root. The write itself
    // uses O_EXCL ('wx'), so two concurrent imports of the same name cannot
    // both win even if both pass the existsSync check above.
    await mkdir(targetDir, { recursive: true })
    await writeFile(target, candidate.content, { encoding: 'utf8', flag: 'wx' })
    outcomes.push({ name: candidate.name, origin: candidate.origin, status: 'imported', path: target })
  }
  return outcomes
}

/** Arguments for one import run. */
export interface ImportRequest {
  /** Target skill root (already resolved from the root choice by the route). */
  baseDir: string
  /** Source level the root writes into ('user-dsh' or 'project-dsh'). */
  targetLevel: string
  /** Where the candidates come from. */
  source: ImportSource
  /** The skills a fresh collection found, for the conflict rule. */
  existing: readonly SkillEntry[]
}

/**
 * Run one import: extract, validate, plan, then write.
 * @param request - the resolved target root, source and current catalog.
 * @returns per-candidate outcomes plus the counts.
 */
export async function importSkills(request: ImportRequest): Promise<ImportReport> {
  const source = request.source
  const raw = source.kind === 'archive'
    ? candidatesFromArchive(readZipEntries(source.data))
    : source.kind === 'directory'
      ? await candidatesFromDirectory(source.path)
      : await (async (): Promise<RawCandidate[]> => {
          const fetched = await fetchImportUrl(source.url)
          return fetched.kind === 'archive'
            ? candidatesFromArchive(readZipEntries(fetched.data!))
            : [{ origin: fetched.url, content: fetched.text ?? '', fallbackName: fetched.fallbackName }]
        })()
  // Validate in source order first; the report then walks the same order, and
  // planImport preserves the relative order of the survivors, so outcome N
  // always describes candidate N as the user listed them.
  const parsed = raw.map(item => ({ item, result: parseCandidate(item) }))
  const valid = parsed.flatMap(entry => entry.result.candidate === undefined ? [] : [entry.result.candidate])
  const plan = planImport(valid, request.existing, request.targetLevel)
  const executed = await executeImport(plan, request.baseDir)
  const outcomes: ImportOutcome[] = []
  let cursor = 0
  for (const entry of parsed) {
    if (entry.result.candidate === undefined) {
      outcomes.push({ name: entry.result.name, origin: entry.item.origin, status: 'skipped', reason: entry.result.reason })
      continue
    }
    const outcome = executed[cursor]
    cursor += 1
    if (outcome !== undefined) outcomes.push(outcome)
  }
  return {
    level: request.targetLevel,
    outcomes,
    imported: outcomes.filter(outcome => outcome.status === 'imported').length,
    skipped: outcomes.filter(outcome => outcome.status === 'skipped').length,
  }
}
