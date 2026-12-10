import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import type { Plugin } from 'vite'
import { KINDS } from '../src/types.ts'
import type { Casting, FollowUp, Kind, Person, Profile, Remembered, TarotCard } from '../src/types.ts'
import fs from 'node:fs'
import { pipeline } from 'node:stream'
import { Astro, AstroToolError, readTarotSpec, tarotDeckDir } from './astro.ts'
import type { ToolCaller } from './astro.ts'
import { castResult, isSpreadId, periodFor, titleFor } from './cast.ts'
import { birthOf } from '../src/lib/open.ts'
import type { SpreadId } from './cast.ts'
import { listModels, reasoningOptions, writeWithModel } from './model.ts'
import { ModelMemory, TooBigError } from './lm-memory.ts'
import { Memories, MemoryInputError, memoryPath } from './memory.ts'
import { REMEMBER_TIMEOUT_MS, parseFacts, rememberRequest } from './remember.ts'
import { followUpRequest, readingRequest } from './prompt.ts'
import type { Subject } from './prompt.ts'
import { Readings, answerOf } from './readings.ts'
import { NOTE_MAX, isStyleId } from '../src/lib/styles.ts'
import { DEFAULT_SHAPE, isDefaultShape, isShape } from '../src/lib/shape.ts'
import { Store } from './store.ts'
import { HealthCheck, UNKNOWN } from './health.ts'
import type { KeptCasting, ServerConfig } from './store.ts'
import { TransitReadings } from './transits.ts'
import { birthRequest, parseBirth } from './people.ts'

export interface ApiOptions {
  dir?: string
  /** The tools, for tests; the real server starts astro-mcp. */
  call?: ToolCaller
  /** The tarot tools, for tests; the real server starts tarot-mcp. */
  tarot?: ToolCaller
  /** Where the card pictures are; the real server finds tarot-mcp's deck/. */
  deckDir?: string
  readings?: Readings
  store?: Store
  /** Orrery's memory file; defaults to memory.sqlite in the data dir. */
  memoryDb?: string
  /** The model, for the short calls that are not streamed to a page (what a question reveals, the transit popups). */
  write?: typeof writeWithModel
  transits?: TransitReadings
}

export interface ApiState {
  store: Store
  call: ToolCaller
  /** The tarot server's tools: draw_cards, card_meaning, list_spreads. */
  tarot: ToolCaller
  deckDir: string
  readings: Readings
  memories: Memories
  write: typeof writeWithModel
  /** The popup sentence for each transit on a wheel, written beside the reading. */
  transits: TransitReadings
  /** Casts in flight by kind, period and the choices made, so two taps run the tools once. */
  casting: Map<string, Promise<unknown>>
  /** Castings a card is being dealt for: the deal is awaited before its follow-up exists, so a second tap must see the first. */
  pulling: Set<string>
  /** Castings deleted from select mode, by id, kept a while for Undo. */
  deleted: Map<string, { kept: KeptCasting; at: number }>
  /** What `GET /api/health` reports: the process, its data file, the model server and astro-mcp. */
  health: HealthCheck
}

/** How long, and how many, deleted castings are kept for Undo. */
const UNDO_MS = 30 * 60_000
const UNDO_MAX = 300

/** A body's `ids`: a non-empty list of strings. */
function idsOf(body: Record<string, unknown>): string[] {
  const ids = body.ids
  if (!Array.isArray(ids) || ids.length === 0 || !ids.every((id) => typeof id === 'string')) throw new UserError('ids must be a list of casting ids')
  return ids as string[]
}

type Handler = (req: IncomingMessage, res: ServerResponse, next: () => void) => void

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

/**
 * A request the person can put right (a bad field, a question asked too
 * soon): answered with its status and message, and not logged. Anything
 * else thrown is the server's own failure.
 */
export class UserError extends Error {
  constructor(message: string, readonly status = 400) { super(message) }
}

/** The most a request body may be. The largest real one, a note or a question, is a few KB. */
export const BODY_MAX = 1_000_000

function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    const onData = (chunk: Buffer): void => {
      size += chunk.length
      if (size <= BODY_MAX) { chunks.push(chunk); return }
      // The rest is read and dropped rather than the socket cut, so the 413 reaches the page.
      req.off('data', onData).off('end', onEnd)
      req.resume()
      reject(new UserError(`Keep the request under ${BODY_MAX} bytes`, 413))
    }
    const onEnd = (): void => {
      try {
        const text = Buffer.concat(chunks).toString('utf8')
        if (!text.trim()) { resolve({}); return }
        const parsed = JSON.parse(text) as unknown
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new UserError('Expected a JSON object')
        resolve(parsed as Record<string, unknown>)
      } catch (err) { reject(err as Error) }
    }
    req.on('data', onData).on('end', onEnd).on('error', reject)
  })
}

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)
const isKind = (v: unknown): v is Kind => typeof v === 'string' && (KINDS as string[]).includes(v)

/** A profile patch, checked: the date is what the tools accept, the city is not blank. */
/** How long reading a typed birth description may take before giving up. */
const PEOPLE_TIMEOUT_MS = 90_000

/** A new person to cast for, checked as the profile is: a name, a birth time the tools accept, and a city. */
export function personInput(body: Record<string, unknown>): Omit<Person, 'id'> {
  const text = (key: string): string => (typeof body[key] === 'string' ? (body[key] as string).trim() : '')
  const name = text('name')
  const dateTime = text('dateTime')
  const city = text('city')
  if (!name) throw new UserError('A name is needed')
  if (name.length > 80) throw new UserError('Keep the name under 80 characters')
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(dateTime)) throw new UserError("Birth date and time must be 'YYYY-MM-DD HH:MM'")
  if (!city) throw new UserError('A birth city is needed')
  return { name, dateTime, city, state: text('state'), country: text('country') }
}

/** Birth details for one open session, checked as a person's are; the name stays the chosen person's. */
export type Birth = Pick<Profile, 'dateTime' | 'city' | 'state' | 'country'>
export function birthInput(v: unknown): Birth {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new UserError('birth must be the date and time, city, state and country')
  const { name: _name, ...birth } = personInput({ ...(v as Record<string, unknown>), name: 'x' })
  return birth
}

export function profilePatch(body: Record<string, unknown>): Partial<Profile> {
  const out: Partial<Profile> = {}
  const dateTime = str(body.dateTime)
  if (dateTime !== undefined) {
    if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(dateTime.trim())) throw new UserError("Birth date and time must be 'YYYY-MM-DD HH:MM'")
    out.dateTime = dateTime.trim()
  }
  for (const key of ['name', 'city', 'state', 'country'] as const) {
    const v = str(body[key])
    if (v !== undefined) out[key] = v.trim()
  }
  if (out.city === '') throw new UserError('A birth city is needed')
  return out
}

export function createApiState(options: ApiOptions = {}): ApiState {
  const store = options.store ?? new Store(options.dir)
  const interrupted = store.settleInterrupted()
  if (interrupted) console.log(`[orrery] ${interrupted} reading(s) were cut off by the last restart`)
  const astro = options.call ? null : new Astro()
  const call: ToolCaller = options.call ?? ((name, args) => astro!.call(name, args))
  const tarotServer = options.tarot ? null : new Astro(readTarotSpec())
  const tarot: ToolCaller = options.tarot ?? ((name, args) => tarotServer!.call(name, args))
  const deckDir = options.deckDir ?? tarotDeckDir()
  const readings = options.readings ?? new Readings(store)
  const memories = new Memories(options.memoryDb ?? memoryPath(path.resolve(options.dir ?? '.data')))
  const write = options.write ?? writeWithModel
  const transits = options.transits ?? new TransitReadings(store, write)
  const casting = new Map<string, Promise<unknown>>()
  const health = new HealthCheck({
    app: 'orrery',
    dataFile: path.resolve(options.dir ?? '.data', 'orrery.sqlite'),
    busy: () => ({ readings: readings.busy, casts: casting.size, transits: transits.busy }),
    deps: {
      model: async () => { const r = await listModels(store.getConfig()); if (r.error) throw new Error(r.error) },
      // A server not started yet is not asked: starting one cold (the ephemeris loading) can take longer than the probe waits.
      astro: async () => {
        if (astro && !astro.running) return UNKNOWN
        const p = store.getProfile()
        return call('planetary_hours', { city: p.city, state: p.state || undefined, country: p.country || undefined })
      },
      tarot: async () => (tarotServer && !tarotServer.running ? UNKNOWN : tarot('list_spreads', {})),
    },
  })
  return { store, call, tarot, deckDir, readings, memories, write, transits, casting, pulling: new Set(), deleted: new Map(), health }
}

export function createMiddleware(state: ApiState): Handler {
  const { store, call, readings, memories, pulling } = state

  /** Whether a casting is read with memories: its own switch, else Settings'. */
  const memory = new ModelMemory(() => {
    const c = store.getConfig()
    return { base: c.lmStudioUrl, token: c.apiToken }
  })
  const memoryOn = (casting: Casting): boolean => casting.memory ?? store.getConfig().memoryDefault === 'on'

  /** The memory lines for a casting's reading or answer, and the ids they came from; none when memory is off. */
  const memoryFor = (casting: Casting): { lines: string[]; ids: string[] } => {
    // What Orrery has learned is about you: a friend's reading never draws on it.
    // An open session is the model and the tools alone, so it is never given them either.
    if (casting.subject || casting.kind === 'open' || !memoryOn(casting)) return { lines: [], ids: [] }
    const { lines, used } = memories.context(undefined, casting.memoryExcluded)
    return { lines, ids: used.map((m) => m.id) }
  }

  /**
   * What a question reveals, saved to the pool and noted on the follow-up.
   * Runs beside the answer, not after it: the facts are in the question.
   * Nothing a failure here can do to the answer; it is logged and the note
   * stays empty. A model that never answers is given up on the same way.
   */
  const rememberFrom = async (followUp: FollowUp): Promise<void> => {
    try {
      const known = memories.list()
      const { text } = await state.write(store.getConfig(), rememberRequest(followUp.question, known, store.getProfile()), () => {}, { signal: AbortSignal.timeout(REMEMBER_TIMEOUT_MS) })
      const kept: Remembered[] = []
      for (const fact of parseFacts(text)) {
        try {
          const { memory, duplicate } = memories.remember(fact)
          if (!duplicate) kept.push({ id: memory.id, text: memory.text })
        } catch (err) { console.log(`[orrery] not remembered: ${(err as Error).message}`) }
      }
      if (store.getFollowUp(followUp.id)) store.setRemembered(followUp.id, kept)
    } catch (err) {
      console.log(`[orrery] could not work out what to remember: ${(err as Error).message}`)
      if (store.getFollowUp(followUp.id)) store.setRemembered(followUp.id, [])
    }
  }

  /** The person as a casting's prompts should see them: you, or the friend it was cast for, with you as the one asking. */
  const profileFor = (casting: Casting): Subject => {
    const me = store.getProfile()
    // An open session keeps the details it was started with, which may have been changed for it alone.
    const birth = casting.kind === 'open' ? birthOf(casting.result) : null
    if (!casting.subject) return birth ? { ...me, ...birth, name: me.name } : me
    const { id: _id, ...them } = casting.subject
    return { ...them, ...(birth ? { ...birth, name: them.name } : {}), askedBy: me.name }
  }


  /**
   * A new casting of a kind, cast now with the memory choice made before the
   * tap; the earlier ones stay. Two taps while the tools run share the one cast.
   */
  const cast = async (kind: Kind, frame: Pick<Casting, 'memory' | 'memoryExcluded' | 'style' | 'note' | 'shape' | 'starred'>, spread: SpreadId = 'three', subject: Person | null = null, birth: Birth | null = null): Promise<unknown> => {
    // Whose chart: yours, or the friend chosen; an open session may change the details for itself alone.
    const me = store.getProfile()
    const chosen: Profile = subject ? { name: subject.name, dateTime: subject.dateTime, city: subject.city, state: subject.state, country: subject.country } : me
    const profile: Profile = kind === 'open' && birth ? { ...chosen, ...birth } : chosen
    const period = periodFor(kind, new Date())
    // Only the same tap twice is shared: a different question deals different cards, and a different style, shape, memory choice or person is a different reading.
    const key = JSON.stringify([kind, period, spread, frame.note, frame.style, frame.shape, frame.memory, frame.memoryExcluded, subject?.id ?? null, birth])
    let pending = state.casting.get(key)
    if (!pending) {
      pending = (async () => {
        const result = await castResult(kind, period, profile, call, new Date(), { call: state.tarot, spread, question: frame.note })
        // A friend's reading says whose it is; the birth chart's title already names them.
        const title = titleFor(kind, period, profile, spread, frame.note)
        const casting = store.addCasting({
          kind, period, result, ...frame, subject,
          title: subject && kind !== 'natal' ? `${subject.name} · ${title}` : title,
          // What Orrery knows is about you, so a friend's reading is cast without it.
          ...(subject ? { memory: false, memoryExcluded: [] } : {}),
        })
        state.transits.ensure(casting.id)
        return casting
      })().finally(() => state.casting.delete(key))
      state.casting.set(key, pending)
    }
    return pending
  }

  /** The choices in a request body, checked: memory and the memories left out, the kind of reading, and what it is for. What is not given is left as it was. */
  const framePatch = (body: Record<string, unknown>): Partial<Pick<Casting, 'memory' | 'memoryExcluded' | 'style' | 'note' | 'shape' | 'starred'>> => {
    const out: Partial<Pick<Casting, 'memory' | 'memoryExcluded' | 'style' | 'note' | 'shape' | 'starred'>> = {}
    if ('starred' in body) {
      if (typeof body.starred !== 'boolean') throw new UserError('starred must be true or false')
      out.starred = body.starred
    }
    if ('style' in body) {
      if (body.style !== null && !isStyleId(body.style)) throw new UserError('style must be one of the reading styles, or null')
      out.style = body.style as string | null
    }
    if ('shape' in body) {
      if (body.shape !== null && !isShape(body.shape)) throw new UserError('shape must be a whole reading shape, or null')
      // The default shape is kept as none, so an ordinary reading looks as it always did.
      out.shape = body.shape === null || isDefaultShape(body.shape) ? null : body.shape
    }
    if ('note' in body) {
      if (typeof body.note !== 'string') throw new UserError('note must be text')
      if (body.note.length > NOTE_MAX) throw new UserError(`Keep the note under ${NOTE_MAX} characters`)
      out.note = body.note.trim()
    }
    if ('memory' in body) {
      if (body.memory !== null && typeof body.memory !== 'boolean') throw new UserError('memory must be true, false or null')
      out.memory = body.memory as boolean | null
    }
    if ('memoryExcluded' in body) {
      const ids = body.memoryExcluded
      if (!Array.isArray(ids) || !ids.every((x) => typeof x === 'string')) throw new UserError('memoryExcluded must be a list of memory ids')
      out.memoryExcluded = [...new Set(ids as string[])]
    }
    return out
  }

  return (req, res, next) => {
    const url = (req.url ?? '').split('?')[0]!
    const query = new URL(req.url ?? '/', 'http://x').searchParams
    const method = req.method ?? 'GET'
    if (!url.startsWith('/api/')) return next()

    // A tool's refusal (a city it cannot find) and a request the person can fix are answered as theirs; anything else is the server's, and logged.
    const fail = (err: unknown): void => {
      const status = err instanceof UserError ? err.status
        : err instanceof AstroToolError ? 422
          : err instanceof MemoryInputError || err instanceof SyntaxError ? 400
            : 500
      if (status === 500) console.log(`[orrery] ${(err as Error).message}`)
      json(res, status, { error: (err as Error).message || String(err) })
    }

    if (url === '/api/health' && method === 'GET') { void state.health.report().then((h) => json(res, 200, h)); return undefined }
    if (url === '/api/busy' && method === 'GET') return json(res, 200, { readings: readings.busy, casts: state.casting.size, transits: state.transits.busy })

    // --- settings -------------------------------------------------------
    if (url === '/api/profile' && method === 'GET') return json(res, 200, store.getProfile())
    if (url === '/api/profile' && method === 'PUT') {
      void readBody(req).then((body) => json(res, 200, store.setProfile(profilePatch(body)))).catch(fail)
      return undefined
    }
    if (url === '/api/people' && method === 'GET') return json(res, 200, store.listPeople())
    if (url === '/api/people' && method === 'POST') {
      void readBody(req).then(async (body) => {
        // Typed as a sentence ("Jo, born June 8 1960 at 9:45 AM in Pleasanton, CA"): the model reads it, then it is checked like the fields.
        if (typeof body.text === 'string') {
          if (!body.text.trim()) throw new UserError('Type their name, birth date, time and place')
          if (body.text.length > 500) throw new UserError('Keep it under 500 characters')
          let reply: string
          try {
            reply = (await state.write(store.getConfig(), birthRequest(body.text), () => {}, { signal: AbortSignal.timeout(PEOPLE_TIMEOUT_MS) })).text
          } catch (err) {
            throw new UserError(`The model couldn't read those details: ${(err as Error).message}`)
          }
          const read = parseBirth(reply)
          if ('error' in read) throw new UserError(read.error)
          return json(res, 201, store.addPerson(personInput(read.person)))
        }
        return json(res, 201, store.addPerson(personInput(body)))
      }).catch(fail)
      return undefined
    }
    const pm = /^\/api\/people\/([^/]+)$/.exec(url)
    if (pm && method === 'DELETE') {
      store.removePerson(decodeURIComponent(pm[1]!))
      return json(res, 200, { ok: true })
    }
    if (url === '/api/config' && method === 'GET') return json(res, 200, store.getPublicConfig())
    if (url === '/api/config' && method === 'PUT') {
      void readBody(req).then((body) => {
        const patch: Partial<ServerConfig> = {}
        for (const key of ['lmStudioUrl', 'apiToken', 'model', 'preferredModel', 'fastModel', 'reasoning'] as const) {
          const v = str(body[key])
          if (v !== undefined) patch[key] = v.trim()
        }
        if (body.memoryDefault !== undefined) patch.memoryDefault = body.memoryDefault === 'on' ? 'on' : 'off'
        json(res, 200, store.setConfig(patch))
      }).catch(fail)
      return undefined
    }
    // The thinking levels the chosen model takes, for a reading's shape: null when LM Studio can't say.
    if (url === '/api/reasoning' && method === 'GET') {
      void reasoningOptions(store.getConfig()).then((options) => json(res, 200, { options }), () => json(res, 200, { options: null }))
      return undefined
    }
    if (url === '/api/models' && method === 'GET') {
      void listModels(store.getConfig()).then((r) => json(res, 200, r))
      return undefined
    }
    // Which models LM Studio holds in memory: Settings' list, with Eject and Load.
    if (url === '/api/lm-memory' && method === 'GET') {
      void memory.report()
        .then((r) => json(res, 200, { ...r, error: null }))
        .catch((err: Error) => json(res, 200, { models: [], totalBytes: 0, budgetBytes: 0, usedBytes: 0, errors: {}, error: err.message }))
      return undefined
    }
    const memAction = /^\/api\/lm-memory\/(load|eject)$/.exec(url)
    if (memAction && method === 'POST') {
      void readBody(req).then(async (body) => {
        const model = str(body.model)
        if (!model) return json(res, 400, { error: 'Say which model.' })
        try {
          if (memAction[1] === 'eject') await memory.eject(model)
          else await memory.load(model, { force: body.force === true })
        } catch (err) {
          return json(res, err instanceof TooBigError ? 409 : 400, { error: (err as Error).message, tooBig: err instanceof TooBigError })
        }
        json(res, 200, { ...(await memory.report()), error: null })
      }).catch(fail)
      return undefined
    }

    // --- memories -------------------------------------------------------
    if (url === '/api/memories' && method === 'GET') return json(res, 200, memories.list())
    if (url === '/api/memories' && method === 'POST') {
      void readBody(req).then((body) => {
        const { memory, duplicate } = memories.remember(body.text)
        json(res, duplicate ? 200 : 201, memory)
      }).catch(fail)
      return undefined
    }
    const mem = /^\/api\/memories\/([^/]+)$/.exec(url)
    if (mem) {
      const id = decodeURIComponent(mem[1]!)
      if (method === 'DELETE') return memories.forget(id) ? json(res, 200, { ok: true }) : json(res, 404, { error: 'No such memory' })
      if (method === 'PATCH') {
        void readBody(req).then((body) => {
          const updated = memories.update(id, body.text)
          return updated ? json(res, 200, updated) : json(res, 404, { error: 'No such memory' })
        }).catch(fail)
        return undefined
      }
    }

    // --- the card pictures, from tarot-mcp's deck -------------------------
    const pic = /^\/api\/tarot\/([a-z]+-\d{2})\.jpg$/.exec(url)
    if (pic && method === 'GET') {
      // The headers wait for the file to open, so a missing or unreadable one is still answered;
      // a read that fails after that can only cut the response short, and pipeline does, without
      // an unhandled stream error taking the server down.
      const stream = fs.createReadStream(path.join(state.deckDir, `${pic[1]}.jpg`))
      const failed = (err: NodeJS.ErrnoException): void => {
        if (err.code !== 'ENOENT') console.log(`[orrery] card picture ${pic[1]}: ${err.message}`)
        json(res, err.code === 'ENOENT' ? 404 : 500, { error: err.code === 'ENOENT' ? 'No such card' : 'Could not read the card' })
      }
      stream.once('error', failed)
      stream.once('open', () => {
        stream.off('error', failed)
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=604800' })
        pipeline(stream, res, (err) => { if (err && err.code !== 'ERR_STREAM_PREMATURE_CLOSE') console.log(`[orrery] card picture ${pic[1]}: ${err.message}`) })
      })
      return undefined
    }

    // --- castings -------------------------------------------------------
    if (url === '/api/castings' && method === 'GET') return json(res, 200, store.listCastings())
    if (url === '/api/castings' && method === 'POST') {
      void readBody(req).then(async (body) => {
        if (!isKind(body.kind)) throw new UserError(`Unknown kind: ${String(body.kind)}`)
        const frame = framePatch(body)
        const { memoryExcluded = [], note = '', starred = false } = frame
        let { memory = null, style = null, shape = null } = frame
        let birth: Birth | null = null
        if (body.kind === 'open') {
          // The model and the tools, nothing else: no memories, no tone, and of the shape only how hard it thinks.
          if (!note) throw new UserError('Say what you want to ask')
          if (body.birth !== undefined && body.birth !== null) birth = birthInput(body.birth)
          memory = false
          style = null
          shape = shape?.thinking ? { ...DEFAULT_SHAPE, parts: [...DEFAULT_SHAPE.parts], thinking: shape.thinking } : null
        } else if (body.birth !== undefined && body.birth !== null) throw new UserError('Only an open session takes its own birth details')
        if (body.spread !== undefined && !isSpreadId(body.spread)) throw new UserError('spread must be single, three, situation or celtic-cross')
        // Whose chart: absent or 'me' for yours, else a saved person's id.
        let subject: Person | null = null
        if (body.personId !== undefined && body.personId !== null && body.personId !== 'me') {
          subject = typeof body.personId === 'string' ? store.getPerson(body.personId) ?? null : null
          if (!subject) throw new UserError('That person is no longer saved; add them again to cast for them')
        }
        json(res, 201, await cast(body.kind, { memory, memoryExcluded: body.kind === 'open' ? [] : memoryExcluded, style, note, shape, starred }, isSpreadId(body.spread) ? body.spread : undefined, subject, birth))
      }).catch(fail)
      return undefined
    }
    // Many at once, from the list's select mode, each kept a while for Undo. Before the one-casting routes, which would take 'remove' for an id.
    if (url === '/api/castings/remove' && method === 'POST') {
      void readBody(req).then((body) => {
        const ids = idsOf(body)
        if (ids.length > UNDO_MAX) throw new UserError(`At most ${UNDO_MAX} castings at once`)
        for (const id of ids) {
          readings.stop(id)
          for (const f of store.listFollowUps(id)) readings.stop(f.id)
        }
        const kept = store.takeCastings(ids)
        const now = Date.now()
        for (const k of kept) state.deleted.set(k.casting.id as string, { kept: k, at: now })
        for (const [id, d] of state.deleted) if (now - d.at > UNDO_MS) state.deleted.delete(id)
        for (const id of [...state.deleted.keys()].slice(0, Math.max(0, state.deleted.size - UNDO_MAX))) state.deleted.delete(id)
        json(res, 200, { removed: kept.map((k) => k.casting.id) })
      }).catch(fail)
      return undefined
    }
    if (url === '/api/castings/restore' && method === 'POST') {
      void readBody(req).then((body) => {
        const kept = idsOf(body).flatMap((id) => {
          const d = state.deleted.get(id)
          state.deleted.delete(id)
          return d && Date.now() - d.at <= UNDO_MS ? [d.kept] : []
        })
        if (kept.length === 0) throw new UserError('Those castings can no longer be put back', 409)
        json(res, 200, { restored: store.putBackCastings(kept) })
      }).catch(fail)
      return undefined
    }
    const m = /^\/api\/castings\/([^/]+)(?:\/(reading|events|followups|card))?$/.exec(url)
    if (m) {
      const id = decodeURIComponent(m[1]!)
      const sub = m[2]
      const casting = store.getCasting(id)
      if (!casting) return json(res, 404, { error: 'No such casting' })
      // A wheel opened before its popups were written (or whose writing failed) gets them asked for again.
      if (!sub && method === 'GET') { state.transits.ensure(id); return json(res, 200, casting) }
      if (!sub && method === 'PATCH') {
        void readBody(req).then((body) => {
          const patch = framePatch(body)
          if (Object.keys(patch).length === 0) throw new UserError('Nothing to change')
          if (patch.memory !== undefined) store.setCastingMemory(id, patch.memory)
          if (patch.memoryExcluded !== undefined) store.setMemoryExcluded(id, patch.memoryExcluded)
          if (patch.style !== undefined || patch.note !== undefined || patch.shape !== undefined) store.setFrame(id, patch)
          if (patch.starred !== undefined) store.setStarred(id, patch.starred)
          json(res, 200, store.getCasting(id))
        }).catch(fail)
        return undefined
      }
      if (!sub && method === 'DELETE') {
        readings.stop(id)
        for (const f of store.listFollowUps(id)) readings.stop(f.id)
        store.removeCasting(id)
        return json(res, 200, { ok: true })
      }
      if (sub === 'reading' && method === 'POST') {
        const again = query.get('again') === '1'
        if (casting.readingState === 'done' && !again) return json(res, 200, casting)
        if (!readings.writing(id)) {
          const memory = memoryFor(casting)
          store.setMemoriesUsed(id, memory.ids)
          readings.start(id, readingRequest(casting, profileFor(casting), new Date(), memory.lines))
        }
        return json(res, 202, store.getCasting(id))
      }
      if (sub === 'reading' && method === 'DELETE') return json(res, 200, { stopped: readings.stop(id) })
      if (sub === 'events' && method === 'GET') { readings.subscribe(id, res); return undefined }
      if (sub === 'followups' && method === 'GET') return json(res, 200, store.listFollowUps(id))
      // A card pulled beside the reading: dealt now, kept on a follow-up, and read against the reading by the model.
      if (sub === 'card' && method === 'POST') {
        void (async () => {
          const current = store.getCasting(id)!
          if (current.readingState === 'writing' || !current.reading) throw new UserError('Wait for the reading to be written, then pull a card')
          const earlier = store.listFollowUps(id)
          if (pulling.has(id) || earlier.some((x) => x.state === 'writing')) throw new UserError('One answer at a time')
          pulling.add(id)
          try {
            const dealt = await state.tarot('draw_cards', { spread: 'single', reversals: true, question: `A card beside this reading: ${current.title}${current.note ? ` (${current.note})` : ''}` })
            const card = (JSON.parse(dealt) as { cards?: TarotCard[] }).cards?.[0]
            if (!card?.card?.id) throw new Error('The tarot server dealt nothing')
            // Deleted while the card was dealt: nothing to hang it on.
            if (!store.getCasting(id)) { json(res, 404, { error: 'No such casting' }); return }
            const memory = memoryFor(current)
            const followUp = store.addFollowUp(id, `Pulled a card: ${card.card.name}${card.reversed ? ', reversed' : ''}`, memory.ids, card)
            readings.start(followUp.id, followUpRequest(current, earlier, followUp.question, profileFor(current), new Date(), memory.lines, card), answerOf(store, followUp.id))
            store.setRemembered(followUp.id, [])
            json(res, 202, store.getFollowUp(followUp.id))
          } finally {
            pulling.delete(id)
          }
        })().catch(fail)
        return undefined
      }
      if (sub === 'followups' && method === 'POST') {
        void readBody(req).then((body) => {
          const question = (str(body.question) ?? '').trim()
          if (!question) throw new UserError('Ask something first')
          if (question.length > 2000) throw new UserError('Keep the question under 2000 characters')
          const current = store.getCasting(id)!
          if (current.readingState === 'writing' || !current.reading) throw new UserError('Wait for the reading to be written, then ask')
          const earlier = store.listFollowUps(id)
          if (pulling.has(id) || earlier.some((f) => f.state === 'writing')) throw new UserError('One answer at a time')
          const memory = memoryFor(current)
          const followUp = store.addFollowUp(id, question, memory.ids)
          readings.start(followUp.id, followUpRequest(current, earlier, question, profileFor(current), new Date(), memory.lines), answerOf(store, followUp.id))
          // A question about a friend's chart says nothing to remember about you.
          if (memoryOn(current) && !current.subject) void rememberFrom(followUp)
          else store.setRemembered(followUp.id, [])
          json(res, 202, store.getFollowUp(followUp.id))
        }).catch(fail)
        return undefined
      }
    }

    // --- follow-up questions ---------------------------------------------
    const f = /^\/api\/followups\/([^/]+)(?:\/(answer|events))?$/.exec(url)
    if (f) {
      const id = decodeURIComponent(f[1]!)
      const sub = f[2]
      const followUp = store.getFollowUp(id)
      if (!followUp) return json(res, 404, { error: 'No such question' })
      if (!sub && method === 'GET') return json(res, 200, followUp)
      if (!sub && method === 'DELETE') { readings.stop(id); store.removeFollowUp(id); return json(res, 200, { ok: true }) }
      if (sub === 'answer' && method === 'POST') {
        // Ask again: a failed answer, or one cut off, is written afresh with the thread as it was before this question.
        if (followUp.state === 'writing') return json(res, 202, followUp)
        const casting = store.getCasting(followUp.castingId)
        if (!casting) return json(res, 404, { error: 'No such casting' })
        const earlier = store.listFollowUps(casting.id).filter((x) => x.createdAt < followUp.createdAt || (x.createdAt === followUp.createdAt && x.id !== followUp.id && x.id < followUp.id))
        const memory = memoryFor(casting)
        store.setAnswerMemoriesUsed(id, memory.ids)
        readings.start(id, followUpRequest(casting, earlier, followUp.question, profileFor(casting), new Date(), memory.lines, followUp.card), answerOf(store, id))
        return json(res, 202, store.getFollowUp(id))
      }
      if (sub === 'answer' && method === 'DELETE') return json(res, 200, { stopped: readings.stop(id) })
      if (sub === 'events' && method === 'GET') { readings.subscribe(id, res, answerOf(store, id)); return undefined }
    }
    return json(res, 404, { error: 'Not found' })
  }
}

// One state per data dir across Vite's config reloads, so a dev restart
// doesn't start a second astro-mcp or forget a reading in progress.
const shared = globalThis as { __orreryApi?: Map<string, ApiState> }

export default function api(options: ApiOptions = {}): Plugin {
  const states = (shared.__orreryApi ??= new Map())
  const key = path.resolve(options.dir ?? '.data')
  let state = states.get(key)
  if (!state) {
    state = createApiState(options)
    states.set(key, state)
  }
  const middleware = createMiddleware(state)
  return {
    name: 'orrery-api',
    configureServer(server) { server.middlewares.use(middleware) },
    configurePreviewServer(server) { server.middlewares.use(middleware) },
  }
}
