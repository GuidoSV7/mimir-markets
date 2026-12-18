# Oracle Settlement Pipeline

This document describes how an expired prediction market claim transitions from expired (`active` with `deadline <= now`) to settled (`resolved`) on Stellar Soroban in Mimir.

For transaction incident handling and operator rollback, see [`AGENT_INCIDENT_RUNBOOK.md`](AGENT_INCIDENT_RUNBOOK.md).
For evidence hash commitment layout and verification, see [`EVIDENCE_COMMITMENT.md`](EVIDENCE_COMMITMENT.md).

This document also describes the oracle decision evidence manifest: a bounded, secret-free record of the source references, capture times, and content digests used to reach each verdict (see [Decision Evidence Manifest](#decision-evidence-manifest)).

---

## Table of Contents

- [Architecture Overview](#architecture-overview)
- [End-to-End Sequence Diagram](#end-to-end-sequence-diagram)
- [Detailed Pipeline Stages](#detailed-pipeline-stages)
  - [1. Poll & Claim Classification](#1-poll--claim-classification)
  - [2. Pre-Settlement Lifecycle Guards](#2-pre-settlement-lifecycle-guards)
  - [3. Evidence Retrieval & Budgeting](#3-evidence-retrieval--budgeting)
  - [4. Sports Finality & Grace Window](#4-sports-finality--grace-window)
  - [5. Verdict Generation (Solo vs. Council)](#5-verdict-generation-solo-vs-council)
  - [6. Canonical Evidence Commitment](#6-canonical-evidence-commitment)
  - [7. Fetcher Trust & Confidence Tiering](#7-fetcher-trust--confidence-tiering)
  - [8. Settlement Policy & Research Citations](#8-settlement-policy--research-citations)
  - [9. On-Chain Submission & Bounded Retry](#9-on-chain-submission--bounded-retry)
  - [10. Post-Settlement Council Bonuses](#10-post-settlement-council-bonuses)
- [Decision Evidence Manifest](#decision-evidence-manifest)
- [Failure Handling Matrix](#failure-handling-matrix)
- [Environment Configuration Knobs](#environment-configuration-knobs)
- [Dry-run Policy Comparison](#dry-run-policy-comparison)

---

## Architecture Overview

The settlement pipeline spans the following modules:

| Component | Path | Responsibility |
|---|---|---|
| **Oracle Worker** | `agents/oracle/index.ts` | Polling loop, claim batching, sports finality check, settlement orchestration, cooldown timing. |
| **Evidence Fetcher** | `lib/server/evidence-fetcher.ts` | SSRF-validated web evidence retrieval with CoinGecko API routing, direct fetch, x402 payment, and Jina fallback. |
| **Verdict Parser** | `lib/verdict-parser.ts` | Strict JSON schema parsing of LLM output with two-attempt retry nudge. |
| **Council Consensus** | `agents/oracle/council-vote.ts` | Optional multi-agent persona jury consensus and sequential self-resolving scoring mechanism. |
| **Evidence Commitment** | `lib/evidence-commitment.ts` | Canonical length-framed byte encoding (v1) and SHA-256 digest computation (`evidence_hash`). |
| **Confidence Tiers** | `lib/oracle/confidence-tiers.ts` | Pure confidence tier thresholds (HIGH ≥ 80, MEDIUM 60–79 with `[CONTESTED]`, LOW < 60 refund) and non-API confidence capping at 75. |
| **Unresolvable Policy** | `lib/oracle/unresolvable-policy.ts` | Explicit outcome determination (`firm`, `contested`, `draw`, `refund` with typed reasons). |
| **Settlement Retry** | `lib/settlement-retry.ts` | Pure error classification (`malformed`, `stale`, `duplicate`, `cancelled`, `paused`, `dependency-failure`) and exponential backoff retry. |
| **Oracle Retry Budget** | `agents/oracle/retry-budget.ts` | Per-claim bounded retry budget for evidence acquisition, isolated from transaction reconciliation retries. |
| **Policy Comparison** | `lib/oracle/policy-comparison.ts` | Pure replay of one captured-evidence fixture under two oracle policies; emits deterministic differences only. |
| **Policy Compare CLI** | `scripts/oracle-policy-compare.ts` | Credential-free `npm run oracle:compare` wrapper over the comparison module. |
| **Soroban Contract** | `contracts-soroban/mimir-market` | On-chain state transition to `resolved`, winner recording, and escrowing challenger payouts for pull-based redemption. |

---

## End-to-End Sequence Diagram

The sequence below matches the exact code execution order in `agents/oracle/index.ts`:

```mermaid
sequenceDiagram
    autonumber
    participant W as Worker Loop (poll)
    participant C as Soroban Contract
    participant E as Evidence Fetcher (x402/Jina)
    participant S as Sports Finality Check
    participant J as Council Jury / Solo LLM
    participant H as Evidence Commitment (SHA-256)
    participant T as Confidence Tiers & Policy
    participant R as Settlement Submitter (Retry)
    participant B as Retry Budget (per claim)

    Note over W: Cycle every ORACLE_POLL_INTERVAL_MS
    W->>C: getClaimCount()
    W->>C: readClaimsBatch(ids) (batches of 50)
    Note over W: classifyClaimsForOracle(): filter expired active claims
    Note over W: Check MIMIR_PAUSE_ORACLE_SETTLEMENT

    loop For each expired claim (sorted by deadline)
        W->>R: settle(claim)
        R->>B: budget = getOrCreateBudget(claimId)
        R->>B: if budget.exhausted() -> skip claim this cycle
        Note over B: Bounded evidence retries per claim (ORACLE_EVIDENCE_MAX_ATTEMPTS)
        R->>R: Check pauseState("oracle_settlement")
        R->>R: settlementSnapshotIsReady(claim)

        Note over R,E: Stage 1: Evidence Fetch
        R->>E: fetchEvidence(claim) [budgeted via EVIDENCE_POOL_BPS]
        alt 402 Payment Required
            E->>E: fetchViaHttp402() (nanopayment via x402)
        else Scrape blocked / short
            E->>E: fetchViaJina() (fallback)
        end
        E-->>R: EvidenceResult (text, fetcher, failure)
        alt Evidence fetch failure
            R->>B: budget.recordEvidenceFailure()
            alt budget.exhausted()
                Note over R: Mark claim as budget-exhausted; defer without monopolizing cycle
            end
            Note over R: Defer claim to next poll (never refund on outage)
        end

        opt Category == "sports"
            Note over R,S: Stage 2: Sports Concurrency Guard
            R->>S: Check SPORTS_SETTLE_GRACE_HOURS
            alt Within grace window
                R->>S: isSportsEventFinal(claim, evidence)
                alt Event not final
                    Note over R: Defer claim to later poll
                end
            end
        end

        Note over R,J: Stage 3: Verdict Evaluation
        alt COUNCIL_SETTLEMENT == "1"
            R->>J: gatherCouncilVerdict() [x402 persona votes]
            opt COUNCIL_SELF_RESOLVING == "1"
                J->>J: Sequential voting + stop probability alpha
                J->>J: Oracle reference report + cross-entropy scoring
            end
            alt Council fails quorum or errors
                J-->>R: Fallback to solo LLM
                R->>J: evaluateClaim(claim, evidence) [parseLLMVerdictWithRetry]
            end
        else Solo Evaluation
            R->>J: evaluateClaim(claim, evidence) [parseLLMVerdictWithRetry]
        end
        J-->>R: rawVerdict (verdict, confidence, explanation)

        Note over R,H: Stage 4: Evidence Commitment
        R->>H: evidenceCommitmentHash(evidence, fetcher, council)
        H-->>R: evidenceHash (SHA-256 hex)

        Note over R,T: Stage 5: Tiers, Policy & Citations
        R->>T: applyFetcherTrust(rawVerdict, fetcher) [non-API capped at 75]
        R->>T: applySettlementPolicy(trusted, tierVerdict)
        Note over T: HIGH (>=80): firm<br/>MEDIUM (60-79): [CONTESTED]<br/>LOW (<60): [LOW CONFIDENCE - refunded]
        T-->>R: finalVerdict

        Note over R,C: Stage 6: Submission Boundary (Retried)
        loop Attempt 1 to ORACLE_SETTLEMENT_TX_MAX_ATTEMPTS
            R->>C: fetchClaim(claimId) (fresh read)
            alt Already resolved / cancelled / stale
                Note over R: Safe skip / abort without write
            else Ready
                R->>C: resolveClaim(signer, claimId, payload)
                alt Dependency / RPC failure
                    Note over R: Exponential backoff delay
                else Success
                    Note over R: Transaction confirmed
                end
            end
        end

        opt Self-resolving Council & Positive Scores
            Note over R: Stage 7: Council Bonuses
            R->>C: isConfirmedCouncilSettlement(chainRead)
            R->>J: payCouncilBonuses() (transfers USDC to jurors)
        end

        Note over W: Cooldown ORACLE_SETTLEMENT_DELAY_MS before next claim
    end
```

---

## Detailed Pipeline Stages

### 1. Poll & Claim Classification
The worker loop in `agents/oracle/index.ts:830` polls every `ORACLE_POLL_INTERVAL_MS` (default `60000` ms), with jitter configured by `ORACLE_POLL_JITTER_MS` (default ±10%).
- **Claim Batching:** Fetches total claim count via `getClaimCount()` and batches RPC reads in chunks of 50 via `readClaimsBatch(ids)`.
- **Classification:** `classifyClaimsForOracle` filters claims into `expiredActive` (`state === "active"` and `deadline <= now`) and `challengeable` (`state === "open"`).
- **Pre-Settlement Pause Check:** If `isPaused("oracle_settlement")` (`MIMIR_PAUSE_ORACLE_SETTLEMENT=1` or `MIMIR_PAUSE_ALL=1`), the loop clears the `expiredActive` queue immediately. No LLM queries, evidence purchases, or transactions occur.
- **Deadline Sorting:** `expiredActive` claims are sorted in ascending order of deadline (`a.deadline - b.deadline`) so older expired claims settle first.
- **Inter-Settlement Delay:** After resolving a claim, the loop waits `ORACLE_SETTLEMENT_DELAY_MS` (default `900000` ms / 15 minutes) before proceeding to the next claim to avoid transaction congestion.
- **Per-Claim Retry Budget:** Evidence acquisition and evaluation for one claim are retried at most `ORACLE_CLAIM_MAX_ATTEMPTS` times across polls (default `3`), spaced by `ORACLE_CLAIM_RETRY_BACKOFF_MS` (default `0`). Once exhausted the claim is parked so it cannot monopolize a cycle. Settlement transaction reconciliation has its own budget.
- **Per-Claim Retry Budget:** Before processing each claim, the loop consults the per-claim retry budget (`agents/oracle/retry-budget.ts`). A claim whose evidence-acquisition budget is exhausted is skipped for the remainder of the cycle so a single failing claim cannot monopolize the worker. The budget is reset when the claim is observed resolved, cancelled, or when the worker restarts.

### 2. Pre-Settlement Lifecycle Guards
Before any computation or network requests, `settle(claim)` runs lightweight sanity checks:
- **Operator Pause:** `pauseState("oracle_settlement")` gates execution.
- **Terminal States:** If `claim.state === "resolved"` or `"cancelled"`, settlement is a no-op.
- **Staleness Check:** `settlementSnapshotIsReady(claim, nowSecs)` verifies that `claim.state === "active"` and `claim.deadline <= nowSecs`.

### 3. Evidence Retrieval & Budgeting
`fetchEvidence(claim)` in `lib/server/evidence-fetcher.ts` obtains the source content for the claim's `resolution_url`:
- **SSRF Defense:** `validateHop` checks the URL against private IP ranges and local hostnames via `domainPolicyFromEnv()`.
- **Evidence Spending Budget:** If `PAY_EVIDENCE !== "0"`, the oracle calculates an evidence budget based on `EVIDENCE_POOL_BPS` (default `50` bps = 0.5% of total pot), bounded between `EVIDENCE_MIN_USDC` (default `0.001` USDC) and `EVIDENCE_MAX_USDC` (default `0.05` USDC).
- **Host Routing:**
  - `coingecko.com`: Handled by `fetchCoinGeckoSnapshot` (`fetcher: "coingecko-api"`).
  - General URLs: `tryDirectFetch` attempts direct HTTP GET (following max 5 redirects with manual hop validation).
  - HTTP 402 Payment Required: If a source requires payment and `paidFetch` is provided, `fetchViaHttp402` pays with a budgeted USDC transfer (`fetcher: "bot-paid"`).
  - Cloudflare / Scraped Fallback: If blocked by bot protection or if content is under 200 characters, falls back to Jina Reader (`https://r.jina.ai/URL`) (`fetcher: "jina"`).
- **Outage Protection:** If evidence retrieval fails, `evidence.failure` is set. The oracle defers the claim to the next poll. **A fetch failure is never converted into an on-chain refund.**
- **Bounded Evidence Retry Budget:** Evidence acquisition retries are tracked per claim in `agents/oracle/retry-budget.ts` and are strictly separated from transaction reconciliation retries (see [Stage 9](#9-on-chain-submission--bounded-retry)). Each failed evidence acquisition consumes one unit of the claim's budget, bounded by `ORACLE_EVIDENCE_MAX_ATTEMPTS` (default `3`). Once the budget is exhausted, the claim is skipped for the remainder of the worker cycle and re-eligible on the next poll; the budget is not shared across claims, so one failing claim cannot starve others.

### 4. Sports Finality & Grace Window
Sports markets close betting at match kickoff, meaning the claim deadline is in the past while the match is still in progress:
- **Grace Window Calculation:**
  $$\text{Grace Period} = \max(1, \text{SPORTS\_SETTLE\_GRACE\_HOURS} \times 3600)$$
  Defaults to 12 hours (`SPORTS_SETTLE_GRACE_HOURS`).
- **Policy Version & Identity:**
  - Policy identity: `SPORTS_FINALITY_POLICY_ID` (`"sports-finality"`).
  - Version binding: Each decision binds the policy version to the reviewed evidence timestamp (`evidence.fetchedAt`), formatted as `sports-finality:v1@<timestamp>` (or `sports-finality:v1:g<hours>h@<timestamp>` when customized).
  - Policy identity remains visible and stable across configuration changes.
- **Finality Check & Decision Recording:**
  - The oracle evaluates finality heuristics via `evaluateSportsFinality(claim, evidence.text, now, { evidenceTimestamp })` (or `isSportsEventFinal`):
    - Records the applied sports finality policy version with each decision.
    - Emits a typed `SportsFinalityDecision` recording `policyVersion`, `policyId`, `evidenceTimestamp`, `final`, `reason`, and `graceSecs`.
    - If the match is not definitively finished (`final: false`), settlement is deferred to a future poll.
    - If $\text{now} > \text{deadline} + \text{grace}$, the grace window has expired (`reason: "grace_window_expired"`). The oracle proceeds with settlement to prevent permanently locked funds during extended data outages.
- **Finality Check:** While $\text{now} \le \text{deadline} + \text{grace}$, the oracle queries the LLM via `isSportsEventFinal(claim, evidence.text)`:
  - If $\text{now} > \text{deadline} + \text{grace}$, the grace window has expired. The oracle proceeds with settlement to prevent permanently locked funds during extended data outages.
  - `isSportsEventFinal(claim, evidence, now, graceSecs?)` accepts an explicit grace window in seconds. The worker omits it and uses `SPORTS_SETTLE_GRACE_SECS`; the dry-run comparison passes each policy's window explicitly so the environment cannot change its output. The boundary remains strict: exactly at `deadline + grace` still defers.

### 5. Verdict Generation (Solo vs. Council)
Depending on `COUNCIL_SETTLEMENT`:
- **Council Mode (`COUNCIL_SETTLEMENT=1`):**
  - Calls `gatherCouncilVerdict` pointing to `COUNCIL_BASE_URL` (`MIMIR_BASE_URL`), buying persona verdicts up to `COUNCIL_VOTE_CAP_USDC` per vote.
  - Personas are filtered by category.
  - **Quorum Gate:** Evaluated with `COUNCIL_QUORUM` (default `3`). If quorum is not met or votes fail, it safely falls back to solo evaluation.
  - **Self-Resolving Jury (`COUNCIL_SELF_RESOLVING=1`):**
    - Jurors report sequentially in random order seeing previous reports (`qHistory`).
    - After reaching `minVotes`, the jury randomly terminates with probability `COUNCIL_ALPHA` (default `0.25`).
    - The oracle produces a terminal reference evaluation seeing the full juror history.
    - Juror reports are scored with a cross-entropy scoring rule against the terminal reference probability.
- **Solo Evaluation (Default or Fallback):**
  - `evaluateClaim(claim, evidence)` formats prompt with security fences (`INJECTION_GUARD`, `fenceUntrusted`).
  - Calls `throttledLLM` gated by `ORACLE_LLM_THROTTLE_MS` (default `8000` ms) to satisfy provider RPM limits.
  - Passes `VERDICT_LLM_SCHEMA` for native structured JSON output.
  - Uses `parseLLMVerdictWithRetry`: if Attempt 1 fails to parse, retries once with `VERDICT_RETRY_SUFFIX`. If both fail, throws to defer to the next poll cycle.

### 6. Canonical Evidence Commitment
`evidenceCommitmentHash` in `lib/evidence-commitment.ts` produces the deterministic `evidence_hash` written to chain:
- **Canonical Byte Layout (Version 1):**
  - Length-framed header (`version:1`, `fetcher:<kind>`, `source:<url>`, `bytes:<n>`).
  - ASCII record separators (`0x1e`) framing the exact UTF-8 evidence body.
  - Canonical council record (`tally`, `qChain`, `referenceQ`, `scores`) or `"none"`.
- **Validation:** Enforces maximum body size (64 KiB), rejects unpaired UTF-16 surrogates, and validates freshness (`MAX_EVIDENCE_AGE_MS` = 15 minutes).
- **Digest:** SHA-256 bare lowercase 64-character hex string.

### 7. Fetcher Trust & Confidence Tiering
In `lib/oracle/confidence-tiers.ts`:
- **Fetcher Trust Cap:** `applyFetcherTrust` caps confidence at `MAX_CONFIDENCE_NON_API` (`75%`) for non-API evidence (`jina`, `direct`, `none`). Scraped HTML can never reach the HIGH tier.
- **Confidence Tiers:**
  - **HIGH (Confidence $\ge 80$):** Settles decisive outcome (`CREATOR_WINS` or `CHALLENGERS_WIN`).
  - **MEDIUM ($60 \le \text{Confidence} < 80$):** Settles decisive outcome with `[CONTESTED]` tag prefixed to summary.
  - **LOW (Confidence $< 60$):** Converted to `UNRESOLVABLE` with `[LOW CONFIDENCE — refunded]` tag. The contract returns all stakes with zero fees.
  - `tierVerdictWithThresholds(verdict, { highMin, mediumMin })` and `applyFetcherTrustWithCap(verdict, fetcher, maxConfidence)` expose the same tiering with explicit bounds for offline comparisons. `tierVerdict` and `applyFetcherTrust` are unchanged wrappers with the production defaults.

### 8. Settlement Policy & Research Citations
- **Settlement Policy:** `applySettlementPolicy` in `lib/oracle/unresolvable-policy.ts` assigns typed outcomes:
  - `firm`: High confidence decisive verdict.
  - `contested`: Medium confidence contested verdict.
  - `draw`: `DRAW` verdict pass-through.
  - `refund`: Model-initiated `UNRESOLVABLE`, tier-forced `low-confidence`, or `invalid-confidence` (non-finite or out-of-range confidence).
- **Research Citations:** Attaches validated canonical citation for `resolution_url` and up to `MAX_VERDICT_CITATIONS` (3) citations from LLM payload.

### 9. On-Chain Submission & Bounded Retry
`submitSettlementWithRetry` executes the funded contract call with dedicated isolation:
- **Fresh State Refresh:** Re-reads `fetchClaim(claimId)` before every attempt.
- **Lifecycle Conflict Avoidance:** If chain state changed to `resolved` or `cancelled`, returns immediately without a write.
- **Contract Call:** Signs and submits `resolveClaim(ORACLE.signer, claimId, payload)`.
  - Maps verdict to contract enum: `"creator"`, `"challengers"`, `"draw"`, or `"unresolvable"`.
  - Soroban transitions state to `resolved` and escrows challenger payout for pull-based redemption via `claim_challenger_payout`.
- **Error Classification & Backoff:** `classifySettlementError` categorizes errors:
  - `malformed`, `stale`, `duplicate`, `cancelled`, `paused`: Non-retryable; stops immediately.
  - `dependency-failure`: Retries up to `ORACLE_SETTLEMENT_TX_MAX_ATTEMPTS` (default `3`) using exponential backoff starting at `ORACLE_SETTLEMENT_TX_RETRY_BASE_MS` (default `1000` ms) up to `ORACLE_SETTLEMENT_TX_RETRY_MAX_MS` (default `15000` ms). If exhausted, defers to next poll.
- **Separation from Evidence Retries:** Transaction reconciliation retries are governed solely by `ORACLE_SETTLEMENT_TX_MAX_ATTEMPTS` and the backoff knobs above. They do not consume, and are not consumed by, the per-claim evidence retry budget (`ORACLE_EVIDENCE_MAX_ATTEMPTS`). A claim may exhaust its evidence budget across polls while still receiving full transaction retry attempts once evidence is successfully acquired.

### 10. Post-Settlement Council Bonuses
If self-resolving council was used and `COUNCIL_BONUS_USDC` > 0:
- Verifies on-chain resolution via `isConfirmedCouncilSettlement` comparing normalized `evidence_hash`.
- Reserves bonus transfers in `lib/council-bonus-ledger.ts`.
- Calls `payCouncilBonuses` to transfer USDC from the oracle wallet to jurors who achieved positive cross-entropy scores.
- Failure of bonus transfers does not affect the already-final settlement.

---

## Decision Evidence Manifest

The oracle worker emits a decision evidence manifest alongside each settlement decision so operators and auditors can review what evidence informed a verdict without exposing secrets.

**Contents (bounded):**
- `sources`: at most a small fixed number of entries, each with the normalized source URL (query string and fragment stripped, credentials removed), the fetcher kind (`coingecko-api`, `direct`, `bot-paid`, `jina`, or `none`), the capture time (ISO-8601 UTC), and the SHA-256 content digest of the captured evidence body.
- `commitment`: the `evidence_hash` already produced by the canonical evidence commitment (see [`EVIDENCE_COMMITMENT.md`](EVIDENCE_COMMITMENT.md)).
- `council`: the canonical council record summary when council settlement was used, or `"none"`.

**Exclusions (never recorded):**
- LLM provider credentials (`GEMINI_API_KEY`, `ANTHROPIC_API_KEY`, `GROQ_API_KEY`, `GROQ_API_KEYS`, `OPENROUTER_API_KEY`, `ORACLE_GEMINI_API_KEY`) and any `ORACLE_SECRET` material.
- Sensitive raw response bodies, including provider response payloads, HTTP headers, cookies, and x402 payment receipts. Only the digest of the evidence body is retained.
- Full evidence text beyond the digest; the manifest is a reference, not a copy.

**Bounds and compatibility:**
- Each source digest is computed over the same bytes covered by the evidence commitment and is subject to the existing 64 KiB body limit.
- The manifest is additive. Existing settlement, commitment, and on-chain payload behavior is unchanged; the manifest is informational and is not written to the contract.
- Manifest generation failures are logged and do not block settlement.

**Verification:** Tests use synthetic fixtures, fake transports, and temporary state directories. Coverage includes the boundary of the source count bound, redaction of credential-bearing URLs and provider keys, and the failure path where a fetch failure yields a manifest with no sources and no settlement.

| Manifest field | Source | Redacted |
|---|---|---|
| `sources[].url` | `resolution_url` after normalization | Query, fragment, userinfo |
| `sources[].fetcher` | `EvidenceResult.fetcher` | — |
| `sources[].captured_at` | Evidence capture timestamp | — |
| `sources[].digest` | SHA-256 of evidence body | Body not stored |
| `commitment` | `evidence_hash` | — |
| `council` | Canonical council record summary | Persona prompts |

---

## Failure Handling Matrix

| Failure Point | Classification | Action Taken | On-Chain Impact |
|---|---|---|---|
| Operator pause active | `paused` | Defer without fetching evidence, querying LLM, or signing | None |
| Evidence URL unreachable / 5xx / timeout | `dependency-failure` | Defer claim to next poll cycle | None |
| Cloudflare bot interstitial | — | Fall back to Jina Reader markdown extraction | None |
| Sports event in progress (< grace window) | — | Defer claim to subsequent poll cycle | None |
| Evidence retry budget exhausted for claim | `budget-exhausted` | Skip claim for remainder of worker cycle; re-eligible next poll | None |
| LLM structured output invalid / unparseable | `malformed` | Retry once with `VERDICT_RETRY_SUFFIX`; if still invalid, throw and defer | None |
| Evidence contains lone surrogate / > 64 KiB | `invalid_encoding` / `evidence_too_large` | Commitment throws; settlement aborts, retried next poll | None |
| Model confidence < 60% | `low-confidence` | Rewrite verdict to `UNRESOLVABLE` with `[LOW CONFIDENCE — refunded]` | Full refund to all stakers |
| Non-finite or invalid confidence (e.g. NaN) | `invalid-confidence` | Rewrite verdict to `UNRESOLVABLE` with `[LOW CONFIDENCE — refunded: invalid confidence]` | Full refund to all stakers |
| Claim already resolved on-chain | `duplicate` | Skip; log duplicate avoided | None (idempotent) |
| Claim cancelled on-chain | `cancelled` | Skip; no settlement submitted | Contract refunds stakers |
| Soroban RPC timeout / network failure | `dependency-failure` | Bounded exponential retry (up to max attempts), then defer to next poll | None until confirmed |

---

### Evidence Acquisition Failure Classes

Evidence acquisition failures are recorded in oracle decision journals using bounded codes. Each code is a fixed, low-cardinality identifier so journal entries remain comparable across runs.

| Failure Class Code | Condition | Journal Behavior | On-Chain Impact |
|---|---|---|---|
| `evidence_unavailable` | Source unreachable, 5xx, timeout, or all fetch routes exhausted | Recorded; claim deferred to next poll | None |
| `evidence_stale` | Retrieved evidence older than `MAX_EVIDENCE_AGE_MS` (15 minutes) | Recorded; claim deferred and re-fetched | None |
| `evidence_malformed` | Evidence body empty, undecodable, or contains unpaired UTF-16 surrogates | Recorded; claim deferred | None |
| `evidence_unsupported` | Source format or content type not supported by any fetcher route | Recorded; claim deferred | None |

Dependency-driven failures (`evidence_unavailable`, `evidence_stale`) follow the existing conservative skip-and-retry behavior. They are never converted into settled verdicts or refunds. `evidence_malformed` and `evidence_unsupported` likewise defer the claim rather than producing an `UNRESOLVABLE` outcome.

Journal entries carry only the bounded code, the claim ID, the fetcher kind when known, and a timestamp. They do not include raw evidence text.

---

## Environment Configuration Knobs

Every environment variable read directly or indirectly by `agents/oracle/index.ts`:

| Environment Variable | Default | Purpose & Description |
|---|---|---|
| `ORACLE_SECRET` | *(required)* | Stellar secret seed (`S…`) used to sign `resolveClaim` and `challengeClaim` transactions. |
| `NEXT_PUBLIC_STELLAR_MARKET_CONTRACT_ID` | *(required)* | Contract ID (`C…`) of the Soroban prediction market contract. |
| `ORACLE_GEMINI_API_KEY` | *(optional)* | Worker-scoped Gemini API key. When set, promoted to `GEMINI_API_KEY` for the oracle process. |
| `GEMINI_API_KEY` | *(optional)* | Google Gemini API key used for verdict evaluation and sports finality prompts. |
| `ANTHROPIC_API_KEY` | *(optional)* | Anthropic API key used as fallback LLM provider. |
| `GROQ_API_KEY` | *(optional)* | Groq API key used as fallback LLM provider. |
| `GROQ_API_KEYS` | *(optional)* | Comma-separated Groq API keys for rotation. |
| `OPENROUTER_API_KEY` | *(optional)* | OpenRouter API key used as fallback LLM provider. |
| `ORACLE_POLL_INTERVAL_MS` | `60000` | Worker poll cadence in milliseconds (default 60 seconds). |
| `ORACLE_LLM_THROTTLE_MS` | `8000` | Minimum milliseconds between consecutive LLM calls to respect free-tier RPM limits. |
| `ORACLE_SETTLEMENT_DELAY_MS` | `900000` | Cooldown in milliseconds between successive claim settlements in the same poll (default 15 minutes). |
| `AUTO_CHALLENGE` | `0` | Enable oracle auto-challenger role (`1` to enable, default off). |
| `CHALLENGE_STAKE_USDC` | `2` | Base stake in USDC for auto-challenging mispriced open claims. |
| `CHALLENGE_CONFIDENCE` | `80` | Minimum confidence score (0–100) required for the oracle to challenge a claim. |
| `PAY_EVIDENCE` | `1` | Enable x402 paid evidence fetching (`0` to disable). |
| `EVIDENCE_POOL_BPS` | `50` | Basis points of claim pot allocated to evidence budget (50 bps = 0.5%). |
| `EVIDENCE_MIN_USDC` | `0.001` | Minimum floor budget in USDC for paid evidence fetching. |
| `EVIDENCE_MAX_USDC` | `0.05` | Maximum ceiling budget in USDC for paid evidence fetching. |
| `SPORTS_SETTLE_GRACE_HOURS` | `12` | Maximum grace period in hours past deadline to wait for sports match finality before settling. |
| `COUNCIL_SETTLEMENT` | `0` | Enable council-as-jury consensus settlement (`1` to enable, default off). |
| `MIMIR_BASE_URL` | `http://localhost:3000` | Base URL of Mimir API used by the oracle to buy council votes over x402. |
| `COUNCIL_QUORUM` | `3` | Minimum decisive votes required for council consensus before falling back to solo verdict. |
| `COUNCIL_VOTE_CAP_USDC` | `0.005` | Maximum price in USDC the oracle will pay for a single council persona vote. |
| `COUNCIL_SELF_RESOLVING` | `0` | Enable sequential self-resolving jury mechanism (`1` to enable; requires `COUNCIL_SETTLEMENT=1`). |
| `COUNCIL_ALPHA` | `0.25` | Termination probability $\alpha$ per vote after reaching quorum in self-resolving mode. |
| `COUNCIL_BONUS_USDC` | `0.01` | Total USDC bonus pool allocated to positive cross-entropy scoring jurors (max 1 USDC safety limit). |
| `MIMIR_PAUSE_ORACLE_SETTLEMENT` | `0` | Incident kill switch: pauses oracle settlement when set to `1`. |
| `MIMIR_PAUSE_ALL` | `0` | Global incident kill switch: pauses all operational write capabilities when set to `1`. |
| `ORACLE_SETTLEMENT_TX_MAX_ATTEMPTS` | `3` | Maximum transaction submission attempts for dependency/RPC failures (clamped between 1 and 5). |
| `ORACLE_SETTLEMENT_TX_RETRY_BASE_MS` | `1000` | Initial base backoff delay in milliseconds for settlement retry attempts. |
| `ORACLE_SETTLEMENT_TX_RETRY_MAX_MS` | `15000` | Maximum backoff delay in milliseconds for settlement retry attempts. |
| `ORACLE_EVIDENCE_MAX_ATTEMPTS` | `3` | Maximum evidence acquisition attempts per unresolved claim before the per-claim retry budget is exhausted for the cycle (clamped between 1 and 10). Independent of transaction retry knobs. |

---

## Dry-run Policy Comparison

The policy comparison command answers one question without touching funds: *would changing the oracle's confidence or sports-finality policy change any decision we already captured?* It replays the **same** synthetic evidence fixture under a baseline and a candidate policy and prints only the deterministic differences.

```bash
npm run oracle:compare -- --fixture tests/fixtures/oracle-policy-compare/valid.json
npm run oracle:compare -- --fixture <path> --json --out /tmp/oracle-compare/report.json
npm run oracle:policy-compare -- --fixture <path>
```

`npm run oracle:policy-compare` is an alias for the same command. Use `--help` for the full flag list. `--submit` is explicitly refused (`DRY_RUN_ONLY`, exit code `2`): this command never loads a Stellar signer, never calls an LLM, never fetches a resolution URL, and never buys evidence over x402. Policy values come from the fixture rather than the worker's environment, so identical fixture bytes produce an identical report on any machine.

### Fixture interface (`schemaVersion: 1`)

| Field | Type | Meaning |
|---|---|---|
| `cases[]` | array | Non-empty list of captured decisions. Order is preserved in the report. |
| `cases[].name` | string | Stable label used in output; defaults to `case-N`. |
| `cases[].claim` | `{ id, category, deadline }` | `deadline` is epoch **seconds**. `category: "sports"` enables the finality gate. |
| `cases[].evidence` | `{ text, fetcher, sourceUrl?, capturedAt? }` | Captured response body (max 65,536 chars), one of `coingecko-api`, `direct`, `jina`, `bot-paid`, `none`; `capturedAt` is epoch **milliseconds**. |
| `cases[].verdict` | `{ verdict, confidence, explanation }` | The verdict captured from the original evaluation. Confidence is kept verbatim so an out-of-range value still exercises the `invalid-confidence` refund path. |
| `cases[].now` | number | Epoch seconds used by the sports grace check. |
| `baseline`, `candidate` | policy objects | Distinct names plus optional `highMin`, `mediumMin`, `nonApiCap`, `sportsGraceHours`. Defaults match the worker: `80`, `60`, `75`, `12`. |

Invalid policy bounds (`0 <= mediumMin < highMin <= 100`, `0 <= nonApiCap <= 100`, positive `sportsGraceHours`), unsupported schema versions, malformed JSON, duplicate policy names, and unsupported fetcher/verdict strings fail closed with a machine-readable code and exit code `2` before any output file is written.

### Report interface

Each row carries a `evidenceDigest` (SHA-256 of the canonical captured case), the decision under each policy, `changed`, and the exact `changedFields` that differ. The top-level report includes `schemaVersion`, `dryRun: true`, `signingPerformed: false`, `externalCalls: 0`, both resolved policies, and `changedCount` in stable fixture order. Whole reports are safe to commit to a PR and diff byte-for-byte.

Sports rows respect the strict grace boundary: at exactly `deadline + sportsGraceHours × 3600` a non-final match still defers; one second later the candidate policy may settle. Non-sports rows go straight through fetcher trust capping, threshold tiering, and `applySettlementPolicy`, so an API verdict at `85` can move from `firm` to `contested` when `highMin` moves from `80` to `90`, and scraped evidence can move from `contested` to `refund` when `nonApiCap` falls below the candidate's medium threshold.

Focused coverage: `tests/node/oracle-policy-compare.test.ts`, runnable with `npm run test:node -- oracle-policy-compare`. It asserts identical inputs under both policies, the grace-window boundary, no network transport, byte-identical CLI output into a temporary state directory, and the failure/boundary cases above.
