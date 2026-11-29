import { useCallback, useEffect, useState } from 'react'
import { ArrowLeft, CalendarDays, CalendarRange, ChevronRight, Layers, MessagesSquare, Moon, Orbit, PanelLeftOpen, Settings as SettingsIcon, Sparkles, Sun, Sunrise } from 'lucide-react'
import CastingView from './components/CastingView'
import Recent from './components/Recent'
import Settings from './components/Settings'
import Sidebar from './components/Sidebar'
import MemoriesSheet from './components/MemoriesSheet'
import UndoToast, { type Undo } from './components/UndoToast'
import CastSheet from './components/CastSheet'
import Unreachable from './components/Unreachable.tsx'
import useMediaQuery, { WIDE } from './hooks/useMediaQuery.ts'
import { api } from './lib/api.ts'
import type { CastOptions } from './lib/api.ts'
import { noReply } from './lib/reach.ts'
import { DEFAULT_STYLE, isStyleId, type StyleId } from './lib/styles.ts'
import { DEFAULT_SHAPE, listTitle, shapesOf, type ReadingShape, type ShapesByKind, type ThinkingId } from './lib/shape.ts'
import type { Birth } from './components/BirthFields'
import { DEFAULT_SPREAD, isSpreadId, type SpreadId } from './lib/spreads.ts'
import type { Who } from './components/WhoseChart'
import { KIND_LABEL } from './lib/kinds.ts'
import { formatWhen } from './lib/when.ts'
import { castKindIn, castingIdIn, hashFor, wheelIdIn } from './lib/route.ts'
import { KINDS } from './types.ts'
import type { Casting, CastingSummary, Config, Kind, Profile, Person } from './types.ts'

/** The shortcut buttons: what one tap casts, anew each time. */
const SHORTCUTS: { kind: Kind; label: string; hint: string; Icon: typeof Sun }[] = [
  { kind: 'today', label: 'Today', hint: 'Transits now, over the birth chart', Icon: Sun },
  { kind: 'week', label: 'This week', hint: 'The rest of the week, through Sunday', Icon: CalendarDays },
  { kind: 'month', label: 'This month', hint: 'Lunations, stations and ingresses', Icon: CalendarRange },
  { kind: 'year', label: 'Year ahead', hint: 'The slow planets, with their passes', Icon: Orbit },
  { kind: 'moon', label: 'Moon', hint: 'Void windows and lunations, two weeks', Icon: Moon },
  { kind: 'natal', label: 'Birth chart', hint: 'The chart itself, read', Icon: Sunrise },
  { kind: 'card', label: 'Daily card', hint: 'One tarot card for the day', Icon: Sparkles },
  { kind: 'spread', label: 'Card spread', hint: 'Three cards, or the Celtic Cross, for a question', Icon: Layers },
  { kind: 'open', label: 'Open', hint: 'You, the model, and the chart and tarot tools; no brief', Icon: MessagesSquare },
]

const pad = (n: number): string => String(n).padStart(2, '0')
/** Today as a period key, in this device's timezone (the same as the server's). */
const todayKey = (d = new Date()): string => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`

/** How often the home screen asks after readings still being written. */
export const WRITING_POLL_MS = 3000

/** The popup sentences for a transit wheel are written beside the reading; the open casting looks for them this often, this many times. */
export const TRANSIT_POLL_MS = 4000
const TRANSIT_POLLS = 45

/** The history entry this page made for a casting, so Back can be told from an address someone arrived at. */
const ENTRY = { orrery: true }

/** The kind a shortcut straight to casting (#cast/<kind>) names, if it is one. */
const shortcutKind = (hash: string): Kind | null => {
  const kind = castKindIn(hash)
  return kind && (KINDS as string[]).includes(kind) ? kind as Kind : null
}

export default function App() {
  const [profile, setProfile] = useState<Profile | null>(null)
  const [config, setConfig] = useState<Config | null>(null)
  const [recent, setRecent] = useState<CastingSummary[]>([])
  const [current, setCurrent] = useState<Casting | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [memoriesOpen, setMemoriesOpen] = useState(false)
  const [undo, setUndo] = useState<Undo | null>(null)
  const [busy, setBusy] = useState<Kind | null>(null)
  const [error, setError] = useState<string | null>(null)
  // A wide window lists the castings beside the one open; the list can be tucked away, and stays so across visits.
  const wide = useMediaQuery(WIDE)
  const [sidebarOpen, setSidebarOpen] = useState(() => { try { return localStorage.getItem('orrery.sidebar') !== 'closed' } catch { return true } })
  const setSidebar = (open: boolean): void => {
    setSidebarOpen(open)
    try { localStorage.setItem('orrery.sidebar', open ? 'open' : 'closed') } catch { /* a preference, not a record */ }
  }
  const sidebar = wide && sidebarOpen
  // The memory choice a tap casts with: the switch is Settings' default; the memories left out are kept on this device.
  const memoryOn = config?.memoryDefault === 'on'
  const [excluded, setExcluded] = useState<string[]>(() => { try { return JSON.parse(localStorage.getItem('orrery.memoryExcluded') ?? '[]') as string[] } catch { return [] } })
  const setMemoryOn = async (on: boolean): Promise<void> => {
    try { setConfig(await api.saveConfig({ memoryDefault: on ? 'on' : 'off' })) } catch (e) { setError((e as Error).message) }
  }
  const exclude = (ids: string[]): void => {
    setExcluded(ids)
    try { localStorage.setItem('orrery.memoryExcluded', JSON.stringify(ids)) } catch { /* a preference, not a record */ }
  }
  // What the next reading is for, in their words (this visit only), and the kind of reading (kept on this device).
  const [note, setNote] = useState('')
  const [style, setStyleState] = useState<StyleId>(() => { try { const s = localStorage.getItem('orrery.style'); return isStyleId(s) ? s : DEFAULT_STYLE } catch { return DEFAULT_STYLE } })
  const setStyle = (s: StyleId): void => {
    setStyleState(s)
    try { localStorage.setItem('orrery.style', s) } catch { /* a preference, not a record */ }
  }
  // The shape of the next reading, one for each kind, so a short-term day does not shorten a year (kept on this device).
  // A kind not shaped yet starts from the single shape kept before there was one for each.
  const [shapes, setShapesState] = useState<ShapesByKind>(() => {
    try { return shapesOf(JSON.parse(localStorage.getItem('orrery.shapes') ?? 'null'), JSON.parse(localStorage.getItem('orrery.shape') ?? 'null')) } catch { return shapesOf(null, null) }
  })
  const shapeOfKind = (kind: Kind): ReadingShape => shapes[kind] ?? shapes.base
  const setShape = (kind: Kind, s: ReadingShape): void => {
    const next = { ...shapes, [kind]: s }
    setShapesState(next)
    try { localStorage.setItem('orrery.shapes', JSON.stringify(next)) } catch { /* a preference, not a record */ }
  }
  // The thinking levels the chosen model takes, for the shape's Thinking row; null until known or when LM Studio can't say.
  const [thinking, setThinking] = useState<string[] | null>(null)
  // Which spread a card spread is dealt (kept on this device).
  const [spread, setSpreadState] = useState<SpreadId>(() => { try { const v = localStorage.getItem('orrery.spread'); return isSpreadId(v) ? v : DEFAULT_SPREAD } catch { return DEFAULT_SPREAD } })
  const setSpread = (id: SpreadId): void => {
    setSpreadState(id)
    try { localStorage.setItem('orrery.spread', id) } catch { /* a preference, not a record */ }
  }
  // Whose chart the next reading is cast from: yours until someone else is picked, then them until the page reloads.
  const [people, setPeople] = useState<Person[]>([])
  const [whoPicked, setWho] = useState<Who>('me')
  // Someone removed in Settings falls back to you.
  const who: Who = whoPicked === 'me' || people.some((p) => p.id === whoPicked) ? whoPicked : 'me'
  const addPerson = async (text: string): Promise<Person> => {
    const person = await api.addPerson(text)
    setPeople((list) => [...list, person])
    return person
  }
  // An open session's own choices: birth details changed for it alone (null keeps the saved ones), and how hard the model thinks, apart from the guided shape.
  const [birth, setBirth] = useState<Birth | null>(null)
  const [openThinking, setOpenThinking] = useState<ThinkingId>('')
  const openShape: ReadingShape = { ...DEFAULT_SHAPE, parts: [...DEFAULT_SHAPE.parts], thinking: openThinking }
  const pickWho = (next: Who): void => { setWho(next); setBirth(null) }
  const chosenPerson = people.find((p) => p.id === who)
  const birthBase: Birth | undefined = chosenPerson ?? profile ?? undefined
  const saveBirth = async (name: string, details: Birth): Promise<void> => {
    const person = await api.addPersonFields({ name, ...details })
    setPeople((list) => [...list, person])
    pickWho(person.id)
  }
  const openChoice = (): CastOptions => ({ note: note.trim(), shape: openShape, ...(who === 'me' ? {} : { personId: who }), ...(birth ? { birth } : {}) })
  const choice = (kind: Kind): CastOptions => {
    const shape = shapeOfKind(kind)
    return who === 'me'
      ? { memory: memoryOn, memoryExcluded: memoryOn ? excluded : [], style, shape, note: note.trim(), spread }
      : { memory: false, memoryExcluded: [], style, shape, note: note.trim(), spread, personId: who }
  }
  // The day's card, once drawn, is opened rather than drawn again.
  const todaysCard = recent.find((c) => c.kind === 'card' && c.period === todayKey())
  // A tile opens the popup for these choices; the cast waits for its button.
  // A shortcut straight to casting (#cast/<kind>) opens it from the first render.
  const [pending, setPending] = useState<Kind | null>(() => shortcutKind(window.location.hash))
  const closeSheet = useCallback(() => setPending(null), [setPending])

  const refreshRecent = useCallback(() => { api.castings().then(setRecent).catch(() => { /* the list is a convenience */ }) }, [])

  /** Show a casting, with a history entry so Back comes home; from a casting (a recast) the entry is rewritten instead. */
  const show = useCallback((casting: Casting) => {
    setCurrent(casting)
    const target = hashFor(casting.id)
    if (window.location.hash === target) return
    if (castingIdIn(window.location.hash)) window.history.replaceState(ENTRY, '', target)
    else window.history.pushState(ENTRY, '', target)
  }, [])

  /** Back to the shortcuts: through history when this page made the entry, so the arrow and the browser's Back agree. */
  const home = useCallback(() => {
    if ((window.history.state as typeof ENTRY | null)?.orrery) { window.history.back(); return }
    window.history.replaceState(null, '', window.location.pathname + window.location.search)
    setCurrent(null)
    refreshRecent()
  }, [refreshRecent])

  /** Open the casting the address names, if any; an address for one that is gone is cleared. */
  const openAddressed = useCallback(() => {
    const id = castingIdIn(window.location.hash)
    if (!id) return
    api.casting(id).then(setCurrent).catch(() => {
      window.history.replaceState(null, '', window.location.pathname + window.location.search)
      setCurrent(null)
    })
  }, [])

  /** What the home screen needs; fetched again when the server comes back into reach after a launch it missed. A server out of reach is said once, by the strip, not here. */
  const load = useCallback(() => {
    const quiet = (e: Error) => { if (!noReply(e)) setError(e.message) }
    api.profile().then(setProfile).catch(quiet)
    api.people().then(setPeople).catch(quiet)
    api.config().then(setConfig).catch(quiet)
    refreshRecent()
  }, [refreshRecent])

  useEffect(() => {
    load()
    openAddressed()
    // A shortcut straight to casting has opened the popup; the address is cleared so a reload does not reopen it.
    if (shortcutKind(window.location.hash)) window.history.replaceState(null, '', window.location.pathname + window.location.search)
    // The browser's Back or Forward: go where the address now says. A wheel over the open casting is Root's, not a move.
    const onPop = () => {
      if (wheelIdIn(window.location.hash)) return
      if (castingIdIn(window.location.hash)) openAddressed()
      else { setCurrent(null); refreshRecent() }
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [load, openAddressed, refreshRecent])

  // Which thinking levels the chosen model takes, asked again when the model changes.
  const model = config?.model
  useEffect(() => {
    if (!model) return
    api.reasoning().then((r) => setThinking(r.options)).catch(() => setThinking(null))
  }, [model])

  // Readings go on being written on the server after a Back; the home screen keeps their state fresh while any are.
  const writing = recent.filter((c) => c.readingState === 'writing')
  useEffect(() => {
    if (current || writing.length === 0) return undefined
    const timer = window.setInterval(refreshRecent, WRITING_POLL_MS)
    return () => window.clearInterval(timer)
  }, [current, writing.length, refreshRecent])

  // A tap casts anew, with the memory choice made beforehand, and starts its reading straight away; the earlier castings of the kind stay.
  const cast = useCallback(async (kind: Kind, options: CastOptions) => {
    setBusy(kind)
    setError(null)
    try {
      let casting = await api.cast(kind, options)
      if (casting.readingState === 'none') casting = await api.startReading(casting.id)
      show(casting)
      refreshRecent()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(null)
    }
  }, [refreshRecent, show])

  const open = async (id: string): Promise<void> => {
    try { show(await api.casting(id)) } catch (e) { setError((e as Error).message) }
  }

  const write = async (again: boolean): Promise<void> => {
    if (!current) return
    try { setCurrent(await api.startReading(current.id, again)); refreshRecent() } catch (e) { setError((e as Error).message) }
  }

  const stop = async (): Promise<void> => {
    if (!current) return
    await api.stopReading(current.id).catch(() => { /* already finished */ })
    setCurrent(await api.casting(current.id).catch(() => current))
    refreshRecent()
  }

  const updateCasting = async (patch: CastOptions): Promise<void> => {
    if (!current) return
    try { setCurrent(await api.updateCasting(current.id, patch)) } catch (e) { setError((e as Error).message) }
  }

  const remove = async (): Promise<void> => {
    if (!current) return
    await api.remove(current.id).catch(() => { /* already gone */ })
    home()
  }

  /** From the sidebar: a casting goes, and the view with it when it was the one open. */
  const removeOne = async (id: string): Promise<void> => {
    await api.remove(id).catch(() => { /* already gone */ })
    if (current?.id === id) home(); else refreshRecent()
  }

  const closeUndo = useCallback(() => setUndo(null), [])

  /** From select mode: many go at once, and the view with them when the open one was among them; an Undo puts them back. */
  const removeMany = async (ids: string[]): Promise<void> => {
    try {
      const { removed } = await api.removeMany(ids)
      if (current && removed.includes(current.id)) home(); else refreshRecent()
      const n = removed.length
      setUndo({
        id: Date.now(),
        text: `${n} ${n === 1 ? 'casting' : 'castings'} deleted`,
        undo: () => api.restoreMany(removed).then(refreshRecent, (e: Error) => setError(e.message)),
      })
    } catch (e) { setError((e as Error).message); throw e }
  }

  const star = async (id: string, starred: boolean): Promise<void> => {
    try {
      const c = await api.updateCasting(id, { starred })
      setCurrent((cur) => (cur?.id === id ? { ...cur, starred: c.starred } : cur))
      refreshRecent()
    } catch (e) { setError((e as Error).message) }
  }

  // A transit wheel's popups arrive a little after the cast: look for them, and keep only them, so a reading mid-stream is not disturbed.
  const transitId = current?.kind === 'today' && current.transitReadings === null ? current.id : null
  useEffect(() => {
    if (!transitId) return undefined
    let left = TRANSIT_POLLS
    const timer = window.setInterval(() => {
      api.casting(transitId).then((c) => {
        if (c.transitReadings !== null || --left <= 0) window.clearInterval(timer)
        if (c.transitReadings !== null) setCurrent((cur) => (cur?.id === c.id ? { ...cur, transitReadings: c.transitReadings } : cur))
      }).catch(() => { /* next look */ })
    }, TRANSIT_POLL_MS)
    return () => window.clearInterval(timer)
  }, [transitId])

  // The reading was written (or failed) on the server: fetch the kept copy, so a reopen shows it without the stream.
  const settled = useCallback((id: string) => {
    api.casting(id).then((c) => { setCurrent((cur) => (cur?.id === c.id ? c : cur)); refreshRecent() }).catch(() => { /* next open */ })
  }, [refreshRecent])

  return (
    <div className={`app${sidebar ? ' with-sidebar' : ''}`}>
      {sidebar && (
        <Sidebar
          castings={recent}
          activeId={current?.id ?? null}
          busy={busy}
          onOpen={(id) => void open(id)}
          onCast={setPending}
          onStar={(id, starred) => void star(id, starred)}
          onRemove={(id) => void removeOne(id)}
          onDeleteMany={removeMany}
          onSettings={() => setSettingsOpen(true)}
          onCollapse={() => setSidebar(false)}
        />
      )}
      <div className="main">
      <Unreachable app="Orrery" onBack={load} />
      <header className="app-header">
        <span className="app-header-side">
          {wide && !sidebarOpen && (
            <button type="button" className="icon-btn" aria-label="Show the castings" onClick={() => setSidebar(true)}><PanelLeftOpen size={20} aria-hidden="true" /></button>
          )}
          {current && <button type="button" className="icon-btn" aria-label="Back" onClick={home}><ArrowLeft size={20} aria-hidden="true" /></button>}
        </span>
        <div className="app-title">
          <h1>Orrery</h1>
          {profile && <span className="app-sub">{profile.name} · {profile.dateTime.slice(0, 10)} · {profile.city}</span>}
        </div>
        <span className="app-header-side end">
          {!sidebar && <button type="button" className="icon-btn" aria-label="Settings" onClick={() => setSettingsOpen(true)}><SettingsIcon size={19} aria-hidden="true" /></button>}
        </span>
      </header>

      <main className="scroll">
        {error && <p className="error-card" role="alert">{error}</p>}
        {current ? (
          <CastingView
            casting={current}
            memoryDefault={config?.memoryDefault === 'on'}
            thinking={thinking}
            onMemory={(m) => void updateCasting({ memory: m })}
            onExclude={(ids) => void updateCasting({ memoryExcluded: ids })}
            onFrame={(frame) => void updateCasting(frame)}
            onMemories={() => setMemoriesOpen(true)}
            onWrite={(again) => void write(again)}
            onStop={() => void stop()}
            onRecast={(style) => void cast(current.kind, { memory: current.memory, memoryExcluded: current.memoryExcluded, style: style ?? current.style, shape: current.shape, note: current.note, spread, ...(current.subject ? { personId: current.subject.id } : {}) })}
            onDelete={() => void remove()}
            onSettled={settled}
          />
        ) : (
          <>
            {config && !config.model && (
              <p className="error-card">No model chosen yet. <button type="button" className="link" onClick={() => setSettingsOpen(true)}>Pick one in Settings</button> so readings can be written.</p>
            )}
            {writing.length > 0 && (
              <section className="writing-now" aria-label="Readings being written">
                {writing.map((c) => (
                  <button key={c.id} type="button" className="writing-row" onClick={() => void open(c.id)}>
                    <span className="pulse" aria-hidden="true" />
                    <span className="writing-text"><b>{KIND_LABEL[c.kind]}</b> · {listTitle(c)}</span>
                    <span className="writing-state">Writing{c.written.startedAt ? ` since ${formatWhen(c.written.startedAt)}` : ''}…</span>
                    <ChevronRight size={16} aria-hidden="true" />
                  </button>
                ))}
              </section>
            )}
            <div className="shortcuts" role="list">
              {SHORTCUTS.map(({ kind, label, hint, Icon }) => {
                const drawn = kind === 'card' ? todaysCard : undefined
                return (
                  <button key={kind} type="button" role="listitem" className={`shortcut${kind === 'open' ? ' shortcut-open' : ''}${busy === kind ? ' busy' : ''}${drawn ? ' drawn' : ''}`} disabled={busy !== null} onClick={() => (drawn ? void open(drawn.id) : setPending(kind))}>
                    <Icon size={22} aria-hidden="true" />
                    <span className="shortcut-label">{busy === kind ? 'Casting…' : label}</span>
                    <span className="shortcut-hint">{drawn ? 'Drawn today · tap to open' : hint}</span>
                  </button>
                )
              })}
            </div>
            {!sidebar && <Recent castings={recent.filter((c) => c.readingState !== 'writing')} onOpen={(id) => void open(id)} onDeleteMany={removeMany} />}
          </>
        )}
      </main>
      </div>

      {pending && config && (
        <CastSheet
          kind={pending}
          note={note}
          style={style}
          shape={pending === 'open' ? openShape : shapeOfKind(pending)}
          thinking={thinking}
          spread={spread}
          me={profile?.name ?? ''}
          people={people}
          who={who}
          onWho={pickWho}
          onAddPerson={addPerson}
          memoryOn={memoryOn}
          excluded={excluded}
          busy={busy !== null}
          onNote={setNote}
          onStyle={setStyle}
          onShape={pending === 'open' ? (s) => setOpenThinking(s.thinking) : (s) => setShape(pending, s)}
          onSpread={setSpread}
          onMemory={(on) => void setMemoryOn(on)}
          onExclude={exclude}
          onManage={() => setMemoriesOpen(true)}
          birthBase={birthBase}
          birth={birth}
          onBirth={setBirth}
          onSaveBirth={saveBirth}
          onCast={() => {
            const kind = pending
            setPending(null)
            // An open session's message is sent, so it is not left in the box for the next one.
            if (kind === 'open') { void cast(kind, openChoice()); setNote(''); setBirth(null) } else void cast(kind, choice(kind))
          }}
          onClose={closeSheet}
        />
      )}
      {settingsOpen && profile && config && (
        <Settings
          profile={profile}
          config={config}
          people={people}
          onRemovePerson={(id) => api.removePerson(id).then(() => setPeople((list) => list.filter((p) => p.id !== id)))}
          onSaved={(p, c) => { setProfile(p); setConfig(c); setSettingsOpen(false) }}
          onClose={() => setSettingsOpen(false)}
          onMemories={() => setMemoriesOpen(true)}
        />
      )}
      {memoriesOpen && <MemoriesSheet onClose={() => setMemoriesOpen(false)} />}
      {undo && <UndoToast key={undo.id} undo={undo} onDone={closeUndo} />}
    </div>
  )
}
