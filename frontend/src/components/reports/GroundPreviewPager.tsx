'use client';

/**
 * Reports › Groundwater Monitoring › Preview: page navigation over EVERY reading of the period
 * (server-side pages, GET /api/reports/ground-monitoring/telemetry?page=&pageSize=).
 * "Showing X–Y of N readings", "Page P of T", First / Previous / Next / Last and the page size.
 */
import { GROUND_PAGE_SIZES, groundPagerState } from '@/lib/groundReports';
import type { GroundPagination } from '@/lib/groundReports';

export interface GroundPreviewPagerProps {
  pagination: GroundPagination;
  rowsOnPage: number;
  busy: boolean;
  onPage: (page: number) => void;
  onPageSize: (pageSize: number) => void;
}

// Phones: 36 px touch targets, the four page buttons share the row evenly; desktop is unchanged.
const btn = 'h-9 sm:h-8 flex-1 sm:flex-none px-2.5 text-xs rounded-lg border border-border/60 hover:bg-muted/40 disabled:opacity-50 disabled:cursor-not-allowed';

export function GroundPreviewPager({ pagination, rowsOnPage, busy, onPage, onPageSize }: GroundPreviewPagerProps) {
  const s = groundPagerState(pagination, rowsOnPage);
  const sizes: number[] = [...GROUND_PAGE_SIZES];
  if (!sizes.includes(pagination.pageSize)) sizes.push(pagination.pageSize);
  return (
    <nav aria-label="Preview pages" className="flex flex-wrap items-center justify-between gap-2 text-xs">
      <p className="text-muted-foreground" aria-live="polite">
        <span data-testid="gw-showing">{s.showing}</span>
        <span aria-hidden="true"> · </span>
        <span data-testid="gw-page">{s.pageLabel}</span>
      </p>
      <div className="flex w-full sm:w-auto flex-wrap items-center gap-1.5">
        <label className="flex w-full sm:w-auto items-center gap-1.5 mr-1">
          <span className="text-muted-foreground">Rows per page</span>
          <select
            value={pagination.pageSize}
            disabled={busy}
            onChange={(e) => onPageSize(Number(e.target.value))}
            className="h-9 sm:h-8 px-2 text-xs rounded-lg border border-border/60 bg-background text-foreground dark:[color-scheme:dark]"
          >
            {sizes.map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
        </label>
        <button type="button" className={btn} disabled={busy || !s.canPrev} onClick={() => onPage(1)}>First</button>
        <button type="button" className={btn} disabled={busy || !s.canPrev} onClick={() => onPage(pagination.page - 1)}>Previous</button>
        <button type="button" className={btn} disabled={busy || !s.canNext} onClick={() => onPage(pagination.page + 1)}>Next</button>
        <button type="button" className={btn} disabled={busy || !s.canNext} onClick={() => onPage(pagination.totalPages)}>Last</button>
      </div>
    </nav>
  );
}
