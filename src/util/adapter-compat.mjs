/**
 * Adapter normalisation.
 *
 * Two adapter shapes exist in this repo and both are supported here:
 *   A) src/adapters/evm.mjs — `ethCall(to, data)` / `getLogs(filter)` / `getCode(addr)`,
 *      each resolving to `{ok:true,result}` or `{ok:false,error}` and never throwing.
 *   B) a plain shape — `call(to, data)` returning returndata hex directly, possibly throwing.
 *
 * These helpers collapse both into "the value, or null plus a reason". No helper here ever
 * throws: a transport failure is data, and the caller turns it into unknown().
 */

/** Unwrap either an `{ok,result}` envelope or a bare value. Returns {ok, value, error}. */
function unwrap(res) {
  if (res && typeof res === 'object' && 'ok' in res) {
    return res.ok ? { ok: true, value: res.result } : { ok: false, error: res.error ?? 'adapter reported failure' };
  }
  return { ok: true, value: res };
}

/**
 * Perform an eth_call. Returns `{ ok, data, error }` where `data` is returndata hex.
 * Empty returndata ('0x') is reported as ok:false with a revert-shaped reason, because a
 * bare '0x' means the call reverted or hit a non-contract — not that the answer is zero.
 */
export async function ethCall(adapter, to, data) {
  const fn = typeof adapter?.ethCall === 'function' ? adapter.ethCall.bind(adapter)
    : typeof adapter?.call === 'function' ? adapter.call.bind(adapter)
    : null;
  if (!fn) return { ok: false, error: 'adapter exposes neither ethCall(to,data) nor call(to,data)' };
  let res;
  try {
    res = await fn(to, data);
  } catch (err) {
    return { ok: false, error: `eth_call threw: ${err?.message ?? String(err)}` };
  }
  const u = unwrap(res);
  if (!u.ok) return { ok: false, error: u.error };
  if (typeof u.value !== 'string' || u.value === '0x' || u.value === '') {
    return { ok: false, error: 'empty returndata (reverted, or the address holds no code)' };
  }
  return { ok: true, data: u.value };
}

/** Fetch logs. Returns `{ ok, logs, error }`. */
export async function getLogs(adapter, filter) {
  if (typeof adapter?.getLogs !== 'function') return { ok: false, error: 'adapter exposes no getLogs()' };
  let res;
  try {
    res = await adapter.getLogs(filter);
  } catch (err) {
    return { ok: false, error: `eth_getLogs threw: ${err?.message ?? String(err)}` };
  }
  const u = unwrap(res);
  if (!u.ok) return { ok: false, error: u.error };
  if (!Array.isArray(u.value)) return { ok: false, error: 'eth_getLogs did not return an array' };
  return { ok: true, logs: u.value };
}

/** Fetch code. Returns `{ ok, code, error }`. */
export async function getCode(adapter, address) {
  if (typeof adapter?.getCode !== 'function') return { ok: false, error: 'adapter exposes no getCode()' };
  let res;
  try {
    res = await adapter.getCode(address);
  } catch (err) {
    return { ok: false, error: `eth_getCode threw: ${err?.message ?? String(err)}` };
  }
  const u = unwrap(res);
  if (!u.ok) return { ok: false, error: u.error };
  return { ok: true, code: typeof u.value === 'string' ? u.value : '0x' };
}

/** True if this object can serve eth_call in either supported shape. */
export function canCall(adapter) {
  return typeof adapter?.ethCall === 'function' || typeof adapter?.call === 'function';
}
