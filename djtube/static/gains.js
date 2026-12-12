function clampGain(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

/** Equal-power crossfade. 0 is deck A only, 1 is deck B only. */
export function deckGains(position) {
  const x = Math.min(1, Math.max(0, Number(position) || 0));
  const angle = x * (Math.PI / 2);
  return {
    a: clampGain(Math.cos(angle)),
    b: clampGain(Math.sin(angle)),
  };
}

/** Straight amplitude mix. 0 is deck A only, 1 is deck B only. */
export function linearGains(position) {
  const x = Math.min(1, Math.max(0, Number(position) || 0));
  return { a: clampGain(1 - x), b: clampGain(x) };
}

export function mixGains(position, curve) {
  return curve === "linear" ? linearGains(position) : deckGains(position);
}
