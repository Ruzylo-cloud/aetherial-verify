#!/usr/bin/env node
/**
 * The provenance gate.
 *
 * `sourced(v, …)` means "we established this". Passing a bare `0`, `false`, `null` or `[]` to it
 * is how a scanner tells a reader that a pool is empty when the reserves were never read, or that
 * a token cannot freeze them when the check never ran. That failure is the reason this library
 * exists, so it is enforced mechanically rather than by review.
 *
 * WHY THIS IS NOT A GREP. The obvious implementation greps for `sourced(false`. It is defeated by
 * one rename:
 *
 *     const MINT_ACCOUNT_ABSENT = false;
 *     out.isMint = sourced(MINT_ACCOUNT_ABSENT, { … });   // invisible to the grep
 *
 * That indirection appeared in this repo within a day of the grep being written — not to evade it,
 * but because a genuinely-established negative had nowhere else to go. A gate that a rename slips
 * past is not a gate, and a gate with no legitimate escape hatch is one people route around. So
 * this resolves module-local constants to their initialisers AND provides an auditable exemption.
 *
 * SOME NEGATIVES ARE REAL. "The node answered and said no account exists there" is a fact, and
 * `isMint: false` is the honest way to report it. Those sites carry an explicit marker:
 *
 *     // provenance-ok: the node answered — absence is the established fact, not a default
 *
 * The marker must state WHY. Exemptions are printed on every run, so they stay visible and
 * countable instead of accumulating silently — an allowlist nobody reads is a second bug.
 */
import { readFileSync } from 'node:fs';
import { execSync } from 'node:child_process';

const NEGATIVE = /^(0n?|false|null|\[\]|Object\.freeze\(\[\]\))$/;
// The reason must sit on the marker's OWN line: `\s*` would happily cross the newline and
// capture the next line of code as the justification, which is how an empty marker exempted
// itself in testing. A justification must also be a sentence, not a token.
const MARKER = /provenance-ok:[ \t]*(\S[^\n]*)/;
const MIN_REASON = 20;

const files = execSync("find src -name '*.mjs'", { encoding: 'utf8' })
  .split('\n').filter(Boolean)
  .filter((f) => !f.endsWith('src/sources/index.mjs')); // the contract itself defines these

const violations = [];
const exemptions = [];

for (const file of files) {
  const lines = readFileSync(file, 'utf8').split('\n');

  // Module-local constants bound to a negative literal, so the indirection route is visible.
  const negativeConsts = new Map();
  lines.forEach((line, i) => {
    const m = line.match(/^\s*const\s+([A-Za-z_$][\w$]*)\s*=\s*(.+?);\s*$/);
    if (m && NEGATIVE.test(m[2].trim())) negativeConsts.set(m[1], { value: m[2].trim(), line: i + 1 });
  });

  lines.forEach((line, i) => {
    const m = line.match(/sourced\(\s*([^,)]+?)\s*[,)]/);
    if (!m) return;
    const arg = m[1].trim();

    let what = null;
    if (NEGATIVE.test(arg)) what = `bare ${arg}`;
    else if (negativeConsts.has(arg)) {
      const c = negativeConsts.get(arg);
      what = `${arg} (= ${c.value}, defined line ${c.line})`;
    }
    if (!what) return;

    // An exemption may sit on the sourced() line or the two lines above it.
    const context = [lines[i - 2], lines[i - 1], line].filter(Boolean).join('\n');
    const marked = context.match(MARKER);
    const reason = marked?.[1].trim() ?? '';
    const site = { file, line: i + 1, what };
    if (reason.length >= MIN_REASON) exemptions.push({ ...site, reason });
    else violations.push({ ...site, stub: marked ? 'marker present but gives no reason' : null });
  });
}

for (const e of exemptions) {
  console.log(`  exempt  ${e.file}:${e.line}  ${e.what}\n            → ${e.reason}`);
}
console.log(`\nprovenance gate: ${exemptions.length} justified established-negative(s), ${violations.length} violation(s)`);

if (violations.length) {
  console.error('\nA value that was NOT established is being reported as if it were:\n');
  for (const v of violations) {
    console.error(`  ${v.file}:${v.line}  sourced(${v.what})${v.stub ? `  — ${v.stub}` : ''}`);
  }
  console.error(
    `\nUse unknown(reason, { call }) instead. If the negative really was established — the node\n` +
    `answered and the answer was "nothing" — say so on the line:\n` +
    `  // provenance-ok: <why this negative is a read fact, not a default>\n`
  );
  process.exit(1);
}
