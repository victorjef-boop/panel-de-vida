import { createClient } from '@/lib/supabase/server'
import { redirect } from 'next/navigation'
import Link from 'next/link'
import { getMovimientosDrive } from '@/lib/google/drive'

export const dynamic = 'force-dynamic'

function mesesDisponibles(movimientos: { fecha: string }[]): string[] {
  const set = new Set<string>()
  for (const m of movimientos) {
    set.add(m.fecha.slice(0, 7))
  }
  return Array.from(set).sort((a, b) => b.localeCompare(a))
}

function formatearMes(mes: string): string {
  const [year, month] = mes.split('-')
  const fecha = new Date(Number(year), Number(month) - 1, 1)
  return fecha.toLocaleDateString('es-ES', { month: 'long', year: 'numeric' })
}

function categorizarConcepto(concepto: string): string {
  const c = concepto.toUpperCase()
  if (c.includes('MERCADONA') || c.includes('LIDL') || c.includes('CARREF') || c.includes('ALDI') || c.includes('CORTE INGLES') || c.includes('DIA ') || c.includes('CONSUM')) return 'Supermercado'
  if (c.includes('UBER') || c.includes('EATS') || c.includes('PIZZER') || c.includes('RESTAUR') || c.includes('CAFE') || c.includes('BAR ') || c.includes('MCDO') || c.includes('BURGER')) return 'Restaurantes'
  if (c.includes('SHELL') || c.includes('GALP') || c.includes('BALLENOIL') || c.includes('E.S.') || c.includes('REPSOL') || c.includes('CEPSA')) return 'Gasolina'
  if (c.includes('ZARA') || c.includes('STRADIVARIUS') || c.includes('DECATHLON') || c.includes('JYSK') || c.includes('PRIMARK') || c.includes('MANGO') || c.includes('H&M')) return 'Ropa'
  if (c.includes('AMORT') || c.includes('PRESTAMO') || c.includes('HIPOTECA')) return 'Préstamo'
  if (c.includes('TARJETA') || c.includes('LIQUID') || c.includes('CONSUMER')) return 'Tarjeta crédito'
  if (c.includes('TRANSF') || c.includes('BIZUM')) return 'Transferencia'
  if (c.includes('CAJERO') || c.includes('REINT')) return 'Efectivo'
  if (c.includes('FARMACIA') || c.includes('CLINICA') || c.includes('MEDIC') || c.includes('DOCTOR')) return 'Salud'
  if (c.includes('IMPUESTO') || c.includes('TRIBUT') || c.includes('HACIENDA') || c.includes('SEGURIDAD SOCIAL')) return 'Impuestos'
  if (c.includes('AUTOESCUEL')) return 'Autoescuela'
  if (c.includes('PARKING') || c.includes('TELPARK') || c.includes('INDIGO')) return 'Parking'
  if (c.includes('AMAZON') || c.includes('ALIEXPRESS') || c.includes('EBAY') || c.includes('PCCOMP')) return 'Compras online'
  if (c.includes('NETFLIX') || c.includes('SPOTIFY') || c.includes('HBO') || c.includes('DISNEY') || c.includes('APPLE')) return 'Suscripciones'
  if (c.includes('AGUA') || c.includes('LUZ') || c.includes('GAS') || c.includes('IBERDROLA') || c.includes('ENDESA') || c.includes('NATURGY')) return 'Suministros'
  if (c.includes('SEGURO') || c.includes('MAPFRE') || c.includes('MUTUA') || c.includes('ALLIANZ')) return 'Seguros'
  return 'Otros'
}

const COLORES_CATEGORIA: Record<string, string> = {
  'Supermercado': 'bg-green-500',
  'Restaurantes': 'bg-orange-500',
  'Gasolina': 'bg-yellow-500',
  'Ropa': 'bg-purple-500',
  'Préstamo': 'bg-red-600',
  'Tarjeta crédito': 'bg-red-400',
  'Transferencia': 'bg-blue-500',
  'Efectivo': 'bg-gray-500',
  'Salud': 'bg-pink-500',
  'Impuestos': 'bg-slate-600',
  'Autoescuela': 'bg-teal-500',
  'Parking': 'bg-amber-600',
  'Compras online': 'bg-cyan-500',
  'Suscripciones': 'bg-indigo-500',
  'Suministros': 'bg-lime-600',
  'Seguros': 'bg-violet-500',
  'Otros': 'bg-gray-400',
}

type SearchParams = Promise<{ mes?: string }>

export default async function FinanzasPage({ searchParams }: { searchParams: SearchParams }) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/auth/login')

  const params = await searchParams

  const [
    { data: inversiones },
    { data: cuentas },
    { movimientos, archivos, error: errorDrive },
  ] = await Promise.all([
    supabase.from('inversiones').select('*').eq('user_id', user.id).order('nombre'),
    supabase.from('cuentas_ahorro').select('*').eq('user_id', user.id).order('nombre'),
    getMovimientosDrive(),
  ])

  // Resumen patrimonial
  const totalInversiones = (inversiones ?? []).reduce((sum, inv) => sum + (inv.valor_actual ?? inv.coste_total ?? 0), 0)
  const totalCoste = (inversiones ?? []).reduce((sum, inv) => sum + (inv.coste_total ?? 0), 0)
  const rentabilidad = totalCoste > 0 ? ((totalInversiones - totalCoste) / totalCoste) * 100 : 0
  const totalAhorro = (cuentas ?? []).filter(c => c.activa).reduce((sum, c) => sum + (c.saldo ?? 0), 0)
  const totalPatrimonio = totalInversiones + totalAhorro

  // Meses disponibles en los extractos
  const meses = mesesDisponibles(movimientos)

  // Mes seleccionado: el que venga en ?mes=, si no el más reciente disponible
  const mesSeleccionado = params.mes && meses.includes(params.mes)
    ? params.mes
    : (meses[0] ?? '')

  const movimientosMes = movimientos.filter(m => m.fecha.startsWith(mesSeleccionado))
  const gastosMes = movimientosMes.filter(m => m.tipo === 'gasto')
  const ingresosMes = movimientosMes.filter(m => m.tipo === 'ingreso')
  const totalGastosMes = gastosMes.reduce((sum, m) => sum + Math.abs(m.importe), 0)
  const totalIngresosMes = ingresosMes.reduce((sum, m) => sum + m.importe, 0)
  const balance = totalIngresosMes - totalGastosMes

  // Categorías
  const gastosPorCategoria: Record<string, number> = {}
  for (const m of gastosMes) {
    const cat = categorizarConcepto(m.concepto)
    gastosPorCategoria[cat] = (gastosPorCategoria[cat] ?? 0) + Math.abs(m.importe)
  }
  const categoriasOrdenadas = Object.entries(gastosPorCategoria).sort((a, b) => b[1] - a[1])

  return (
    <div className="min-h-screen bg-background p-6 max-w-2xl mx-auto space-y-8">
      <div className="flex items-center gap-3">
        <Link href="/" className="text-sm text-muted-foreground hover:text-foreground">← Inicio</Link>
        <h1 className="text-2xl font-semibold">Finanzas</h1>
      </div>

      {/* RESUMEN PATRIMONIAL */}
      <section className="space-y-3">
        <h2 className="text-lg font-medium">Patrimonio</h2>
        <div className="grid grid-cols-3 gap-3">
          <div className="p-4 border border-border rounded-lg space-y-1">
            <p className="text-xs text-muted-foreground">Total</p>
            <p className="text-xl font-semibold">{totalPatrimonio.toLocaleString('es-ES', { style: 'currency', currency: 'EUR' })}</p>
          </div>
          <div className="p-4 border border-border rounded-lg space-y-1">
            <p className="text-xs text-muted-foreground">Inversiones</p>
            <p className="text-xl font-semibold">{totalInversiones.toLocaleString('es-ES', { style: 'currency', currency: 'EUR' })}</p>
            {totalCoste > 0 && (
              <p className={`text-xs font-medium ${rentabilidad >= 0 ? 'text-green-600' : 'text-red-600'}`}>
                {rentabilidad >= 0 ? '+' : ''}{rentabilidad.toFixed(2)}%
              </p>
            )}
          </div>
          <div className="p-4 border border-border rounded-lg space-y-1">
            <p className="text-xs text-muted-foreground">Ahorro</p>
            <p className="text-xl font-semibold">{totalAhorro.toLocaleString('es-ES', { style: 'currency', currency: 'EUR' })}</p>
          </div>
        </div>
      </section>

      {/* INVERSIONES */}
      {(inversiones ?? []).length > 0 && (
        <section className="space-y-3">
          <h2 className="text-lg font-medium">Inversiones</h2>
          <div className="space-y-2">
            {(inversiones ?? []).map((inv) => {
              const rentInv = inv.coste_total > 0 && inv.valor_actual
                ? ((inv.valor_actual - inv.coste_total) / inv.coste_total) * 100
                : inv.rentabilidad_pct ?? null
              return (
                <div key={inv.id} className="p-3 border border-border rounded-lg">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <p className="text-sm font-medium">{inv.nombre}</p>
                      <p className="text-xs text-muted-foreground">{inv.tipo} · {inv.broker}</p>
                      {inv.isin && <p className="text-xs text-muted-foreground font-mono">{inv.isin}</p>}
                    </div>
                    <div className="text-right">
                      <p className="text-sm font-medium">
                        {(inv.valor_actual ?? inv.coste_total ?? 0).toLocaleString('es-ES', { style: 'currency', currency: 'EUR' })}
                      </p>
                      {rentInv !== null && (
                        <p className={`text-xs font-medium ${rentInv >= 0 ? 'text-green-600' : 'text-red-600'}`}>
                          {rentInv >= 0 ? '+' : ''}{rentInv.toFixed(2)}%
                        </p>
                      )}
                    </div>
                  </div>
                </div>
              )
            })}
          </div>
        </section>
      )}

      {/* CUENTAS DE AHORRO */}
      {(cuentas ?? []).filter(c => c.activa).length > 0 && (
        <section className="space-y-3">
          <h2 className="text-lg font-medium">Cuentas remuneradas</h2>
          <div className="space-y-2">
            {(cuentas ?? []).filter(c => c.activa).map((c) => (
              <div key={c.id} className="p-3 border border-border rounded-lg flex items-center justify-between">
                <div>
                  <p className="text-sm font-medium">{c.nombre}</p>
                  {c.entidad && <p className="text-xs text-muted-foreground">{c.entidad}</p>}
                </div>
                <div className="text-right">
                  <p className="text-sm font-medium">{(c.saldo ?? 0).toLocaleString('es-ES', { style: 'currency', currency: 'EUR' })}</p>
                  {c.tae && <p className="text-xs text-green-600">{c.tae}% TAE</p>}
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* GASTOS DESDE DRIVE */}
      <section className="space-y-4">
        <h2 className="text-lg font-medium">Gastos por extracto</h2>

        {errorDrive ? (
          <div className="p-3 border border-orange-200 rounded-lg bg-orange-50 space-y-1">
            <p className="text-sm text-orange-700">{errorDrive}</p>
            <p className="text-xs text-orange-600">
              Sube los XLS del banco a Google Drive en <code className="font-mono">Panel de Vida/extractos</code>
            </p>
          </div>
        ) : (
          <>
            {/* Selector de mes */}
            {meses.length > 0 ? (
              <div className="space-y-2">
                <p className="text-xs text-muted-foreground">
                  {archivos.length} archivo{archivos.length !== 1 ? 's' : ''} · {movimientos.length} movimientos totales
                </p>
                <div className="flex flex-wrap gap-1.5">
                  {meses.map(mes => (
                    <Link
                      key={mes}
                      href={`/finanzas?mes=${mes}`}
                      className={`px-3 py-1.5 text-xs rounded-full border transition-colors ${
                        mes === mesSeleccionado
                          ? 'bg-foreground text-background border-foreground font-medium'
                          : 'border-border text-muted-foreground hover:text-foreground hover:border-foreground'
                      }`}
                    >
                      {formatearMes(mes)}
                    </Link>
                  ))}
                </div>
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">
                No hay extractos. Sube archivos XLS a <code className="font-mono">Panel de Vida/extractos</code> en Drive.
              </p>
            )}

            {mesSeleccionado && (
              <>
                {/* Resumen del mes */}
                <div className="grid grid-cols-3 gap-3">
                  <div className="p-3 border border-border rounded-lg space-y-1">
                    <p className="text-xs text-muted-foreground">Gastos</p>
                    <p className="text-lg font-semibold text-red-600">
                      {totalGastosMes.toLocaleString('es-ES', { style: 'currency', currency: 'EUR' })}
                    </p>
                    <p className="text-xs text-muted-foreground">{gastosMes.length} movimientos</p>
                  </div>
                  <div className="p-3 border border-border rounded-lg space-y-1">
                    <p className="text-xs text-muted-foreground">Ingresos</p>
                    <p className="text-lg font-semibold text-green-600">
                      {totalIngresosMes.toLocaleString('es-ES', { style: 'currency', currency: 'EUR' })}
                    </p>
                    <p className="text-xs text-muted-foreground">{ingresosMes.length} movimientos</p>
                  </div>
                  <div className="p-3 border border-border rounded-lg space-y-1">
                    <p className="text-xs text-muted-foreground">Balance</p>
                    <p className={`text-lg font-semibold ${balance >= 0 ? 'text-green-600' : 'text-red-600'}`}>
                      {balance >= 0 ? '+' : ''}{balance.toLocaleString('es-ES', { style: 'currency', currency: 'EUR' })}
                    </p>
                  </div>
                </div>

                {/* Desglose por categoría */}
                {categoriasOrdenadas.length > 0 && (
                  <div className="space-y-2">
                    <p className="text-sm font-medium">Desglose por categoría</p>
                    {categoriasOrdenadas.map(([cat, total]) => {
                      const pct = totalGastosMes > 0 ? (total / totalGastosMes) * 100 : 0
                      const color = COLORES_CATEGORIA[cat] ?? 'bg-gray-400'
                      return (
                        <div key={cat} className="space-y-1">
                          <div className="flex items-center justify-between text-xs">
                            <span>{cat}</span>
                            <span className="font-medium">
                              {total.toLocaleString('es-ES', { style: 'currency', currency: 'EUR' })}
                              <span className="text-muted-foreground ml-1">({pct.toFixed(0)}%)</span>
                            </span>
                          </div>
                          <div className="h-1.5 bg-muted rounded-full overflow-hidden">
                            <div className={`h-full ${color} rounded-full`} style={{ width: `${pct}%` }} />
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )}

                {/* Lista de movimientos */}
                {movimientosMes.length === 0 ? (
                  <p className="text-sm text-muted-foreground">No hay movimientos en {formatearMes(mesSeleccionado)}.</p>
                ) : (
                  <div className="space-y-1">
                    <p className="text-sm font-medium">Movimientos ({movimientosMes.length})</p>
                    <div className="space-y-1">
                      {movimientosMes.map((m, i) => (
                        <div key={i} className="px-3 py-2 border border-border rounded-lg flex items-center justify-between gap-2">
                          <div className="min-w-0">
                            <p className="text-sm truncate">{m.concepto}</p>
                            <p className="text-xs text-muted-foreground">
                              {new Date(m.fecha + 'T00:00:00').toLocaleDateString('es-ES', { day: 'numeric', month: 'short' })}
                              {' · '}{categorizarConcepto(m.concepto)}
                            </p>
                          </div>
                          <p className={`text-sm font-medium flex-shrink-0 ${m.tipo === 'gasto' ? 'text-red-600' : 'text-green-600'}`}>
                            {m.tipo === 'gasto' ? '-' : '+'}{Math.abs(m.importe).toLocaleString('es-ES', { style: 'currency', currency: 'EUR' })}
                          </p>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </>
            )}
          </>
        )}
      </section>
    </div>
  )
}
