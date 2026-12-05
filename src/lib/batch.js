/** Split items into arrays of at most `size`. The last batch may be shorter. */
export function batchItems(items, size) {
  const list = Array.isArray(items) ? items : [];
  const n = Number(size);
  const step = Number.isInteger(n) && n > 0 ? n : 100;
  const batches = [];
  for (let index = 0; index < list.length; index += step) {
    batches.push(list.slice(index, index + step));
  }
  return batches;
}

/**
 * Drop reviews whose id was already seen. Mutates `seen` when provided.
 * Reviews without an id are dropped: the sender dedupes by id.
 */
export function dedupeById(reviews, seen = new Set()) {
  const unique = [];
  for (const review of reviews || []) {
    if (review?.id == null || review.id === "") continue;
    const id = String(review.id);
    if (seen.has(id)) continue;
    seen.add(id);
    unique.push(review);
  }
  return unique;
}

/** Append newly sent ids. Keeps the most recent `cap` ids. */
export function mergeSyncedIds(existing, reviews, cap = 50000) {
  const next = Array.isArray(existing) ? existing.map(String) : [];
  const have = new Set(next);
  for (const review of reviews || []) {
    if (review?.id == null || review.id === "") continue;
    const id = String(review.id);
    if (have.has(id)) continue;
    have.add(id);
    next.push(id);
  }
  if (next.length > cap) return next.slice(next.length - cap);
  return next;
}
