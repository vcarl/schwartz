# schwartz: what is planned

Nothing in this document exists yet, though much of it is written in the present tense. These sections belong to the [specification](SPEC.md) and keep their numbers there, so `SPEC §4.10` means the section 4.10 below. When one of them is built, it moves back into SPEC.md in the same pull request.

## Guarantees

### 3.3 Attested workers: a genuine app and runtime on a genuine Mac

- **Mechanism.** Apple App Attest, verified against Apple's root and all of Apple's validation rules including the SIP and Full Security access policy. The runtime ships inside the signed app and is launched only by it (§4.4).
- **Proves.** An unmodified, signed copy of the schwartz Mac app on genuine Apple silicon with SIP and Full Security enabled asked for the ticket and signed the result; the machine key is that Mac's Secure Enclave key; the hardware profile was read by that app; the inference runtime is the bundled, signed build whose digest the assertion covers; the weights the runtime loaded hash to the digest the result names.
- **Doesn't prove.** The hardware specification itself (Apple attests the app and OS, not the chip, cores or memory; the readings are credible because the app and OS are intact). That the process was not running inside a macOS virtual machine (unconfirmed). That the operator did not influence inputs to the app from outside it. Anything about a non-Mac worker.

### 3.6 Results are checked for substituted models and fabricated outputs

- **Mechanism.** Canary items (§4.8), a sampled cross-operator logprob recheck (§4.9–4.10), throughput plausibility per hardware class (§4.11), and the enforcement ladder (§4.13).
- **Proves.** Nothing yet about substitution. None of these checks is built, the recheck has been measured only once, on a small sample (§4.9), and no detection rate is claimed. Once a tolerance is calibrated, the claim will be probabilistic: a cheat that one recheck catches with probability *d*, used on a fraction *f* of jobs, escapes over *n* jobs with probability about (1 − r·f·d)ⁿ, where *r* is the worker's current recheck rate.
- **Doesn't prove.** Any single result. That the claimed quantization ran, when the rechecker uses a different runtime. That the claimed model ran at all, against an operator who serves a smaller model and reports logprobs computed with the claimed one: the recheck mostly misses this.

### 3.9 Releases and snapshots are reproducible

- **Mechanism.** A release is committed by its item-set digest; it changes only through a published erratum. A snapshot carries no timestamp, is named by its digest and records the digests of every input (release, eval version, result list, builder version).
- **Proves.** Anyone holding the inputs rebuilds the snapshot byte for byte, and anyone holding the release recomputes its digest.
- **Doesn't prove.** Anything about execution; that is 3.2–3.7.

## Trust model

### 4.4 App Attest with the runtime bundled into the signed app

- The Mac app is signed with hardened runtime and library validation. It bundles the worker daemon, its JavaScript runtime, every llama.cpp Metal build and the MLX runtime on the runtime manifest.
- The app launches the runtime as a child process from its own bundle and talks to it over a socket only it can open. It never resolves a runtime from `PATH`.
- **At enrollment** the app attests a fresh App Attest key over the enrollment request digest. Before attesting, the app's own Swift code checks that the request's public key is its Secure Enclave key and that the hardware profile equals its own probe.
- **Per ticket** the app produces an App Attest assertion over the ticket digest when it accepts the lease, and over the result envelope digest when it submits. The result envelope names the runtime binary digest and the weights digest the app computed while loading, so the assertion covers both.
- The coordinator verifies Apple's attestation rules: certificate chain to the pinned Apple root, nonce, key id, app id hash, counter, production `aaguid`, credential id, and the SIP plus Full Security access-policy value. Assertions must have strictly increasing counters.

### 4.8 Canary items

- A canary is an item from a private pool, mixed into eval jobs at a rate of about one per job, formatted exactly like a released item.
- **Storage.** The pool never enters this repository, `content/` included: the repository is public. The owner keeps canaries in private storage and loads them through the owner API or CLI. Items live in the coordinator's Postgres, covered by its backups. The answers and reference logprobs stay with whoever asks the questions, who compares the answers that come back. Input blobs go to the artifact store beside every other input, and a ticket's inputs are all fetched through the same kind of presigned URL, so where a blob is stored does not reveal a canary. No log entry or public file names a canary or its digest.
- Each canary has a known answer that its model spec gets right on the owner's reference workers at least 95% of the time, and recorded reference logprobs for the reference answer.
- Every canary output gets a mandatory recheck (4.10). Canaries never appear in snapshots and leave the pool once used by 20 distinct workers.
- **Limit.** A worker can recognize a canary by checking whether the item is in the public release. Canaries catch lazy fabrication and skipped work; they do not catch an operator who special-cases them. Sampled rechecks of released items, which a worker cannot predict, cover that case.
- A canary miss rate above the binomial bound (p < 0.01 against the reference rate) for that worker's model specs is a warn signal.

### 4.9 Logprob recheck and its limits

- A **recheck** runs prefill only over the original prompt plus the claimed output on another worker loaded with the same model spec, and reads the logprob of each claimed token.
- The comparison is per result: the mean absolute logprob difference over claimed tokens, and the fraction of claimed tokens outside the rechecker's top-5. A result **passes** when both are within the tolerance for the pair of runtime classes involved.
- **What the first spike measured.** One 1.2B model, 30 prompts, MLX and llama.cpp, no NVIDIA or AMD hardware:

  | Cheat | Caught by the recheck |
  |---|---|
  | Q4 served in place of the claimed weights | 93–97% |
  | Q8 served, rechecked on the same runtime | 93% |
  | Q8 served, rechecked across MLX and llama.cpp | 8–23% |
  | Smaller model served, logprobs computed with the claimed model | 0–10% (mean logprob difference) |

- **No tolerance is set.** Until a wider calibration sets one, no recheck outcome drives enforcement or standing, and nothing public may claim that rechecks catch substitution. No rechecks run yet.
- **If calibration confirms that a cross-runtime tolerance is unusable** (honest runs on different runtime classes overlap with substituted runs, as the Q8 result suggests), the fallback is **same-runtime-class replicas only**: a recheck must run on a worker of the original's runtime class. A model spec with no second operator in a runtime class is rechecked on the owner's reference worker for that class; if none exists, its results publish marked `unrechecked` and the class is listed on the trust page as uncovered.
- The tolerance is versioned. Each version is logged with its calibration data digest.

### 4.10 Sampled cross-operator recheck

- Where rechecks and plausibility (4.11) run is open (§10).
- Each accepted eval result is selected for recheck with probability *r*, the worker's current rate; canaries and plausibility-flagged results always are. The worker cannot know at submission whether it will be sampled.
- The recheck job goes to a worker of a **different operator**, chosen at random among eligible workers, preferring a different region.
- One failed recheck triggers a second recheck on a third operator's worker. If the second confirms the failure, the failure is **confirmed** (4.13). If the second passes, the first rechecker's own result is sampled for recheck.
- **Rate.** *r* starts at 0.20 for a new worker, halves after every 50 consecutive passed rechecks, and has a floor of 0.02 for attested workers and 0.10 for unattested workers. A warning resets *r* to 0.20. These are initial values, tuned against the recorded data.
- Recheck jobs are themselves results, signed and checked like any other; they are a workload (`recheck`), compared as above. Rechecks are not published, except as counts.

### 4.11 Throughput plausibility per hardware class

- For each (model spec, hardware class, runtime class) the network keeps the distribution of prefill and decode tokens per second and peak memory from accepted, rechecked results. The owner seeds each band with reference measurements.
- A result outside the band (below the 1st percentile divided by 2, or above the 99th percentile times 1.5) is flagged: it gets a mandatory recheck and counts as a plausibility flag on the worker. Too fast suggests a proxy or a smaller model; too slow suggests different hardware than advertised.
- On enrollment and after every re-enrollment, the worker runs a **calibration job** (a short throughput run on a small reference model spec) whose numbers must fall in its claimed class's band before it receives work.

### 4.12 Abandonment tracking

- A ticket that expires without a result, or that the worker releases, counts as abandoned.
- Each worker's abandonment rate over the last 30 days and 100 tickets is part of its standing and is published.
- A rate above 20% with at least 20 tickets is a warn signal. Planned downtime declared in the advertisement before a ticket is issued is not abandonment, because no ticket is issued to an unavailable worker.

### 4.13 Enforcement ladder

Every step is a transparency-log entry with the rule, the worker, the operator's handle and the evidence digests, shown on the public site and in the operator's console.

| Step | Triggered by | Effect | Ends |
|---|---|---|---|
| **Warn** | Abandonment above threshold; canary misses above bound; two plausibility flags in 30 days; an unconfirmed recheck failure | Recheck rate resets to 0.20; the operator is notified | After 50 clean results with no new signal |
| **Quarantine** | A confirmed recheck failure; a third warning in 30 days; an attestation failure on an enrolled worker; probed hardware differing from enrollment | No new tickets. Every unrechecked result of the worker since its last passed recheck is held out of snapshots and rechecked; failed ones are withdrawn and their jobs re-dispatched | Owner review: lift (results restored), or revoke |
| **Revoke** | Two confirmed failures in 90 days; a forged or replayed signature; a fabricated canary; owner decision after quarantine | The machine key is revoked. For fraud the operator and all their keys are revoked and their identity hash barred. Every result since the last passed recheck is withdrawn and re-dispatched; affected snapshots are rebuilt under a new eval version and the change is logged | Permanent |

- **Appeal.** An operator may file one appeal per enforcement step (warn, quarantine or revoke). An appeal is a logged record carrying the operator, the step referenced and a free-text statement. The owner resolves it as `upheld` or `reversed`, with a reason. Filing and resolution are both transparency-log entries (`appeal-filed`, `appeal-resolved`). It is a record, not a process: no SLA and no workflow engine. A step stays in effect while its appeal is open.
- Quarantine is automatic. Revocation is proposed automatically and takes effect on the owner's confirmation in the owner console; until then the worker stays quarantined.
- Until a tolerance version is logged (§4.9), enforcement and standing act only on signals that do not depend on rechecks: signatures, attestation, canary misses, plausibility, abandonment. Every trigger and threshold in this section and §4.14 that names a recheck is inactive until then.
- Every threshold in this section is an initial value. A change to one is a logged `policy-version` entry, never a silent edit.

### 4.14 Standing levels

| Level | Meaning | Enters | Leaves |
|---|---|---|---|
| `probation` | New or re-enrolled worker | Calibration passed | 50 accepted results and 10 passed rechecks with no warning → `good` |
| `good` | Normal operation | From `probation`, or a warning expiring | Any warn signal → `warned` |
| `warned` | Under closer sampling | 4.13 warn | 50 clean results → previous level; quarantine trigger → `quarantined` |
| `quarantined` | No work; results held | 4.13 quarantine | Owner lifts → `warned`; owner confirms revocation → `revoked` |
| `revoked` | Permanent | 4.13 revoke | Never |

An operator's level is the worst level among their workers, except that `revoked` on one key does not revoke the operator unless the revocation was for fraud. New operators' workers cannot leave `probation` faster by enrolling more machines: rechecks for a probation worker never go to another worker of the same operator.

### 4.15 Reference workers

The owner operates at least one worker per runtime class that has live jobs, enrolled like any other under the owner's operator account. Reference workers seed canary answers and logprobs, plausibility bands and the tolerance calibration, and serve as rechecker of last resort (4.9). Their own results are sampled and rechecked by other operators at the attested floor rate; the owner's standing is public like everyone else's.

## The eval workload

### 7.3 Selection and publication

- A snapshot row is (model spec, release, eval version), filterable by hardware class and attestation tier.
- A row pools every accepted, unwithdrawn, complete result of that model spec for each cell, each result counting equally. Results held by a quarantine are excluded until restored. Each result's worker id, operator handle, hardware class, attestation tier and recheck status is published alongside.
- Rows are comparable: a cell's token limit is fixed by its release, so every result in it was allowed the same length. Results from different runtime builds of one model spec pool together; each result's build is published alongside, like its hardware class.
- Snapshots hold no grades and record the builder version.
- The site's default view shows all tiers; a filter shows attested-only rows.

## User journeys

### 8.4 Publish

1. The owner console shows, per release, the pending snapshot: rows that would change, held results, and unrechecked runtime classes.
2. The owner presses *Publish*. The snapshot is built, the log records its digest, and the site serves it.
3. Snapshots are never rewritten; a revocation or erratum produces a new snapshot at a new eval version.

### 8.5 Owner authoring

1. Items are authored in git, in `content/`, mostly by generators. The owner edits a generator, regenerates, and runs the tests (schema, coverage).
2. The owner cuts a release candidate from the tree, dispatches it to their own workers, and grades the answers for headroom and saturation.
3. The owner cuts the release: the tree is frozen into an uploaded, logged release. Released items change only by erratum.
4. For an erratum the owner edits the generator and runs `erratum add`; the affected jobs are queued again; the owner publishes.

### 8.6 An operator's view of their standing

The console's **Standing** page shows, per worker and for the operator overall, live over the console's stream:

- level (`probation`, `good`, `warned`, `quarantined`, `revoked`) and why;
- current recheck rate and what lowers it;
- accepted, rejected and abandoned tickets (30 days and lifetime) with each rejection's failed check;
- recheck outcomes, canary miss rate against its bound, plausibility flags with the band and the measured value;
- every ladder step affecting them, linked to its log entry, with a form to file one appeal per step and the status and reason of any appeal (`open`, `upheld`, `reversed`).

The same numbers, minus rejection reasons, are on the operator's public page.

## 10. Open questions

1. **Logprob tolerance.** The first spike (§4.9) is too narrow to set a tolerance and found cheats the recheck misses. Open: calibration on more models and on NVIDIA and AMD hardware, and a check for claimed-model logprobs attached to another model's output. Until then no enforcement depends on rechecks (§4.13).
2. **Where rechecks, plausibility and snapshots run.** Choosing and comparing rechecks (§4.10), the plausibility bands (§4.11) and building snapshots (§5.4) have no place yet.
