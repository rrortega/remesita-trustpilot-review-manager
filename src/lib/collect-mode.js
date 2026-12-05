/** Sending to Remesita needs a session. Collecting and downloading JSON do not. */
export function canStartCollection({ send = false, loggedIn = false, running = false } = {}) {
  if (running) return false;
  if (send && !loggedIn) return false;
  return true;
}

export function downloadReady(payload) {
  return Array.isArray(payload?.reviews) && payload.reviews.length > 0;
}
