import { Fragment, lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { db } from './db/db'
import type { Habit, List, Tag, Task } from './db/types'
import type { View } from './lib/view'
import { localDateKey, startOfDayOffset, startOfToday } from './lib/dates'
import { sortCompleted, sortPending, TASK_SORT_OPTIONS, type TaskSortMode } from './lib/taskSort'
import { levelFromXp, STAT_XP_BASE } from './lib/level'
import { SortMenu } from './components/ui/SortMenu'
import { FilterMenu } from './components/ui/FilterMenu'
import { createTask, reorderTasks } from './db/repo/tasks'
import { markOverdueNoticeShown } from './db/repo/progress'
import { NO_DAY_SECTION } from './db/repo/daySections'
import { getOrCreateTag } from './db/repo/tags'
import { emitConfigOpened, onCompletion, onConfigOpened, onOpenHabit, onOpenStudy } from './lib/events'
import { MISSIONS_ENABLED } from './lib/features'
import type { QuickParseResult } from './lib/quickParse'
import { playCompletion, playLevelUp } from './lib/sound'
import { applyBackgroundContrast } from './lib/bgContrast'
import { applyFontScale, applyTheme, resolveDark } from './lib/theme'
import { useProfile } from './lib/useProfile'
import { useSettings } from './lib/useSettings'
import { useSelection } from './lib/selection'
import { useBulkMove } from './lib/bulkMove'
import { startReminderScheduler } from './services/reminderScheduler'
import { onSync, startAutoSync } from './services/sync'
import { startPushHeartbeat } from './services/webPush'
import { Sidebar } from './components/layout/Sidebar'
import { QuickAdd } from './components/tasks/QuickAdd'
import { TaskSearch } from './components/tasks/TaskSearch'
import { BulkTaskMenu } from './components/tasks/BulkTaskMenu'
import { TaskSection } from './components/tasks/TaskSection'
import { DayMoments } from './components/tasks/DayMoments'
import { TaskDetail, TaskDetailContent } from './components/tasks/TaskDetail'
import { OverdueDailyPopup } from './components/tasks/OverdueDailyPopup'
import { useIsDesktop } from './lib/useMediaQuery'
import { useBlurredBackground } from './lib/useBlurredBackground'
import { TodayBackground } from './components/layout/TodayBackground'
import { ListModal } from './components/lists/ListModal'
import { TagModal } from './components/tags/TagModal'
import { LevelUpToast } from './components/rpg/LevelUpToast'
import { useXpGain } from './components/rpg/PlayerCard'
import { SettingsModal } from './components/settings/SettingsModal'
import { AccountModal } from './components/account/AccountModal'
import { ToastStack } from './components/ui/ToastStack'
import { StudyView } from './components/study/StudyView'
import { MiniTimer } from './components/study/MiniTimer'
import { CalendarView } from './components/calendar/CalendarView'
import { QuestsView } from './components/quests/QuestsView'
import { WeeklyQuestBanner } from './components/quests/WeeklyQuestBanner'
import { MainQuestCard } from './components/quests/MainQuestCard'
import { grantDueMainQuestRewards } from './db/repo/mainQuests'
import { IdeasView } from './components/ideas/IdeasView'
import { HabitsView } from './components/habits/HabitsView'
import { HabitsDoneToday, PendingHabits, useTodayHabits } from './components/habits/HabitsToday'
import { HabitDetailContent } from './components/habits/HabitDetailSheet'
import { Sheet } from './components/ui/Sheet'
import { CheckSquareIcon, FlameIcon } from './components/ui/icons'
import { pomodoro } from './services/pomodoro'
import { t } from './lib/i18n'

// Recharts es pesado: se carga solo al entrar a Estadísticas.
const StatsView = lazy(() => import('./components/stats/StatsView'))

type ListModalState = { mode: 'closed' } | { mode: 'new' } | { mode: 'edit'; listId: string }

/**
 * Día (YYYY-MM-DD) en que ya se mostró el aviso de vencidas en ESTE dispositivo.
 * Se conserva solo para migrar el estado heredado: la fuente de verdad ahora es
 * `profile.overdueNoticeDay`, que sí se sincroniza entre dispositivos.
 */
const OVERDUE_NOTICE_KEY = 'quest-overdue-notice-day'

/** Listas ocultas del resultado en la pestaña "Todas" (preferencia local). */
const HIDDEN_LISTS_KEY = 'quest-all-hidden-lists'
/** Clave del filtro para las tareas sin lista. */
const NO_LIST = '__nolist__'

/** Normaliza para buscar sin distinguir mayúsculas ni acentos. */
const normalizeSearch = (s: string) => s.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase()

// Trazos de cada vista (mismos que en el sidebar) para el icono del header.
const HEADER_ICON_PATHS: Partial<Record<View['kind'], React.ReactNode>> = {
  today: (
    <>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2m0 16v2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4M2 12h2m16 0h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
    </>
  ),
  quests: (
    <path d="M4 22V4a1 1 0 0 1 .4-.8A6 6 0 0 1 8 2c3 0 5 2 8 2a6 6 0 0 0 3-.8V14a6 6 0 0 1-3 .8c-3 0-5-2-8-2a6 6 0 0 0-4 1.2" />
  ),
  habits: (
    <path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 0 0 2.5 2.5z" />
  ),
  ideas: (
    <>
      <rect x="9" y="3" width="6" height="5" rx="1" />
      <rect x="3" y="16" width="6" height="5" rx="1" />
      <rect x="15" y="16" width="6" height="5" rx="1" />
      <path d="M12 8v4M6 16v-2a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v2" />
    </>
  ),
  upcoming: (
    <>
      <rect x="3" y="4" width="18" height="18" rx="2" />
      <path d="M16 2v4M8 2v4M3 10h18" />
    </>
  ),
  calendar: (
    <>
      <rect x="3" y="4" width="18" height="18" rx="2" />
      <path d="M16 2v4M8 2v4M3 10h18" />
      <path d="M8 14h.01M12 14h.01M16 14h.01M8 18h.01M12 18h.01" />
    </>
  ),
  all: (
    <>
      <path d="M22 12h-6l-2 3h-4l-2-3H2" />
      <path d="M5.5 5.1 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.5-6.9A2 2 0 0 0 16.7 4H7.3a2 2 0 0 0-1.8 1.1z" />
    </>
  ),
  study: (
    <>
      <circle cx="12" cy="13" r="8" />
      <path d="M12 9v4l2.5 2.5M9 2h6" />
    </>
  ),
  stats: <path d="M3 3v18h18M8 17V9m5 8V5m5 12v-6" />,
}

/** Icono de la vista actual en el header (mismo lenguaje visual que el sidebar). */
function HeaderViewIcon({ kind }: { kind: View['kind'] }) {
  const paths = HEADER_ICON_PATHS[kind]
  if (!paths) return null
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="size-6 shrink-0 text-accent-400 lg:size-7" aria-hidden="true">
      {paths}
    </svg>
  )
}

export default function App() {
  const [view, setView] = useState<View>({ kind: 'today' })
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [detailId, setDetailId] = useState<string | null>(null)
  // Criterio de orden de las tareas, recordado entre sesiones.
  const [taskSort, setTaskSort] = useState<TaskSortMode>(
    () => (localStorage.getItem('quest-task-sort') as TaskSortMode) || 'agenda',
  )
  function changeTaskSort(mode: TaskSortMode) {
    setTaskSort(mode)
    localStorage.setItem('quest-task-sort', mode)
  }
  // Arrastrar una tarea fija su posición: el criterio pasa a ser manual.
  async function handleTaskReorder(ids: string[]) {
    await reorderTasks(ids)
    if (taskSort !== 'manual') changeTaskSort('manual')
  }
  // Pestaña "Todas": listas quitadas del resultado, recordadas entre sesiones.
  const [hiddenLists, setHiddenLists] = useState<Set<string>>(() => {
    try {
      const raw = localStorage.getItem(HIDDEN_LISTS_KEY)
      return new Set(raw ? (JSON.parse(raw) as string[]) : [])
    } catch {
      return new Set()
    }
  })
  function changeHiddenLists(next: Set<string>) {
    setHiddenLists(next)
    localStorage.setItem(HIDDEN_LISTS_KEY, JSON.stringify([...next]))
  }
  // Pestaña "Todas": texto del buscador, filtra las tareas por su título en vivo.
  const [allSearch, setAllSearch] = useState('')

  // Solo un panel de configuración a la vez: al abrir el detalle de tarea se
  // avisa (cierra hojas de hábito) y viceversa.
  useEffect(() => {
    if (detailId) emitConfigOpened('task-detail')
  }, [detailId])
  useEffect(
    () =>
      onConfigOpened((d) => {
        if (d.source !== 'task-detail') setDetailId(null)
      }),
    [],
  )
  // Detalle de hábito: vive aquí (como el de tarea) para que el panel lateral
  // empuje el contenido y no oscurezca la pantalla. Lo abren las tarjetas vía evento.
  const [habitDetailId, setHabitDetailId] = useState<string | null>(null)
  useEffect(() => onOpenHabit((id) => setHabitDetailId(id)), [])
  useEffect(() => {
    if (habitDetailId) emitConfigOpened('habit-detail')
  }, [habitDetailId])
  useEffect(
    () =>
      onConfigOpened((d) => {
        if (d.source !== 'habit-detail') setHabitDetailId(null)
      }),
    [],
  )
  // Iniciar un pomodoro desde una tarea/hábito abre la vista Estudio en pantalla completa.
  useEffect(() => onOpenStudy(() => setView({ kind: 'study' })), [])
  const [listModal, setListModal] = useState<ListModalState>({ mode: 'closed' })
  const [editTagId, setEditTagId] = useState<string | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [accountOpen, setAccountOpen] = useState(false)
  const [levelUp, setLevelUp] = useState<number | null>(null)

  const settings = useSettings()
  // Selección múltiple: arrastrar una fila marcada mueve todas las marcadas.
  const selection = useSelection()
  const bulk = useBulkMove()
  const { level, intoLevel, needed, streak } = useProfile()
  const isDesktop = useIsDesktop()
  // Destello del XP recién ganado en la mini-barra del encabezado (móvil).
  const xpGain = useXpGain()
  // Hábitos que tocan hoy sin cumplir (incluye los que "lingerean" tras
  // completarse): cuentan para que la sección "Hoy" no se vea vacía.
  const { pendingHabits } = useTodayHabits()
  const headerPct = Math.min(100, Math.round((intoLevel / needed) * 100))
  const headerGainPct = xpGain ? Math.min(headerPct, Math.round((xpGain.xp / needed) * 100)) : 0

  // Servicios de fondo: recordatorios y sincronización (si está configurada).
  useEffect(() => {
    startReminderScheduler()
    startAutoSync()
    // Latido de push: mientras la app esté abierta, el servidor no manda avisos
    // a este dispositivo (los da el scheduler de arriba) y así no se duplican.
    startPushHeartbeat()
  }, [])

  // Al cambiar de pestaña: volver al inicio, cerrar el detalle de tarea que
  // hubiera quedado abierto (en escritorio persistía entre pestañas) y soltar
  // la selección, que dejaría de verse pero seguiría viajando en los arrastres.
  const clearSelection = selection.clear
  useEffect(() => {
    window.scrollTo(0, 0)
    setDetailId(null)
    clearSelection()
    setAllSearch('')
  }, [view, clearSelection])

  // Fondo personalizado pre-difuminado (bitmap estático: no cuesta nada componerlo).
  // `undefined` mientras la consulta resuelve; `null` = resuelta sin imagen.
  // Distinguirlos evita que el video por defecto parpadee un frame para quien
  // sí tiene imagen propia (que aún no ha bajado de IndexedDB).
  const bgBlobRaw = useLiveQuery(async () => (await db.appMedia.get('bg'))?.blob ?? null, [])
  const bgBlob = bgBlobRaw ?? null
  const { url: bgUrl, lum: bgLum } = useBlurredBackground(bgBlob, settings.bgBlur)

  // Tema, acento y tinte del cristal globales e instantáneos (spec §10). El
  // contraste del fondo va en el mismo efecto: depende del tema resuelto, así
  // que debe recalcularse también cuando el sistema cambia de claro a oscuro.
  useEffect(() => {
    const apply = () => {
      applyTheme(settings.theme, settings.accentColor, settings.glassTint)
      applyFontScale(settings.fontScale)
      applyBackgroundContrast(bgLum, resolveDark(settings.theme))
    }
    apply()
    if (settings.theme !== 'system') return
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    mq.addEventListener('change', apply)
    return () => mq.removeEventListener('change', apply)
  }, [settings.theme, settings.accentColor, settings.glassTint, settings.fontScale, bgLum])

  // Recompensa inmediata: sonido, vibración y celebración de level-up (spec §7).
  useEffect(
    () =>
      onCompletion((d) => {
        if (settings.soundEnabled) {
          if (d.leveledUp) playLevelUp(settings.soundVolume)
          else playCompletion(settings.completionSound, settings.soundVolume)
        }
        if (d.leveledUp) {
          setLevelUp(d.newLevel)
          navigator.vibrate?.([30, 40, 80])
        }
      }),
    [settings],
  )

  const listsRaw = useLiveQuery(() => db.lists.orderBy('order').toArray(), [])
  const tasksRaw = useLiveQuery(() => db.tasks.toArray(), [])
  const tagsRaw = useLiveQuery(() => db.tags.orderBy('name').toArray(), [])
  const daySectionsRaw = useLiveQuery(() => db.daySections.orderBy('order').toArray(), [])
  const lists = useMemo(() => listsRaw ?? [], [listsRaw])
  const tasks = useMemo(() => tasksRaw ?? [], [tasksRaw])
  const tags = useMemo(() => tagsRaw ?? [], [tagsRaw])
  const daySections = useMemo(() => daySectionsRaw ?? [], [daySectionsRaw])
  const daySectionIds = useMemo(() => new Set(daySections.map((s) => s.id)), [daySections])

  const listsById = useMemo(() => new Map(lists.map((l) => [l.id, l])), [lists])
  const tagsById = useMemo(() => new Map(tags.map((t) => [t.id, t])), [tags])

  // Si la lista/etiqueta activa se elimina, vuelve a "Hoy".
  useEffect(() => {
    if (view.kind === 'list' && listsRaw !== undefined && !listsById.has(view.listId)) {
      setView({ kind: 'today' })
    }
    if (view.kind === 'tag' && tagsRaw !== undefined && !tagsById.has(view.tagId)) {
      setView({ kind: 'today' })
    }
  }, [view, listsRaw, tagsRaw, listsById, tagsById])

  // Caja del cristal del lienzo, publicada como variables CSS. Va fijo a la
  // ventana para que su esquina redonda no se despegue de la cabecera al hacer
  // scroll, así que necesita saber a qué altura acaba ella (crece y encoge con
  // las barras de progreso, el aviso de atrasadas y el safe-area) y dónde
  // empieza y acaba la columna (se estrecha al abrir un panel de detalle).
  const headerRef = useRef<HTMLElement>(null)
  const columnRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const header = headerRef.current
    const column = columnRef.current
    if (!header || !column) return
    const root = document.documentElement
    const publish = () => {
      root.style.setProperty('--header-h', `${header.offsetHeight}px`)
      const box = column.getBoundingClientRect()
      root.style.setProperty('--canvas-left', `${box.left}px`)
      root.style.setProperty('--canvas-right', `${window.innerWidth - box.right}px`)
    }
    publish()
    const ro = new ResizeObserver(publish)
    ro.observe(header)
    ro.observe(column)
    return () => ro.disconnect()
  }, [])

  const sod = startOfToday()
  const tomorrow = startOfDayOffset(1)
  const pending = tasks.filter((t) => !t.completed)

  // Las tareas recién completadas se quedan unos segundos visibles en su lista
  // antes de bajar a Completadas (derivado en render, como los hábitos: un
  // efecto desmontaría la fila un frame y cortaría la transición).
  const [taskLinger, setTaskLinger] = useState<Set<string>>(new Set())
  const prevCompletedIds = useRef<Set<string> | null>(null)
  if (tasksRaw !== undefined) {
    const completedIds = new Set(tasks.filter((t) => t.completed).map((t) => t.id))
    if (prevCompletedIds.current === null) {
      prevCompletedIds.current = completedIds
    } else {
      const newly = [...completedIds].filter((id) => !prevCompletedIds.current!.has(id))
      prevCompletedIds.current = completedIds
      if (newly.length > 0) setTaskLinger((s) => new Set([...s, ...newly]))
    }
  }
  useEffect(() => {
    if (taskLinger.size === 0) return
    const t = setTimeout(() => setTaskLinger(new Set()), 2600)
    return () => clearTimeout(t)
  }, [taskLinger])
  // Para las listas en pantalla: las que "lingerean" siguen entre las pendientes.
  const displayPending = tasks.filter((t) => !t.completed || taskLinger.has(t.id))

  // Aviso diario de vencidas: al entrar a Hoy, una sola vez por día y nunca
  // antes de las 6am. Si no hay vencidas no se muestra ni se marca el día, así
  // el aviso sigue disponible si alguna vence más tarde.
  const [overdueNotice, setOverdueNotice] = useState<Task[] | null>(null)
  const overdueNoticeShown = useRef(false)
  // No decidimos hasta que la primera sincronización asiente: así trabajamos con
  // las tareas y el flag `overdueNoticeDay` ya bajados de otros dispositivos
  // (evita mostrar vencidas que otro dispositivo ya movió o el aviso ya visto).
  // Con timeout de reserva para no bloquearlo si no hay red.
  const [syncSettled, setSyncSettled] = useState(false)
  useEffect(() => {
    const off = onSync((s) => {
      if (s === 'done' || s === 'error') setSyncSettled(true)
    })
    const t = setTimeout(() => setSyncSettled(true), 8000)
    return () => {
      off()
      clearTimeout(t)
    }
  }, [])
  useEffect(() => {
    if (overdueNoticeShown.current || view.kind !== 'today' || tasksRaw === undefined) return
    if (new Date().getHours() < 6) return
    if (!syncSettled) return
    const day = localDateKey()
    // Decidir marca el día para siempre, así que la lista se lee de la base de
    // datos EN ESTE INSTANTE en vez de las consultas vivas: éstas pueden ir un
    // paso por detrás de la bajada recién terminada, y con la foto vieja salían
    // vencidas ya organizadas —o borradas— en el otro dispositivo.
    overdueNoticeShown.current = true
    void (async () => {
      // Ya mostrado hoy (en este o en otro dispositivo). Migra el flag heredado
      // de localStorage al perfil sincronizado la primera vez tras actualizar.
      const saved = await db.profile.get('me')
      if (saved?.overdueNoticeDay === day) return
      if (localStorage.getItem(OVERDUE_NOTICE_KEY) === day) {
        await markOverdueNoticeShown(day)
        return
      }
      const all = await db.tasks.toArray()
      const overdue = all.filter((t) => !t.completed && t.dueAt !== null && t.dueAt < sod)
      if (overdue.length === 0) {
        // Sin vencidas no se marca el día: el aviso sigue disponible si alguna
        // vence más tarde.
        overdueNoticeShown.current = false
        return
      }
      localStorage.setItem(OVERDUE_NOTICE_KEY, day)
      await markOverdueNoticeShown(day)
      // Las más recientes primero: ayer arriba, lo más antiguo al final.
      setOverdueNotice([...overdue].sort((a, b) => b.dueAt! - a.dueAt!))
    })()
  }, [view.kind, tasksRaw, sod, syncSettled])
  // Al salir de Hoy el aviso se retira (no reaparece: ya está marcado el día).
  useEffect(() => {
    if (view.kind !== 'today') setOverdueNotice(null)
  }, [view.kind])

  // Recompensa de la main quest semanal: al entrar a Hoy (y al cambiar el día)
  // se entrega el XP de toda main quest completada cuya semana ya cerró. Se
  // espera a que asiente la sincronización, por si otro dispositivo ya la premió.
  useEffect(() => {
    if (view.kind !== 'today' || !syncSettled) return
    void grantDueMainQuestRewards()
  }, [view.kind, syncSettled, sod])

  const counts = useMemo(() => {
    const byList: Record<string, number> = {}
    const byTag: Record<string, number> = {}
    for (const t of pending) {
      if (t.listId) byList[t.listId] = (byList[t.listId] ?? 0) + 1
      for (const tagId of t.tagIds) byTag[tagId] = (byTag[tagId] ?? 0) + 1
    }
    return {
      today: pending.filter((t) => t.dueAt !== null && t.dueAt >= sod && t.dueAt < tomorrow).length,
      upcoming: pending.filter((t) => t.dueAt !== null && t.dueAt >= tomorrow).length,
      all: pending.length,
      byList,
      byTag,
    }
  }, [pending, sod, tomorrow])

  const currentList: List | undefined = view.kind === 'list' ? listsById.get(view.listId) : undefined
  const currentTag: Tag | undefined = view.kind === 'tag' ? tagsById.get(view.tagId) : undefined
  const isTaskView = ['today', 'upcoming', 'all', 'list', 'tag'].includes(view.kind)
  // Escritorio: el área principal se centra (mx-auto en los contenedores) con un
  // tope de ~1280px, de modo que el espacio libre queda repartido a ambos lados
  // en vez de acumularse a la derecha. En móvil/tablet el w-full manda igual.
  const contentMax = 'max-w-7xl'

  // Nombres detectables en la captura rápida; dentro de una lista se excluye la
  // propia (sugerir la lista en la que ya estás no aporta nada).
  const quickAddLists = useMemo(
    () =>
      lists
        .filter((l) => !(view.kind === 'list' && l.id === view.listId))
        .map((l) => ({ id: l.id, name: l.name })),
    [lists, view],
  )

  async function handleQuickAdd(parsed: QuickParseResult) {
    // Etiquetas detectadas en el texto (#tag) + la de la vista actual.
    const tagIds = view.kind === 'tag' ? [view.tagId] : []
    for (const name of parsed.tagNames) tagIds.push(await getOrCreateTag(name))
    await createTask({
      title: parsed.title,
      // La lista sugerida por el texto sólo llega aquí si el usuario la aceptó.
      listId: parsed.listId ?? (view.kind === 'list' ? view.listId : null),
      tagIds: [...new Set(tagIds)],
      // Lo detectado en el texto manda; si no hay nada, aplica el default de la
      // vista. Una tarea recurrente sin fecha no aparecería nunca en Hoy: se ancla a hoy.
      dueAt:
        parsed.dueAt ??
        (view.kind === 'today' || parsed.recurrenceRule !== null
          ? sod
          : view.kind === 'upcoming'
            ? tomorrow
            : null),
      dueHasTime: parsed.dueHasTime,
      recurrenceRule: parsed.recurrenceRule,
      priority: parsed.priority,
    })
  }

  // Momento del día efectivo: si apunta a uno que ya no existe (borrado en otro
  // dispositivo), la tarea/hábito vuelve al bloque "Hoy" en vez de esfumarse.
  const momentOf = (id: string | null | undefined) => (id && daySectionIds.has(id) ? id : null)

  // Reparto de lo de hoy entre el bloque "Hoy" y los momentos del día.
  const todayPending = displayPending.filter((t) => t.dueAt !== null && t.dueAt >= sod && t.dueAt < tomorrow)
  const tasksByMoment = new Map<string, Task[]>(daySections.map((s) => [s.id, [] as Task[]]))
  const habitsByMoment = new Map<string, Habit[]>(daySections.map((s) => [s.id, [] as Habit[]]))
  const todayLoose: Task[] = []
  const habitsLoose: Habit[] = []
  for (const t of todayPending) {
    const m = momentOf(t.daySectionId)
    if (m) tasksByMoment.get(m)!.push(t)
    else todayLoose.push(t)
  }
  for (const h of pendingHabits) {
    const m = momentOf(h.daySectionId)
    if (m) habitsByMoment.get(m)!.push(h)
    else habitsLoose.push(h)
  }
  for (const [id, list] of tasksByMoment) tasksByMoment.set(id, sortPending(list, taskSort))

  // Pestaña "Todas": una tarea se ve si su lista no está quitada del filtro.
  const visibleInAll = (t: Task) => !hiddenLists.has(t.listId ?? NO_LIST)

  let sections: {
    key: string
    title?: string
    tasks: ReturnType<typeof sortPending>
    collapsible?: boolean
    showMoveToToday?: boolean
    showOverdueActions?: boolean
    hideTodayChip?: boolean
  }[] = []

  // Una tarea completada que aún "lingerea" no cuenta como completada en pantalla.
  const settled = (t: (typeof tasks)[number]) => t.completed && !taskLinger.has(t.id)

  if (view.kind === 'today') {
    sections = [
      {
        // Repeticiones que se quedaron sin cumplir en días anteriores: no
        // vuelven solas a Hoy. Aquí se decide saltarlas, completarlas o
        // eliminarlas; hasta entonces no retoman su ciclo normal.
        key: 'overdue',
        title: t('Overdue', 'Vencidas'),
        tasks: sortPending(
          displayPending.filter((t) => t.recurrenceRule !== null && t.dueAt !== null && t.dueAt < sod),
          taskSort,
        ),
        collapsible: true,
        showOverdueActions: true,
      },
      {
        // Hoy muestra SOLO lo de hoy: las tareas vencidas de días anteriores
        // no aparecen aquí (viven en "Todas", donde se pueden reprogramar).
        // Lo repartido en momentos del día se pinta más abajo, en su sección.
        key: 'today',
        title: t('Today', 'Hoy'),
        tasks: sortPending(todayLoose, taskSort),
        hideTodayChip: true,
      },
      {
        key: 'done',
        title: t('Completed today', 'Completadas hoy'),
        tasks: sortCompleted(tasks.filter((t) => settled(t) && (t.completedAt ?? 0) >= sod)),
        collapsible: true,
      },
    ]
  } else if (view.kind === 'upcoming') {
    sections = [
      {
        key: 'future',
        title: t('Scheduled', 'Programadas'),
        tasks: sortPending(displayPending.filter((t) => t.dueAt !== null && t.dueAt >= tomorrow), taskSort),
      },
      {
        key: 'nodate',
        title: t('No date', 'Sin fecha'),
        tasks: sortPending(displayPending.filter((t) => t.dueAt === null), taskSort),
        collapsible: true,
      },
    ]
  } else if (view.kind === 'all') {
    const isOverdue = (t: (typeof displayPending)[number]) => t.dueAt !== null && t.dueAt < sod
    // Buscador: coincide por título sin distinguir mayúsculas ni acentos. Vacío
    // no filtra nada. Se aplica a los tres bloques (vencidas, pendientes, hechas).
    const q = normalizeSearch(allSearch.trim())
    const matchesSearch = (t: Task) => q === '' || normalizeSearch(t.title).includes(q)
    // El filtro de listas se aplica a todo el resultado (vencidas, pendientes
    // y completadas), no solo a un bloque.
    const shown = displayPending.filter((t) => visibleInAll(t) && matchesSearch(t))
    sections = [
      {
        // Categoría desplegable para las tareas atrasadas.
        key: 'overdue',
        title: t('Overdue', 'Vencidas'),
        tasks: sortPending(shown.filter(isOverdue), taskSort),
        collapsible: true,
        showMoveToToday: true,
      },
      { key: 'pending', tasks: sortPending(shown.filter((t) => !isOverdue(t)), taskSort) },
      {
        key: 'done',
        title: t('Completed', 'Completadas'),
        tasks: sortCompleted(tasks.filter((t) => settled(t) && visibleInAll(t) && matchesSearch(t))).slice(0, 100),
        collapsible: true,
      },
    ]
  } else if (view.kind === 'list') {
    sections = [
      { key: 'pending', tasks: sortPending(displayPending.filter((t) => t.listId === view.listId), taskSort) },
      {
        key: 'done',
        title: t('Completed', 'Completadas'),
        tasks: sortCompleted(tasks.filter((t) => settled(t) && t.listId === view.listId)).slice(0, 100),
        collapsible: true,
      },
    ]
  } else if (view.kind === 'tag') {
    sections = [
      { key: 'pending', tasks: sortPending(displayPending.filter((t) => t.tagIds.includes(view.tagId)), taskSort) },
      {
        key: 'done',
        title: t('Completed', 'Completadas'),
        tasks: sortCompleted(tasks.filter((t) => settled(t) && t.tagIds.includes(view.tagId))).slice(0, 100),
        collapsible: true,
      },
    ]
  }

  const isEmpty = sections.every((s) => s.tasks.length === 0)
  // El menú de orden se ancla a la fila del título de la primera sección con
  // tareas (p. ej. "Hoy"), como el de la vista de hábitos junto a "Activos".
  const firstSectionWithTasks = (() => {
    const i = sections.findIndex((s) => s.tasks.length > 0 && s.key !== 'overdue')
    // Hoy sin tareas sueltas pero con hábitos o momentos: la barra se ancla
    // igual a la fila "Hoy", que es la que siempre está.
    return i >= 0 ? i : sections.findIndex((s) => s.key === 'today')
  })()
  // Orden + entrada al modo selección: van juntos en la barra de cada vista.
  const taskSortMenu = (
    <div className="flex shrink-0 items-center gap-2">
      <button
        type="button"
        onClick={() => (selection.active ? selection.clear() : selection.start())}
        aria-pressed={selection.active}
        className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors ${
          selection.active
            ? 'border-accent-500/40 bg-accent-500/10 text-accent-300'
            : 'border-line/10 glass-input text-ink-dim hover:bg-ink/5 hover:text-ink'
        }`}
      >
        <CheckSquareIcon className="size-3.5" />
        <span className="hidden sm:inline">{selection.active ? t('Cancel', 'Cancelar') : t('Select', 'Seleccionar')}</span>
      </button>
      <SortMenu value={taskSort} options={TASK_SORT_OPTIONS} onChange={changeTaskSort} label={t('Sort tasks', 'Ordenar tareas')} />
    </div>
  )
  // En "Todas" el orden y el filtro viven juntos en una barra propia, que sigue
  // ahí aunque el filtro deje el resultado vacío (si no, no habría cómo deshacerlo).
  const listFilterOptions = useMemo(
    () => [
      ...lists.map((l) => ({ id: l.id, label: l.name, color: l.color, emoji: l.emoji })),
      { id: NO_LIST, label: t('No list', 'Sin lista'), color: null },
    ],
    [lists],
  )
  const hasListFilter = listFilterOptions.some((o) => hiddenLists.has(o.id))

  // Momentos del día de la pestaña Hoy ("Mediodía", "9pm"…): secciones
  // plegables dentro de las que se arrastran tareas y hábitos.
  const dayMoments = (
    <DayMoments
      sections={daySections}
      tasksBySection={tasksByMoment}
      habitsBySection={habitsByMoment}
      listsById={listsById}
      tagsById={tagsById}
      onOpen={setDetailId}
      onReorder={(ids) => void handleTaskReorder(ids)}
      onMoveToList={(listId, ids) => bulk.toList(listId, ids, 'task')}
    />
  )
  const viewTitle =
    view.kind === 'today'
      ? t('Today', 'Hoy')
      : view.kind === 'upcoming'
        ? t('Upcoming', 'Próximas')
        : view.kind === 'quests'
          ? t('Quests', 'Misiones')
          : view.kind === 'ideas'
            ? 'Ideas'
          : view.kind === 'habits'
            ? t('Habits', 'Hábitos')
            : view.kind === 'calendar'
            ? t('Calendar', 'Calendario')
            : view.kind === 'all'
              ? t('All', 'Todas')
              : view.kind === 'study'
                ? 'Pomodoro'
                : view.kind === 'stats'
                  ? 'Stats'
                  : view.kind === 'list'
                    ? (currentList?.name ?? '')
                    : (currentTag?.name ?? '')

  // Descripción corta bajo el título (vistas RPG/herramienta que no llevan
  // contador de pendientes). Las vistas de tareas muestran su contador.
  const viewDescription =
    view.kind === 'quests'
      ? t('Take on challenges, complete tasks and earn experience.', 'Acepta retos, completa tareas y gana experiencia.')
      : view.kind === 'ideas'
        ? t('Break ideas and complex tasks down into a tree.', 'Descompón ideas y tareas complejas en un árbol.')
      : view.kind === 'habits'
        ? t('Build routines and chain your combos.', 'Construye rutinas y encadena tus combos.')
        : view.kind === 'calendar'
          ? t('Your tasks organized by date.', 'Tus tareas organizadas por fecha.')
          : view.kind === 'study'
            ? t('Focus with pomodoro sessions.', 'Enfócate con sesiones de pomodoro.')
            : view.kind === 'stats'
              ? t('Your progress, streaks and records.', 'Tu progreso, tus rachas y tus récords.')
              : null

  const pendingInView =
    view.kind === 'today'
      ? counts.today
      : view.kind === 'upcoming'
        ? counts.upcoming
        : view.kind === 'all'
          ? // El contador acompaña a lo que se ve: el filtro de listas también cuenta.
            pending.filter(visibleInAll).length
          : view.kind === 'list'
            ? (counts.byList[view.listId] ?? 0)
            : view.kind === 'tag'
              ? (counts.byTag[view.tagId] ?? 0)
              : 0

  const sidebar = (
    <Sidebar
      lists={lists}
      tags={tags}
      view={view}
      counts={counts}
      onSelect={(v) => {
        setView(v)
        setDrawerOpen(false)
      }}
      onNewList={() => {
        setListModal({ mode: 'new' })
        setDrawerOpen(false)
      }}
      onEditList={(id) => {
        setListModal({ mode: 'edit', listId: id })
        setDrawerOpen(false)
      }}
      onEditTag={(id) => {
        setEditTagId(id)
        setDrawerOpen(false)
      }}
      onOpenSettings={() => {
        setSettingsOpen(true)
        setDrawerOpen(false)
      }}
    />
  )

  return (
    <div className="flex min-h-dvh">
      {/* Fondo personalizado con difusión, detrás de todo. */}
      {bgUrl && (
        <div className="pointer-events-none fixed inset-0 -z-10" aria-hidden="true">
          <img src={bgUrl} alt="" className="h-full w-full object-cover" />
          {/* Velo de opacidad adaptativa: se calcula desde la luminancia real de
              la imagen para que el sustrato acompañe al tema (lib/bgContrast.ts). */}
          <div
            className="absolute inset-0 transition-[background-color] duration-300"
            style={{
              background:
                'var(--t-bg-scrim, color-mix(in srgb, var(--t-surface-900) 50%, transparent))',
            }}
          />
        </div>
      )}
      {/* Fondo por defecto: video del nebula (difuminado) solo en Hoy, solo si
          el usuario no tiene imagen propia (consulta ya resuelta a `null`) y si
          no ha desactivado el fondo animado en Ajustes. */}
      {view.kind === 'today' && bgBlobRaw === null && settings.animatedBg && <TodayBackground />}
      {/* Sidebar fija en escritorio. Sin borde derecho: comparte cristal con la
          cabecera (ambas .glass-bar), así que las dos se leen como una sola
          superficie en L y nada las divide. */}
      <aside className="sticky top-0 z-20 hidden h-dvh w-64 shrink-0 glass-bar-tint p-3 lg:block">
        {sidebar}
      </aside>

      {/* Drawer móvil: ocupa toda la pantalla para máxima accesibilidad */}
      {drawerOpen && (
        <div className="fixed inset-0 z-40 lg:hidden">
          <div className="absolute inset-0 h-dvh w-full glass-strong px-4 pt-[max(0.75rem,env(safe-area-inset-top))] pb-[env(safe-area-inset-bottom)]">
            <button
              onClick={() => setDrawerOpen(false)}
              aria-label={t('Close menu', 'Cerrar menú')}
              className="absolute top-[max(0.75rem,env(safe-area-inset-top))] right-3 z-10 flex size-11 items-center justify-center rounded-xl text-ink-muted transition-colors hover:bg-ink/5 hover:text-ink"
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="size-6" aria-hidden="true">
                <path d="M18 6 6 18M6 6l12 12" />
              </svg>
            </button>
            {sidebar}
          </div>
        </div>
      )}

      <div ref={columnRef} className="relative flex min-w-0 flex-1 flex-col">
        {/* Lienzo: el mismo cristal que las barras, por debajo del contenido, para
            que cabecera, barra lateral y contenido se lean como un solo color.
            Fijo a la ventana y recortado en la esquina: así su curva cae siempre
            sobre la del marco y el hueco lo rellena .glass-corner, sin que el
            tinte se sume dos veces ahí. Empieza bajo la cabecera y acaba donde
            acaba la columna, de modo que no se mete bajo los paneles de detalle. */}
        <div
          aria-hidden="true"
          className="glass-canvas pointer-events-none fixed top-[var(--header-h,0px)] right-[var(--canvas-right,0px)] bottom-0 left-[var(--canvas-left,0px)] -z-10 lg:rounded-tl-canvas"
        />
        <header ref={headerRef} className="sticky top-0 z-10 border-b border-line/10 pt-[env(safe-area-inset-top)] lg:border-b-0">
          {/* Desenfoque de la barra. En escritorio se estira por debajo de la barra
              lateral (-left-64, que va por encima con su z-20), así que las dos
              comparten una única pasada de blur y lo que scrollea tras la cabecera
              se difumina también en la esquina de la sidebar en vez de cortarse. */}
          <div aria-hidden="true" className="glass-spread pointer-events-none absolute inset-0 -z-10 lg:-left-64" />
          {/* La barra lateral, por debajo de la cabecera: cuelga de ella (pegajosa) y
              pasa por debajo de la sidebar (z-20). Satura como el resto del cristal,
              pero no desenfoca: ahí detrás no se mueve nada, y el blur sólo serviría
              para aclarar su propio canto y marcar la unión con el lienzo. */}
          <div aria-hidden="true" className="glass-vivid pointer-events-none absolute top-full -left-64 hidden h-[calc(100dvh_-_var(--header-h,0px))] w-64 lg:block" />
          {/* Tinte, por encima del desenfoque y por debajo del texto. */}
          <div aria-hidden="true" className="glass-bar-tint pointer-events-none absolute inset-0 -z-10" />
          <div className={`mx-auto w-full ${contentMax}`}>
          <div className="flex items-center gap-3 px-4 py-3.5 sm:px-6">
            <button
              onClick={() => setDrawerOpen(true)}
              aria-label={t('Open menu', 'Abrir menú')}
              className="flex size-8 items-center justify-center rounded-lg text-ink-dim transition-colors hover:bg-ink/5 lg:hidden"
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="size-4.5" aria-hidden="true">
                <path d="M4 6h16M4 12h16M4 18h16" />
              </svg>
            </button>
            <div className="flex min-w-0 flex-1 items-center gap-3">
              {currentList ? (
                <span
                  className={`size-3.5 shrink-0 rounded-full ${currentList.color ? '' : 'border-2 border-ink-muted'}`}
                  style={currentList.color ? { backgroundColor: currentList.color } : undefined}
                  aria-hidden="true"
                />
              ) : currentTag ? (
                <span className="size-3.5 shrink-0 rounded-full" style={{ backgroundColor: currentTag.color }} aria-hidden="true" />
              ) : (
                <HeaderViewIcon kind={view.kind} />
              )}
              <div className="min-w-0">
                <h1 className="truncate text-xl font-bold text-ink">{viewTitle}</h1>
                {isTaskView ? (
                  <p className="text-xs text-ink-faint">
                    {pendingInView === 0
                      ? t('Nothing pending', 'Sin pendientes')
                      : t(`${pendingInView} pending`, `${pendingInView} pendiente${pendingInView === 1 ? '' : 's'}`)}
                  </p>
                ) : (
                  viewDescription && <p className="truncate text-xs text-ink-faint">{viewDescription}</p>
                )}
              </div>
            </div>
            {currentList && (
              <button
                onClick={() => setListModal({ mode: 'edit', listId: currentList.id })}
                aria-label={t('Edit list', 'Editar lista')}
                className="flex size-9 items-center justify-center rounded-lg text-ink-muted transition-colors hover:bg-ink/5 hover:text-ink"
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="size-4.5" aria-hidden="true">
                  <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
                </svg>
              </button>
            )}
          </div>
          {/* Barra de nivel PROPIA de la lista: sube cuando cumples sus tareas/hábitos */}
          {currentList &&
            (() => {
              const stat = levelFromXp(currentList.statXp, STAT_XP_BASE)
              const color = currentList.color ?? 'var(--color-accent-500)'
              const pct = Math.min(100, Math.round((stat.intoLevel / stat.needed) * 100))
              return (
                <div className="px-4 pb-3 sm:px-6">
                  <div className="flex items-center gap-2">
                    <span
                      className="shrink-0 rounded-md px-1.5 py-0.5 text-[0.6875rem] font-bold"
                      style={{ color, backgroundColor: `color-mix(in srgb, ${color} 18%, transparent)` }}
                    >
                      {t('Lv', 'Nv')} {stat.level}
                    </span>
                    <div
                      className="relative h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-ink/5"
                      role="progressbar"
                      aria-valuenow={stat.intoLevel}
                      aria-valuemax={stat.needed}
                      aria-label={t(`${currentList.name} list level`, `Nivel de la lista ${currentList.name}`)}
                    >
                      <div className="h-full rounded-full transition-all duration-500" style={{ width: `${pct}%`, backgroundColor: color }} />
                    </div>
                    <span className="shrink-0 text-[0.6875rem] text-ink-faint">
                      {stat.intoLevel}/{stat.needed} XP
                    </span>
                  </div>
                </div>
              )
            })()}
          {/* Barra de XP compacta en móvil (en escritorio vive en la sidebar).
              Dentro de una lista se oculta: ahí manda la barra de la lista y
              dos barras seguidas se leen fatal en pantalla pequeña. */}
          <div className={`px-4 pb-3 sm:px-6 lg:hidden ${currentList ? 'hidden' : ''}`}>
            <div className="flex items-center gap-2">
              <span className="rounded-md bg-accent-500/15 px-1.5 py-0.5 text-[0.6875rem] font-bold text-accent-300">
                {t('Lv', 'Nv')} {level}
              </span>
              <div
                className="relative h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-ink/5"
                role="progressbar"
                aria-valuenow={intoLevel}
                aria-valuemax={needed}
                aria-label={t(`Progress to level ${level + 1}`, `Progreso al nivel ${level + 1}`)}
              >
                <div
                  className="h-full rounded-full bg-gradient-to-r from-accent-400 to-accent-600 transition-all duration-500"
                  style={{ width: `${headerPct}%` }}
                />
                {xpGain && headerGainPct > 0 && (
                  <div
                    key={xpGain.key}
                    className="absolute top-0 h-full rounded-full bg-white/80"
                    style={{
                      left: `${headerPct - headerGainPct}%`,
                      width: `${headerGainPct}%`,
                      animation: 'gain-flash 1.4s ease-out both',
                    }}
                    aria-hidden="true"
                  />
                )}
              </div>
              {xpGain && (
                <span key={xpGain.key} className="text-[0.6875rem] font-bold text-accent-300" style={{ animation: 'xp-float 1.4s ease-out both' }}>
                  +{xpGain.xp}
                </span>
              )}
              {streak > 0 && (
                <span className="flex items-center gap-1 text-[0.6875rem] font-medium text-warn">
                  <FlameIcon className="size-3" /> {streak}
                </span>
              )}
            </div>
          </div>
          </div>

          {/* Cristal de la esquina: rellena el ángulo recto que dejan cabecera y
              sidebar (dos rectángulos) para que la L siga la curva en vez de
              asomar cuadrada por encima de ella. */}
          <div aria-hidden="true" className="glass-corner pointer-events-none absolute top-full left-0 hidden lg:block" />

          {/* Marco del lienzo. Cuelga de la cabecera, que es pegajosa, así que la
              esquina y la raya quedan clavadas justo debajo de ella y sólo se mueve
              lo que hay dentro, que pasa por detrás. Alto de pantalla completa: el
              borde izquierdo llega siempre hasta abajo. En móvil no hay sidebar. */}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute top-full right-0 left-0 hidden h-[calc(100dvh_-_var(--header-h,0px))] rounded-tl-canvas border-t border-l border-line/15 lg:block"
          />
        </header>

        <main className={`mx-auto w-full ${contentMax} flex-1 space-y-6 px-4 py-5 sm:px-6`}>
          {view.kind === 'quests' ? (
            <QuestsView />
          ) : view.kind === 'ideas' ? (
            <IdeasView />
          ) : view.kind === 'habits' ? (
            <HabitsView />
          ) : view.kind === 'calendar' ? (
            <CalendarView onOpenTask={setDetailId} />
          ) : view.kind === 'study' ? (
            <StudyView />
          ) : view.kind === 'stats' ? (
            <Suspense
              fallback={
                <div className="flex justify-center py-16">
                  <div className="size-8 animate-spin rounded-full border-2 border-accent-500 border-t-transparent" aria-label={t('Loading stats', 'Cargando estadísticas')} />
                </div>
              }
            >
              <StatsView />
            </Suspense>
          ) : view.kind === 'today' ? (
            <>
              {/* MAIN QUEST de la semana: la tarea principal elegida cada lunes, encima de todo */}
              <MainQuestCard />
              {/* La misión de la semana destaca sobre las side quests (tareas normales) */}
              {MISSIONS_ENABLED && <WeeklyQuestBanner onOpen={() => setView({ kind: 'quests' })} />}
              {isEmpty && pendingHabits.length === 0 && daySections.length === 0 ? (
                <div className="mx-auto mt-6 flex max-w-sm flex-col items-center gap-3 rounded-2xl px-6 py-8 text-center glass-strong">
                  <p className="font-medium text-ink-dim">{t('Nothing for today', 'Nada para hoy')}</p>
                  <p className="max-w-xs text-sm text-ink-muted">
                    {t(
                      'Add a task below and start gaining ground, one at a time.',
                      'Añade una tarea abajo y empieza a ganar terreno, una a la vez.',
                    )}
                  </p>
                </div>
              ) : (
                sections.map((s, i) => (
                  // Los momentos del día se intercalan justo antes de "Completadas
                  // hoy": debajo de lo suelto de Hoy y encima de lo ya cumplido.
                  <Fragment key={`${JSON.stringify(view)}-${s.key}`}>
                    {s.key === 'done' && dayMoments}
                    <TaskSection
                      title={s.title}
                      tasks={s.tasks}
                      listsById={listsById}
                      tagsById={tagsById}
                      onOpen={setDetailId}
                      collapsible={s.collapsible}
                      showMoveToToday={s.showMoveToToday}
                      showOverdueActions={s.showOverdueActions}
                      hideTodayChip={s.hideTodayChip}
                      action={i === firstSectionWithTasks ? taskSortMenu : undefined}
                      onReorder={s.key === 'done' ? undefined : (ids) => void handleTaskReorder(ids)}
                      onMoveToList={(listId, ids) => bulk.toList(listId, ids, 'task')}
                      // El bloque "Hoy" recoge lo que no pertenece a ningún momento
                      // del día y hace de zona para devolver ahí lo que se arrastre.
                      zoneId={s.key === 'today' ? NO_DAY_SECTION : undefined}
                      onDropOnZone={
                        s.key === 'today' ? (zone, ids) => bulk.toDayZone(zone, ids, 'task') : undefined
                      }
                      // Con momentos creados, t('Today', 'Hoy') se queda visible aunque no
                      // tenga nada: es la zona a la que devolver lo que salga de ellos.
                      alwaysShow={s.key === 'today' && daySections.length > 0}
                      emptyHint={
                        s.key === 'today' && daySections.length > 0
                          ? t('No time of day', 'Sin momento asignado')
                          : undefined
                      }
                      // Los hábitos de hoy viven dentro de la propia sección "Hoy"
                      leading={
                        s.key === 'today' && habitsLoose.length > 0 ? (
                          <PendingHabits habits={habitsLoose} zoneId={NO_DAY_SECTION} />
                        ) : undefined
                      }
                    />
                  </Fragment>
                ))
              )}
              {isEmpty && pendingHabits.length === 0 && daySections.length === 0 && dayMoments}
              {/* Los hábitos ya cumplidos bajan al fondo de la pestaña */}
              <HabitsDoneToday />
            </>
          ) : (
            <>
              {/* "Todas": barra propia con el filtro por listas y el orden. Se
                  queda visible aunque el filtro vacíe el resultado. */}
              {view.kind === 'all' && (
                <div className="flex flex-wrap items-center justify-end gap-2">
                  <TaskSearch value={allSearch} onChange={setAllSearch} />
                  <FilterMenu
                    options={listFilterOptions}
                    hidden={hiddenLists}
                    onChange={changeHiddenLists}
                    label={t('Lists', 'Listas')}
                  />
                  {taskSortMenu}
                </div>
              )}
              {isEmpty ? (
                <div className="mx-auto mt-6 flex max-w-sm flex-col items-center gap-3 rounded-2xl px-6 py-10 text-center glass-strong">
                  <div className="flex size-14 items-center justify-center rounded-2xl glass-panel text-3xl">✨</div>
                  {view.kind === 'all' && allSearch.trim() ? (
                    <>
                      <p className="font-medium text-ink-dim">{t('Nothing matches your search', 'Nada coincide con la búsqueda')}</p>
                      <button
                        onClick={() => setAllSearch('')}
                        className="text-sm font-medium text-accent-400 transition-colors hover:text-accent-300"
                      >
                        {t('Clear search', 'Limpiar búsqueda')}
                      </button>
                    </>
                  ) : view.kind === 'all' && hasListFilter ? (
                    <>
                      <p className="font-medium text-ink-dim">{t('Nothing with this filter', 'Nada con este filtro')}</p>
                      <button
                        onClick={() => changeHiddenLists(new Set())}
                        className="text-sm font-medium text-accent-400 transition-colors hover:text-accent-300"
                      >
                        {t('Show all lists', 'Mostrar todas las listas')}
                      </button>
                    </>
                  ) : (
                    <>
                      <p className="font-medium text-ink-dim">{t('No tasks yet', 'Sin tareas aún')}</p>
                      <p className="max-w-xs text-sm text-ink-muted">
                        {t(
                          'Add a task below and start gaining ground, one at a time.',
                          'Añade una tarea abajo y empieza a ganar terreno, una a la vez.',
                        )}
                      </p>
                    </>
                  )}
                </div>
              ) : (
                sections.map((s, i) => (
                  <TaskSection
                    key={`${JSON.stringify(view)}-${s.key}`}
                    title={s.title}
                    tasks={s.tasks}
                    listsById={listsById}
                    tagsById={tagsById}
                    onOpen={setDetailId}
                    collapsible={s.collapsible}
                    showMoveToToday={s.showMoveToToday}
                    // En "Todas" el orden ya vive en la barra de arriba.
                    action={i === firstSectionWithTasks && view.kind !== 'all' ? taskSortMenu : undefined}
                    onReorder={s.key === 'done' ? undefined : (ids) => void handleTaskReorder(ids)}
                    onMoveToList={(listId, ids) => bulk.toList(listId, ids, 'task')}
                  />
                ))
              )}
            </>
          )}
        </main>

        {isTaskView && (
          // Sin barra alrededor: el contenedor es transparente y sólo flotan el
          // campo y el botón, que son los que llevan el cristal.
          <div className="sticky bottom-0 z-10">
            {/* Barra de la selección múltiple: recuerda qué se lleva y cómo
                moverlo, y da la salida del modo. Flota sobre la captura rápida. */}
            {selection.active && (
              <div className="mx-auto w-full max-w-7xl px-4 sm:px-6">
                <div
                  className="flex items-center gap-3 rounded-2xl border border-accent-500/30 glass-strong px-4 py-2.5"
                  style={{ animation: 'menu-pop 0.14s ease-out both' }}
                  role="status"
                >
                  <span className="shrink-0 text-sm font-semibold text-ink">
                    {selection.count === 0
                      ? t('Nothing selected', 'Nada seleccionado')
                      : t(`${selection.count} selected`, `${selection.count} seleccionad${selection.count === 1 ? 'o' : 'os'}`)}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-xs text-ink-faint">
                    {selection.count === 0
                      ? t('Check tasks and habits to move them together', 'Marca tareas y hábitos para moverlos juntos')
                      : t('Drag them together or edit them in bulk', 'Arrástralas juntas o edítalas en bloque')}
                  </span>
                  {(() => {
                    const taskIds = selection.ids.filter((id) => selection.kindOf(id) === 'task')
                    return taskIds.length > 0 ? <BulkTaskMenu ids={taskIds} onDone={() => selection.clear()} /> : null
                  })()}
                  <button
                    onClick={() => selection.clear()}
                    className="shrink-0 rounded-lg border border-line/10 px-2.5 py-1.5 text-xs font-medium text-ink-dim transition-colors hover:bg-ink/5 hover:text-ink"
                  >
                    {t('Done', 'Listo')}
                  </button>
                </div>
              </div>
            )}
            <div className="mx-auto w-full max-w-7xl px-4 pt-8 pb-[max(1rem,env(safe-area-inset-bottom))] sm:px-6">
              <QuickAdd
                placeholder={
                  view.kind === 'today'
                    ? t('Add a task for today…', 'Añadir tarea para hoy…')
                    : view.kind === 'upcoming'
                      ? t('Add a task for tomorrow…', 'Añadir tarea para mañana…')
                      : view.kind === 'list'
                        ? t(`Add to ${currentList?.name ?? 'the list'}…`, `Añadir a ${currentList?.name ?? 'la lista'}…`)
                        : view.kind === 'tag'
                          ? t(`Add with #${currentTag?.name ?? 'tag'}…`, `Añadir con #${currentTag?.name ?? 'etiqueta'}…`)
                          : t('Add a task…', 'Añadir tarea…')
                }
                lists={quickAddLists}
                onAdd={handleQuickAdd}
              />
            </div>
          </div>
        )}
      </div>

      {/* Detalle de tarea en escritorio: panel lateral fijo (estilo To Do), todo queda visible */}
      {detailId && isDesktop && (
        <aside
          key={detailId}
          className="sticky top-0 hidden h-dvh w-[25rem] max-w-[45vw] shrink-0 overflow-y-auto border-l border-line/10 glass-bar lg:block"
          style={{ animation: 'slide-in-right 0.28s ease-out both' }}
          aria-label={t('Task details', 'Detalle de la tarea')}
        >
          <div className="sticky top-0 z-10 flex items-center justify-between border-b border-line/5 glass-header px-5 py-4">
            <h2 className="text-lg font-semibold text-ink">{t('Details', 'Detalles')}</h2>
            <button
              onClick={() => setDetailId(null)}
              aria-label={t('Close details', 'Cerrar detalle')}
              className="flex size-8 items-center justify-center rounded-lg text-ink-muted transition-colors hover:bg-ink/5 hover:text-ink"
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="size-5" aria-hidden="true">
                <path d="M18 6 6 18M6 6l12 12" />
              </svg>
            </button>
          </div>
          <div className="p-5">
            <TaskDetailContent taskId={detailId} onClose={() => setDetailId(null)} />
          </div>
        </aside>
      )}

      {/* Detalle de hábito en escritorio: mismo panel lateral que la tarea (no oscurece) */}
      {habitDetailId && isDesktop && (
        <aside
          key={habitDetailId}
          className="sticky top-0 hidden h-dvh w-[25rem] max-w-[45vw] shrink-0 overflow-y-auto border-l border-line/10 glass-bar lg:block"
          style={{ animation: 'slide-in-right 0.28s ease-out both' }}
          aria-label={t('Edit habit', 'Ajustar hábito')}
        >
          <div className="sticky top-0 z-10 flex items-center justify-between border-b border-line/5 glass-header px-5 py-4">
            <h2 className="text-lg font-semibold text-ink">{t('Edit habit', 'Ajustar hábito')}</h2>
            <button
              onClick={() => setHabitDetailId(null)}
              aria-label={t('Close details', 'Cerrar detalle')}
              className="flex size-8 items-center justify-center rounded-lg text-ink-muted transition-colors hover:bg-ink/5 hover:text-ink"
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="size-5" aria-hidden="true">
                <path d="M18 6 6 18M6 6l12 12" />
              </svg>
            </button>
          </div>
          <div className="p-5">
            <HabitDetailContent habitId={habitDetailId} onClose={() => setHabitDetailId(null)} />
          </div>
        </aside>
      )}

      {/* Detalle de hábito en móvil: hoja inferior (como el modal de tarea) */}
      {habitDetailId && !isDesktop && (
        <Sheet title={t('Edit habit', 'Ajustar hábito')} onClose={() => setHabitDetailId(null)}>
          <HabitDetailContent habitId={habitDetailId} onClose={() => setHabitDetailId(null)} />
        </Sheet>
      )}

      {overdueNotice && view.kind === 'today' && (
        <OverdueDailyPopup tasks={overdueNotice} onClose={() => setOverdueNotice(null)} />
      )}
      <ToastStack />
      {/* Mini-temporizador flotante mientras la sesión está minimizada (en Estudio ya se ve la tarjeta) */}
      {view.kind !== 'study' && (
        <MiniTimer
          onExpand={() => {
            pomodoro.setMinimized(false)
            setView({ kind: 'study' })
          }}
        />
      )}
      {detailId && !isDesktop && <TaskDetail taskId={detailId} onClose={() => setDetailId(null)} />}
      {settingsOpen && (
        <SettingsModal onClose={() => setSettingsOpen(false)} onOpenAccount={() => setAccountOpen(true)} />
      )}
      {accountOpen && <AccountModal onClose={() => setAccountOpen(false)} />}
      {levelUp !== null && <LevelUpToast level={levelUp} onDone={() => setLevelUp(null)} />}
      {editTagId && tagsById.get(editTagId) && (
        <TagModal tag={tagsById.get(editTagId)!} onClose={() => setEditTagId(null)} />
      )}
      {listModal.mode !== 'closed' && (
        <ListModal
          key={listModal.mode === 'edit' ? listModal.listId : 'new'}
          list={listModal.mode === 'edit' ? (listsById.get(listModal.listId) ?? null) : null}
          onClose={() => setListModal({ mode: 'closed' })}
        />
      )}
    </div>
  )
}
