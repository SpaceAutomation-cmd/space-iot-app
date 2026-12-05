'use client';

/**
 * Cascading Project → Plant → Site filter (Phase 2B). The selection lives in the Redux hierarchy
 * slice, so it is shared by the Dashboard and the 4G Controllers registry. Picking a project
 * narrows the plants, picking a plant narrows the sites; picking a lower level fills in the levels
 * above it. Loads the tree once if it is not loaded yet (read-only GET).
 */
import { useEffect, useId } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import { Layers, X } from 'lucide-react';
import type { AppDispatch, RootState } from '@/store/store';
import { fetchHierarchyTree, hierarchyScopeChanged, hierarchyScopeReset } from '@/store/slices/hierarchySlice';
import { UNASSIGNED, isScoped, plantsFor, sitesFor } from '@/lib/hierarchy';

const selectCls = 'h-8 max-w-[14rem] min-w-0 px-2 text-sm rounded-lg border border-border/60 bg-background text-foreground disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:[color-scheme:dark]';

export function HierarchyScopeFilter({ showUnassigned = true, className = '' }: { showUnassigned?: boolean; className?: string }) {
  const dispatch = useDispatch<AppDispatch>();
  const { tree, loaded, loading, error, scope } = useSelector((s: RootState) => s.hierarchy);
  const id = useId();
  useEffect(() => { if (!loaded && !loading) dispatch(fetchHierarchyTree()); }, [loaded, loading, dispatch]);

  const projects = tree?.projects ?? [];
  const plants = plantsFor(tree, scope.projectId);
  const sites = sitesFor(tree, scope.projectId, scope.plantId);
  const set = (level: 'projectId' | 'plantId' | 'siteId') => (e: React.ChangeEvent<HTMLSelectElement>) =>
    dispatch(hierarchyScopeChanged({ level, value: e.target.value }));

  if (error && !tree) {
    return <p className={`text-xs text-muted-foreground ${className}`}>Project filter unavailable: {error.message}</p>;
  }
  if (loaded && projects.length === 0) return null;   // nothing to filter by yet

  return (
    <div role="group" aria-label="Filter by project, plant and site" className={`flex flex-wrap items-center gap-2 ${className}`}>
      <Layers className="w-4 h-4 text-muted-foreground shrink-0" aria-hidden="true" />
      <label htmlFor={`${id}-project`} className="sr-only">Project</label>
      <select id={`${id}-project`} value={scope.projectId} onChange={set('projectId')} disabled={!tree} className={selectCls}>
        <option value="">All projects</option>
        {projects.map((p) => <option key={p.id} value={p.id}>{p.name}{p.status === 'inactive' ? ' (inactive)' : ''}</option>)}
        {showUnassigned && <option value={UNASSIGNED}>Not linked to a project</option>}
      </select>
      <label htmlFor={`${id}-plant`} className="sr-only">Plant</label>
      <select id={`${id}-plant`} value={scope.plantId} onChange={set('plantId')} disabled={!plants.length} className={selectCls}>
        <option value="">{scope.projectId && scope.projectId !== UNASSIGNED ? 'All plants' : 'Plant'}</option>
        {plants.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select>
      <label htmlFor={`${id}-site`} className="sr-only">Site</label>
      <select id={`${id}-site`} value={scope.siteId} onChange={set('siteId')} disabled={!sites.length} className={selectCls}>
        <option value="">{scope.projectId && scope.projectId !== UNASSIGNED ? 'All sites' : 'Site'}</option>
        {sites.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
      </select>
      {isScoped(scope) && (
        <button type="button" onClick={() => dispatch(hierarchyScopeReset())} className="inline-flex items-center gap-1 h-8 px-2 text-xs rounded-lg border border-border/60 hover:bg-muted/40">
          <X className="w-3.5 h-3.5" aria-hidden="true" /> Clear
        </button>
      )}
    </div>
  );
}
