/**
 * Provenance — the core idea of this library.
 *
 * Every value returned carries the call that produced it and when. A field we could not
 * establish is `unknown`, never `0` and never `false`. A scanner that silently reports
 * zero for "we could not check" is worse than one that reports nothing.
 */

/** A value we established, with its provenance. */
export function sourced(value, { call, at = new Date().toISOString(), note } = {}) {
  if (!call) throw new Error('sourced() requires a `call` describing how the value was obtained');
  return { value, known: true, call, at, ...(note ? { note } : {}) };
}

/** A value we could NOT establish, and why. This is a first-class result, not an error. */
export function unknown(reason, { call, at = new Date().toISOString() } = {}) {
  if (!reason) throw new Error('unknown() requires a reason');
  return { value: null, known: false, reason, call: call ?? null, at };
}

/** True only when every field given was actually established. */
export function fullyKnown(...fields) {
  return fields.every((f) => f && f.known === true);
}

/**
 * Render a result set for humans. Unknown fields are shown, not hidden — hiding them
 * is how a reader mistakes "not checked" for "fine".
 */
export function explain(result, { indent = '' } = {}) {
  const lines = [];
  for (const [key, field] of Object.entries(result)) {
    if (!field || typeof field !== 'object' || !('known' in field)) continue;
    lines.push(
      field.known
        ? `${indent}${key}: ${JSON.stringify(field.value)}\n${indent}  via ${field.call} at ${field.at}`
        : `${indent}${key}: UNKNOWN — ${field.reason}`
    );
  }
  return lines.join('\n');
}
