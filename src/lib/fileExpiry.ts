import type { Deps } from '../app';

interface DueFile {
  id: string;
  r2Key: string;
}

/**
 * Delete the stored files of projects that closed more than 6 months ago, then mark each record expired.
 * Runs from the Worker's schedule. The file is deleted first: if that fails the record stays unmarked and
 * the next run tries again. Returns how many files were removed; with no storage settings it does nothing.
 */
export async function runFileExpiry(deps: Deps): Promise<number> {
  if (!deps.storage) return 0;
  const due = await deps.db.rpc<DueFile[]>('files_due_for_removal', { now: deps.now().toISOString() });
  let removed = 0;
  for (const f of due) {
    try {
      await deps.storage.remove(f.r2Key);
      await deps.db.rpc('mark_file_expired', { documentId: f.id, now: deps.now().toISOString() });
      removed += 1;
    } catch {
      // Status only, never the file's name or key.
      console.error('file expiry failed');
    }
  }
  return removed;
}
