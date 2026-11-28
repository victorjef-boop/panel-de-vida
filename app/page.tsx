import { createClient } from '@/lib/supabase/server'
import { redirect } from 'next/navigation'
import { getCalendarEvents } from '@/lib/google/calendar'
import { getUnreadThreads } from '@/lib/google/gmail'
import { classifyEmails } from '@/lib/anthropic'
import { getMovimientosDrive, type Movimiento } from '@/lib/google/drive'
import { getFacturasLuz } from '@/lib/google/drive-luz'
import { revalidatePath } from 'next/cache'
import { connection } from 'next/server'
import Link from 'next/link'

export const dynamic = 'force-dynamic'

// ─── Helpers ──────────────────────────────────────────────────────────────────

function eur(n: number, dec = 0) {
  return n.toLocaleString('es-ES', { style: 'currency', currency: 'EUR', maximumFractionDigits: dec })
}

function categorizarConcepto(concepto: string): string {
  const c = concepto.toUpperCase()
  if (c.includes('MERCADONA') || c.includes('LIDL') || c.includes('CARREF') || c.includes('ALDI') || c.includes('DIA ') || c.includes('CORTE INGLES')) return 'Supermercado'
  if (c.includes('UBER') || c.includes('EATS') || c.includes('PIZZER') || c.includes('RESTAUR') || c.includes('MCDONALDS') || c.includes('BURGUER') || c.includes('CAFE') || c.includes('BAR ')) return 'Restaurantes'
  if (c.includes('SHELL') || c.includes('GALP') || c.includes('BALLENOIL') || c.includes('E.S.') || c.includes('GASOLINA')) return 'Gasolina'
  if (c.includes('ZARA') || c.includes('STRADIVARIUS') || c.includes('DECATHLON') || c.includes('JYSK') || c.includes('PRIMARK') || c.includes('H&M')) return 'Ropa y hogar'
  if (c.includes('AMORT') || c.includes('PRESTAMO') || c.includes('PRÉSTAMO') || c.includes('HIPOTECA')) return 'Préstamo'
  if (c.includes('TARJETA') || c.includes('LIQUID') || c.includes('CONSUMER')) return 'Tarjeta crédito'
  if (c.includes('TRANSF') || c.includes('BIZUM')) return 'Transferencia'
  if (c.includes('CAJERO') || c.includes('REINT')) return 'Efectivo'
  if (c.includes('FARMACIA') || c.includes('CLINICA') || c.includes('MEDIC')) return 'Salud'
  if (c.includes('IMPUESTO') || c.includes('TRIBUT') || c.includes('AGENCIA TRIBUTARIA')) return 'Impuestos'
  if (c.includes('PARKING') || c.includes('TELPARK') || c.includes('INDIGO') || c.includes('PARQUIMETRO')) return 'Parking'
  if (c.includes('NETFLIX') || c.includes('SPOTIFY') || c.includes('AMAZON') || c.includes('APPLE') || c.includes('GOOGLE') || c.includes('YOUTUBE') || c.includes('DISNEY') || c.includes('HBO')) return 'Suscripciones'
  if (c.includes('SEGURO') || c.includes('MUTUA') || c.includes('MAPFRE') || c.includes('AXA') || c.includes('ALLIANZ')) return 'Seguros'
  if (c.includes('LUZ') || c.includes('IBERDROLA') || c.includes('ENDESA') || c.includes('NATURGY')) return 'Suministros'
  if (c.includes('VODAFONE') || c.includes('MOVISTAR') || c.includes('ORANGE') || c.includes('YOIGO')) return 'Telefonía'
  return 'Otros'
}

const CAT_COLORS: Record<string, string> = {
  'Supermercado':    '#3b82f6',
  'Restaurantes':    '#f97316',
  'Gasolina':        '#eab308',
  'Ropa y hogar':    '#a855f7',
  'Préstamo':        '#6b7280',
  'Tarjeta crédito': '#14b8a6',
  'Transferencia':   '#94a3b8',
  'Efectivo':        '#78716c',
  'Salud':           '#22c55e',
  'Impuestos':       '#ef4444',
  'Parking':         '#d97706',
  'Suscripciones':   '#8b5cf6',
  'Seguros':         '#06b6d4',
  'Suministros':     '#f59e0b',
  'Telefonía':       '#10b981',
  'Otros':           '#9ca3af',
}

function gastosPorMes(movimientos: Movimiento[]): { mes: string; label: string; total: number }[] {
  const mapa: Record<string, number> = {}
  for (const m of movimientos) {
    if (m.tipo !== 'gasto') continue
    const mes = m.fecha.slice(0, 7)
    mapa[mes] = (mapa[mes] ?? 0) + Math.abs(m.importe)
  }
  return Object.entries(mapa)
    .sort((a, b) => a[0].localeCompare(b[0]))
    .slice(-6)
    .map(([mes, total]) => {
      const [y, mo] = mes.split('-')
      const label = new Date(Number(y), Number(mo) - 1, 1)
        .toLocaleDateString('es-ES', { month: 'short' })
        .replace('.', '')
      return { mes, label, total }
    })
}

function detectarGastosHormiga(movimientos: Movimiento[], mesStr: string): { concepto: string; veces: number; total: number }[] {
  const gastos = movimientos.filter(m => m.tipo === 'gasto' && m.fecha.startsWith(mesStr) && Math.abs(m.importe) < 20)
  const freq: Record<string, { veces: number; total: number }> = {}
  for (const m of gastos) {
    const clave = m.concepto.replace(/\d+/g, '').trim().slice(0, 25).toUpperCase()
    if (!freq[clave]) freq[clave] = { veces: 0, total: 0 }
    freq[clave].veces++
    freq[clave].total += Math.abs(m.importe)
  }
  return Object.entries(freq)
    .filter(([, v]) => v.veces >= 2)
    .sort((a, b) => b[1].total - a[1].total)
    .slice(0, 5)
    .map(([concepto, v]) => ({ concepto, ...v }))
}

function generarConsejos(params: {
  gastosMes: number
  mesAnterior: number
  hormiga: { concepto: string; veces: number; total: number }[]
  categorias: Record<string, number>
  rentabilidad: number
  totalPatrimonio: number
}): string[] {
  const consejos: string[] = []
  const { gastosMes, mesAnterior, hormiga, categorias, rentabilidad, totalPatrimonio } = params

  if (mesAnterior > 0 && gastosMes > mesAnterior * 1.1) {
    const pct = Math.round(((gastosMes - mesAnterior) / mesAnterior) * 100)
    consejos.push(`Este mes gastas un ${pct}% más que el anterior. Revisa en qué ha subido.`)
  }

  if (hormiga.length > 0) {
    const totalHormiga = hormiga.reduce((s, h) => s + h.total, 0)
    consejos.push(`Tienes ${eur(totalHormiga)} en gastos hormiga este mes (pagos pequeños repetidos). Son fáciles de ignorar pero suman.`)
  }

  const suscripciones = categorias['Suscripciones'] ?? 0
  if (suscripciones > 50) {
    consejos.push(`Llevas ${eur(suscripciones)} en suscripciones este mes. ¿Las usas todas?`)
  }

  if (rentabilidad < 0 && totalPatrimonio > 0) {
    consejos.push(`Tus inversiones están en pérdidas (${rentabilidad.toFixed(1)}%). Si es largo plazo, no hagas nada precipitado.`)
  } else if (rentabilidad > 10) {
    consejos.push(`Buena rentabilidad en inversiones (+${rentabilidad.toFixed(1)}%). Considera si quieres rebalancear.`)
  }

  const restaurantes = categorias['Restaurantes'] ?? 0
  if (restaurantes > 200) {
    consejos.push(`${eur(restaurantes)} en restaurantes y delivery. Uno de los más fáciles de reducir.`)
  }

  if (consejos.length === 0 && gastosMes > 0) {
    consejos.push('Gastos dentro de lo normal. Sigue así.')
  }

  return consejos
}

// ─── Gráfico de barras SVG ────────────────────────────────────────────────────

function GraficoBarras({ datos }: { datos: { label: string; total: number }[] }) {
  if (datos.length === 0) return null
  const max = Math.max(...datos.map(d => d.total), 1)
  const H = 100
  const W = 100
  const barW = Math.floor(W / datos.length) - 4

  return (
    <div className="space-y-2">
      <svg viewBox={`0 0 ${W} ${H + 16}`} className="w-full h-32" preserveAspectRatio="none">
        {datos.map((d, i) => {
          const h = Math.max((d.total / max) * H, 2)
          const x = i * (W / datos.length) + 2
          const isLast = i === datos.length - 1
          return (
            <g key={d.label}>
              <rect
                x={x} y={H - h} width={barW} height={h} rx="2"
                fill={isLast ? '#3b82f6' : '#e2e8f0'}
              />
              <text x={x + barW / 2} y={H + 10} textAnchor="middle" fontSize="6" fill="#94a3b8">
                {d.label}
              </text>
            </g>
          )
        })}
      </svg>
      <div className="flex items-baseline gap-2">
        <span className="text-2xl font-bold">{eur(datos[datos.length - 1].total)}</span>
        <span className="text-xs text-muted-foreground">gastos este mes</span>
      </div>
    </div>
  )
}

// ─── Barra de categoría ───────────────────────────────────────────────────────

function BarraCategoria({ nombre, total, maxTotal }: { nombre: string; total: number; maxTotal: number }) {
  const pct = maxTotal > 0 ? (total / maxTotal) * 100 : 0
  const color = CAT_COLORS[nombre] ?? '#9ca3af'
  return (
    <div className="space-y-1">
      <div className="flex justify-between text-xs">
        <span>{nombre}</span>
        <span className="font-medium">{eur(total)}</span>
      </div>
      <div className="h-1.5 bg-muted rounded-full overflow-hidden">
        <div className="h-full rounded-full" style={{ width: `${pct}%`, backgroundColor: color }} />
      </div>
    </div>
  )
}

// ─── Iconos ───────────────────────────────────────────────────────────────────

function IconChevronRight() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <polyline points="9 18 15 12 9 6" />
    </svg>
  )
}
function IconCheck() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
      <polyline points="20 6 9 17 4 12" />
    </svg>
  )
}
function IconAgenda() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <rect x="3" y="4" width="18" height="18" rx="2" /><line x1="16" y1="2" x2="16" y2="6" /><line x1="8" y1="2" x2="8" y2="6" /><line x1="3" y1="10" x2="21" y2="10" />
    </svg>
  )
}
function IconMail() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z" /><polyline points="22,6 12,13 2,6" />
    </svg>
  )
}
function IconWarn() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" /><line x1="12" y1="9" x2="12" y2="13" /><line x1="12" y1="17" x2="12.01" y2="17" />
    </svg>
  )
}
function IconBulb() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M9 18h6M10 22h4M12 2a7 7 0 0 1 7 7c0 2.5-1.5 4.5-3 6H8c-1.5-1.5-3-3.5-3-6a7 7 0 0 1 7-7z" />
    </svg>
  )
}

// ─── TaskRow ──────────────────────────────────────────────────────────────────

function TaskRow({ task, completeTask }: { task: any; completeTask: (fd: FormData) => Promise<void> }) {
  const prioColors: Record<string, string> = {
    alta: 'bg-red-100 text-red-700',
    media: 'bg-yellow-100 text-yellow-700',
    baja: 'bg-green-100 text-green-700',
  }
  return (
    <div className="flex items-center gap-3 p-3 rounded-xl border border-border hover:bg-muted/40 transition-colors">
      <form action={completeTask}>
        <input type="hidden" name="id" value={task.id} />
        <button type="submit"
          className="w-5 h-5 border-2 border-border rounded-md hover:border-foreground hover:bg-foreground hover:text-background flex items-center justify-center transition-colors flex-shrink-0">
          <span className="opacity-0 hover:opacity-100"><IconCheck /></span>
        </button>
      </form>
      <div className="flex-1 min-w-0">
        <p className="text-sm">{task.titulo}</p>
        {task.fecha_limite && (
          <p className="text-xs text-muted-foreground">
            {new Date(task.fecha_limite.slice(0, 10) + 'T00:00:00').toLocaleDateString('es-ES', { day: 'numeric', month: 'short' })}
          </p>
        )}
      </div>
      <span className={`text-[10px] font-semibold px-2 py-0.5 rounded-full ${prioColors[task.prioridad] ?? 'bg-muted text-muted-foreground'}`}>
        {task.prioridad}
      </span>
    </div>
  )
}

// ─── Page ─────────────────────────────────────────────────────────────────────

export default async function Home() {
  await connection()

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/auth/login')

  const hoy = new Date(); hoy.setHours(0, 0, 0, 0)
  const todayStr = hoy.toISOString().split('T')[0]
  const mesActualStr = todayStr.slice(0, 7)

  const [
    { data: tasks },
    { data: seguros },
    { data: inversiones },
    { data: cuentas },
    { data: documentos },
    events,
    threads,
    { movimientos, error: errorDrive },
    { facturas: facturasLuz },
  ] = await Promise.all([
    supabase.from('tasks').select('*').eq('user_id', user.id).neq('estado', 'completada').order('fecha_limite', { ascending: true, nullsFirst: false }),
    supabase.from('seguros').select('id,fecha_vencimiento,prima_anual').eq('user_id', user.id),
    supabase.from('inversiones').select('id,nombre,tipo,broker,valor_actual,coste_total,rentabilidad_pct').eq('user_id', user.id),
    supabase.from('cuentas_ahorro').select('id,saldo,activa,nombre,tae').eq('user_id', user.id),
    supabase.from('documentos').select('id,fecha_vencimiento').eq('user_id', user.id),
    getCalendarEvents(7),
    getUnreadThreads(),
    getMovimientosDrive(),
    getFacturasLuz(),
  ])

  const classified = await classifyEmails(threads)
  const responder = classified.filter(e => e.categoria === 'responder_hoy')
  const esperando = classified.filter(e => e.categoria === 'esperando_respuesta')
  const informativos = classified.filter(e => e.categoria === 'informativo')

  const totalInversiones = (inversiones ?? []).reduce((s, i) => s + (i.valor_actual ?? i.coste_total ?? 0), 0)
  const totalCoste = (inversiones ?? []).reduce((s, i) => s + (i.coste_total ?? 0), 0)
  const rentabilidad = totalCoste > 0 ? ((totalInversiones - totalCoste) / totalCoste) * 100 : 0
  const totalAhorro = (cuentas ?? []).filter(c => c.activa).reduce((s, c) => s + (c.saldo ?? 0), 0)
  const totalPatrimonio = totalInversiones + totalAhorro

  const datosMeses = gastosPorMes(movimientos)
  const mesMasReciente = datosMeses.length > 0 ? datosMeses[datosMeses.length - 1].mes : mesActualStr
  const mesAnteriorStr = datosMeses.length > 1 ? datosMeses[datosMeses.length - 2].mes : null

  const gastosMesActual = movimientos.filter(m => m.tipo === 'gasto' && m.fecha.startsWith(mesMasReciente))
  const totalGastosMes = gastosMesActual.reduce((s, m) => s + Math.abs(m.importe), 0)
  const totalGastosMesAnterior = mesAnteriorStr
    ? movimientos.filter(m => m.tipo === 'gasto' && m.fecha.startsWith(mesAnteriorStr)).reduce((s, m) => s + Math.abs(m.importe), 0)
    : 0

  const categorias: Record<string, number> = {}
  for (const m of gastosMesActual) {
    const cat = categorizarConcepto(m.concepto)
    categorias[cat] = (categorias[cat] ?? 0) + Math.abs(m.importe)
  }
  const categoriasOrdenadas = Object.entries(categorias).sort((a, b) => b[1] - a[1])
  const maxCategoria = categoriasOrdenadas[0]?.[1] ?? 1

  const hormiga = detectarGastosHormiga(movimientos, mesMasReciente)

  const consejos = generarConsejos({
    gastosMes: totalGastosMes,
    mesAnterior: totalGastosMesAnterior,
    hormiga,
    categorias,
    rentabilidad,
    totalPatrimonio,
  })

  const ultimaFactura = facturasLuz[0] ?? null

  function diasHasta(f: string | null) {
    if (!f) return null
    const v = new Date(f); v.setHours(0, 0, 0, 0)
    return Math.round((v.getTime() - hoy.getTime()) / 86400000)
  }
  const segurosAlerta = (seguros ?? []).filter(s => { const d = diasHasta(s.fecha_vencimiento); return d !== null && d <= 60 }).length
  const docAlerta = (documentos ?? []).filter(d => { const dias = diasHasta(d.fecha_vencimiento); return dias !== null && dias <= 60 }).length
  const primaAnual = (seguros ?? []).reduce((s, seg) => s + (seg.prima_anual ?? 0), 0)

  const vencidas = tasks?.filter(t => t.fecha_limite && t.fecha_limite.slice(0, 10) < todayStr) ?? []
  const hoyTasks = tasks?.filter(t => t.fecha_limite && t.fecha_limite.slice(0, 10) === todayStr) ?? []
  const proximas = tasks?.filter(t => !t.fecha_limite || t.fecha_limite.slice(0, 10) > todayStr) ?? []

  const mesLabel = (() => {
    const [y, mo] = mesMasReciente.split('-')
    return new Date(Number(y), Number(mo) - 1, 1).toLocaleDateString('es-ES', { month: 'long', year: 'numeric' })
  })()

  async function signOut() {
    'use server'
    const supabase = await createClient()
    await supabase.auth.signOut()
    redirect('/auth/login')
  }

  async function createTask(formData: FormData) {
    'use server'
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return
    const titulo = formData.get('titulo') as string
    const fecha_limite = formData.get('fecha_limite') as string || null
    const prioridad = formData.get('prioridad') as string || 'media'
    if (!titulo?.trim()) return
    await supabase.from('tasks').insert({ user_id: user.id, titulo: titulo.trim(), fecha_limite: fecha_limite || null, prioridad, estado: 'pendiente' })
    revalidatePath('/')
  }

  async function completeTask(formData: FormData) {
    'use server'
    const supabase = await createClient()
    const id = formData.get('id') as string
    await supabase.from('tasks').update({ estado: 'completada' }).eq('id', id)
    revalidatePath('/')
  }

  return (
    <div className="min-h-screen bg-background">
      <header className="sticky top-0 z-10 bg-background/80 backdrop-blur border-b border-border px-6 py-4 flex items-center justify-between max-w-3xl mx-auto">
        <div>
          <h1 className="text-lg font-semibold tracking-tight">Panel de Vida</h1>
          <p className="text-xs text-muted-foreground">
            {hoy.toLocaleDateString('es-ES', { weekday: 'long', day: 'numeric', month: 'long' })}
          </p>
        </div>
        <form action={signOut}>
          <button type="submit" className="text-xs text-muted-foreground hover:text-foreground px-3 py-1.5 border border-border rounded-lg transition-colors">
            Salir
          </button>
        </form>
      </header>

      <main className="max-w-3xl mx-auto px-4 py-6 space-y-8">

        {/* GASTOS — GRÁFICO POR MES */}
        <section className="rounded-2xl border border-border p-5 space-y-5 bg-card">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold">Gastos</h2>
            <Link href="/finanzas" className="text-xs text-muted-foreground hover:text-foreground flex items-center gap-1">
              Ver detalle <IconChevronRight />
            </Link>
          </div>

          {errorDrive ? (
            <p className="text-sm text-orange-600">{errorDrive}</p>
          ) : datosMeses.length === 0 ? (
            <p className="text-sm text-muted-foreground">Sube extractos a Drive para ver los gastos.</p>
          ) : (
            <>
              <GraficoBarras datos={datosMeses} />

              {totalGastosMesAnterior > 0 && (
                <p className={`text-xs font-medium ${totalGastosMes > totalGastosMesAnterior ? 'text-red-500' : 'text-green-600'}`}>
                  {totalGastosMes > totalGastosMesAnterior ? '▲' : '▼'}{' '}
                  {Math.abs(Math.round(((totalGastosMes - totalGastosMesAnterior) / totalGastosMesAnterior) * 100))}% vs mes anterior
                </p>
              )}

              {categoriasOrdenadas.length > 0 && (
                <div className="space-y-2.5 pt-2 border-t border-border">
                  <p className="text-xs text-muted-foreground font-medium uppercase tracking-wide">Por categoría · {mesLabel}</p>
                  {categoriasOrdenadas.slice(0, 8).map(([nombre, total]) => (
                    <BarraCategoria key={nombre} nombre={nombre} total={total} maxTotal={maxCategoria} />
                  ))}
                </div>
              )}
            </>
          )}
        </section>

        {/* GASTOS HORMIGA */}
        {hormiga.length > 0 && (
          <section className="rounded-2xl border border-amber-200 bg-amber-50/60 dark:bg-amber-950/20 dark:border-amber-800 p-5 space-y-3">
            <div className="flex items-center gap-2">
              <span className="text-amber-600"><IconWarn /></span>
              <h2 className="text-sm font-semibold text-amber-800 dark:text-amber-400">Gastos hormiga · {mesLabel}</h2>
            </div>
            <div className="space-y-2">
              {hormiga.map((h, i) => (
                <div key={i} className="flex items-center justify-between text-sm">
                  <span className="text-muted-foreground capitalize">{h.concepto.toLowerCase()}</span>
                  <div className="flex items-center gap-3">
                    <span className="text-xs text-muted-foreground">{h.veces}x</span>
                    <span className="font-medium">{eur(h.total)}</span>
                  </div>
                </div>
              ))}
            </div>
            <p className="text-xs text-amber-700 dark:text-amber-400">
              Total: {eur(hormiga.reduce((s, h) => s + h.total, 0))} en gastos pequeños repetidos
            </p>
          </section>
        )}

        {/* CONSEJOS */}
        {consejos.length > 0 && (
          <section className="rounded-2xl border border-border p-5 space-y-3 bg-card">
            <div className="flex items-center gap-2">
              <span className="text-muted-foreground"><IconBulb /></span>
              <h2 className="text-sm font-semibold">Consejos</h2>
            </div>
            <ul className="space-y-2">
              {consejos.map((c, i) => (
                <li key={i} className="text-sm text-muted-foreground leading-relaxed flex gap-2">
                  <span className="text-foreground font-medium mt-0.5">·</span>
                  <span>{c}</span>
                </li>
              ))}
            </ul>
          </section>
        )}

        {/* INVERSIONES + LUZ */}
        <div className="grid grid-cols-2 gap-4">
          <Link href="/finanzas" className="group rounded-2xl border border-border p-5 space-y-3 bg-card hover:shadow-sm transition-all hover:-translate-y-0.5">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold">Inversiones</h2>
              <span className="opacity-0 group-hover:opacity-100 transition-opacity text-muted-foreground"><IconChevronRight /></span>
            </div>
            <div>
              <p className="text-2xl font-bold">{eur(totalPatrimonio)}</p>
              <p className="text-xs text-muted-foreground">patrimonio total</p>
            </div>
            {totalCoste > 0 && (
              <p className={`text-xs font-semibold ${rentabilidad >= 0 ? 'text-emerald-600' : 'text-red-500'}`}>
                {rentabilidad >= 0 ? '+' : ''}{rentabilidad.toFixed(2)}% rentabilidad
              </p>
            )}
            {(inversiones ?? []).length > 0 && (
              <div className="space-y-1 pt-2 border-t border-border">
                {(inversiones ?? []).slice(0, 3).map(inv => (
                  <div key={inv.id} className="flex justify-between text-xs">
                    <span className="text-muted-foreground truncate">{inv.nombre}</span>
                    <span className="font-medium ml-2 flex-shrink-0">{eur(inv.valor_actual ?? inv.coste_total ?? 0)}</span>
                  </div>
                ))}
                {(inversiones ?? []).length > 3 && (
                  <p className="text-xs text-muted-foreground">+{(inversiones ?? []).length - 3} más</p>
                )}
              </div>
            )}
          </Link>

          <Link href="/luz" className="group rounded-2xl border border-border p-5 space-y-3 bg-card hover:shadow-sm transition-all hover:-translate-y-0.5">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold">Luz</h2>
              <span className="opacity-0 group-hover:opacity-100 transition-opacity text-muted-foreground"><IconChevronRight /></span>
            </div>
            {ultimaFactura ? (
              <>
                <div>
                  <p className="text-2xl font-bold">{eur(ultimaFactura.importe_total, 2)}</p>
                  <p className="text-xs text-muted-foreground">última factura</p>
                </div>
                <div className="space-y-1 pt-2 border-t border-border text-xs">
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">kWh</span>
                    <span className="font-medium">{ultimaFactura.kwh_total} kWh</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">Precio medio</span>
                    <span className="font-medium">{ultimaFactura.precio_kwh.toFixed(4)} €/kWh</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">Periodo</span>
                    <span className="font-medium">
                      {new Date(ultimaFactura.periodo_desde + 'T00:00:00').toLocaleDateString('es-ES', { day: 'numeric', month: 'short' })}
                      {' – '}
                      {new Date(ultimaFactura.periodo_hasta + 'T00:00:00').toLocaleDateString('es-ES', { day: 'numeric', month: 'short' })}
                    </span>
                  </div>
                </div>
              </>
            ) : (
              <p className="text-sm text-muted-foreground">Sin facturas. Sube PDFs a Drive.</p>
            )}
          </Link>
        </div>

        {/* SEGUROS */}
        <Link href="/seguros" className="group flex items-center justify-between rounded-2xl border border-border p-5 bg-card hover:shadow-sm transition-all hover:-translate-y-0.5">
          <div className="space-y-0.5">
            <h2 className="text-sm font-semibold">Seguros</h2>
            {primaAnual > 0 && <p className="text-xs text-muted-foreground">{eur(primaAnual)} / año</p>}
          </div>
          <div className="flex items-center gap-3">
            {segurosAlerta > 0 && (
              <span className="px-2 py-0.5 text-[10px] font-semibold rounded-full bg-red-100 text-red-700">{segurosAlerta} vence pronto</span>
            )}
            <span className="text-muted-foreground opacity-0 group-hover:opacity-100 transition-opacity"><IconChevronRight /></span>
          </div>
        </Link>

        {/* DOCUMENTOS */}
        <Link href="/documentos" className="group flex items-center justify-between rounded-2xl border border-border p-5 bg-card hover:shadow-sm transition-all hover:-translate-y-0.5">
          <div className="space-y-0.5">
            <h2 className="text-sm font-semibold">Documentos</h2>
            <p className="text-xs text-muted-foreground">ITV, contratos, recibos</p>
          </div>
          <div className="flex items-center gap-3">
            {docAlerta > 0 && (
              <span className="px-2 py-0.5 text-[10px] font-semibold rounded-full bg-red-100 text-red-700">{docAlerta} vence pronto</span>
            )}
            <span className="text-muted-foreground opacity-0 group-hover:opacity-100 transition-opacity"><IconChevronRight /></span>
          </div>
        </Link>

        {/* TAREAS */}
        <section className="space-y-4">
          <h2 className="text-xs font-semibold text-muted-foreground uppercase tracking-widest">Tareas</h2>
          <form action={createTask} className="flex gap-2 flex-wrap">
            <input name="titulo" placeholder="Nueva tarea..." required
              className="flex-1 min-w-0 px-3 py-2 text-sm border border-border rounded-xl bg-background focus:outline-none focus:ring-2 focus:ring-ring" />
            <input name="fecha_limite" type="date"
              className="px-3 py-2 text-sm border border-border rounded-xl bg-background focus:outline-none focus:ring-2 focus:ring-ring" />
            <select name="prioridad"
              className="px-3 py-2 text-sm border border-border rounded-xl bg-background focus:outline-none focus:ring-2 focus:ring-ring">
              <option value="alta">Alta</option>
              <option value="media">Media</option>
              <option value="baja">Baja</option>
            </select>
            <button type="submit"
              className="px-4 py-2 text-sm font-medium bg-foreground text-background rounded-xl hover:opacity-80 transition-opacity">
              Añadir
            </button>
          </form>
          {vencidas.length > 0 && (
            <div className="space-y-2">
              <p className="text-xs font-semibold text-red-600 uppercase tracking-wide">Vencidas · {vencidas.length}</p>
              {vencidas.map(t => <TaskRow key={t.id} task={t} completeTask={completeTask} />)}
            </div>
          )}
          {hoyTasks.length > 0 && (
            <div className="space-y-2">
              <p className="text-xs font-semibold text-orange-600 uppercase tracking-wide">Hoy · {hoyTasks.length}</p>
              {hoyTasks.map(t => <TaskRow key={t.id} task={t} completeTask={completeTask} />)}
            </div>
          )}
          {proximas.length > 0 && (
            <div className="space-y-2">
              <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">Próximas · {proximas.length}</p>
              {proximas.map(t => <TaskRow key={t.id} task={t} completeTask={completeTask} />)}
            </div>
          )}
          {(tasks?.length ?? 0) === 0 && <p className="text-sm text-muted-foreground">No hay tareas pendientes.</p>}
        </section>

        {/* AGENDA */}
        <section className="space-y-3">
          <h2 className="text-xs font-semibold text-muted-foreground uppercase tracking-widest flex items-center gap-2">
            <IconAgenda /> Agenda — próximos 7 días
          </h2>
          {events.length === 0 ? (
            <p className="text-sm text-muted-foreground">No hay eventos próximos.</p>
          ) : (
            <div className="space-y-2">
              {events.map(event => {
                const start = event.start?.dateTime ? new Date(event.start.dateTime) : event.start?.date ? new Date(event.start.date) : null
                const end = event.end?.dateTime ? new Date(event.end.dateTime) : null
                return (
                  <div key={event.id} className="p-3 rounded-xl border border-border flex items-start gap-3">
                    <div className="flex-shrink-0 w-10 text-center pt-0.5">
                      <p className="text-lg font-bold leading-none">{start?.getDate()}</p>
                      <p className="text-[10px] text-muted-foreground uppercase">{start?.toLocaleDateString('es-ES', { month: 'short' })}</p>
                    </div>
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-medium">{event.summary ?? '(Sin título)'}</p>
                      <p className="text-xs text-muted-foreground">
                        {start?.toLocaleDateString('es-ES', { weekday: 'short' })}
                        {start?.getHours() !== 0 && ` · ${start?.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' })}`}
                        {end && ` → ${end.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' })}`}
                      </p>
                      {event.hangoutLink && <a href={event.hangoutLink} target="_blank" rel="noopener noreferrer" className="text-xs text-blue-500 hover:underline">Unirse</a>}
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </section>

        {/* CORREOS */}
        <section className="space-y-3">
          <h2 className="text-xs font-semibold text-muted-foreground uppercase tracking-widest flex items-center gap-2">
            <IconMail /> Correos
          </h2>
          {responder.length > 0 && (
            <div className="space-y-2">
              <p className="text-xs font-semibold text-red-600 uppercase tracking-wide">Responder hoy · {responder.length}</p>
              {responder.map(e => (
                <a key={e.id} href={`https://mail.google.com/mail/#inbox/${e.id}`} target="_blank" rel="noopener noreferrer"
                  className="flex items-start gap-3 p-3 rounded-xl border border-red-200 bg-red-50/50 hover:bg-red-50 transition-colors">
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-medium truncate">{e.subject}</p>
                    <p className="text-xs text-muted-foreground truncate">{e.from}</p>
                    {e.resumen && <p className="text-xs text-muted-foreground mt-0.5 line-clamp-2">{e.resumen}</p>}
                  </div>
                  <IconChevronRight />
                </a>
              ))}
            </div>
          )}
          {esperando.length > 0 && (
            <div className="space-y-2">
              <p className="text-xs font-semibold text-amber-600 uppercase tracking-wide">Esperando respuesta · {esperando.length}</p>
              {esperando.map(e => (
                <a key={e.id} href={`https://mail.google.com/mail/#inbox/${e.id}`} target="_blank" rel="noopener noreferrer"
                  className="flex items-start gap-3 p-3 rounded-xl border border-amber-200 bg-amber-50/50 hover:bg-amber-50 transition-colors">
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-medium truncate">{e.subject}</p>
                    <p className="text-xs text-muted-foreground truncate">{e.from}</p>
                  </div>
                  <IconChevronRight />
                </a>
              ))}
            </div>
          )}
          <p className="text-xs text-muted-foreground">{informativos.length} correos informativos</p>
        </section>

      </main>
    </div>
  )
}
       
            
                  
          
