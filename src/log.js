const stamp = () => new Date().toLocaleString('fr-FR', { hour12: false });

export const log = {
  info: (...args) => console.log(stamp(), '[info]', ...args),
  warn: (...args) => console.warn(stamp(), '[attention]', ...args),
  error: (...args) => console.error(stamp(), '[erreur]', ...args),
  debug: (...args) => {
    if (process.env.DEBUG) console.log(stamp(), '[debug]', ...args);
  },
};

/** Erreur dont le message peut être montré tel quel dans le chat. */
export class UserError extends Error {}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function formatDuration(totalSeconds) {
  if (!Number.isFinite(totalSeconds) || totalSeconds < 0) return '?:??';
  const s = Math.floor(totalSeconds % 60);
  const m = Math.floor((totalSeconds / 60) % 60);
  const h = Math.floor(totalSeconds / 3600);
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

/** " `3:45`" si la durée est connue, sinon rien. */
export const durationTag = (seconds) =>
  Number.isFinite(seconds) && seconds > 0 ? ` \`${formatDuration(seconds)}\`` : '';
