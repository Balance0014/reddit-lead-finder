// The replied list: posts you copied a draft for, so the next run can mark them.
// Kept apart from the run state on purpose: Reset clears a run, not your history.
// Export/import lets you move it to another browser or back it up.

export const REPLIED_FORMAT = 'reddit-lead-finder/replied@1';

export function exportReplied(map) {
  return JSON.stringify({ format: REPLIED_FORMAT, exportedAt: new Date().toISOString(), replied: map || {} }, null, 2);
}

// Returns { merged, added, already, skipped }. Bad entries are skipped, never thrown on;
// for posts in both lists the earlier timestamp wins.
export function mergeReplied(existing, jsonText) {
  let data;
  try { data = JSON.parse(jsonText); } catch { throw new Error("That file isn't valid JSON."); }
  if (!data || data.format !== REPLIED_FORMAT || typeof data.replied !== 'object' || data.replied === null) {
    throw new Error("That file isn't a Reddit Lead Finder replied list.");
  }
  const merged = { ...(existing || {}) };
  let added = 0, already = 0, skipped = 0;
  for (const [id, v] of Object.entries(data.replied)) {
    if (!/^[a-z0-9]{1,12}$/i.test(id) || !v || !Number.isFinite(v.at)) { skipped++; continue; }
    const entry = { at: v.at, title: String(v.title || '').slice(0, 120), sub: String(v.sub || '').slice(0, 50) };
    if (!merged[id]) { merged[id] = entry; added++; continue; }
    already++;
    if (entry.at < merged[id].at) merged[id] = entry;
  }
  return { merged, added, already, skipped };
}
