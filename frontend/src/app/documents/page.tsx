'use client';

/**
 * Documents — honest placeholder (audit M6).
 *
 * There is no document library backend yet: no upload endpoint, no storage, no listing API. The
 * previous page showed hardcoded sample files and an "Upload" button that only closed its dialog,
 * which made users believe their files were stored. This page shows no fake data and no dead
 * controls; it points to the place where documents genuinely work today (ticket attachments).
 */
import Link from 'next/link';
import { FileText, Info, Paperclip, Ticket } from 'lucide-react';
import { MainLayout } from '@/components/MainLayout';
import { RoleGuard } from '@/components/RoleGuard';

export default function DocumentsPage() {
  return (
    <MainLayout>
      <RoleGuard permission="documents" showDenied>
        <div className="container mx-auto px-4 py-6 md:py-8 max-w-4xl space-y-6">
          <header className="flex items-start gap-3">
            <div className="p-2.5 rounded-xl border border-brand-500/20 bg-brand-500/10 shrink-0">
              <FileText className="h-5 w-5 text-brand-600 dark:text-brand-400" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <h1 className="text-xl sm:text-2xl font-bold text-foreground">Documents</h1>
              <p className="text-sm text-muted-foreground mt-0.5">Reports, certificates, permits and site photos.</p>
            </div>
          </header>

          <section
            role="status"
            className="flex flex-col items-center text-center px-6 py-14 rounded-2xl border border-dashed border-border/60 bg-card/40"
          >
            <Info className="h-10 w-10 text-muted-foreground/60 mb-3" aria-hidden="true" />
            <h2 className="text-base font-semibold text-foreground">Document library not available yet</h2>
            <p className="text-sm text-muted-foreground max-w-md mt-2">
              Central upload and storage of documents has not been built yet, so no files are stored or listed here.
              Nothing you see on this page is sample or placeholder data.
            </p>
          </section>

          <section className="surface-card rounded-xl border border-border/50 bg-card/60 p-5">
            <h2 className="flex items-center gap-2 text-sm font-semibold text-foreground">
              <Paperclip className="h-4 w-4 text-brand-600 dark:text-brand-400" aria-hidden="true" />
              Where documents work today
            </h2>
            <p className="text-sm text-muted-foreground mt-2">
              You can attach document links (for example a report stored on Google Drive or SharePoint) to a
              ticket, together with a name. They are saved with the ticket and visible to everyone working on it.
            </p>
            <Link
              href="/tickets"
              className="mt-4 inline-flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-xl border border-border/50 bg-card/80 hover:border-brand-500/40 transition-colors"
            >
              <Ticket className="h-4 w-4" aria-hidden="true" /> Go to Tickets
            </Link>
          </section>
        </div>
      </RoleGuard>
    </MainLayout>
  );
}
