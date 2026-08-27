# Why unknown is not zero

**A design note on aetherial-verify.**

---

## The failure this library was built to refuse

Token scanners are confidently wrong, and the confidence does the damage.

A scanner queries a pool's reserves. The RPC call fails — rate limit, bad node, a range too wide.
The result renders as `liquidity: 0`. A reader sees an empty pool.

A scanner scans a contract's bytecode for `isBlacklisted(address)`, finds nothing, and prints
`blacklist: false`. But the address was a **proxy**, and a proxy's bytecode is a dispatcher — the
token's real logic lives at the implementation. A reader sees a token that cannot freeze them.

Neither output is distinguishable from a real answer once it reaches a screen. Both are the
opposite of the truth. And in both cases the scanner had the information needed to say so — it
simply had no way to express "I could not establish this," so it emitted the falsiest value in
reach and moved on.

**That missing expression is the entire library.**

## The contract

Every field is one of exactly two things:

```js
sourced(value, { call, at })   // established — and this is how, and when
unknown(reason, { call })      // NOT established — and this is why
```

`unknown` is a first-class result. Not an exception, not a null you might coerce, not a zero. It
carries `known: false` and `value: null`, so a caller cannot accidentally read a number out of a
failure. `fullyKnown(...)` answers the only question that matters before presenting a summary, and
`explain()` renders unknowns rather than hiding them.

Real output, Circle USDC on Base:

```
mintAuthority: UNKNOWN — 0x8335…2913 is a proxy (zeppelinos.implementation), so its bytecode is a
  dispatcher and the token's logic is not present to scan. This check established NOTHING about
  mintAuthority — it is not evidence of absence. Re-run against the implementation at 0x2ce6311d…
```

A scanner that prints `blacklist: false` there is telling a reader that a regulated stablecoin
cannot freeze their account. USDC's implementation carries mint, pause **and** blacklist — all
legitimately, being a regulated stablecoin. The honest answer is a refusal plus the address that
would answer it.

## Three places the rule cost us something

A principle nobody has paid for is a slogan. Each of these was found by running the thing.

**1. The proxy demotion.** The bytecode scans originally ran before proxy detection, so a proxy
scanned clean and published `detected: false` on mint, pause and blacklist. The fix was not to
scan harder — it was to demote a *negative* scan on a detected proxy to `unknown`, while letting a
*positive* survive, because a selector dispatched by the proxy's own bytecode is a real finding
about really-deployed code. Absence is uninformative there; presence is not.

**2. The holder replay refuses more often than it answers.** Reconstructing balances from Transfer
logs over a token's full history is thousands of `eth_getLogs` calls. Over a *partial* window it
produces net flows, which are not balances. So the library refuses: it publishes the funding
clusters it genuinely observed inside the window and marks every balance-derived field `unknown`.
A partial ranking presented as concentration would be the same lie in a new costume.

**3. A rate limit is not an answer.** A public node returning HTTP 429 — or, in Solana's case,
HTTP 200 carrying a JSON-RPC 429 — has told us we asked too fast. It has said nothing about the
chain. Treating that as a definite answer reports "we were refused" as though the chain had
spoken. Rate limits retry with backoff; genuine RPC errors do not, because those *are* the node's
answer. We learned the sharp edge of this by deploying to a Cloudflare Worker, whose shared egress
IP is rate-limited constantly: with no delay between retries every field collapsed to `unknown`
and the demo read like a chain that would not speak.

## Enforcing it mechanically

A rule maintained by good intentions decays. `npm run gate` fails the build when a value that was
not established is passed to `sourced()`.

It is deliberately **not** a grep. The obvious implementation greps for `sourced(false` and is
defeated by one rename:

```js
const MINT_ACCOUNT_ABSENT = false;
out.isMint = sourced(MINT_ACCOUNT_ABSENT, { … });   // invisible to a grep
```

That indirection appeared in this repo within a day of the grep being written — not to evade it,
but because a *genuinely established* negative had nowhere legitimate to go. Some negatives are
real: "the node answered and said no account exists at this address" is a fact, and `isMint: false`
is the honest way to report it.

So the gate resolves module-local constants to their initialisers, and provides an auditable escape
hatch that must state its reasoning:

```js
// provenance-ok: the node answered and reported no account at this address; absence is
// the read fact here, not a default standing in for a call we failed to make.
```

Every exemption prints on every run, so they stay countable rather than accumulating unread. The
gate is mutation-tested against all four routes around it: a bare literal, a constant indirection,
an empty marker, and a marker whose "reason" is a single word. The empty-marker mutant found a real
bug in the gate itself — a whitespace class crossed the newline and captured the next line of code
as its own justification.

## Architecture

Zero runtime dependencies. Node 20+. Global `fetch` only.

| | |
|---|---|
| `sources/` | The provenance contract. Everything else depends on it; it depends on nothing. |
| `adapters/` | EVM (BSC, Base) and Solana. Remote failures return `{ok:false, error}` and **never throw**; configuration and programmer errors **do** throw, because those are bugs, not facts about the chain. |
| `contract/` | Mint authority, minter roles, pausable + live paused state, blacklist, proxy/upgradeability (EIP-1967, EIP-1822, pre-1967 zeppelinos), three-way ownership, transfer tax by simulation, honeypot simulation. |
| `liquidity/` | V2 pair and V3 pool discovery, depth, LP disposition, and real slippage on a realistic sell with the full impact curve. BigInt throughout — never floats for money. |
| `holders/` | Top-N concentration from Transfer replay, funding-source clustering, supply reconciliation. |
| `solana/` | Mint and freeze authority, metadata mutability via a locally-derived Metaplex PDA, top holders with owner resolution so pool vaults are identified rather than reported as whales. |

The distinction between a thrown error and a returned failure is load-bearing. A check that throws
gets caught somewhere upstream and turned into a default; a check that returns a typed failure
stays visible all the way to the output.

Solana is the interesting case. Its headline checks are **facts, not heuristics** — a null mint
authority is genuinely read from the mint account, not inferred from bytecode. That moves the
entire honesty burden onto `sourced(false)` versus `unknown`, and those two must never blur.

## Testing

139+ tests, fully offline — no network, no flakes. Two independent layers cover the same modules on
purpose: `*.rpc.test.mjs` fakes at the `fetch` boundary and proves chain decoding, while
`*.fixtures.test.mjs` replays recorded mainnet responses (each fixture carrying its source endpoint
and capture timestamp) and proves composition logic.

The unknown paths are tested as hard as the success paths. A dead node must yield
`known: false, value: null` on **every** field. No check may return a bare `0` or `false` for
something it did not establish. And gates that matter are mutation-tested — a gate that has never
failed is not known to work.

## What this deliberately will not do

Stated plainly, because a security tool that hides its limits is the problem it claims to solve:

- **No transfer-tax rate from a bytecode scan.** Selector presence cannot yield a percentage. The
  rate comes from simulation or it is `unknown`.
- **`fundingClusters` is one-hop.** Multi-hop chains, native-gas funding and CEX-laundered funding
  read as unrelated wallets. It catches lazy sybils, not careful ones.
- **Lock expiry is not read.** A lock ending tomorrow scores identically to a five-year lock.
- **Locker registries are incomplete by choice.** Where a chain's list is unverified it is left
  empty, so `lpLocked` is `unknown` rather than a false "unlocked".
- **Not implemented:** EIP-2535 diamonds, non-standard proxies, source-verification status, and
  whether an owner is a multisig or a timelock.

Each limit is stated on the field itself, in a `note` a caller can read at runtime — not buried in
documentation nobody opens.

## What this is not

**It is not a score, and it is not a verdict.** This library reports facts with their sources. A
token with every field established is not thereby safe — it is *measured*. A fixed supply held by
three wallets is still concentrated. A renounced owner is not the same as no admin.

Scoring is a judgement about those facts, and judgement is where a tool should be honest that it
is guessing. Keeping the two apart is why the facts can be trusted.

---

Apache-2.0 · [github.com/Ruzylo-cloud/aetherial-verify](https://github.com/Ruzylo-cloud/aetherial-verify)
· live: [verify.aetherial.finance](https://verify.aetherial.finance)
