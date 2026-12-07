'use client';

/**
 * Projects, Plants & Sites management (Phase 2B). Everyone with SCADA access sees the tree within
 * their scope, with their controllers' counts per node. Create / edit / delete are shown only to
 * super_admin, admin and engineer (the backend enforces the same rule and the scope). Deleting a
 * node that still has children or controllers is refused by the backend (409) and its message is
 * shown as-is.
 */
import { useCallback, useEffect, useId, useState } from 'react';
import Link from 'next/link';
import { useDispatch, useSelector } from 'react-redux';
import {
  AlertTriangle, Building2, Factory, FolderKanban, Loader2, MapPin, Pencil, Plus, RefreshCw, Trash2, X,
} from 'lucide-react';
import type { AppDispatch, RootState } from '@/store/store';
import { fetchHierarchyTree, hierarchyScopeChanged } from '@/store/slices/hierarchySlice';
import { useRole } from '@/hooks/useRole';
import {
  EMPTY_NODE_FORM, HIERARCHY_STATUSES, NodeCounts, NodeForm, NodeFormErrors, NodeKind, PlantNode, ProjectNode, SiteNode, UNASSIGNED,
  buildNodePayload, canManageHierarchy, countsSummary, formFromNode, validateNodeForm,
} from '@/lib/hierarchy';
import { createNodeApi, deleteNodeApi, updateNodeApi } from '@/lib/hierarchyApi';

const KIND_LABEL: Record<NodeKind, string> = { project: 'Project', plant: 'Plant', site: 'Site' };
const inputCls = 'w-full px-3 py-2 text-sm bg-card/80 border border-border/50 rounded-xl outline-none focus:border-brand-500/40 focus:ring-1 focus:ring-brand-500/20 aria-[invalid=true]:border-red-500/60';

type Editor =
  | { mode: 'create'; kind: 'project' }
  | { mode: 'create'; kind: 'plant'; parent: ProjectNode }
  | { mode: 'create'; kind: 'site'; parent: PlantNode; projectName: string }
  | { mode: 'edit'; kind: NodeKind; node: ProjectNode | PlantNode | SiteNode };

function StatusBadge({ status }: { status: string }) {
  return status === 'inactive'
    ? <span className="px-1.5 py-0.5 text-[10px] font-semibold uppercase rounded border border-slate-500/30 text-muted-foreground">Inactive</span>
    : null;
}

function Counts({ c }: { c: NodeCounts }) {
  return (
    <span className="text-xs text-muted-foreground tabular-nums">
      {countsSummary(c)}
      {c.activeAlarms > 0 && <span className="sr-only"> (has active alarms)</span>}
    </span>
  );
}

function Actions({ canManage, onAdd, addLabel, onEdit, onDelete, name }: {
  canManage: boolean; onAdd?: () => void; addLabel?: string; onEdit: () => void; onDelete: () => void; name: string;
}) {
  if (!canManage) return null;
  const btn = 'inline-flex items-center gap-1 px-2 py-1 text-xs rounded-lg border border-border/50 hover:bg-muted/40';
  return (
    <div className="flex flex-wrap items-center gap-1.5 shrink-0">
      {onAdd && <button type="button" onClick={onAdd} className={btn}><Plus className="w-3.5 h-3.5" aria-hidden="true" />{addLabel}</button>}
      <button type="button" onClick={onEdit} className={btn} aria-label={`Edit ${name}`}><Pencil className="w-3.5 h-3.5" aria-hidden="true" />Edit</button>
      <button type="button" onClick={onDelete} className={`${btn} text-red-700 dark:text-red-400 border-red-500/30 hover:bg-red-500/10`} aria-label={`Delete ${name}`}>
        <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />Delete
      </button>
    </div>
  );
}

function NodeEditorDialog({ editor, onClose, onSaved }: { editor: Editor; onClose: () => void; onSaved: (msg: string) => void }) {
  const titleId = useId();
  const kind = editor.kind;
  const initial = editor.mode === 'edit' ? formFromNode(kind, editor.node) : undefined;
  const [form, setForm] = useState<NodeForm>(initial ?? EMPTY_NODE_FORM);
  const [errors, setErrors] = useState<NodeFormErrors>({});
  const [busy, setBusy] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !busy) onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onClose]);

  const set = (k: keyof NodeForm) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => {
    const v = e.target.value;
    setForm((f) => ({ ...f, [k]: v }));
    if (errors[k]) setErrors((x) => ({ ...x, [k]: undefined }));
  };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setServerError(null);
    const found = validateNodeForm(kind, form);
    setErrors(found);
    if (Object.keys(found).length) return;
    const payload = buildNodePayload(kind, form, initial);
    if (editor.mode === 'edit' && !Object.keys(payload).length) { onClose(); return; }
    if (editor.mode === 'create' && editor.kind === 'plant') payload.projectId = editor.parent.id;
    if (editor.mode === 'create' && editor.kind === 'site') payload.plantId = editor.parent.id;
    setBusy(true);
    const r = editor.mode === 'edit' ? await updateNodeApi(kind, editor.node.id, payload) : await createNodeApi(kind, payload);
    setBusy(false);
    if (!r.ok) { setServerError(r.message); return; }
    onSaved(`${KIND_LABEL[kind]} "${form.name.trim()}" ${editor.mode === 'edit' ? 'updated' : 'created'}.`);
  };

  const field = (k: keyof NodeForm, label: string, opts: { required?: boolean; hint?: string; inputMode?: 'decimal' } = {}) => (
    <label className="block min-w-0">
      <span className="block text-xs font-medium text-muted-foreground mb-1">{label}{opts.required && <span className="text-red-600 dark:text-red-400" aria-hidden="true"> *</span>}</span>
      <input className={inputCls} value={form[k]} onChange={set(k)} inputMode={opts.inputMode} aria-invalid={!!errors[k]} />
      {errors[k] ? <span className="block mt-1 text-xs text-red-700 dark:text-red-400">{errors[k]}</span>
        : opts.hint && <span className="block mt-1 text-[11px] text-muted-foreground">{opts.hint}</span>}
    </label>
  );

  const parentLine = editor.mode === 'create' && editor.kind === 'plant' ? `In project ${editor.parent.name}`
    : editor.mode === 'create' && editor.kind === 'site' ? `In ${editor.projectName} › ${editor.parent.name}` : null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <form role="dialog" aria-modal="true" aria-labelledby={titleId} onSubmit={save} noValidate className="w-full max-w-lg max-h-[92vh] overflow-y-auto rounded-2xl border border-border/50 bg-card/95 shadow-xl p-5 space-y-4">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 id={titleId} className="text-base font-semibold">{editor.mode === 'edit' ? `Edit ${KIND_LABEL[kind].toLowerCase()}` : `New ${KIND_LABEL[kind].toLowerCase()}`}</h2>
            {parentLine && <p className="text-xs text-muted-foreground mt-0.5 break-words">{parentLine}</p>}
          </div>
          <button type="button" onClick={onClose} disabled={busy} aria-label="Close" className="p-1 rounded-lg hover:bg-muted/50 disabled:opacity-50"><X className="w-4 h-4" /></button>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {field('code', 'Code', { required: true, hint: 'e.g. ALPHA-01. Letters, digits, - and _.' })}
          {field('name', 'Name', { required: true })}
          {kind === 'project' && field('organization', 'Organization')}
          <label className="block min-w-0">
            <span className="block text-xs font-medium text-muted-foreground mb-1">Status</span>
            <select className={`${inputCls} dark:[color-scheme:dark]`} value={form.status} onChange={set('status')}>
              {HIERARCHY_STATUSES.map((s) => <option key={s} value={s}>{s === 'active' ? 'Active' : 'Inactive (no new controllers)'}</option>)}
            </select>
          </label>
          {kind === 'site' && (
            <>
              <div className="sm:col-span-2">{field('address', 'Address')}</div>
              {field('latitude', 'Latitude', { inputMode: 'decimal', hint: 'Decimal degrees, e.g. 18.5204. For the GIS map.' })}
              {field('longitude', 'Longitude', { inputMode: 'decimal', hint: 'Decimal degrees, e.g. 73.8567.' })}
            </>
          )}
          {kind !== 'site' && (
            <label className="block min-w-0 sm:col-span-2">
              <span className="block text-xs font-medium text-muted-foreground mb-1">Description</span>
              <textarea rows={2} className={`${inputCls} resize-y`} value={form.description} onChange={set('description')} aria-invalid={!!errors.description} />
              {errors.description && <span className="block mt-1 text-xs text-red-700 dark:text-red-400">{errors.description}</span>}
            </label>
          )}
        </div>
        {editor.mode === 'edit' && <p className="text-[11px] text-muted-foreground">Renaming also updates the name shown on linked controllers.</p>}
        {serverError && <p role="alert" className="text-sm text-red-700 dark:text-red-400">{serverError}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} disabled={busy} className="px-4 py-2 text-sm font-medium rounded-xl border border-border/50 disabled:opacity-50">Cancel</button>
          <button type="submit" disabled={busy} className="inline-flex items-center gap-2 px-4 py-2 text-sm font-semibold rounded-xl bg-gradient-to-r from-brand-500 to-cyan-500 text-white disabled:opacity-50">
            {busy && <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />} {editor.mode === 'edit' ? 'Save changes' : 'Create'}
          </button>
        </div>
      </form>
    </div>
  );
}

function DeleteNodeDialog({ target, onClose, onDeleted }: { target: { kind: NodeKind; node: { id: string; name: string } }; onClose: () => void; onDeleted: (msg: string) => void }) {
  const titleId = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const confirm = async () => {
    setBusy(true);
    setError(null);
    const r = await deleteNodeApi(target.kind, target.node.id);
    setBusy(false);
    if (!r.ok) { setError(r.message); return; }
    onDeleted(`${KIND_LABEL[target.kind]} "${target.node.name}" deleted.`);
  };
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <div role="alertdialog" aria-modal="true" aria-labelledby={titleId} className="w-full max-w-md rounded-2xl border border-red-500/30 bg-card/95 shadow-xl p-5 space-y-4">
        <h2 id={titleId} className="flex items-center gap-2 text-base font-semibold"><Trash2 className="w-4 h-4 text-red-600 dark:text-red-400" aria-hidden="true" /> Delete {KIND_LABEL[target.kind].toLowerCase()}?</h2>
        <p className="text-sm text-muted-foreground break-words">&ldquo;{target.node.name}&rdquo; will be removed. This is refused while it still has {target.kind === 'site' ? 'controllers' : 'plants, sites or controllers'}.</p>
        {error && <p role="alert" className="flex items-start gap-2 text-sm text-red-700 dark:text-red-400"><AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />{error}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} disabled={busy} className="px-4 py-2 text-sm font-medium rounded-xl border border-border/50 disabled:opacity-50">Cancel</button>
          <button type="button" onClick={confirm} disabled={busy} className="inline-flex items-center gap-2 px-4 py-2 text-sm font-semibold rounded-xl bg-red-600 text-white disabled:opacity-50">
            {busy && <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />} Delete
          </button>
        </div>
      </div>
    </div>
  );
}

export function HierarchyManager() {
  const dispatch = useDispatch<AppDispatch>();
  const { tree, loading, loaded, error } = useSelector((s: RootState) => s.hierarchy);
  const { role, canAccessModule } = useRole();
  const canManage = canManageHierarchy(role);   // UI hint only; the backend enforces it
  const [editor, setEditor] = useState<Editor | null>(null);
  const [deleting, setDeleting] = useState<{ kind: NodeKind; node: { id: string; name: string } } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const reload = useCallback(() => { dispatch(fetchHierarchyTree()); }, [dispatch]);
  useEffect(() => { reload(); }, [reload]);
  const done = (msg: string) => { setEditor(null); setDeleting(null); setNotice(msg); reload(); };

  const projects = tree?.projects ?? [];
  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="flex items-center gap-2 text-xl sm:text-2xl font-bold"><FolderKanban className="w-5 h-5 text-brand-600 dark:text-brand-400" aria-hidden="true" /> Projects, Plants &amp; Sites</h1>
          <p className="text-sm text-muted-foreground mt-0.5">The asset hierarchy 4G controllers are registered under. Counts show your controllers and their open alarms.</p>
        </div>
        <div className="flex items-center gap-2">
          <button type="button" onClick={reload} disabled={loading} className="inline-flex items-center gap-2 px-3 py-1.5 text-sm font-medium rounded-xl border border-border/50 bg-card/80 disabled:opacity-50">
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" /> Refresh
          </button>
          {canManage && (
            <button type="button" onClick={() => setEditor({ mode: 'create', kind: 'project' })} className="inline-flex items-center gap-2 px-3 py-1.5 text-sm font-semibold rounded-xl bg-gradient-to-r from-brand-500 to-cyan-500 text-white">
              <Plus className="w-4 h-4" aria-hidden="true" /> New project
            </button>
          )}
        </div>
      </header>

      {!canManage && (
        <p className="text-xs text-muted-foreground px-3 py-2 rounded-xl border border-border/50 bg-card/40">View only: engineers and administrators can create, edit and delete projects, plants and sites.</p>
      )}
      {notice && <p role="status" className="text-sm text-emerald-700 dark:text-emerald-400">{notice}</p>}
      {error && <p role="alert" className="text-sm text-red-700 dark:text-red-400">{error.message} <button type="button" onClick={reload} className="underline">Retry</button></p>}

      {!loaded && loading ? (
        <div className="h-40 rounded-xl bg-muted/20 animate-pulse" aria-busy="true" aria-label="Loading hierarchy" />
      ) : loaded && projects.length === 0 ? (
        <div className="flex flex-col items-center text-center py-14 rounded-2xl border border-dashed border-border/60">
          <FolderKanban className="w-10 h-10 text-muted-foreground/50 mb-3" aria-hidden="true" />
          <p className="text-sm font-medium">No projects {tree?.scope === 'own' ? 'in your scope' : 'yet'}.</p>
          <p className="text-xs text-muted-foreground mt-1 max-w-sm">{canManage ? 'Create a project, then add its plants and sites.' : 'Ask an engineer or administrator to create your project.'}</p>
        </div>
      ) : (
        <ul className="space-y-3">
          {projects.map((p) => (
            <li key={p.id} className="rounded-2xl border border-border/50 bg-card/60 p-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="flex flex-wrap items-center gap-2 font-semibold"><Building2 className="w-4 h-4 text-brand-600 dark:text-brand-400" aria-hidden="true" />{p.name}<span className="text-xs font-mono text-muted-foreground">{p.code}</span><StatusBadge status={p.status} /></p>
                  {p.organization && <p className="text-xs text-muted-foreground mt-0.5">{p.organization}</p>}
                  <Counts c={p.counts} />
                </div>
                <Actions canManage={canManage} name={p.name} addLabel="Plant" onAdd={() => setEditor({ mode: 'create', kind: 'plant', parent: p })}
                  onEdit={() => setEditor({ mode: 'edit', kind: 'project', node: p })} onDelete={() => setDeleting({ kind: 'project', node: p })} />
              </div>
              {p.plants.length === 0 ? (
                <p className="mt-3 text-xs text-muted-foreground">No plants yet.</p>
              ) : (
                <ul className="mt-3 space-y-2 pl-3 sm:pl-6 border-l border-border/40">
                  {p.plants.map((pl) => (
                    <li key={pl.id} className="rounded-xl border border-border/40 p-3">
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="min-w-0">
                          <p className="flex flex-wrap items-center gap-2 text-sm font-medium"><Factory className="w-4 h-4 text-muted-foreground" aria-hidden="true" />{pl.name}<span className="text-xs font-mono text-muted-foreground">{pl.code}</span><StatusBadge status={pl.status} /></p>
                          <Counts c={pl.counts} />
                        </div>
                        <Actions canManage={canManage} name={pl.name} addLabel="Site" onAdd={() => setEditor({ mode: 'create', kind: 'site', parent: pl, projectName: p.name })}
                          onEdit={() => setEditor({ mode: 'edit', kind: 'plant', node: pl })} onDelete={() => setDeleting({ kind: 'plant', node: pl })} />
                      </div>
                      {pl.sites.length > 0 && (
                        <ul className="mt-2 divide-y divide-border/30">
                          {pl.sites.map((s) => (
                            <li key={s.id} className="flex flex-wrap items-start justify-between gap-3 py-2">
                              <div className="min-w-0">
                                <p className="flex flex-wrap items-center gap-2 text-sm"><MapPin className="w-3.5 h-3.5 text-muted-foreground" aria-hidden="true" />{s.name}<span className="text-xs font-mono text-muted-foreground">{s.code}</span><StatusBadge status={s.status} /></p>
                                <p className="text-xs text-muted-foreground break-words">
                                  {[s.address, s.coordinates ? `${s.coordinates.latitude.toFixed(5)}, ${s.coordinates.longitude.toFixed(5)}` : 'No GPS position'].filter(Boolean).join(' · ')}
                                </p>
                                <Counts c={s.counts} />
                              </div>
                              <Actions canManage={canManage} name={s.name}
                                onEdit={() => setEditor({ mode: 'edit', kind: 'site', node: s })} onDelete={() => setDeleting({ kind: 'site', node: s })} />
                            </li>
                          ))}
                        </ul>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </li>
          ))}
        </ul>
      )}

      {tree && tree.unassigned.controllers > 0 && (
        <p className="text-xs text-muted-foreground">
          {tree.unassigned.controllers} of your controllers {tree.unassigned.controllers === 1 ? 'is' : 'are'} not linked to a project in your scope (registered before projects existed, or without one).{' '}
          {canAccessModule('scada.controllers') ? (
            <><Link href="/scada/controllers" onClick={() => dispatch(hierarchyScopeChanged({ level: 'projectId', value: UNASSIGNED }))} className="underline underline-offset-2">Show them</Link>
            {' '}and use Edit to link each one.</>
          ) : 'Link them from 4G Controllers (needs that module).'}
        </p>
      )}

      {editor && canManage && <NodeEditorDialog editor={editor} onClose={() => setEditor(null)} onSaved={done} />}
      {deleting && canManage && <DeleteNodeDialog target={deleting} onClose={() => setDeleting(null)} onDeleted={done} />}
    </div>
  );
}
