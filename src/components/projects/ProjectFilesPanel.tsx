import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { Download, Eye, ExternalLink, FilePlus2, FileText, Folder, FolderOpen, Github, LayoutGrid, Link2, List, Loader2, Lock, Play, Search, Star, Trash2, Upload, X } from "lucide-react"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import api from "@/api/axios"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { apiError, selectCls } from "@/lib/types"

type Doc = { id: string; kind: string; title?: string | null; description?: string | null; originalName: string; size: number; createdAt: string; uploadedBy?: { name: string } | null }
type LinkRow = { id: string; type: string; label: string | null; url: string; ref: string | null; isFinal: boolean }
type P = { id: string; createdBy: string | null; status: string }

const KIND: Record<string, string> = { informe: "Informe", presentacion: "Presentación", otro: "Otro" }
const TYPE: Record<string, string> = { repositorio: "Repositorio", demo: "Demo en línea", video: "Video", otro: "Otro" }
const MAX_MB = 20
const MAX_FILES = 10
/** Documento elegido y aún no subido: el docente le pone título, tipo y descripción. */
type Pending = { file: File; title: string; kind: string; description: string; error?: string }
const baseName = (n: string) => n.replace(/\.pdf$/i, "").replace(/[_-]+/g, " ").trim()

/** Carpetas del explorador: los documentos por tipo y los enlaces. */
type FolderKey = "todos" | "informe" | "presentacion" | "otro" | "enlaces"
const FOLDERS: { key: FolderKey; label: string }[] = [
  { key: "todos", label: "Todo" },
  { key: "informe", label: "Informes" },
  { key: "presentacion", label: "Presentaciones" },
  { key: "otro", label: "Otros" },
  { key: "enlaces", label: "Enlaces" },
]
type Sort = "recientes" | "antiguos" | "nombre" | "tamano"
const norm = (t: string) => t.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()

const size = (b: number) => (b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`)
const hostOf = (u: string) => { try { return new URL(u).hostname.replace(/^www\./, "") } catch { return u } }

/**
 * Motivo por el que el usuario no puede modificar archivos/enlaces (null = puede). Espeja la regla del
 * servidor: ADMIN, el docente que registró el proyecto o el asignado a su carrera y nivel (canEdit),
 * mientras el proyecto no esté finalizado.
 */
export function filesLockReason(p: P, canEdit: boolean, isAdmin: boolean): string | null {
  if (isAdmin) return null
  if (!canEdit) return "Solo el docente a cargo del proyecto puede adjuntar archivos y enlaces."
  if (/complet|finaliz/i.test(p.status || "")) return "El proyecto está finalizado: ya no se pueden modificar sus archivos ni enlaces."
  return null
}

export function ProjectFilesPanel({ project, canEdit, isAdmin }: { project: P; canEdit: boolean; isAdmin: boolean }) {
  const [docs, setDocs] = useState<Doc[]>([])
  const [links, setLinks] = useState<LinkRow[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState<number | null>(null)
  const [err, setErr] = useState("")
  const [pending, setPending] = useState<Pending[]>([])
  const [lt, setLt] = useState("repositorio"); const [lurl, setLurl] = useState(""); const [llabel, setLlabel] = useState("")
  const [lref, setLref] = useState(""); const [lfinal, setLfinal] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)
  const lock = filesLockReason(project, canEdit, isAdmin)
  // FE-11: explorador (carpeta, búsqueda, orden, vista y vista previa)
  const [folder, setFolder] = useState<FolderKey>("todos")
  const [q, setQ] = useState("")
  const [sort, setSort] = useState<Sort>("recientes")
  const [view, setView] = useState<"lista" | "cuadricula">("lista")
  const [preview, setPreview] = useState<{ doc: Doc; url: string } | null>(null)
  const [opening, setOpening] = useState<string | null>(null)
  const [dragging, setDragging] = useState(false)

  const load = useCallback(async () => {
    try {
      const [d, l] = await Promise.all([api.get<Doc[]>(`/api/projects/${project.id}/documents`), api.get<LinkRow[]>(`/api/projects/${project.id}/links`)])
      setDocs(d.data); setLinks(l.data)
    } catch (e) { setErr(apiError(e, "No se pudieron cargar los archivos.")) } finally { setLoading(false) }
  }, [project.id])
  useEffect(() => { setLoading(true); setErr(""); load() }, [load])

  /** Agrega los PDF elegidos a la lista de pendientes (se suben al confirmar). */
  const pick = (files: FileList | null) => {
    setErr("")
    const chosen = Array.from(files || [])
    if (fileRef.current) fileRef.current.value = ""
    const bad = chosen.filter((f) => !/\.pdf$/i.test(f.name) && f.type !== "application/pdf")
    const big = chosen.filter((f) => f.size > MAX_MB * 1048576)
    const ok = chosen.filter((f) => !bad.includes(f) && !big.includes(f))
    const msgs: string[] = []
    if (bad.length) msgs.push(`Solo se permiten PDF: se omitió ${bad.map((f) => `«${f.name}»`).join(", ")}.`)
    if (big.length) msgs.push(`Superan ${MAX_MB} MB: ${big.map((f) => `«${f.name}»`).join(", ")}.`)
    setPending((p) => {
      const room = MAX_FILES - p.length
      if (ok.length > room) msgs.push(`Puedes subir hasta ${MAX_FILES} documentos a la vez.`)
      return [...p, ...ok.slice(0, Math.max(0, room)).map((file) => ({ file, title: baseName(file.name), kind: "informe", description: "" }))]
    })
    if (msgs.length) setErr(msgs.join(" "))
  }
  const edit = (i: number, patch: Partial<Pending>) => setPending((p) => p.map((x, j) => (j === i ? { ...x, ...patch } : x)))

  /** Sube los pendientes uno por uno; los que fallan quedan en la lista con su error. */
  const uploadAll = async () => {
    if (!pending.length) return
    if (pending.some((x) => !x.title.trim())) return setErr("Cada documento necesita un título.")
    setErr(""); setBusy(true)
    const failed: Pending[] = []
    for (const [i, x] of pending.entries()) {
      const fd = new FormData()
      fd.append("kind", x.kind); fd.append("title", x.title.trim())
      if (x.description.trim()) fd.append("description", x.description.trim())
      fd.append("file", x.file)
      setProgress(0)
      try {
        await api.post(`/api/projects/${project.id}/documents`, fd, {
          headers: { "Content-Type": "multipart/form-data" },
          onUploadProgress: (e) => setProgress(e.total ? Math.round(((i + e.loaded / e.total) / pending.length) * 100) : null),
        })
      } catch (e) { failed.push({ ...x, error: apiError(e) }) }
    }
    setPending(failed)
    if (failed.length) setErr(`${pending.length - failed.length} de ${pending.length} documentos subidos. Revisa los que quedaron en la lista.`)
    await load()
    setBusy(false); setProgress(null)
  }

  /** Descarga el PDF (desde el disco o Drive, lo resuelve el servidor) y lo muestra o lo guarda. */
  const open = async (d: Doc, inline: boolean) => {
    setErr(""); setOpening(d.id)
    try {
      const res = await api.get(`/api/projects/${project.id}/documents/${d.id}/download`, { responseType: "blob" })
      const url = URL.createObjectURL(new Blob([res.data], { type: "application/pdf" }))
      if (inline) { setPreview({ doc: d, url }); return } // se libera al cerrar la vista previa
      const a = document.createElement("a"); a.href = url; a.download = d.originalName; a.click()
      setTimeout(() => URL.revokeObjectURL(url), 60000)
    } catch (e: any) {
      // con responseType blob el mensaje del servidor llega como Blob
      let msg = "No se pudo descargar el archivo."
      try { msg = JSON.parse(await e.response.data.text()).message || msg } catch { /* sin detalle */ }
      setErr(msg)
    } finally { setOpening(null) }
  }
  const closePreview = () => { if (preview) URL.revokeObjectURL(preview.url); setPreview(null) }
  const downloadPreview = () => {
    if (!preview) return
    const a = document.createElement("a"); a.href = preview.url; a.download = preview.doc.originalName; a.click()
  }

  const counts = useMemo(() => ({
    todos: docs.length + links.length,
    informe: docs.filter((d) => d.kind === "informe").length,
    presentacion: docs.filter((d) => d.kind === "presentacion").length,
    otro: docs.filter((d) => d.kind !== "informe" && d.kind !== "presentacion").length,
    enlaces: links.length,
  }), [docs, links])

  const shownDocs = useMemo(() => {
    if (folder === "enlaces") return []
    const term = norm(q.trim())
    const list = docs
      .filter((d) => folder === "todos" || (folder === "otro" ? d.kind !== "informe" && d.kind !== "presentacion" : d.kind === folder))
      .filter((d) => !term || norm([d.title, d.originalName, d.description, d.uploadedBy?.name].filter(Boolean).join(" ")).includes(term))
    const name = (d: Doc) => norm(d.title || d.originalName)
    return [...list].sort((a, b) =>
      sort === "nombre" ? name(a).localeCompare(name(b))
        : sort === "tamano" ? b.size - a.size
          : sort === "antiguos" ? a.createdAt.localeCompare(b.createdAt)
            : b.createdAt.localeCompare(a.createdAt))
  }, [docs, folder, q, sort])

  const shownLinks = useMemo(() => {
    if (folder !== "todos" && folder !== "enlaces") return []
    const term = norm(q.trim())
    return links.filter((l) => !term || norm([l.label, l.url, TYPE[l.type], l.ref].filter(Boolean).join(" ")).includes(term))
  }, [links, folder, q])

  const removeDoc = async (d: Doc) => {
    if (!window.confirm(`¿Eliminar «${d.title || d.originalName}»?`)) return
    try { await api.delete(`/api/projects/${project.id}/documents/${d.id}`); await load() } catch (e) { setErr(apiError(e)) }
  }

  const addLink = async () => {
    setErr(""); setBusy(true)
    try {
      await api.post(`/api/projects/${project.id}/links`, {
        type: lt, url: lurl.trim(), label: llabel.trim() || undefined, ref: lt === "repositorio" ? lref.trim() || undefined : undefined, isFinal: lfinal,
      })
      setLurl(""); setLlabel(""); setLref(""); setLfinal(false); await load()
    } catch (e) { setErr(apiError(e)) } finally { setBusy(false) }
  }
  const removeLink = async (l: LinkRow) => {
    try { await api.delete(`/api/projects/${project.id}/links/${l.id}`); await load() } catch (e) { setErr(apiError(e)) }
  }

  const icon = (t: string, url: string) => (/github\.com/.test(url) ? <Github className="size-4" /> : t === "video" ? <Play className="size-4" /> : <Link2 className="size-4" />)

  return (
    <section className="space-y-5 rounded-lg border border-slate-200 bg-slate-50 p-4" aria-label="Archivos y enlaces">
      {err && <p role="alert" className="rounded-md bg-red-50 px-3 py-2 text-sm text-red-700">{err}</p>}
      {lock && <p className="flex items-start gap-2 text-xs text-slate-500"><Lock className="mt-0.5 size-3.5 shrink-0" /> {lock}</p>}

      {/* FE-11: barra del explorador */}
      <div className="space-y-3">
        <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="Carpetas">
          {FOLDERS.map((f) => {
            const active = folder === f.key
            const Icon = active ? FolderOpen : f.key === "enlaces" ? Link2 : Folder
            return (
              <button key={f.key} type="button" role="tab" aria-selected={active} onClick={() => setFolder(f.key)}
                className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs font-medium transition-colors ${active ? "border-brand-600 bg-brand-50 text-brand-800" : "border-slate-200 bg-white text-slate-600 hover:border-brand-600"}`}>
                <Icon className="size-3.5" /> {f.label}
                <span className={`rounded-full px-1.5 text-[10px] ${active ? "bg-brand-600 text-white" : "bg-slate-100 text-slate-500"}`}>{counts[f.key]}</span>
              </button>
            )
          })}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-[12rem] flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-slate-400" />
            <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Buscar por título, archivo o descripción" aria-label="Buscar archivos" className="h-9 bg-white pl-8" />
          </div>
          <select aria-label="Ordenar" className={`${selectCls} h-9 w-auto!`} value={sort} onChange={(e) => setSort(e.target.value as Sort)}>
            <option value="recientes">Más recientes</option>
            <option value="antiguos">Más antiguos</option>
            <option value="nombre">Nombre (A-Z)</option>
            <option value="tamano">Tamaño</option>
          </select>
          <div className="flex rounded-md border border-slate-200 bg-white p-0.5">
            <Button type="button" variant="ghost" size="icon" className={`size-8 ${view === "lista" ? "bg-slate-100" : ""}`} aria-label="Vista de lista" aria-pressed={view === "lista"} onClick={() => setView("lista")}><List className="size-4" /></Button>
            <Button type="button" variant="ghost" size="icon" className={`size-8 ${view === "cuadricula" ? "bg-slate-100" : ""}`} aria-label="Vista de cuadrícula" aria-pressed={view === "cuadricula"} onClick={() => setView("cuadricula")}><LayoutGrid className="size-4" /></Button>
          </div>
        </div>
      </div>

      {loading ? <Loader2 className="size-4 animate-spin text-slate-400" /> : (
        <>
          {folder !== "enlaces" && (
            shownDocs.length === 0 ? (
              <p className="rounded-md border border-dashed border-slate-300 bg-white px-3 py-6 text-center text-sm text-slate-500">
                {q ? "Ningún documento coincide con la búsqueda." : folder === "todos" ? "Aún no hay documentos." : "No hay documentos en esta carpeta."}
              </p>
            ) : view === "lista" ? (
              <ul className="divide-y divide-slate-200 rounded-md border border-slate-200 bg-white">
                {shownDocs.map((d) => (
                  <li key={d.id} className="flex flex-wrap items-center gap-2 px-3 py-2">
                    <FileText className="size-4 shrink-0 text-brand-600" />
                    <button type="button" className="min-w-0 flex-1 text-left" onClick={() => open(d, true)} title="Vista previa">
                      <p className="truncate text-sm font-medium text-slate-900 hover:text-brand-700" title={d.originalName}>{d.title || d.originalName}</p>
                      {d.description && <p className="line-clamp-2 break-words text-xs text-slate-600">{d.description}</p>}
                      <p className="text-[11px] text-slate-500">{KIND[d.kind] || d.kind} · {d.title ? `${d.originalName} · ` : ""}{size(d.size)} · agregado{d.uploadedBy ? ` por ${d.uploadedBy.name}` : ""} el {new Date(d.createdAt).toLocaleDateString("es-EC")}</p>
                    </button>
                    <div className="flex gap-1">
                      <Button type="button" variant="ghost" size="icon" aria-label={`Vista previa de ${d.title || d.originalName}`} disabled={opening === d.id} onClick={() => open(d, true)}>{opening === d.id ? <Loader2 className="size-4 animate-spin" /> : <Eye className="size-4" />}</Button>
                      <Button type="button" variant="ghost" size="icon" aria-label={`Descargar ${d.title || d.originalName}`} onClick={() => open(d, false)}><Download className="size-4" /></Button>
                      {!lock && <Button type="button" variant="ghost" size="icon" aria-label={`Eliminar ${d.title || d.originalName}`} className="text-red-600 hover:bg-red-50" onClick={() => removeDoc(d)}><Trash2 className="size-4" /></Button>}
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <ul className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {shownDocs.map((d) => (
                  <li key={d.id} className="flex flex-col rounded-md border border-slate-200 bg-white p-3">
                    <button type="button" className="flex flex-1 flex-col items-start gap-2 text-left" onClick={() => open(d, true)} title="Vista previa">
                      <span className="flex size-10 items-center justify-center rounded-md bg-brand-50 text-brand-700">
                        {opening === d.id ? <Loader2 className="size-5 animate-spin" /> : <FileText className="size-5" />}
                      </span>
                      <span className="line-clamp-2 break-words text-sm font-medium text-slate-900">{d.title || d.originalName}</span>
                      <span className="text-[11px] text-slate-500">{KIND[d.kind] || d.kind} · {size(d.size)} · {new Date(d.createdAt).toLocaleDateString("es-EC")}</span>
                    </button>
                    <div className="mt-2 flex justify-end gap-1 border-t border-slate-100 pt-2">
                      <Button type="button" variant="ghost" size="icon" aria-label={`Descargar ${d.title || d.originalName}`} onClick={() => open(d, false)}><Download className="size-4" /></Button>
                      {!lock && <Button type="button" variant="ghost" size="icon" aria-label={`Eliminar ${d.title || d.originalName}`} className="text-red-600 hover:bg-red-50" onClick={() => removeDoc(d)}><Trash2 className="size-4" /></Button>}
                    </div>
                  </li>
                ))}
              </ul>
            )
          )}

          {(folder === "todos" || folder === "enlaces") && (
            <div>
              {folder === "todos" && <h4 className="mb-2 flex items-center gap-2 text-xs font-bold uppercase text-brand-600"><Link2 className="size-4" /> Enlaces y producto final</h4>}
              {shownLinks.length === 0 ? (
                <p className="text-sm text-slate-500">{q && links.length ? "Ningún enlace coincide con la búsqueda." : "Aún no hay enlaces."}</p>
              ) : (
                <ul className="divide-y divide-slate-200 rounded-md border border-slate-200 bg-white">
                  {shownLinks.map((l) => (
                    <li key={l.id} className="flex flex-wrap items-center gap-2 px-3 py-2">
                      <span className="text-brand-600">{icon(l.type, l.url)}</span>
                      <div className="min-w-0 flex-1">
                        <a href={l.url} target="_blank" rel="noopener noreferrer nofollow" className="flex items-center gap-1 truncate text-sm font-medium text-brand-700 hover:underline">
                          {l.label || hostOf(l.url)} <ExternalLink className="size-3 shrink-0" />
                        </a>
                        <p className="truncate text-[11px] text-slate-500">{TYPE[l.type] || l.type} · {hostOf(l.url)}{l.ref ? ` · versión ${l.ref}` : ""}</p>
                      </div>
                      {l.isFinal && <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700 ring-1 ring-inset ring-emerald-200"><Star className="size-3" /> Producto final</span>}
                      {!lock && <Button type="button" variant="ghost" size="icon" aria-label={`Quitar enlace ${l.label || hostOf(l.url)}`} className="text-red-600 hover:bg-red-50" onClick={() => removeLink(l)}><Trash2 className="size-4" /></Button>}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </>
      )}

      {/* Subir documentos (en las carpetas de documentos) o agregar enlaces (en Enlaces) */}
      {folder !== "enlaces" ? (
        <div
          onDragOver={(e) => { if (!lock) { e.preventDefault(); setDragging(true) } }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => { e.preventDefault(); setDragging(false); if (!lock && !busy) pick(e.dataTransfer.files) }}
          className={dragging ? "rounded-md ring-2 ring-brand-600 ring-offset-2" : undefined}>
        {!lock && (
          <div className="mt-3 space-y-3">
            {pending.length > 0 && (
              <ul className="space-y-3">
                {pending.map((x, i) => (
                  <li key={`${x.file.name}-${i}`} className="space-y-2 rounded-md border border-dashed border-slate-300 bg-white p-3">
                    <div className="flex items-center gap-2">
                      <FileText className="size-4 shrink-0 text-slate-400" />
                      <p className="min-w-0 flex-1 truncate text-xs text-slate-500" title={x.file.name}>{x.file.name} · {size(x.file.size)}</p>
                      <Button type="button" variant="ghost" size="icon" disabled={busy} aria-label={`Quitar ${x.file.name}`} onClick={() => setPending((p) => p.filter((_, j) => j !== i))}><X className="size-4" /></Button>
                    </div>
                    <div className="grid gap-2 sm:grid-cols-[1fr_10rem]">
                      <div className="space-y-1"><Label htmlFor={`d-title-${i}`}>Título</Label>
                        <Input id={`d-title-${i}`} value={x.title} maxLength={150} disabled={busy} onChange={(e) => edit(i, { title: e.target.value })} /></div>
                      <div className="space-y-1"><Label htmlFor={`d-kind-${i}`}>Tipo</Label>
                        <select id={`d-kind-${i}`} className={selectCls} value={x.kind} disabled={busy} onChange={(e) => edit(i, { kind: e.target.value })}>
                          {Object.entries(KIND).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                        </select></div>
                    </div>
                    <div className="space-y-1"><Label htmlFor={`d-desc-${i}`}>Descripción (opcional)</Label>
                      <textarea id={`d-desc-${i}`} rows={2} maxLength={1000} disabled={busy} value={x.description} onChange={(e) => edit(i, { description: e.target.value })}
                        className="w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900" /></div>
                    {x.error && <p className="text-xs text-red-600">{x.error}</p>}
                  </li>
                ))}
              </ul>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <input ref={fileRef} type="file" multiple accept="application/pdf,.pdf" className="hidden" onChange={(e) => pick(e.target.files)} />
              <Button type="button" size="sm" variant={pending.length ? "outline" : "default"} className="gap-1.5" disabled={busy || pending.length >= MAX_FILES} onClick={() => fileRef.current?.click()}>
                <FilePlus2 className="size-4" /> {pending.length ? "Agregar más PDF" : "Elegir PDF"}
              </Button>
              {pending.length > 0 && (
                <Button type="button" size="sm" className="gap-1.5" disabled={busy} onClick={uploadAll}>
                  <Upload className="size-4" /> {progress !== null ? `Subiendo ${progress}%` : `Subir ${pending.length} documento${pending.length === 1 ? "" : "s"}`}
                </Button>
              )}
              <span className="text-[11px] text-slate-500">Elige o arrastra aquí varios PDF a la vez. Máximo {MAX_MB} MB por archivo.</span>
            </div>
          </div>
        )}
        </div>
      ) : (
        <div>
        {!lock && (
          <div className="mt-3 grid gap-3 rounded-md border border-dashed border-slate-300 bg-white p-3 sm:grid-cols-2">
            <div className="space-y-1"><Label htmlFor="l-type">Tipo</Label>
              <select id="l-type" className={selectCls} value={lt} onChange={(e) => setLt(e.target.value)}>{Object.entries(TYPE).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></div>
            <div className="space-y-1"><Label htmlFor="l-url">Enlace (https)</Label>
              <Input id="l-url" value={lurl} onChange={(e) => setLurl(e.target.value)} placeholder={lt === "repositorio" ? "https://github.com/usuario/repositorio" : "https://…"} /></div>
            <div className="space-y-1"><Label htmlFor="l-label">Nombre (opcional)</Label>
              <Input id="l-label" value={llabel} maxLength={100} onChange={(e) => setLlabel(e.target.value)} /></div>
            {lt === "repositorio" && (
              <div className="space-y-1"><Label htmlFor="l-ref">Versión final (tag o commit)</Label>
                <Input id="l-ref" value={lref} maxLength={80} onChange={(e) => setLref(e.target.value)} placeholder="v1.0.0" /></div>
            )}
            <label className="flex items-center gap-2 text-sm text-slate-700 sm:col-span-2">
              <input type="checkbox" checked={lfinal} onChange={(e) => setLfinal(e.target.checked)} /> Es el registro del producto final
            </label>
            <div className="sm:col-span-2"><Button type="button" size="sm" disabled={busy || !lurl.trim()} onClick={addLink}>Agregar enlace</Button></div>
          </div>
        )}
        </div>
      )}

      <Dialog open={!!preview} onOpenChange={(o) => { if (!o) closePreview() }}>
        <DialogContent className="flex h-[90vh] w-[95vw] max-w-4xl flex-col gap-3">
          <DialogHeader>
            <DialogTitle className="truncate pr-6">{preview?.doc.title || preview?.doc.originalName}</DialogTitle>
            <DialogDescription className="truncate">{preview && `${KIND[preview.doc.kind] || preview.doc.kind} · ${preview.doc.originalName} · ${size(preview.doc.size)}`}</DialogDescription>
          </DialogHeader>
          {preview && <iframe title={`Vista previa de ${preview.doc.title || preview.doc.originalName}`} src={preview.url} className="min-h-0 w-full flex-1 rounded-md border border-slate-200 bg-white" />}
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="outline" size="sm" className="gap-1.5" onClick={() => preview && window.open(preview.url, "_blank", "noopener")}><ExternalLink className="size-4" /> Abrir en otra pestaña</Button>
            <Button type="button" size="sm" className="gap-1.5" onClick={downloadPreview}><Download className="size-4" /> Descargar</Button>
          </div>
        </DialogContent>
      </Dialog>
    </section>
  )
}
