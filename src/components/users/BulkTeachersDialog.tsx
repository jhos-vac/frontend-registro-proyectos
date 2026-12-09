import { useRef, useState } from "react"
import { CheckCircle2, Download, FileDown, FileSpreadsheet, KeyRound, UploadCloud } from "lucide-react"
import * as XLSX from "xlsx"
import api from "@/api/axios"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { INSTITUTIONAL_DOMAINS, INSTITUTIONAL_EMAIL_HINT, isInstitutionalEmail } from "@/lib/institutional"
import { DEFAULT_PASSWORD } from "@/lib/password"
import type { Career } from "@/lib/types"

/** Normaliza encabezados y nombres: minúsculas y sin tildes ("Contraseña" -> "contrasena"). */
const norm = (k: string) => k.normalize("NFD").replace(/[̀-ͯ]/g, "").trim().toLowerCase()
const COLUMNS = ["nombre", "correo", "carrera", "niveles", "estado"] as const
type Row = Record<(typeof COLUMNS)[number], string>
type Result = { created: number; updated: number; assigned: number }

/** "1, 2" / "1-3" / "2" -> [1, 2]; null si hay algo que no es un nivel del 1 al 4. */
function parseLevels(raw: string): number[] | null {
  const out = new Set<number>()
  for (const part of raw.split(/[,;\s]+/).filter(Boolean)) {
    const range = part.match(/^([1-4])-([1-4])$/)
    if (range) { for (let n = +range[1]; n <= +range[2]; n++) out.add(n); continue }
    if (!/^[1-4]$/.test(part)) return null
    out.add(+part)
  }
  return [...out].sort()
}

function writeSheet(rows: Row[], careers: Career[], fileName: string) {
  const ws = XLSX.utils.json_to_sheet(rows, { header: [...COLUMNS] })
  ws["!cols"] = [{ wch: 32 }, { wch: 36 }, { wch: 34 }, { wch: 10 }, { wch: 10 }]
  const help = XLSX.utils.aoa_to_sheet([
    ["Cómo llenar la plantilla"],
    ["Una fila por docente con nombre, correo, carrera, niveles y estado."],
    [INSTITUTIONAL_EMAIL_HINT],
    ["carrera: escribe el nombre tal como aparece en la lista de abajo."],
    ["niveles: los niveles (1 a 4) que atiende en esa carrera en el período activo, separados por coma. Ej.: 1, 2. Puede quedar vacío."],
    ["Si el docente atiende niveles de otra carrera, agrega otra fila con el mismo correo y esa carrera."],
    ["estado: activo o inactivo. El inactivo no puede entrar al sistema ni pasa al período siguiente."],
    [`Los docentes nuevos ingresan con la contraseña inicial ${DEFAULT_PASSWORD} y deben cambiarla al entrar. Los que ya existen se actualizan.`],
    ["Si una fila tiene un error, no se aplica ningún cambio: corrige y vuelve a subir el archivo."],
    [],
    ["Carreras"],
    ...careers.map((c) => [c.name]),
  ])
  help["!cols"] = [{ wch: 110 }]
  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, ws, "Docentes")
  XLSX.utils.book_append_sheet(wb, help, "Instrucciones")
  XLSX.writeFile(wb, fileName)
}

/**
 * Alta y actualización de docentes por archivo, dentro de «Usuarios y roles».
 * Plantilla: nombre, correo, carrera, niveles y estado (sin contraseña). Los niveles se
 * asignan en el período activo. «Exportar docentes actuales» descarga la plantilla llena
 * para revisarla y subirla al empezar el período siguiente. Todo o nada.
 */
export function BulkTeachersDialog({ open, onOpenChange, careers, onDone }: {
  open: boolean; onOpenChange: (o: boolean) => void; careers: Career[]; onDone: (r: Result) => void
}) {
  const [busy, setBusy] = useState(false)
  const [errors, setErrors] = useState<string[]>([])
  const [result, setResult] = useState<Result | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  const close = (o: boolean) => { if (!o) { setErrors([]); setResult(null) } onOpenChange(o) }

  const downloadTemplate = () => {
    const domain = INSTITUTIONAL_DOMAINS[0] || "sudamericano.edu.ec"
    writeSheet(
      [{ nombre: "María López Hernández", correo: `maria.lopez@${domain}`, carrera: careers[0]?.name || "", niveles: "1, 2", estado: "activo" }],
      careers, "plantilla-docentes.xlsx",
    )
  }

  const exportCurrent = async () => {
    setErrors([]); setBusy(true)
    try {
      const res = await api.get<Row[]>("/api/users/teachers/export")
      if (!res.data.length) { setErrors(["Todavía no hay docentes registrados."]); return }
      writeSheet(res.data, careers, `docentes-${new Date().toISOString().slice(0, 10)}.xlsx`)
    } catch { setErrors(["No se pudo exportar la lista de docentes."]) } finally { setBusy(false) }
  }

  const uploadFile = async (file?: File) => {
    if (!file) return
    setErrors([]); setResult(null); setBusy(true)
    try {
      const wb = XLSX.read(await file.arrayBuffer())
      const raw = XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets[wb.SheetNames[0]], { defval: "" })
      const errs: string[] = []
      const teachers = raw
        .map((r) => { const row: Record<string, string> = {}; Object.entries(r).forEach(([k, v]) => { row[norm(k)] = String(v ?? "").trim() }); return row })
        .filter((row) => Object.values(row).some(Boolean)) // filas vacías al final del Excel
        .map((row, i) => {
          const name = row.nombre || row.name || ""
          const email = (row.correo || row.email || "").toLowerCase()
          const careerName = row.carrera || row.career || ""
          const career = careers.find((c) => norm(c.name) === norm(careerName))
          const levels = parseLevels(row.niveles || row.nivel || "")
          const estado = norm(row.estado || "activo")
          const label = `Fila ${i + 1}${email ? ` (${email})` : ""}`
          if (!name) errs.push(`${label}: falta el nombre.`)
          if (!isInstitutionalEmail(email)) errs.push(`${label}: ${INSTITUTIONAL_EMAIL_HINT}`)
          if (!career) errs.push(`${label}: la carrera «${careerName}» no existe (copia el nombre de la hoja Instrucciones).`)
          if (!levels) errs.push(`${label}: los niveles deben ser números del 1 al 4 separados por coma (ej.: 1, 2).`)
          if (!["activo", "inactivo"].includes(estado)) errs.push(`${label}: el estado debe ser «activo» o «inactivo».`)
          return { name, email, careerId: career?.id || "", levels: levels || [], active: estado !== "inactivo" }
        })
      if (!teachers.length) throw new Error("El archivo no tiene docentes.")
      if (errs.length) { setErrors(errs); return }
      const res = await api.post<Result>("/api/users/create-teachers", { teachers })
      setResult(res.data)
      onDone(res.data)
    } catch (e) {
      const err = e as { message?: string; response?: { data?: { message?: string | string[] } } }
      const m = err.response?.data?.message
      setErrors(Array.isArray(m)
        ? m.map((l) => l.replace(/^teachers\.(\d+)\./, (_: string, n: string) => `Fila ${Number(n) + 1}: `))
        : [m || err.message || "No se pudo procesar el archivo."])
    } finally { setBusy(false); if (fileRef.current) fileRef.current.value = "" }
  }

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><FileSpreadsheet className="size-5 text-brand-700" /> Carga masiva de docentes</DialogTitle>
          <DialogDescription>
            Un docente por fila: nombre, correo, carrera, niveles que atiende en el período activo y estado. Los que ya existen se actualizan. Si alguna fila tiene un error no se aplica nada y te mostramos qué corregir.
          </DialogDescription>
        </DialogHeader>

        {result ? (
          <div className="space-y-3">
            <p className="flex items-center gap-2 rounded-md bg-emerald-50 px-3 py-2 text-sm text-emerald-800">
              <CheckCircle2 className="size-4 shrink-0" />
              {result.created} nuevo{result.created === 1 ? "" : "s"}, {result.updated} actualizado{result.updated === 1 ? "" : "s"} y {result.assigned} nivel{result.assigned === 1 ? "" : "es"} asignado{result.assigned === 1 ? "" : "s"} en el período activo.
            </p>
            {result.created > 0 && (
              <p className="flex gap-2 text-sm text-slate-600">
                <KeyRound className="mt-0.5 size-4 shrink-0 text-amber-600" />
                <span>Los nuevos ingresan con su correo y la contraseña inicial <strong className="font-mono text-slate-900">{DEFAULT_PASSWORD}</strong>. El sistema les pedirá cambiarla en su primer ingreso.</span>
              </p>
            )}
            <div className="flex gap-2">
              <Button size="sm" onClick={() => close(false)}>Listo</Button>
            </div>
          </div>
        ) : (
          <>
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" size="sm" className="gap-1.5" onClick={downloadTemplate} disabled={!careers.length}><Download className="size-4" /> Plantilla vacía</Button>
              <Button variant="outline" size="sm" className="gap-1.5" onClick={exportCurrent} disabled={busy || !careers.length}><FileDown className="size-4" /> Exportar docentes actuales</Button>
            </div>
            <p className="text-xs text-slate-500">Para el período siguiente: exporta los docentes actuales, ajusta niveles y estado, y vuelve a subir el archivo.</p>
            <label htmlFor="t-bulk" className="flex cursor-pointer flex-col items-center rounded-xl border-2 border-dashed border-slate-300 bg-white p-8 text-center hover:border-brand-600">
              <UploadCloud className="mb-2 size-8 text-brand-600" />
              <span className="text-sm font-semibold text-slate-800">{busy ? "Procesando…" : "Subir archivo (.xlsx, .xls)"}</span>
              <span className="mt-1 text-xs text-slate-500">Hasta 200 filas por archivo.</span>
            </label>
            <input ref={fileRef} id="t-bulk" type="file" accept=".xlsx,.xls" className="hidden" disabled={busy} onChange={(e) => uploadFile(e.target.files?.[0])} />
          </>
        )}

        {errors.length > 0 && (
          <div role="alert" className="max-h-56 overflow-y-auto rounded-md bg-red-50 px-3 py-2 text-sm text-red-700">
            <p className="mb-1 font-semibold">No se aplicó ningún cambio. Corrige estos puntos y vuelve a intentarlo:</p>
            <ul className="list-disc space-y-0.5 pl-4">{errors.map((e, i) => <li key={i}>{e}</li>)}</ul>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
