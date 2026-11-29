import { google } from 'googleapis'
import { getGoogleTokens } from './auth'
import * as XLSX from 'xlsx'

const CARPETA_EXTRACTOS = 'Panel de Vida/extractos'

export type Movimiento = {
  fecha: string        // YYYY-MM-DD
  concepto: string
  importe: number      // positivo = ingreso, negativo = gasto
  tipo: 'ingreso' | 'gasto'
}

async function obtenerIdCarpeta(
  drive: ReturnType<typeof google.drive>,
  ruta: string
): Promise<string | null> {
  const partes = ruta.split('/')
  let parentId = 'root'
  for (const parte of partes) {
    const res = await drive.files.list({
      q: `name='${parte}' and mimeType='application/vnd.google-apps.folder' and '${parentId}' in parents and trashed=false`,
      fields: 'files(id)',
      spaces: 'drive',
    })
    const carpeta = res.data.files?.[0]
    if (!carpeta?.id) return null
    parentId = carpeta.id
  }
  return parentId
}

function parsearFechaStr(val: unknown): string | null {
  if (!val) return null
  const s = String(val).trim()
  // dd/mm/yyyy o dd-mm-yyyy
  const m = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/)
  if (m) return `${m[3]}-${m[2].padStart(2,'0')}-${m[1].padStart(2,'0')}`
  // yyyy-mm-dd
  const m2 = s.match(/^(\d{4})-(\d{2})-(\d{2})/)
  if (m2) return s.slice(0, 10)
  // número de serie Excel
  if (typeof val === 'number') {
    const date = XLSX.SSF.parse_date_code(val)
    if (date) return `${date.y}-${String(date.m).padStart(2,'0')}-${String(date.d).padStart(2,'0')}`
  }
  return null
}

function parsearImporte(val: unknown): number {
  if (val === null || val === undefined || val === '') return 0
  if (typeof val === 'number') return val
  const s = String(val).trim().replace(/\./g, '').replace(',', '.')
  return parseFloat(s) || 0
}

/**
 * CaixaBank OLE2 XLS (verificado con extracto real):
 * Fila 0: vacía
 * Fila 1: "MOVIMIENTOS DESDE : dd/mm/yyyy HASTA: dd/mm/yyyy"
 * Fila 2: vacía
 * Fila 3: cabecera — col[1]=Número de cuenta, col[4]=F.Operación, col[6]=Ingreso, col[7]=Gasto, col[14]=Concepto complementario 1
 * Filas 4+: datos
 */
function parsearCaixabank(sheet: XLSX.WorkSheet): Movimiento[] {
  const rows: unknown[][] = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' })
  const movimientos: Movimiento[] = []

  for (const row of rows) {
    if (!Array.isArray(row) || row.length < 8) continue

    // Detectar fila de datos: col[1] debe ser un número de cuenta (contiene espacios y dígitos)
    const cuenta = String(row[1] ?? '').trim()
    if (!cuenta || !/^\d{4}\s/.test(cuenta)) continue

    // col[4] = F. Operación (dd/mm/yyyy)
    const fecha = parsearFechaStr(row[4])
    if (!fecha) continue

    // col[6] = Ingreso (+), col[7] = Gasto (-)
    const ingreso = parsearImporte(row[6])
    const gasto = parsearImporte(row[7])
    if (!ingreso && !gasto) continue

    // col[14] = Concepto complementario 1 — contiene "Fecha de operación: dd-mm-yyyy  NOMBRE COMERCIO"
    // col[10] = Concepto común (código numérico, menos útil)
    // col[11] = Concepto propio
    const concepto14 = String(row[14] ?? '').replace(/\s+/g, ' ').trim()
    const concepto11 = String(row[11] ?? '').replace(/\s+/g, ' ').trim()
    const concepto10 = String(row[10] ?? '').replace(/\s+/g, ' ').trim()

    // Limpiar el prefijo "Fecha de operación: dd-mm-yyyy" del concepto complementario
    const concepto14clean = concepto14
      .replace(/Fecha de operaci[oó]n:\s*\d{2}-\d{2}-\d{4}\s*/i, '')
      .trim()

    const concepto = concepto14clean || concepto11 || concepto10 || 'Sin concepto'

    movimientos.push({
      fecha,
      concepto,
      importe: ingreso > 0 ? ingreso : -gasto,
      tipo: ingreso > 0 ? 'ingreso' : 'gasto',
    })
  }

  return movimientos
}

/**
 * Openbank HTML-XLS:
 * Cabecera: Fecha Operación, Fecha Valor, Concepto, Importe, Saldo
 * Columnas en <td>: 1=fecha, 5=concepto, 7=importe (con celdas vacías intercaladas)
 */
function parsearOpenbank(html: string): Movimiento[] {
  const movimientos: Movimiento[] = []
  const rowMatches = html.match(/<tr[^>]*>([\s\S]*?)<\/tr>/gi) ?? []

  for (const rowHtml of rowMatches) {
    const cells = (rowHtml.match(/<td[^>]*>([\s\S]*?)<\/td>/gi) ?? [])
      .map(td => td.replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim())

    if (cells.length < 8) continue

    const fecha = parsearFechaStr(cells[1])
    if (!fecha) continue

    const concepto = cells[5]
    if (!concepto || concepto === 'Concepto') continue

    const importeRaw = cells[7]
    if (!importeRaw || importeRaw === 'Importe') continue

    const importe = parsearImporte(importeRaw)
    if (importe === 0) continue

    movimientos.push({
      fecha,
      concepto,
      importe,
      tipo: importe >= 0 ? 'ingreso' : 'gasto',
    })
  }

  return movimientos
}

export async function getMovimientosDrive(): Promise<{
  movimientos: Movimiento[]
  archivos: string[]
  error?: string
}> {
  try {
    const auth = await getGoogleTokens()
    if (!auth) return { movimientos: [], archivos: [], error: 'No autenticado con Google' }

    const drive = google.drive({ version: 'v3', auth })
    const carpetaId = await obtenerIdCarpeta(drive, CARPETA_EXTRACTOS)
    if (!carpetaId) {
      return {
        movimientos: [], archivos: [],
        error: `Carpeta "${CARPETA_EXTRACTOS}" no encontrada en Drive.`,
      }
    }

    const listaRes = await drive.files.list({
      q: `'${carpetaId}' in parents and trashed=false and (name contains '.xls' or name contains '.XLS' or name contains '.xlsx')`,
      fields: 'files(id, name)',
      orderBy: 'name',
      spaces: 'drive',
    })

    const archivos = listaRes.data.files ?? []
    if (archivos.length === 0) {
      return {
        movimientos: [], archivos: [],
        error: `No hay archivos XLS en "${CARPETA_EXTRACTOS}".`,
      }
    }

    const nombresArchivos: string[] = []
    const todosMovimientos: Movimiento[] = []

    for (const archivo of archivos) {
      if (!archivo.id) continue
      nombresArchivos.push(archivo.name ?? archivo.id)

      const res = await drive.files.get(
        { fileId: archivo.id, alt: 'media' },
        { responseType: 'arraybuffer' }
      )

      const buffer = Buffer.from(res.data as ArrayBuffer)

      // Detectar si es HTML disfrazado de XLS (Openbank)
      const inicio = buffer.slice(0, 20).toString('utf8').toLowerCase()
      if (inicio.includes('<!doctype') || inicio.includes('<html')) {
        const html = buffer.toString('latin1')
        const movs = parsearOpenbank(html)
        todosMovimientos.push(...movs)
      } else {
        // OLE2 real (CaixaBank)
        const workbook = XLSX.read(buffer, { type: 'buffer', cellDates: false })
        for (const sheetName of workbook.SheetNames) {
          const sheet = workbook.Sheets[sheetName]
          const movs = parsearCaixabank(sheet)
          todosMovimientos.push(...movs)
        }
      }
    }

    todosMovimientos.sort((a, b) => b.fecha.localeCompare(a.fecha))
    return { movimientos: todosMovimientos, archivos: nombresArchivos }

  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Error desconocido'
    return { movimientos: [], archivos: [], error: msg }
  }
}
