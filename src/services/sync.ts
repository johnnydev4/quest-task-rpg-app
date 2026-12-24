import { db } from '../db/db'
import { supabase } from './supabase'
import { DEMO_MODE } from '../lib/demoMode'
import { t } from '../lib/i18n'

/**
 * Sincronización local-first (spec §4): Dexie es la fuente de verdad inmediata;
 * Supabase es respaldo/multi-dispositivo. Conflictos: "última escritura gana"
 * por `updatedAt`. Todo viaja por una única tabla `sync_items` (jsonb) con RLS.
 * Los ajustes de personalización (tema, colores, sonidos…) SÍ se sincronizan;
 * la imagen de fondo vive en `appMedia` y no viaja (blob pesado, por dispositivo).
 */

const TABLES = [
  'lists',
  'tasks',
  'subtasks',
  'comments',
  'tags',
  'reminders',
  'studySessions',
  'attachments',
  'profile',
  'quests',
  'questSteps',
  'mainQuests',
  'habits',
  'habitLogs',
  'daySections',
  'settings',
  'ideaMaps',
  'ideaNodes',
] as const

type TableName = (typeof TABLES)[number]

interface SyncRow {
  user_id: string
  table_name: string
  id: string
  updated_at: number
  deleted: boolean
  data: Record<string, unknown> | null
}

export type SyncState = 'syncing' | 'done' | 'error'

/** Último fallo de sincronización, con su hora. */
export interface SyncTrouble {
  message: string
  at: number
}

const ERROR_KEY = 'quest-sync-error'

function emitSync(state: SyncState, error?: string): void {
  window.dispatchEvent(new CustomEvent('quest:sync', { detail: { state, error } }))
}

export function onSync(handler: (state: SyncState, error?: string) => void): () => void {
  const listener = (e: Event) => {
    const detail = (e as CustomEvent<{ state: SyncState; error?: string }>).detail
    handler(detail.state, detail.error)
  }
  window.addEventListener('quest:sync', listener)
  return () => window.removeEventListener('quest:sync', listener)
}

/**
 * El último fallo se guarda en disco (no solo en memoria) porque el que importa
 * suele verse en el móvil horas después, con la app recién abierta: sin esto la
 * sincronización se paraba en silencio y desde fuera no había forma de saber si
 * era la sesión, la red o una fila rechazada.
 */
export function lastSyncError(): SyncTrouble | null {
  const raw = localStorage.getItem(ERROR_KEY)
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as SyncTrouble
    return v && typeof v.message === 'string' ? v : null
  } catch {
    return null
  }
}

function rememberError(message: string): void {
  localStorage.setItem(ERROR_KEY, JSON.stringify({ message, at: Date.now() } satisfies SyncTrouble))
}

function forgetError(): void {
  localStorage.removeItem(ERROR_KEY)
}

function stripLocal(item: Record<string, unknown>): Record<string, unknown> {
  // bgImage: campo heredado de ajustes antiguos (ya migrado); nunca se sube.
  const { syncStatus: _sync, blob: _blob, bgImage: _bg, ...rest } = item
  return rest
}

export async function countPending(): Promise<number> {
  let total = await db.tombstones.count()
  for (const t of TABLES) {
    total += await db
      .table(t)
      .filter((x) => (x as { syncStatus?: string }).syncStatus === 'pending')
      .count()
  }
  return total
}

/**
 * Sellos de tiempo que el respaldo ya tiene para las filas que se van a subir.
 * Se consultan en bloques por `id` (son únicos) y se indexan por tabla+id.
 */
async function remoteStamps(
  userId: string,
  ids: string[],
): Promise<Map<string, number>> {
  const stamps = new Map<string, number>()
  const unique = [...new Set(ids)]
  for (let i = 0; i < unique.length; i += 200) {
    const { data, error } = await supabase!
      .from('sync_items')
      .select('table_name,id,updated_at')
      .eq('user_id', userId)
      .in('id', unique.slice(i, i + 200))
    if (error) throw new Error(error.message)
    for (const row of (data ?? []) as { table_name: string; id: string; updated_at: number }[]) {
      stamps.set(`${row.table_name}|${row.id}`, Number(row.updated_at))
    }
  }
  return stamps
}

/**
 * Sube lo pendiente aplicando "última escritura gana" TAMBIÉN de subida: una
 * fila local más vieja que la del respaldo NO se sube.
 *
 * Sin esto, abrir el portátil con cambios pendientes de ayer pisaba en el
 * respaldo lo hecho esa mañana en el móvil: las vencidas ya organizadas volvían
 * a salir y las borradas resucitaban. Lo que se deja sin subir se queda
 * `pending` y la bajada posterior lo reemplaza por la versión buena (que ya
 * llega marcada como `synced`).
 */
/**
 * Una misma entidad no puede viajar dos veces en el mismo upsert: Postgres
 * aborta con "ON CONFLICT DO UPDATE command cannot affect row a second time" y
 * la subida ENTERA se queda sin hacer, una y otra vez, hasta que se deshaga el
 * empate a mano.
 *
 * Y el empate se da solo: basta borrar algo mientras hay una subida en marcha
 * (lo pendiente se lee antes que las lápidas), o que una bajada reviva una
 * entidad cuya eliminación aún no se había subido y luego se toque. Entonces la
 * misma fila sale como dato y como borrado.
 *
 * Se queda una sola: la del sello más reciente. A igualdad gana el dato vivo,
 * que es lo menos destructivo; lo que pierda se resuelve en la siguiente
 * pasada, cuando la bajada traiga la versión buena.
 */
function collapse(rows: SyncRow[]): SyncRow[] {
  const byKey = new Map<string, SyncRow>()
  for (const row of rows) {
    const key = `${row.table_name}|${row.id}`
    const seen = byKey.get(key)
    const wins =
      !seen ||
      row.updated_at > seen.updated_at ||
      (row.updated_at === seen.updated_at && seen.deleted && !row.deleted)
    if (wins) byKey.set(key, row)
  }
  return [...byKey.values()]
}

async function push(userId: string): Promise<void> {
  const pending: { table: TableName; item: Record<string, unknown>; updatedAt: number }[] = []
  for (const table of TABLES) {
    const items = (await db
      .table(table)
      .filter((x) => (x as { syncStatus?: string }).syncStatus === 'pending')
      .toArray()) as Record<string, unknown>[]
    for (const item of items) {
      pending.push({ table, item, updatedAt: (item.updatedAt as number) ?? Date.now() })
    }
  }
  const tombstones = await db.tombstones.toArray()
  if (pending.length === 0 && tombstones.length === 0) return

  const stamps = await remoteStamps(userId, [
    ...pending.map((p) => p.item.id as string),
    ...tombstones.map((t) => t.id),
  ])
  const stale = (table: string, id: string, updatedAt: number) =>
    (stamps.get(`${table}|${id}`) ?? -1) > updatedAt

  const rows: SyncRow[] = []
  const pushed: { table: TableName; id: string }[] = []

  for (const { table, item, updatedAt } of pending) {
    const id = item.id as string
    if (stale(table, id, updatedAt)) continue
    if (table === 'attachments') {
      const path = `${userId}/${id}`
      const { error } = await supabase!.storage
        .from('attachments')
        .upload(path, item.blob as Blob, {
          upsert: true,
          contentType: (item.mimeType as string) || 'application/octet-stream',
        })
      if (error) throw new Error(`Storage: ${error.message}`)
      await db.attachments.update(id, { cloudPath: path })
      rows.push({
        user_id: userId,
        table_name: table,
        id,
        updated_at: updatedAt,
        deleted: false,
        data: { ...stripLocal(item), cloudPath: path },
      })
    } else {
      rows.push({
        user_id: userId,
        table_name: table,
        id,
        updated_at: updatedAt,
        deleted: false,
        data: stripLocal(item),
      })
    }
    pushed.push({ table, id })
  }

  for (const t of tombstones) {
    // Un borrado tampoco pisa una edición posterior de otro dispositivo.
    if (stale(t.table, t.id, t.deletedAt)) continue
    rows.push({
      user_id: userId,
      table_name: t.table,
      id: t.id,
      updated_at: t.deletedAt,
      deleted: true,
      data: null,
    })
  }

  const unique = collapse(rows)
  for (let i = 0; i < unique.length; i += 200) {
    const { error } = await supabase!.from('sync_items').upsert(unique.slice(i, i + 200))
    if (error) throw new Error(error.message)
  }

  // Todo subido: marca como sincronizado y retira SOLO las lápidas de esta
  // pasada (una eliminación hecha mientras se subía no se pierde).
  //
  // Solo se marca lo que de verdad ha subido. Si una entidad perdió el empate
  // contra su propio borrado, darla por sincronizada la dejaba fuera de futuras
  // subidas con una versión que el respaldo no tiene; sigue pendiente, y la
  // bajada la retira o la corrige en la pasada siguiente.
  const uploaded = new Set(unique.filter((r) => !r.deleted).map((r) => `${r.table_name}|${r.id}`))
  for (const p of pushed) {
    if (!uploaded.has(`${p.table}|${p.id}`)) continue
    await db.table(p.table).update(p.id, { syncStatus: 'synced' })
  }
  await db.tombstones.bulkDelete(tombstones.map((t) => t.id))
}

/** Filas por página; se pagina hasta agotar para no toparse con el tope del backend. */
const PULL_PAGE = 1000

/**
 * Caso simétrico del merge de `overdueNoticeDay`: cuando gana el perfil LOCAL
 * pero el respaldo traía un día de aviso posterior, ese día se adopta igual
 * (si no, este dispositivo volvería a enseñar un aviso ya despachado).
 */
async function keepLaterNoticeDay(
  table: TableName,
  local: { overdueNoticeDay?: string | null },
  row: SyncRow,
): Promise<void> {
  if (table !== 'profile' || !row.data) return
  const remoteDay = (row.data.overdueNoticeDay as string | null | undefined) ?? null
  const localDay = local.overdueNoticeDay ?? null
  if (remoteDay === null || (localDay !== null && localDay >= remoteDay)) return
  await db.profile.update(row.id, {
    overdueNoticeDay: remoteDay,
    updatedAt: Date.now(),
    syncStatus: 'pending',
  })
}

/**
 * Trae del respaldo lo que cambió desde el último pull.
 *
 * El cursor (`quest-last-pull`) es el `updated_at` más alto ya visto, y con
 * modo incremental solo se piden filas por encima de él. El problema: ese sello
 * es el reloj del cliente, y una entidad que se toca poco (p. ej. los momentos
 * del día) queda con un `updatedAt` bajo mientras las ediciones frecuentes de
 * tareas —o una diferencia de reloj entre dispositivos— empujan el cursor por
 * encima. Esa fila cae bajo el cursor y con `.gt` no se vuelve a bajar nunca:
 * aparece en un dispositivo y no en el otro.
 *
 * Por eso `full` arranca desde cero y recorre TODO (paginando), reconciliando
 * lo que el cursor dejó atrás. Se usa al abrir/volver a la app, al iniciar
 * sesión y al reconectar; el latido en primer plano usa el modo incremental
 * (barato). El cursor nunca retrocede: se guarda el máximo visto.
 */
async function pull(userId: string, full = false): Promise<void> {
  const stored = Number(localStorage.getItem('quest-last-pull') ?? 0)
  let cursor = full ? 0 : stored
  let maxTs = stored
  // Lápidas locales que aún no han subido, leídas de una vez (son pocas).
  const graves = new Map(
    (await db.tombstones.toArray()).map((g) => [`${g.table}|${g.id}`, g.deletedAt]),
  )

  for (;;) {
    const { data, error } = await supabase!
      .from('sync_items')
      .select('*')
      .gt('updated_at', cursor)
      .order('updated_at', { ascending: true })
      .limit(PULL_PAGE)
    if (error) throw new Error(error.message)
    const rows = (data ?? []) as SyncRow[]

    for (const row of rows) {
      // Las filas llegan en orden ascendente: la última fija el cursor de la
      // siguiente página (y el máximo persistido al terminar).
      cursor = Math.max(cursor, row.updated_at)
      maxTs = Math.max(maxTs, row.updated_at)
      const table = row.table_name as TableName
      if (!TABLES.includes(table)) continue
      const local = (await db.table(table).get(row.id)) as
        | { updatedAt?: number; overdueNoticeDay?: string | null; totalXp?: number }
        | undefined

      if (row.deleted) {
        if (!local || (local.updatedAt ?? 0) <= row.updated_at) await db.table(table).delete(row.id)
        continue
      }
      // Lo borrado aquí y aún sin subir no revive. El respaldo todavía tiene la
      // entidad —la lápida no ha salido— así que la bajada la devolvía a la
      // pantalla, y al tocarla salía otra vez como dato Y como borrado en la
      // misma subida, que es justo el empate que Postgres rechaza.
      if ((graves.get(`${table}|${row.id}`) ?? -1) >= row.updated_at) continue
      // Un perfil en blanco no pisa uno con progreso, por muy nuevo que sea su
      // sello. Es el reinicio de nivel que se veía de vez en cuando: un
      // dispositivo recién estrenado creaba su perfil de partida, lo subía por
      // ser el más reciente, y de ahí bajaba a todos. Entre dos perfiles con XP
      // sigue mandando la hora; esto solo frena el caso "0 XP contra progreso".
      if (table === 'profile' && ((row.data?.totalXp as number) ?? 0) === 0 && (local?.totalXp ?? 0) > 0) {
        // Y además se repara el respaldo: ignorarlo salvaba este dispositivo,
        // pero el perfil en blanco seguía ahí arriba esperando a reiniciar al
        // siguiente. Se re-sella el de aquí para que suba y lo sustituya.
        await db.profile.update(row.id, { updatedAt: Date.now(), syncStatus: 'pending' })
        continue
      }
      // LWW: lo local más nuevo gana y se re-subirá en el próximo push.
      if (local && (local.updatedAt ?? 0) >= row.updated_at) {
        await keepLaterNoticeDay(table, local, row)
        continue
      }
      if (!row.data) continue

      const entity: Record<string, unknown> = { ...row.data, syncStatus: 'synced' }
      // El día del aviso de vencidas viaja dentro del perfil, que se resuelve
      // por "última escritura gana". Si la versión ganadora es más nueva pero
      // no traía el día ya marcado en el otro dispositivo, el aviso salía otra
      // vez ahí: se conserva siempre el día MÁS RECIENTE de los dos.
      if (table === 'profile') {
        const localDay = local?.overdueNoticeDay ?? null
        const remoteDay = (row.data.overdueNoticeDay as string | null | undefined) ?? null
        if (localDay !== null && (remoteDay === null || localDay > remoteDay)) {
          entity.overdueNoticeDay = localDay
          entity.syncStatus = 'pending'
        }
      }
      if (table === 'attachments') {
        const path = (row.data.cloudPath as string) ?? `${userId}/${row.id}`
        const { data: blob, error: dlError } = await supabase!.storage.from('attachments').download(path)
        if (dlError || !blob) continue
        entity.blob = blob
      }
      await db.table(table).put(entity)
    }

    // Página incompleta = no queda más por traer.
    if (rows.length < PULL_PAGE) break
  }

  localStorage.setItem('quest-last-pull', String(maxTs))
}

function asMessage(e: unknown): string {
  return e instanceof Error ? e.message : t('Sync error', 'Error de sincronización')
}

let syncing = false
let pendingRetry = false

/**
 * `full` fuerza una bajada completa reconciliadora (recorre todo el respaldo,
 * no solo lo posterior al cursor). Se usa al abrir/volver a la app, iniciar
 * sesión y reconectar, para recuperar entidades que el cursor por reloj de
 * cliente pudo dejar atrás (ver `pull`).
 */
export async function syncNow(full = false): Promise<{ ok: boolean; error?: string }> {
  // La demo nunca sincroniza: sus datos viven solo en la base local aislada.
  if (DEMO_MODE) return { ok: false, error: t('Demo: sync disabled', 'Demo: sincronización desactivada') }
  if (!supabase) return { ok: false, error: t('Supabase is not configured', 'Supabase no está configurado') }
  if (syncing) {
    // Ya hay una sync en curso: reintenta al terminar para no perder este disparo.
    pendingRetry = true
    return { ok: true }
  }
  const {
    data: { session },
  } = await supabase.auth.getSession()
  if (!session) {
    // La sesión caduca o el navegador la borra (el móvil, sobre todo, tras días
    // sin abrir la app). Antes se salía callando y parecía que todo iba bien.
    const message = t('Signed out — sign in again to sync', 'Sesión cerrada — vuelve a entrar para sincronizar')
    rememberError(message)
    emitSync('error', message)
    return { ok: false, error: message }
  }

  syncing = true
  emitSync('syncing')
  let failure: string | undefined
  try {
    // Subida y bajada van por separado A PROPÓSITO. Antes compartían el mismo
    // try y un fallo al subir (un adjunto que no entra, una fila rechazada, un
    // corte a medias) se llevaba por delante la bajada: el dispositivo dejaba
    // de recibir lo escrito en el otro, en silencio y hasta que se arreglase lo
    // de subir. Lo que no se pueda subir se queda pendiente y se reintenta; eso
    // no es motivo para no traer lo que ya está en el respaldo.
    try {
      await push(session.user.id)
    } catch (e) {
      failure = asMessage(e)
    }
    try {
      await pull(session.user.id, full)
    } catch (e) {
      failure ??= asMessage(e)
    }
    if (failure) {
      rememberError(failure)
      emitSync('error', failure)
      return { ok: false, error: failure }
    }
    localStorage.setItem('quest-last-sync', String(Date.now()))
    forgetError()
    emitSync('done')
    return { ok: true }
  } finally {
    syncing = false
    if (pendingRetry) {
      pendingRetry = false
      scheduleSync(0)
    }
  }
}

let syncTimer: ReturnType<typeof setTimeout> | undefined

/**
 * Sincroniza poco después de la última escritura (debounce): cada llamada
 * reinicia el temporizador para agrupar ráfagas de cambios en una sola sync.
 */
export function scheduleSync(delay = 3000): void {
  if (DEMO_MODE || !supabase) return
  clearTimeout(syncTimer)
  syncTimer = setTimeout(() => {
    if (!navigator.onLine) return
    void syncNow()
  }, delay)
}

export function lastSyncAt(): number | null {
  const v = localStorage.getItem('quest-last-sync')
  return v ? Number(v) : null
}

/**
 * Sincroniza solo si la última pasó hace más de `maxAge`. Evita repetir la misma
 * consulta cuando varios disparos (volver a la app, foco, latido) coinciden.
 */
async function syncIfStale(maxAge: number, full = false): Promise<void> {
  if (!navigator.onLine || syncing) return
  const last = lastSyncAt()
  if (last && Date.now() - last < maxAge) return
  await syncNow(full)
}

/** Ritmo del latido mientras la app está a la vista: trae cambios de otros dispositivos. */
const FOREGROUND_POLL = 30_000

let autoStarted = false

/**
 * Sincroniza al abrir la app, al volver a ella, al recuperar conexión y con un
 * latido en primer plano, de modo que los cambios hechos en otro dispositivo
 * aparecen sin esperar a escribir algo aquí.
 */
export function startAutoSync(): void {
  // En demo no se arranca sincronización alguna (ni al abrir, ni al reconectar,
  // ni al escribir): la cuenta de ejemplo no debe tocar ninguna nube.
  if (DEMO_MODE || autoStarted || !supabase) return
  autoStarted = true

  // Al arrancar: bajada completa reconciliadora (recupera lo que el cursor dejó atrás).
  void syncNow(true)
  supabase.auth.onAuthStateChange((event) => {
    if (event === 'SIGNED_IN' || event === 'INITIAL_SESSION' || event === 'TOKEN_REFRESHED') {
      void syncIfStale(5_000, true)
    }
  })
  window.addEventListener('online', () => void syncNow(true))
  // Cualquier escritura local (hooks de Dexie en db.ts) dispara un sync con debounce.
  window.addEventListener('quest:changed', () => scheduleSync())
  document.addEventListener('visibilitychange', () => {
    // Al ocultar: flush para no perder cambios recientes.
    if (document.visibilityState === 'hidden') void syncNow()
    // Al volver (pestaña o app en el móvil): reconcilia todo por si falta algo.
    else void syncIfStale(10_000, true)
  })
  window.addEventListener('focus', () => void syncIfStale(10_000))
  window.addEventListener('pagehide', () => void syncNow())
  setInterval(() => {
    if (!navigator.onLine) return
    // En primer plano se sincroniza siempre (aunque no haya cambios locales),
    // que es lo único que trae lo escrito en el otro dispositivo. De fondo,
    // solo si queda algo por subir.
    if (document.visibilityState === 'visible') {
      void syncIfStale(FOREGROUND_POLL - 5_000)
      return
    }
    void countPending().then((n) => {
      if (n > 0) void syncNow()
    })
  }, FOREGROUND_POLL)
}
