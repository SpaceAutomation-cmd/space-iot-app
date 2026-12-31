'use client';

import { useState } from 'react';
import { PlcProject, defaultTag, tagError, withTag } from '@/lib/plcProject';
import type { UpdateProject } from '@/components/programming/ControllerProgramming';
import { FIELD } from '@/components/programming/ui';

/** Name of one channel. Give it a `key` with the project and address: it keeps its own text. */
export function TagInput({ address, project, update }: { address: string; project: PlcProject; update: UpdateProject }) {
  // A name that is not valid yet stays in the box; only valid names reach the project.
  const [text, setText] = useState(Object.hasOwn(project.tags, address) ? project.tags[address] : '');
  const error = tagError(project, address, text);
  return (
    <div className="min-w-0">
      <input
        className={FIELD} value={text} maxLength={48} placeholder={defaultTag(address)}
        aria-label={`Name for ${address}`} aria-invalid={error ? true : undefined}
        onChange={(e) => {
          const next = e.target.value;
          setText(next);
          if (!tagError(project, address, next)) update((p) => withTag(p, address, next));
        }}
      />
      {error && <p role="alert" className="mt-1 text-xs font-medium text-red-700 dark:text-red-300">{error} The last valid name is kept.</p>}
    </div>
  );
}
