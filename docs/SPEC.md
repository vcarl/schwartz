# schwartz: system specification

This document describes schwartz as it is meant to be. It is authoritative: code, docs and site copy follow it, and a change in behavior changes this file first.

Much of it does not exist yet. Each section begins with its status: **Built**, **Partly**, with what is missing, or **Planned**. A section that is wholly planned is in [PLANNED.md](PLANNED.md) and leaves its number and one line here. Below the status line the text says how the whole system is meant to work, in the present tense. Whoever changes what exists changes the status line in the same pull request.

## 1. Purpose

**Status:** Partly. A node hands out jobs, checks and stores the results, and offers its workers signed updates. Nobody's identity is proven, no machine's claim about itself is checked, nothing is quarantined, and nothing is published. [TRUST.md](TRUST.md) says what that leaves.

schwartz is a mesh of small, geographically distributed machines that run inference workloads for the network. Every machine is run by an **operator** who has proven their identity and who runs the machine exactly as they advertised it. The network checks that claim continuously and enforces it: it quarantines and revokes machines that fail, and it publishes every failure.

The first workload is LLM evaluation: frozen releases of public items, run against pinned model specs, published as snapshots, and graded by whoever asked for them, not by the network (§3.5). The design leaves room for agentic workloads (multi-step episodes with tools) without building them.

The trust model is **deter and detect**. On consumer hardware no software-only method proves that a given model produced a given output against a determined adversary. schwartz instead makes cheating expensive to attempt, checks for it, and makes it costly once caught: an operator's proven identity is on the line for every result their machines sign. Which checks exist today is in [TRUST.md](TRUST.md); what the planned ones can and cannot catch is in §3.6.

### Nodes

A **node** is one deployment of schwartz: a coordinator, its stores, one transparency log, and the git repository of the code that it and its workers run. There will be more than one, run by different people. A node is self-contained: the coordinator, which hands out the work, is one part of it, and no other server has a say in its code.

- "Owner" always means the owner of that node, and "the network" means one node and the workers enrolled with it.
- A worker takes its coordinator's URL and public key from configuration. Nothing in the worker, the contracts or the content names a particular node.
- A worker enrolls with one node at a time. Workers that serve several nodes, and links between nodes, are out of scope.
- A node's id is the key id (§6.4) of its first coordinator key, so it survives key rotation.
- A node owns its code. Its repository may be this one or a fork, anyone who can reach the node can clone it, and only the owner can push to it (§5.9).

### Non-goals for v1

- **Payments, staking, slashing, or any token.** Penalties are reputational and identity-bound. No prices, balances, invoices or payouts exist. Usage records (§6.7) are the groundwork: they keep what a later billing system would need to price past work.
- **GPU TEEs** (NVIDIA confidential computing and similar). Datacenter-only; the fleet is consumer hardware.
- **Linux TPM attestation** (TPM quotes, measured boot). Linux workers are admitted at the unattested tier with the 10% recheck floor (§4.3, §4.9).
- **Agentic workloads.** The workload abstraction has a hook for them (§5.7); no agentic workload, worker-side sandbox or trajectory format ships in v1.
- **Incentive models.** Operators receive public standing and attribution only; no perks, priority access or rewards are promised.
- **Arbitrary requesters.** In v1 only the node's owner creates jobs.
- **Third-party model specs.** Only the owner adds model specs.
- **Bitwise reproducibility.** No result is ever judged by byte equality with another.
- **Any upstream submission** of results to outside leaderboards or registries.
- **More than hosting the node's code.** The node keeps one repository and takes pushes from its owner alone. Patches from operators are a later step. Sending patches to other nodes, code review, issues, a web view of the code, scheduled maintenance of it and further repositories are not planned.

## 2. Vocabulary

**Status:** Partly. These terms name things that are planned: identity proof, attestation, `recheck`, replica, standing, quarantine, erratum, snapshot. Of releases, only the name in a job exists; of revocation, only that of a single key.

One definition each. Every other noun in this document is either ordinary English or defined in the section that uses it.

| Term | Definition |
|---|---|
| **Node** | One deployment of schwartz with its own coordinator key, workers and transparency log (§1). |
| **Owner** | The person or group that runs a node. |
| **Operator** | A person with a passkey account and a completed identity proof who administers one or more workers and is accountable for every result their workers sign. |
| **Worker** | One enrolled machine: a hardware-bound machine key, a hardware profile, an attestation tier, and the worker daemon running a signed build. |
| **Enrollment** | The ceremony, initiated from the operator's signed-in session, that binds a new machine key to the operator and records the worker. |
| **Attestation** | Hardware-rooted evidence about a worker's key and software. In v1 the only kind is Apple App Attest; a worker without it is unattested. Linux workers are admitted at the unattested tier with the 10% recheck floor. |
| **Advertisement** | A worker's signed, current claim of what it offers: hardware class, runtime builds, model specs held on disk, coarse region, availability. |
| **Model spec** | The content-addressed definition of what runs: weights digests, runtime family, chat template digest, sampling, system prompt text, and context size (the smallest window the runtime must provide). It says what the model is, not where it may run or how long it may answer: runtime builds (§4.5), download sources (§5.4) and the token limit (§7.2) are not in it. |
| **Workload** | A kind of job with its own input schema and result schema: `eval` and `recheck` in v1. |
| **Job** | One unit of work: a workload, a model spec, input blobs by digest, sample count, token limit and terms (§6.7). In the eval workload a job is one cell (§7.2). |
| **Token limit** | The most tokens a model may write for one answer (one input, one sample), reasoning included. One value per job, set by the job and never by an operator (§7.2). It is not a budget shared by a job's answers. |
| **Lease** | The coordinator's time-bounded assignment of a job to one worker, kept alive by heartbeats. |
| **Ticket** | The coordinator-signed, single-use authorization that carries a lease to the worker: job, worker, nonce, expiry. |
| **Result** | The content-addressed record a worker returns for a ticket, signed by its machine key. It holds raw outputs and telemetry, never grades. |
| **Receipt** | The coordinator-signed verdict on a result: accepted or rejected, with the checks run and the log entry that records it. |
| **Replica** | A second execution of a job's work by a different operator's worker, used to check the first. In v1 replicas are recheck jobs (§4.10). |
| **Supplier account** | The account that would be paid for a worker's work. It defaults to the operator's and may differ from it. Private to the node. |
| **Usage record** | The node's private, append-only account of one ticket: who, what, on which terms, how much, when, and how it ended (§6.7). |
| **Standing** | The record of a worker and its operator: counts of accepted results, recheck and canary outcomes, plausibility flags and abandonment, and the level derived from them. |
| **Quarantine** | A worker receives no jobs and its unverified results are held out of publication until rechecked. |
| **Revocation** | A machine key, or an operator with all their keys, is permanently barred; results since the last clean check are withdrawn and re-dispatched. |
| **Transparency log** | The public, append-only, hash-chained record of enrollments, runtime builds, releases, enforcement actions and snapshots. |
| **Release** | A frozen, public, versioned item set for the eval workload, with its errata. |
| **Update** | One commit of the worker's code that the node's owner signed for the node's workers (§4.16). Not to be confused with a release, which is an item set. |
| **Release key** | The owner's key that signs updates. It is kept off the node; each worker's operator pins its public half on the worker (§4.16). |
| **Push token** | The secret with which the owner pushes code to the node's repository (§5.9). It releases nothing: that takes the release key. |
| **Snapshot** | A deterministic, content-addressed publication of accepted results for one release at one eval version. |

## 3. Guarantees

Each guarantee names its mechanism and states exactly what it proves and what it doesn't. The public site renders this section as its trust page.

### 3.1 Every operator is one verified person

**Status:** Partly. Accounts with a passkey and a handle exist. There is no identity proof and no check for a second account: whoever holds an invite is an operator.

- **Mechanism.** A passkey account plus an identity proof through a third-party provider (document and selfie). The verified legal identity is bound to the account and held privately; publicly only the operator's chosen handle is shown. The coordinator stores a keyed hash of the verified identity and refuses a second account with the same hash. Revocation acts on the verified identity.
- **Proves.** The account belongs to a real person who passed the provider's check, and a revoked operator cannot return under a new account without defeating the provider.
- **Doesn't prove.** That the person is honest, or that they personally operate the machine. It proves accountability, not correctness. The provider's check can itself be defeated by a forged document; schwartz inherits that risk.

### 3.2 Every result was signed by an enrolled key on a worker of a live operator

**Status:** Built, for keys in a file. No key is bound to hardware yet (§4.3).

- **Mechanism.** A hardware-bound machine key enrolled under the operator (§4.3), coordinator-signed tickets (§6.1), result envelopes signed by the machine key (§6.2), checked against the registry at intake.
- **Proves.** The result came from the holder of an enrolled, unrevoked key, for a ticket the coordinator issued to that key, before the ticket expired, exactly once.
- **Doesn't prove.** That the key's private half never left the machine, for unattested workers. For attested workers see 3.3.

### 3.3 Attested workers: a genuine app and runtime on a genuine Mac

**Status:** Planned: [PLANNED.md](PLANNED.md#33-attested-workers-a-genuine-app-and-runtime-on-a-genuine-mac).

### 3.4 The runtime is a published build

**Status:** Partly. Builds are registered by digest and logged, and intake refuses a result that names another. The owner registers upstream releases or their own; there is no CI build, provenance or way to withdraw one.

- **Mechanism.** The owner builds every runtime binary and image in CI with signed build provenance, logs each build's digest in the transparency log, and lists it in the runtime manifest. Workers refuse runtimes not on the manifest; intake refuses results naming one.
- **Proves.** On attested workers, the named build ran (3.3). On every worker, the result names a published build whose source anyone can audit.
- **Doesn't prove.** On unattested workers, that the named build is the one that ran. That is checked only by recheck and plausibility.

### 3.5 The network does not grade

**Status:** Built.

- **Mechanism.** Workers return outputs, never grades, and the node stores them. Whoever requests an eval holds the expected answers and grades the outputs. A job file has no place for an answer, and the node never runs code that a model wrote.
- **Proves.** Neither a worker nor the node can leak an answer that the requester kept, and a worker cannot raise its own score except by changing outputs.
- **Doesn't prove.** That the outputs came from the claimed model (see 3.6), or that a requester's grades are right.

### 3.6 Results are checked for substituted models and fabricated outputs

**Status:** Planned: [PLANNED.md](PLANNED.md#36-results-are-checked-for-substituted-models-and-fabricated-outputs). Today nothing checks which model wrote an output, or whether one did.

### 3.7 Every job assigned is accounted for

**Status:** Partly. Work is assigned, and every ticket's end is recorded and shown to its operator and the owner. No abandonment rate is computed or published.

- **Mechanism.** Work is assigned, never self-selected. Every ticket ends accepted, rejected or expired, and each worker's abandonment rate is part of its standing and is published.
- **Proves.** An operator cannot choose which jobs to run, and cannot rerun a job until it looks good without the abandoned attempts showing.
- **Doesn't prove.** Why a ticket was abandoned. Honest machines crash; the rate, not a single expiry, is the signal.

### 3.8 Enforcement is public

**Status:** Partly. The log is a hash chain and records the revocation of a key. There are no warnings, quarantines, checkpoints or mirror, and nobody outside the node can read the log yet.

- **Mechanism.** Every warning, quarantine and revocation is a transparency-log entry naming the worker, the operator's public handle, the rule, and digests of the evidence. The log is a hash chain with coordinator-signed checkpoints mirrored to the public site.
- **Proves.** The network cannot silently drop, add or rewrite an enforcement action, enrollment or release after a checkpoint that a reader has kept.
- **Doesn't prove.** That the coordinator logged every action before a reader's checkpoint, or that it enforced correctly. It proves the record is consistent, not that it is just.

### 3.9 Releases and snapshots are reproducible

**Status:** Planned: [PLANNED.md](PLANNED.md#39-releases-and-snapshots-are-reproducible).

### 3.10 Operators' privacy

**Status:** Partly. The worker refuses its own host name, user name and home directory. Intake does not know them: it refuses paths, emails and local host names such as `name.local`, but not a plain host or user name that a dishonest worker sends. There is no legal identity to keep private yet, and nothing is published.

- **Mechanism.** Nothing a worker writes into a result holds a hostname, user name, file path or email; intake refuses any that does. Model output may mention paths and emails, because the model never sees the machine it runs on; the worker still refuses to seal output holding its own hostname, user name or home directory. The public record names an operator by handle and a worker by a short id; legal identity is never published and stays with the identity provider and the coordinator's private record and keyed hash.
- **Proves.** The parts of published data that workers write never contain the fields above.
- **Doesn't prove.** That an operator cannot be identified from their handle, region and hardware together.

## 4. Trust model v1: deter and detect

### 4.1 Threats

**Status:** Partly. Built are the defenses against replay and phishing during enrollment, updates (§4.16), assigned tickets, the weights digest at load and revocation. Identity proof, App Attest, canaries, rechecks, plausibility, abandonment rates, hardware-bound keys and the public side of the log are not.

| Threat | Main defenses |
|---|---|
| Sybil operator (many accounts, one person) | Identity proof with dedupe (4.2) |
| Spoofed hardware (claims a bigger machine) | App Attest probe (4.4), throughput plausibility (4.11) |
| Model or quantization substitution | Weights digest at load (4.4), recheck (4.10), canaries (4.8) |
| Fabricated or skipped work | Canaries, recheck, telemetry |
| Remote proxy (worker forwards to another machine or API) | Bundled runtime on attested Macs (4.4), plausibility, recheck |
| Cherry-picking or rerun-until-lucky | Assigned tickets, single-use nonces, abandonment (4.12) |
| Replay of old results | Ticket binding and replay index (4.6) |
| Phishing during enrollment | Session-initiated pairing with fingerprint comparison (4.3) |
| Stolen machine key | Hardware-bound keys, revocation, log |
| Coordinator misbehavior | Transparency log (3.8), reproducible snapshots (3.9) |
| A compromised node hands its workers malicious code | Updates signed by a key the node does not have, pinned on each worker; the operator's approval (4.16) |

### 4.2 Operator identity proofing

**Status:** Partly. Invites, passkeys and handles are built. The identity check, `identityHash` and the refusal of a second account are not.

- Signup requires an invite code from the owner and a passkey. An invite is 128 random bits, works once, lasts 7 days and carries a role: `operator`, or `owner` for an invite made on the coordinator's command line.
- Before a first enrollment the operator completes one identity check with the proofing provider (Stripe Identity). The coordinator stores the provider's verification id, the outcome, the time, and `identityHash = HMAC(networkSecret, normalized legal name ‖ date of birth ‖ document country)`. It stores no document image, number or address.
- An account whose `identityHash` matches another live or revoked operator is refused and logged.
- The operator chooses a public handle (no `@`, unique). Only the handle is published; the verified legal identity stays private and is what revocation acts on. Operators are pseudonymous to the public.

### 4.3 Passkeys and hardware-bound machine keys

**Status:** Partly. Passkeys, pairing and re-enrollment are built. Every machine key is a file, and every worker is `none`: there is no Mac app, Secure Enclave, TPM key or App Attest, and there are no rechecks to set a floor for.

- **Passkeys** sign the operator in, with user verification, and approve exactly three things: enrollment, revocation of their own keys, and changes to account identity.
  - They never approve individual jobs.
  - An account may hold several passkeys.
  - If one is lost or stolen, the owner can remove an account's passkeys and end its sessions, and issue an invite, valid for one hour, that adds a new passkey to the same account; both are command-line actions. The reset lists the machines the account enrolled and the accounts it invited, so that the owner can revoke or reset any that a thief added.
- **Machine keys** are P-256 and never leave the hardware:
  - **macOS:** a Secure Enclave key created by the Mac app. Attested (4.4). A Mac may also run the command-line worker, with a key file as on Linux; it is then **unattested**, labelled so everywhere, and treated exactly like an unattested Linux worker.
  - **Linux:** a TPM 2.0 resident key where a TPM exists, else a key file readable only by the daemon's user. The network cannot tell these apart in v1, so every Linux worker is **unattested**: admitted at that tier with the 10% recheck floor (§4.9).
  - **Windows:** a Windows machine runs the Linux worker under WSL2 and enrolls as a Linux worker. There is no native Windows worker.
- **Attestation tier** is a recorded, published property of each worker: `apple` or `none`. It is a trust label: it sets the recheck floor (4.10) and can be required by a model spec or job.
- **Enrollment (headless-safe pairing).** Pairing always starts in the operator's signed-in session; the machine never presents a code for someone else to approve.
  1. In the operator console the operator presses *Add machine*. The coordinator issues an enrollment token: 128 random bits, single use, valid 10 minutes, bound to the operator. The console shows it as one command line, which also carries the coordinator's URL and public key, and the release key's public half if the owner has set it on the node (§4.16); the worker saves them, so nothing else needs configuring.
  2. On the machine (over SSH for a headless box, or in the Mac app), the operator starts `schwartz-worker join` and pastes the command there.
    - It is read as data: anything but one `schwartz-worker enroll` line with plain values is refused, and nothing that was pasted is run.
    - That holds for what follows the line too, and when `join` is ended early, by a key or a control character in the paste: before it ends, it reads the terminal empty, until nothing has come for a second.
    - A paste that pauses for longer, as over a slow line, could still leave its rest to the shell.
    - Pasting it into the shell works too, but a shell runs whatever a node that was taken over put there.
    - The worker then creates its machine key, probes hardware, and posts an enrollment request signed by the machine key, then waits for the outcome: token, public key, hardware profile, platform, worker build digest, and on macOS an App Attest attestation over the request's digest.
  3. The coordinator consumes the token (one try; a second request with it voids the enrollment), verifies the signature and attestation, and pushes the pending worker to the console over its live stream.
  4. Both sides show the same **key fingerprint**: the first 60 bits of SHA-256 of the public key, rendered as six words. The console also shows the hardware summary and the network address the request came from.
  5. The operator confirms the words match with a passkey assertion. Only then is the worker enrolled and logged. A mismatch or a 10-minute lapse discards it.
- Why this is safe: a stolen token lets an attacker submit their own key, but the operator sees the attacker's fingerprint, not their machine's, and does not confirm. A phisher cannot send the operator a code to approve, because approval only ever follows a token the operator generated.
- **A node that moves** to another address keeps its key and its machines. `schwartz-worker node <address>` tells a machine, and changes nothing else.
  - The program asks the new address what became of this machine's enrollment. It saves the address only if the answer is the enrollment record of this very machine, signed with the node's key that it has kept since it joined.
  - The record is not made anew for each question. So whoever has it, or passes requests on to the node, can answer too. It can then do to this machine what a hacked node can, but for giving it jobs: those take tickets signed with the node's key, and updates take the owner's. The list of models is not signed. So it can offer model files of its own, one of which could exploit a bug in llama.cpp, and it can hide updates; and by passing requests on it sees the questions and answers.
  - A proof made anew would not stop anyone who passes it on. So the operator takes a new address only from the owner, by phone or message.
  - A private address is reached and allowed as when a machine joins (§5.6). The one that was allowed for the node before is written down, and forbidden again, unless it is the same. What the operator allowed stays.
  - The running worker finishes its job at the old address, then starts again at the new one.
- **Re-enrollment** happens on hardware change, key loss or app reinstall. A worker whose probed hardware differs from its enrolled profile is refused tickets until re-enrolled.

### 4.4 App Attest with the runtime bundled into the signed app

**Status:** Planned: [PLANNED.md](PLANNED.md#44-app-attest-with-the-runtime-bundled-into-the-signed-app).

### 4.5 Signed runtime builds

**Status:** Partly. Registering builds, all supported ones at once, and the digest of a build are built. The owner's CI, provenance, withdrawal and the Mac app are not, and the manifest holds only digest and family.

- The owner's CI builds each runtime per backend (llama.cpp for Metal, CUDA, ROCm, Vulkan, CPU; MLX) from a pinned source commit, with signed build provenance (GitHub artifact attestations).
- The **runtime manifest** lists each build: runtime family, version, backend, source commit, artifact digest, provenance digest. Each entry is logged when added and when withdrawn.
- **A model spec runs on any build registered for its runtime family.**
  - Registering a build records its family (`runtime add <family> <digest>`); registering it again under another family corrects the entry, and is logged.
  - A ticket already issued for the build runs on, but its result then fails intake check 5 and the job is re-queued.
  - The build is not part of a model's identity: results from different builds of one model count as the same model. The ticket names the exact build, and the result header, usage record and receipt's ticket keep it, so results can still be told apart by build.
- A build is a directory. Its artifact digest is the SHA-256 of its canonical manifest: the sorted list of each file's relative path and SHA-256. A worker computes it from the files it is about to launch and refuses a build that is not the ticket's.
- Until the owner's CI builds exist, the owner may list an unmodified upstream release by digest, with no provenance. `apps/worker/image/runtimes.txt` names those that the code supports, each with its archives and its artifact digest; `runtime add-supported` registers all of them, so that no platform waits for its first machine to report a digest.
- macOS: builds ship inside the Mac app. Linux: the worker image bundles its builds, and the image digest is itself on the manifest.
- A **runtime class** is (runtime family, version, backend, weights format). It is the unit of tolerance calibration and of same-class replicas.

### 4.6 Coordinator-signed tickets

**Status:** Built.

- A ticket (6.1) names the job, the worker key, the operator, a fresh 256-bit nonce, issue time, an accept-by time and a hard expiry. It is signed by the coordinator key.
- The worker must accept a ticket within 2 minutes, heartbeat at least every 60 seconds, and submit before the hard expiry. The first heartbeat accepts the ticket. A missed heartbeat window ends the lease; the job is re-queued and the ticket can no longer be redeemed.
- A job whose ticket ends without an accepted result is re-queued under a new ticket with the next attempt number. After 5 attempts it stops until the owner re-queues it, which allows 5 more.
  - An attempt that the worker released through no fault of its own (below) does not count among the 5, so that an outage of the artifact store abandons no jobs.
  - Such a job can go round for as long as the fault lasts, for example if its input is missing: `job show` and the owner's job list say how often it came back, and why the last time.
- A worker whose ticket for a job was released, rejected or expired is not offered that job again for 10 minutes, so one worker cannot use up a job's attempts at once.
- **A brake per machine and model.** A worker whose last three tickets, or more, for one model spec all ended without an accepted result gets no ticket for that model spec for 10 minutes.
  - It goes on with its other models, so a model that is broken everywhere stops no healthy machine, and a machine that fails everything is paused for each of its models.
  - After the pause it gets work for the model again; each further failure doubles the pause, up to a day, and an accepted result for that model ends the count.
  - Tickets older than 30 days do not count.
- **Resuming.** The worker's operator, or the owner, can resume the worker in the console, which ends all its pauses at once, and the counts start anew.
  - The console shows both of them each pause: the model, how many tickets failed and when it ends. The worker logs the same.
  - The pauses come from the tickets themselves; a resume is kept only in the memory of the running coordinator.
  - When that restarts, the failures that were forgiven count again, as if nobody had resumed, until a result for that model is accepted or somebody resumes the worker again.
  - The command line cannot know of a resume, and `job show` says so.
- **What does not count** for the brake: a ticket that ended because the node itself was down (§5.5), and one that the worker released because it could not fetch an input, could not upload its result, or was being stopped. An outage of the artifact store would otherwise pause every worker.
  - The retry pause of 10 minutes per job holds after such a release, but not after an outage of the node.
- Seeds come from the ticket, never the worker, and are drawn fresh for every ticket.
- **Replay index.** The coordinator indexes every ticket digest, result digest and execution digest it has accepted. A result for a used ticket, or an execution digest already indexed under another ticket, is rejected.

### 4.7 Operator-signed results bound to the ticket

**Status:** Partly. There is no verified identity (§4.2). The worker's log and the console show its operator which check failed; only the owner sees the reason.

- The result body (6.2) is content-addressed and its header contains the ticket digest, so the result's digest commits to the job.
- The envelope is signed by the worker's machine key. The registry binds that key to one operator, so every result is operator-signed in the sense that matters: the operator's verified identity answers for it.
- Intake runs the checks in §5.3. Any failure rejects the whole result with a reason the worker shows.

### 4.8 Canary items

**Status:** Planned: [PLANNED.md](PLANNED.md#48-canary-items).

### 4.9 Logprob recheck and its limits

**Status:** Partly. Workers return this for every token. Nothing compares it.

- Workers return, for every generated token, the token id and its logprob under the run's sampler, plus the top-5 alternatives. The runtime builds on the manifest are chosen for exposing this.

The rest is planned: [PLANNED.md](PLANNED.md#49-logprob-recheck-and-its-limits).

### 4.10 Sampled cross-operator recheck

**Status:** Planned: [PLANNED.md](PLANNED.md#410-sampled-cross-operator-recheck).

### 4.11 Throughput plausibility per hardware class

**Status:** Partly. Workers name their class. Nothing checks it, and nothing is attested.

- A **hardware class** is (chip or GPU model, memory size band, backend). The advertisement claims one; attested workers' class comes from the app's probe.

The rest is planned: [PLANNED.md](PLANNED.md#411-throughput-plausibility-per-hardware-class).

### 4.12 Abandonment tracking

**Status:** Planned: [PLANNED.md](PLANNED.md#412-abandonment-tracking).

### 4.13 Enforcement ladder

**Status:** Planned: [PLANNED.md](PLANNED.md#413-enforcement-ladder).

### 4.14 Standing levels

**Status:** Planned: [PLANNED.md](PLANNED.md#414-standing-levels).

### 4.15 Reference workers

**Status:** Planned: [PLANNED.md](PLANNED.md#415-reference-workers).

### 4.16 Worker updates

**Status:** Built.

Workers get their code from their node, which may run a fork. A node is on the internet and can be taken over, so what a worker runs is decided by two others: the owner, whose release key signs every update, and the worker's operator, who pins that key and chooses the mode.

**No host is trusted for code**: not the node, not GitHub, not any mirror. A host only carries it. Code is trusted because it is the owner's own copy that they have accepted, because its full commit id was learned apart from the host that served it, or because the owner's release key signed it.

- **The release key** is a P-256 key that never touches the node.
  - The owner signs on another machine, with the tool from their own copy of code that they have accepted, and pushes the signed update to the node's repository (§5.9).
  - An update names one commit and the SHA-256 of a git bundle that holds the commit and its whole history (§6.9). The signature therefore covers every byte of the source.
  - Git's own SHA-1 ids only pick a commit inside bytes that are already verified.
- **What the signature reaches.** The source pins what a build downloads: npm packages, the Node base image and llama.cpp builds by hash, Debian packages by a dated snapshot under Debian's own signature.
  - A fork that drops those pins gives that up for its workers.
  - On Linux the base image, the Debian packages and pnpm are those of the installation by hand. An update cannot change them (§5.8).
  - Never covered: the machine's own Docker, Git, shell and, on a Mac, Node.js, nor Git and Node.js on the owner's computer; and model files, which the node's owner chooses (§5.4).
- **Pinning.** The release key's public half travels in the line that the owner sends for an installation by hand (below), over the same channel as the commit id. No key is in the repository.
  - An installation by hand pins it if the machine has no pin.
  - It checks the key's form before it does anything else, and stops at a key that is cut off or changed in form, or at any argument that it does not know.
  - If the machine has another one, it says that the two disagree, shows both, and tells the operator to stop until the owner has confirmed one over another channel.
  - It never replaces a pin, and an installation as an update never touches one: the running version decides about updates, not the new one.
  - The enrollment command names the key too. If the machine has a pin and the command names another key, nothing is done: the command belongs to another node than the line, the owner changed the key, or the node was taken over.
  - If the machine has no pin, because the line held no key or it was installed before lines did, the worker takes the key from the command and prints its fingerprint: twelve words, the first 120 bits of its key id. The node made that command, so the operator compares those words with the owner over another channel.
  - After that, only the operator's own command on the machine (`update trust`) changes the pin, and it prints the twelve words of the new key.
  - A key pinned with it while an enrollment is still under way stays, too.
  - No message from the node, and nothing signed by the old key, can: a stolen key must not be able to appoint its successor.
  - A rotated, lost or stolen key, and the first key of a worker enrolled before updates existed, are therefore all one case: the owner sends the operators the new public key over another channel.
  - Until an operator pins it, the worker keeps the version it has.
- **Older.** An update carries the time at which it was signed.
  - A worker accepts only updates signed later than the newest one it has accepted from that key, and none signed more than a day in the future.
  - No version numbers are involved.
  - The owner goes back to earlier code by signing it again.
- **Not a step forward.** An update whose history does not contain the commit that the machine runs is never installed without the operator's approval, in automatic mode either.
  - That is any update that goes back, comes from a fork, or meets a machine whose commit is unknown.
  - The update's own history decides, so the machine needs no other copy of its code.
- **Modes.** `approve`, the default: the operator is told that an update waits, reads what it changes, and approves that one update by its id; none of its code runs before.
  - `automatic`, for machines the node's owner runs: the worker takes every valid update that is a step forward.
  - A Mac has no `automatic` mode, since no container confines an update there: the command refuses to set it, and takes one that was set before for `approve`, and says so.
  - Only a command on the machine sets the mode. Neither the enrollment command nor any answer of the node can name one.
- **What an update can reach.** On Linux, only what is inside the worker's container (§5.6): its program, the llama.cpp build and the worker's data.
  - Nothing of it ever runs on the host, no file of the host is replaced by it, and it chooses none of the limits it runs with. The `schwartz-worker` command stays the one that the operator installed by hand.
  - The code of an update that is built runs, if at all, under the same limits and without the worker's data.
  - It still has the GPUs, the machine's key, the public internet and as much memory, processor time and disk as it takes; and a bug in the kernel or the container engine is another matter.
  - On a Mac an update has the rights of the user.
  - Attacked with Docker Desktop on a Mac, with hostile versions among the updates. On Ubuntu with Docker the tests in `update-docker.test.ts` and `join-linux.test.ts` pass in CI.
  - Used on WSL2 (Ubuntu with Docker Desktop's engine) with an NVIDIA GPU: installing, joining with a machine that was enrolled already, GPU jobs that were accepted, and one ordinary update that the operator approved. The filter loaded and refused private addresses. When it was removed, also in the middle of a job, the worker ended, and both came back.
  - Not tried yet on WSL2: hostile versions against the container and its filter, and joining as a new machine with the six words. Not tried anywhere: rootless Podman, a restart of Docker on native Linux, and a machine that has a public address itself.
- **While an update waits**, or after one is refused or fails, the worker goes on with the version it has.
  - If the node stops accepting that version, the worker gets no work until its operator approves an update; nothing is installed for that reason.
- **Where it is enforced.** The pin, the mode, the approval and the newest accepted time are kept outside what the running worker can write.
  - On Linux the worker's container has no access to them, so a runtime taken over by a malicious model file cannot change them either.
  - The approval and the accepted time belong to the pinned key: under another key they count for nothing.
  - A command reads the key and the mode once, when it starts, and an installation looks again before the trial and before the switch: if the operator has pinned another key or gone back to `approve` meanwhile, it is given up and undone.
  - On a Mac without the app the worker is an ordinary program of its user, and no such line exists.

What each party can do:

| Who | Approve mode | Automatic mode |
|---|---|---|
| A compromised node | Withhold updates, make one fail by not answering during its trial, or offer any the owner signed later than the worker's newest. Runs no code of its own through updates | The same, but an update that is no step forward waits for approval |
| A thief of the push token | Less than a compromised node can: add commits to `main`, put back a release that the owner signed, or withdraw one. Neither what clones check out nor the key that new workers are given can be chosen this way (§5.9). Whoever runs `main` without comparing its commit runs the thief's code | The same |
| A runtime taken over by a model file | On Linux: spoil the worker's own data, so that updates fail until the operator deletes it. Nothing is installed or approved by it | The same |
| A thief of the release key, without the node | Nothing: the node delivers updates | Nothing |
| Both together, or a malicious owner | Offer malicious code, which runs if the operator approves it. The operator's reading is the only defense | On Linux, run any code in the worker's container, and nothing outside it. A Mac has no such mode; there, an update that is approved has the rights of the user |
| A node compromised when the worker is installed by hand or enrolled, again included | Everything, if the operator installs with a line that did not come from the owner over another channel, or pastes a command from the console into a shell that does more than enroll. Without a key in the line also if they do not compare the release key's words | The same |

**Installing by hand** is the one time that no signature is checked. The owner sends the operator one line, by phone or message, that the signing tool prints:

```
git clone -n <node>/schwartz.git schwartz && cd ./schwartz && test $(git rev-parse <id>) = <id> && git reset -q <id> --hard && sh apps/worker/install.sh --release-key=<key>
```

`<id>` is the full commit id, and `<key>` the public half of the release key. Git itself does the comparing. It computes the id of everything it received from the content, so either the files on the disk are those of the commit that the owner named, or the line stops before anything of them runs.

- **The line never comes from the node.** Whoever names the commit chooses the code, and whoever names the key signs what comes after it. So the console does not show the line or any part of it, and says that it comes from the owner. A node that was taken over would show its own.
- **Nothing is checked out before the id is known**: `-n` leaves the files that the node proposes in the repository, where git runs none of them.
- **A name is not taken for the id.** `git clone` creates the branch that the node's `HEAD` names, and that name can be the id, on a branch that holds other code. `git checkout <id>` prefers such a branch, so the line uses `git reset`, which prefers the commit.
  - In a repository that uses git's other hash the id has the wrong length and is no commit for any command, only a name.
  - `git rev-parse` prints a full id as it is, and for a name the commit behind it, so comparing the two stops the line before a file is written.
  - For an id that the repository does not have, or a name that it does not know, `git rev-parse` prints back what it was given, and the comparison passes; then `git reset` finds no commit and stops the line.
  - So the line needs both.
- **A line that arrives damaged** installs nothing, or something safe. The key comes last, so a line that is cut before `install.sh` runs nothing of the code, and one that is cut or broken within the last argument stops with a message.
  - A line that ends exactly after `install.sh` is a whole line without a key. It installs the commit that the owner named, pins nothing and says so. Then `join` shows the twelve words.
  - Without the id, `reset` would check out what the node proposes. So the id comes before `--hard`: wherever the line is cut, no file of the node is on the disk that a person could run by going on by hand.
  - A key with a wrong character in it can have the right form, and is pinned. `join` stops if the node names its key, which is then another. If the node names none, the machine joins, and refuses every update until `update trust`.
- **`cd ./schwartz`**, because `cd schwartz` may follow a person's `CDPATH` into another clone, where `reset` would delete unsaved work.

If the owner can only say it, the first 20 characters of the id do. The operator clones without a checkout, compares them with what `git rev-parse --short=20 HEAD` prints, and only then checks out `HEAD`. Then the twelve words are compared at `join`, as this has no key. A node that wants other code to have the same 20 characters has to find them by trial, which takes some 2^80 attempts whichever hash the repository uses. Fewer characters would not be honest: 10 are found in minutes.

The same holds for the owner's computer and for the node. The first copy that an owner starts from rests on their own review. Of what is fetched later, from any host, nothing runs before its full commit id was checked against one that did not come from that host. The node is updated by the full id that the owner reads in their own copy. The release signature cannot serve for that: the node has to run new code before it is released to workers.

A withheld update cannot be detected by the worker, since the node is its only source. The operator sees when the newest one was signed.

## 5. Architecture

### 5.1 Components

**Status:** Partly. Not built: the Mac app and the public pages for results, models, standing and the log. The coordinator has no identity outcomes, standing or enforcement ladder, and signs no checkpoints. The store is any S3-compatible one that takes the region `auto`, which Amazon S3 does not.

```
                        ┌──────────────────── public site (static) ◀── snapshots, log checkpoints
                        │
operator ──passkey──▶ operator console ──HTTP + 1 SSE──▶ coordinator ◀──pull / heartbeat / submit── worker daemon
                                                         │   │  ▲                                  (Mac app or Linux image)
                                                         │   │  └── receipts, tickets                    │
                                                    Postgres │                                           │
                                                             │                                           ▼
                                                             ├───────────────────────── artifact store (R2, sha256-addressed)
                                                             │
                                                             └──▶ transparency log (hash chain in Postgres, checkpoints to R2 + site)
```

| Component | Owns | Runs |
|---|---|---|
| **Coordinator** | Accounts, passkeys, identity outcomes, the worker registry, advertisements, model specs and their download sources, the runtime manifest, the job queue, leases and tickets, intake checks, receipts, usage records, standing, the enforcement ladder, the transparency log, the owner API, and access to the node's repository (§5.9). Signs tickets, receipts and log checkpoints. | Owner-run service |
| **Worker daemon** | Pulling tickets, fetching and verifying inputs and weights, supervising the runtime, executing jobs with resume, sealing results, signing envelopes, uploading. Never grades. | On operators' machines |
| **Mac app** | The macOS shell around the daemon: Secure Enclave key, App Attest, Swift hardware probe, bundled signed runtimes, the operator's local view. | On operators' Macs |
| **Artifact store** | Immutable objects by sha256: input blobs, results, snapshots, log checkpoints, runtime images. | R2 |
| **Transparency log** | Append-only entries and signed checkpoints. | Inside the coordinator; mirrored to R2 and the site |
| **Public site** | Read-only pages: snapshots, model and hardware views, the trust page, the log, each operator's public standing. | Static hosting |
| **Operator console** | Signup, identity proof, enrollment, the operator's workers, standing, tickets and enforcement history; the owner's console views. | Static app on the coordinator's origin |

### 5.2 Trust boundaries

**Status:** Partly. Nothing is public yet but the node's repository and updates (5), and releases and confirmed revocations do not exist (6).

1. **Worker → coordinator.** Everything a worker sends is hostile input: decoded with strict schemas, size-limited, checked against the ticket and registry. Workers have outbound HTTPS only; no inbound port.
2. **Worker → artifact store.** Workers write only through presigned PUT URLs scoped to one object key under `incoming/`, issued per result.
   - The coordinator reads the object at intake, checks the bytes it read and writes those same bytes to their content address, so a later overwrite of the upload changes nothing.
   - Workers read inputs only through presigned GET URLs.
   - A worker does not let a node steer it into its operator's network: it talks to the coordinator and to storage only over HTTPS, follows no redirect from storage, and refuses a storage or weights address that is private, loopback, link-local or in the shared range 100.64.0.0/10.
   - The exceptions: a coordinator that is itself on such an address may name others of the same kind, and a coordinator on localhost may use plain HTTP.
   - That is the worker's own program. On Linux the guard (§5.6) holds the same line for whatever else runs in its container.
   - Nothing under `incoming/` is ever served.
3. **Model output → node.** Model output is untrusted code and text. The node checks and stores it, and never runs it.
4. **Operator → console.** Passkey sessions; enrollment, revocation and account changes require a fresh user-verified assertion.
5. **Coordinator → public.** The public sees only snapshots, the log and published standing, all of which are derivable from the log and artifact store. Postgres is never exposed. Usage records and supplier accounts are never public.
6. **Owner → coordinator.** The owner is an operator with the `owner` role. Owner actions (adding model specs, releases, runtime builds, confirming revocations) are logged. Pushes to the repository take the push token, which the owner makes on the node's command line (§5.9).
7. **Node → worker's code.** The update a node serves, and the git repository in it, are hostile input to the worker. Nothing of it is parsed by git before its hash matches the signed one, and nothing of it is executed, configured from or built before it is approved, or accepted in automatic mode (§4.16, §5.8). On Linux nothing of it runs outside the worker's container after that either.
8. **Worker's container → its host.** On Linux an update may lie, so the version that runs is hostile input to the `schwartz-worker` command.
   - Whatever the command acts on, by what a container prints or how it ends, comes from the image that was installed by hand: what the node offers and whether it is signed, the update's source, the check of a release key, saving the worker's data and putting it back, asking for a restart, and the enrollment.
   - Of an offer the command takes nothing unless every field has its exact form: a known state, ids and digests in full, a size within bounds, and a time that is not more than a day ahead. It makes paths only of such ids, and runs git only on repositories that it made itself, outside every volume.
   - The node's address and key are kept on the host when the machine joins. The program that asks for updates gets them from there, and has none of the worker's data: an update cannot send it to another node, or make it wait. A machine without them on its host asks for no updates until it joins again.
   - What is typed reaches the version that runs only for the choice of a model, and `join`, where a real question for a password may follow, does not ask it for that. No text of an update can be relied on: it could imitate any other.
   - The version that runs is asked for one answer, whether its trial worked, and that is about itself.
   - Nothing that a container left in the worker's data can stop the return to the version before.
9. **Anyone → the node's repository.** Reading needs no account, so what a reader sends is hostile and bounded: the request, the number of git processes and their time (§5.9).

### 5.3 Intake checks

**Status:** Partly. Check 3 is not built, since no worker is attested, and there is no quarantine (2). Check 7 misses a plain host or user name (§3.10). Nothing follows acceptance.

The coordinator runs these on every submitted result, in order. A submission that fails check 1 or 2 is **refused**: it did not come from the holder of a live ticket, so it gets an error, no receipt, and changes no ticket. A failure of any later check **rejects** the result: the ticket ends, and the receipt names the failed check.

1. Envelope schema, sizes, and the machine key's signature.
2. The key is enrolled and unrevoked; its worker is not quarantined; the ticket was issued to that key, is unexpired, unredeemed, and its lease is live.
3. Attested workers: the App Attest assertion verifies with a counter above the stored one.
4. The result body hashes to its digest, has canonical bytes, and its header's ticket digest, model spec digest, worker id and hardware id equal the ticket's and the registry's.
5. The runtime digest is the ticket's, and on the manifest; the family it is registered for at that moment, the family the header names, and the weights digests equal the model spec's.
6. Every requested input and sample is present exactly once; every execution's input digest and seed equal the ticket's; every `requestDigest` equals the digest of the request the coordinator rebuilds from the input blob, the model spec, and the seed and token limit in the signed ticket (§5.6). The same limit bounds every size and token count in checks 1 and 4.
7. No host path, hostname, user name or email in the header or in any error text. Model output is not checked at intake: an honest answer may contain a path or an email.
8. Timestamps lie within the lease; telemetry is present and well-formed.
9. Replay: no ticket, result or execution digest already accepted.

After acceptance come rechecks, canaries and plausibility. Those outcomes update standing; they do not change the receipt.

### 5.4 One eval job, from release to snapshot

**Status:** Partly. The path from a job to its receipt is built (3 to 8). A job comes from a file that the owner writes, so there is no release (1) or expansion (2). Matching takes the oldest job that the worker can run; it does not know regions. Canaries, rechecks and bands (9), standing (10) and snapshots (11) are not built.

1. **Release.** The owner cuts release `2027.1` from the authoring tree: the item set, input blobs and item-set digest are uploaded and logged.
2. **Expansion.** The coordinator expands `release × active model specs × challenges` into jobs, each with the release's sample count, the challenge's token limit and coordinator-chosen seeds, and adds canaries. A job whose token limit is not below its model spec's context size is refused.
3. **Matching.** A worker polls. The coordinator picks a queued job whose model spec the worker advertises as held, for whose runtime family the worker has a registered build, and whose attestation requirement the worker meets, from a worker that is online, not drained, not paused for that model spec and not in the retry pause for that job (§4.6), preferring operators and regions under-represented for that cell.
   - The coordinator does not judge whether a model fits in a worker's memory, and an operator sets no cap: a machine that can complete a job may, and a model that does not load withdraws itself (§5.6).
4. **Ticket.** The coordinator records the lease and returns a signed ticket. A Mac worker asserts over it.
5. **Inputs.** The worker fetches input blobs by digest from the artifact store and verifies each hash.
   - If the weights are not on disk, it downloads them from a source the node names (an HTTPS URL and size per weights file) and verifies their digest before loading.
   - The node keeps the sources beside the model spec, outside its digest, so a new address does not make a new model: adding a spec again with new sources replaces them.
   - The worker gets them with the `models` answer (§6.8), and the running worker refreshes them for the models its operator chose.
   - A download resumes after an interruption, checks free disk space first, and only covers specs the operator chose.
6. **Execution.** The worker boots the runtime build, verifies the chat template digest, runs every input × sample, heartbeating, appending executions to an open result it can resume after a crash under the same ticket.
7. **Seal and submit.** It seals the result (content-addressed), builds and signs the envelope, asks for a presigned URL, uploads, and calls finalize.
8. **Intake.** The coordinator runs §5.3 and returns a signed receipt; the receipt is logged.
9. **Verification.** Results are selected for recheck, and any recheck job goes to another operator's worker. Canary outputs are rechecked, and whoever asked the questions compares their answers. Throughput is checked against the band.
10. **Standing.** Outcomes update the worker's standing; any ladder step is logged and pushed to the operator's console.
11. **Snapshot.** When the owner publishes, a snapshot is built from every accepted, unwithdrawn, complete result for the release and written to the artifact store, and the coordinator logs its digest. The site picks up the new index.

### 5.5 Operations

**Status:** Partly. The coordinator's key is a plain file that only its user can read, not in a secret store. Not built: key rotation, builds that are listed, withdrawn or signed as images, and the command that rebuilds indexes. Nothing makes backups: that is the owner's to do ([NODE.md](NODE.md#back-up)).

- **Coordinator keys.** The coordinator signs with one P-256 key held in the host's secret store. Its public key is the first log entry; a rotation is a log entry signed by both old and new keys. A worker starts from the public key in its configuration, the site from the first log entry; both follow rotations through the log.
- **Worker builds.** The Mac app and the Linux image are signed and listed on the runtime manifest with their bundled runtime digests. A worker on a withdrawn build receives no tickets and the console tells its operator to update. The Mac app updates itself. The command-line worker, on Linux or a Mac, builds each update from the source its node serves (§5.8).
- **Coordinator outage.** A worker that cannot reach the coordinator keeps executing its current ticket and retries heartbeats with backoff.
  - Leases expire on the coordinator's clock as usual, except that the coordinator logs its own downtime and extends every lease live at the start of an outage by at least its length (never past the ticket's hard expiry).
  - A ticket whose hard expiry passes during the outage ends as `cancelled`, not `expired`, so an outage never counts as abandonment.
  - A Postgres outage counts as a coordinator outage.
  - The worker likewise keeps working and retrying until the coordinator says that the lease has ended or the ticket reaches its hard expiry.
- **Durability.** R2 objects and the log are the record.
  - Postgres account, registry and standing tables are backed up daily with point-in-time recovery; every index table is rebuildable from R2 and the log, and a rebuild command proves it in CI.
  - The node's repository is the source of truth for its code and is backed up like Postgres; any full clone holds all of it but the signed update.
- **Orphans.** An upload under `incoming/` whose ticket ended without an accepted result is deleted once it is 7 days old.
  - The coordinator looks when it starts and every day after that.
  - It keeps every other upload: that of a live ticket, whose result may be under check at that moment; that of an accepted result; and one whose ticket it does not know, as when Postgres was restored from an older backup. Garbage costs space, but a lost result cannot be had again.
- **Clocks.** All deadlines use coordinator time. Worker timestamps are recorded, never trusted beyond the lease-window check.

### 5.6 Worker internals

**Status:** Partly. Not built: the Mac app, MLX with it, and runtime images on the manifest.

- **One job at a time.** A worker holds at most one lease, and one daemon at a time uses a worker home.
  - A model spec whose files or template are not the ones it names is no longer advertised until its files change or the daemon restarts.
  - After any other failure to load, it is advertised again after 10 minutes, doubling with each further failure up to a day.
  - The daemon logs both.
  - It keeps the runtime for the current model spec warm between jobs and restarts it only when the next ticket names another model spec or runtime build; another token limit is no reason to.
- **Runtime supervision.** Every runtime process is acquired in a scope: health gate before first use, a load probe that sends one request before the first ticket input, SIGTERM then SIGKILL on release, and a watchdog process that stops the runtime when the daemon dies without running finalizers, however it dies.
  - When the runtime crashes, times out or fails to give a usable answer during an execution, the worker restarts it, runs that execution again and records nothing; after three such failures in a row it releases the ticket with a reason naming the input and the failure, so only a request the runtime refuses (HTTP 4xx) becomes an execution error.
  - A worker that is not told which runtime it has refuses to start: the installed command names it, and the fake runtime, whose answers are made up, runs only where a test asks for it.
- **Template check.** At boot the worker renders the model spec's chat template through the runtime and compares its digest with `chatTemplateDigest`, the SHA-256 of the template without one trailing newline (Jinja ignores it, and runtimes differ on reporting it); a mismatch fails the ticket with a reason before any input runs.
- **Container.** On Linux the worker's container has a read-only file system but for its volume and `/tmp`, no capabilities, and at most 2,048 processes and threads, which is Podman's own default. It never gains privileges, and runs as a fixed user and a fixed program, whatever its image says.
  - It has no memory limit: a model may take nearly all memory of its machine, files that are only mapped count toward a limit too, and an operator sets no cap (§5.4), so any number would stop a model that works.
- **Home network.** On Linux the worker's container has no network of its own. It uses that of a second container, the guard, which forbids every address of a home network. Any program in the worker's container is held to it, not only ours.
  - Forbidden are the private, shared, link-local, multicast, broadcast and reserved ranges of IPv4, and all of IPv6 but the container's own loopback: devices at home often have public IPv6 addresses, which no list can tell apart, and container networks have no IPv6 by default. The machine's own addresses are forbidden too, public ones included, since its services answer there.
  - The rules are a packet filter in the guard's own network. Routing rules would not do: Linux ignores a failed route lookup for a socket that is bound to an interface, which any program may do.
  - Only the guard has the right to change them, and no other right. It holds nothing, listens to nothing and reads nothing of the worker's. Its image is the one that was installed by hand, never one with code from an update.
  - It needs no `sudo` and does not touch the host's firewall.
  - The exceptions are kept on the host, beside the pinned key, as plain addresses, each with all of its ports. They never come from the worker's data.
  - If the node of the enrollment command is at a private address, that address becomes one, and `join` says so. The command looks the name up on the host, and lets the enrollment reach that one address and nothing else. Only if the machine is then enrolled does the address stay. Success there takes a certificate for the name and the node's signature, so a name that leads to the operator's router opens nothing.
  - The image that was installed by hand does the enrolling, also after an update, since an update could lie about success. For a store at another private address the worker says which address it was refused, and the operator allows it, with all of its ports, with `schwartz-worker network allow <address>`.
  - A name server at such an address, of those that the host or the container engine uses, can be asked for names on port 53, and nothing else.
  - The command makes sure from inside that network that a forbidden address is refused, before each start of a container that uses it. It does so as a user that no worker runs as. If the guard does not start or a rule does not hold, the worker does not start, and says why.
  - The worker does not outlive the guard: it runs in the guard's process namespace, so the kernel ends it with the guard, and the service starts both again.
  - The rules are set anew at each start, by the command that is installed. The guard itself goes on until it ends, and an update does not touch it. After an installation by hand, the next start of the worker or the next `join` replaces a guard that the installation before made.
  - What needs no network, such as putting the worker's data back, has none, and so does not depend on the guard.
  - The router of a home often answers its own devices under the home's public address too. No machine can know which one that is, so it is not forbidden.
  - A public address at home, the public internet and the exceptions stay reachable. On a Mac without the app there is no guard.
- **Request bytes.** The worker builds every request in one function, from the model spec, the input and the ticket's seed and token limit, and records `requestDigest` over the exact bytes sent. That function lives in `packages/contracts`, so the coordinator rebuilds the same request at intake and requires the same digest (intake check 6). The check catches a worker that builds requests wrongly; a dishonest worker can still report the right digest.
- **Weights.** Weights live in a worker-owned cache keyed by digest.
  - The worker hashes files when they enter the cache and again on every load (streamed, before the runtime opens them); the load-time digest is what the result header records.
  - A model spec saved in an older format can no longer be served: the worker says that the model must be chosen again, and keeps its weights, so choosing it again downloads nothing.
- **MLX on macOS.** The Mac app bundles a relocatable Python with a pinned MLX and `mlx-lm`, signed inside the app like the llama.cpp builds. Its digest is the bundle directory's manifest digest.
- **Resume.** Executions append to an open result file under the ticket digest, each one flushed to disk before the next starts.
  - After a crash the daemon polls; the coordinator returns the same ticket while its lease is live, and the daemon keeps every complete execution in the file, drops a torn last line and runs the rest.
  - A file whose ticket is no longer live is discarded.
  - Only sealed results are uploaded.
- **Privacy.** The worker strips nothing after the fact: it never writes host paths, names or user data into a result in the first place, and refuses to seal one that contains them.
  - In model output it looks only for its own home directory, hostname and user name, and skips any of them that is, or for the home directory ends in, an ordinary word (`root`, `ubuntu`, `admin`), which honest answers contain.
  - It checks each execution as it finishes, not after the last one.
- **Preflight.** `worker doctor` runs every check a ticket would need (runtime builds present and on the manifest, GPU and driver visible, weights cache readable, clock skew under 30 seconds, coordinator reachable) and prints one report naming every fix.
  - It also names each chosen model that cannot get work on this machine and why: not offered by the node, for another runtime family, weights missing, or saved in an older format.
  - The daemon logs the same list when it changes, not on every poll.
  - If the node offers this build nothing, it gives the build's name and digest for the owner, and points them to `runtime add-supported`.
  - It prints no command to pass on: an owner should run nothing that comes from an operator's machine.
  - It says whether the service is installed and runs, and prints JSON only when asked.
  - Enrollment runs the preflight first.
- **Service.** `schwartz-worker service install` sets the worker up as a service of its user: systemd on Linux, launchd on a Mac.
  - On Linux it first makes sure, from inside such a service, that it may use Docker or Podman: a user's systemd keeps the groups it started with, so a terminal may be allowed what the service is not. Only a refusal by the engine stops the installation. If the check itself fails, the command says why and goes on. The check needs systemd alone, not the user's D-Bus, which some systems lack.
  - When the worker ends to be started again, as for an update, it exits with 75. The systemd service counts that as success, and starts it again as it does after anything else.
  - A user has one service manager, whichever home directory a command runs with. So the command asks it for the file of the service that has the worker's name, and starts, stops, replaces or removes that service only if the file is its own. It leaves another installation's service alone and says so, also if it cannot tell whose it is; `service install` then refuses.
  - One container engine holds one worker, since its volume, images, containers and network have fixed names. The installer stops, before it changes anything, if the engine already holds a worker's data that this home directory does not know.
- **Removal.** `schwartz-worker uninstall` removes the service, the program, the guard with its network, and every version, image and runtime build that installing made.
  - It deletes images by the worker's own names, and untagged ones by their label; the base image and the build cache, which other projects may use, stay.
  - The machine's identity, its settings for updates and its models go only if the operator says so.

### 5.7 Workload interface (the agentic hook)

**Status:** Partly. `eval` is the only workload; `recheck` is not built.

A workload is defined by three things, and the coordinator core knows nothing else about it:

- an **input schema** (what blobs a job references),
- a **result schema** (what executions look like),
- an **executor** in the worker core.

v1 ships `eval` (single or scripted multi-turn chat completions) and `recheck` (prefill-only logprob scoring, compared). An agentic workload later adds a worker-side sandbox policy, an egress policy and a per-step digest chain in its result schema; none of these fields exist in v1 contracts, and the ticket's `workload` field is the only extension point.

### 5.8 Updating a worker

**Status:** Built.

**Hosting.** The node serves two static files: the signed update (§6.9) and its git bundle, which the owner published through the node's repository (§5.9). A worker never talks to the git server. With git's own protocol its git would have to parse what the node sends before there was anything to check a signature against; of a file it can check every byte first.

**Finding.** The running worker asks for the update when it starts and every 10 minutes from then on, whether or not the node accepts its other requests. If that fails, it asks again at its next poll. It logs this once, and only if the node answers its polls: otherwise the poll already says what is wrong. These paths and formats carry no version and never change, so a worker too old to get work still finds, verifies and applies an update. It logs what waits and how to read and approve it, and reports the same to the node, which shows it to the operator beside the machine. So the node shows the version that runs soon after an update. In automatic mode the command has asked just before it started the worker, so the worker does not end for an update in its first 10 minutes: one that cannot be fetched would otherwise restart it over and over.

**Installing** is done by the `schwartz-worker` command on the host, never by the worker's container, which has no access to its host. When an update is due, the running worker finishes its job, takes no other, and exits; the service manager starts the command again. The command then, before it starts the worker:

1. asks the node, or takes the update the operator approved, and verifies it with code that it already had: on a Mac that of the version that runs, on Linux the program that was installed by hand, in a fresh container that can write nothing.
2. fetches the bundle into a new repository of its own with git's hooks, filters, attributes and user configuration out of effect. The operator is shown the changes from there, in plain ASCII, or nothing if not all of them can be shown. A file that was renamed or copied is shown whole, and a binary one as text. The list of all changed files comes first, then the changes that can run on the machine, then the rest under a heading of its own. The rest is what lies in directories, named one by one in the command, that the worker's build and program do not use; a path that the command does not know is therefore shown among the first. So is, wherever it lies, each package manifest and dot file, since the package manager reads those, and each path with a character outside plain ASCII, which a disk may take for another. The operator approves all of it or none;
3. builds it beside the installed version, which stays as it is, in the way of its system (below);
4. copies the worker's data directory, but for the weights: they may be large, or on another disk, and nothing in a trial uses them. What is no file, directory or link is left out. If the copy fails, the update is marked as failed, and the operator is told how to begin again with empty data;
5. starts the new version in a trial, in which it does all that a worker does up to its first answered poll and accepts no ticket. It has 5 minutes;
6. if that succeeds, makes it the version that runs, in one step. The version before it is kept, older ones are deleted, and on Linux with them every image that a build of the worker made and nothing uses. Those are found by the label that the worker's Dockerfile gives them; nothing else on the machine is touched, and what the container engine itself caches of a build is left to its own limits. On a Mac the llama.cpp builds they downloaded stay.

**On Linux** the command never changes with an update. It keeps which version runs, as an update id and a commit, in a file beside the pinned key, and reads that as data. On the host an update is only ever a bare git repository: no file of it is checked out there.

- **Building.** The image that was installed by hand holds Node.js, the Debian packages, pnpm and the script that fetches llama.cpp. The command starts a container from it with the limits of the worker's own (§5.6), the guard's network included, and without the worker's data. It passes the commit's files in as an archive. In there a fixed script of the command's fetches the llama.cpp build, if the update names another, and installs the npm packages from the lockfile, by hash, with install scripts and pnpm's hooks off. The result becomes the version's image. On the host the archive may take 128 MB, or 256 where the shell counts in larger blocks, and the build two hours.
- The update's Dockerfile is not used, and none of its code is meant to run while it is built. Should some of it run all the same, through a setting of pnpm's or a bug, it can do no more than the version can once it runs, and less, as it has none of the worker's data.
- So a new base image, Debian package, version of Node.js or pnpm, and any change to the command itself, reaches a machine only by an installation by hand.
- **Too old a command.** The code has one whole number, in `apps/worker/host`, which goes up when a version needs something of the command or of the image under it that earlier ones lack. The command knows the number it was installed with. An update with a higher one, or none that can be read, is neither approved nor built, in automatic mode either: `show` and the log say that it needs a new installation, for which the operator asks the owner for a line (§4.16), and the machine goes on with the version it has. The signing tool tells the owner which files changed since the last release that reach nobody by an update, and whether the number went up.
  - The program that was installed by hand works on the data of every later version: it writes the node's address (`node.json`) at `join`, reads the machine's key, holds the lock, writes the mark that asks for a restart, and saves the data and puts it back. It knows weights only as files directly in `weights`, and deletes anything else there when it undoes a trial. A version that changes one of these forms has to raise the number.
  - `apps/worker/test/host.test.ts` holds these forms beside the number, and fails when one changes. It cannot notice a new meaning of the same form.
- **During the trial** the copy of the data that was made before it is out of the new version's reach. The return to the old version takes nothing for granted about what the trial left. It follows no link there, deletes what is foreign first, weights that were added or changed in size among them, and then moves the copy back, which needs no free space.

**On a Mac** the command checks the commit out, makes sure that every file on the disk is the one in the commit, and runs the update's `apps/worker/install.sh`, which writes a new command. That one takes the place of the old one after its trial.

**From before.** A Linux command from before this rule installs every update in the way of a Mac. The installer refuses to be run by one, so that no update can put a command in its place: that machine keeps the version it has until its operator installs by hand, which keeps its identity, settings and models.

**Rolling back.** If the trial fails or takes too long, or the machine stops during it, the data directory is put back as it was, including files that the new version changed, added or deleted, and the old version goes on. Weights are left as they are: every file is named by its digest and checked against it before each load, so a changed one is never used, and one that is damaged or missing has to be downloaded or added again. The update is marked as failed and not tried again until the operator approves it or the owner signs a new one. If the build fails, nothing was touched, and it is marked the same way. A version says itself that its trial worked, so a bad one can lie, and one that passed is not rolled back. On Linux the way back is then an installation by hand. If the bad version may have been hostile, the machine joins as a new one: its key is revoked, since that version could copy it, and its data is deleted (`uninstall`). If it merely does not work, installing over it is enough. That forgets all that was noted about updates: the version that ran, the newest accepted time, and what was approved, held back or had failed. It keeps the pinned key, the mode, the node's address, the allowed addresses, the identity and the models. Without the newest time, the node could offer an older update again, but one that goes back is never installed without approval (§4.16). Also, as the command looks for an update at every start in automatic mode, even a version that crashes at once is replaced by the owner's next one.

**What an update must contain**, so that the version before it can install it: only plain files, no links or submodules; `apps/worker/host`; the worker's program at `apps/worker/src/main.ts`, which accepts `run --trial` and the other commands by which the installed command calls it; `apps/worker/image/runtimes.txt` and the pnpm lockfile; and, for Macs, `apps/worker/install.sh`, which writes the new command to the path in `SCHWARTZ_COMMAND` and changes nothing else that the installed version uses.

### 5.9 The node's repository

**Status:** Built.

The node hosts one bare git repository at `/schwartz.git` under its own address, for `git clone`, `git fetch` and the owner's `git push`. The coordinator runs git's own server program, `git http-backend`, for each request. All that knows about git on the node is one module of the coordinator.

- **Reading** is open to anyone who can reach the node: the whole history, as the license requires. A commit with a secret in it must therefore never be pushed.
- **Pushing** takes the push token, sent as the password of HTTP Basic authentication.
  - There is one at a time: making a new one replaces it, and it can be revoked.
  - The node stores only its SHA-256.
  - No branch can be deleted, or moved to a commit that does not contain the one before.
  - A push may write branches, with names in plain ASCII, and the release below, and nothing else.
  - No name may differ from an existing one only in upper and lower case, folder by folder: on some disks both are the same file.
- **Pushing releases nothing.** Workers act only on a signed update.
  - A **release** is one more push: an object with the signed update and its bundle, to `refs/schwartz/release`, together with the commit itself to `main` if `main` does not contain it yet. Both arrive or neither does.
  - After every push, and when it starts, the coordinator reads that ref.
  - It offers the update only if it is signed by the owner's release key, whose public half is in the node's configuration, where no push reaches it; if the bundle is the one it names, of the size it names; and if `main` contains the commit, so that anyone can clone what workers are offered.
  - Workers trust none of these checks.
  - The key in the enrollment command comes from the setting that holds the public half. Without it the node offers no release and enrolls workers without a key, and says so when it starts.
  - The bundle is kept as a file in the repository's directory, and is made again from the release if it is missing or was changed.
  - If a new release cannot be read, as when the disk is full, the one before stays on offer and the coordinator tries again; if it is invalid, nothing is offered.
- **What a plain clone checks out** is never decided by a push alone.
  - The repository's `HEAD` stands at a commit and follows no branch: at first the one the repository was created with, and from the first release on the newest released one. Someone who installs a worker gets what the owner released.
  - A release that is not offered moves nothing.
  - In a repository from before this rule, which has no release yet, `HEAD` follows `main`. When the coordinator starts, it sets such a `HEAD` to the commit of the checkout that it runs from itself, which the owner chose, if `main` contains it. If it cannot tell, a plain clone checks out nothing until the first release, and the log says so.
  - If it cannot read or change `HEAD` at all, as on a full disk, the node runs but does not serve its repository until it is started again.
  - `main` stays as it is.
  - A git that was killed can leave `HEAD.lock` behind, and then nothing can change `HEAD`, nor is a release offered that is read anew.
  - The coordinator cannot tell whether a git that still runs owns that file, so it does not delete it: the log names it and asks the owner to delete it once no git uses the repository.
- **Bounds.** A reader's request is at most 4 MiB, unpacked.
  - At most 8 requests of readers are served at once, counted before their body is read, and 2 of whoever shows the push token, who thus never waits for readers; whoever comes when all are taken is told to try again.
  - A reader's request has to arrive within a minute, and each git process ends after 10.
  - A push is at most 512 MiB, is passed on to git as it arrives, and is answered only once all of it did: some proxies drop the rest of a request that is answered early.
  - Of a push that breaks off, takes too long or is refused, nothing stays on the node; what a node that was killed left behind goes when it next starts, an hour or more later.
  - None of this touches the workers' requests, updates included, for which no git process runs.
- **Hostile input.** Git runs with an environment and a configuration of the coordinator's own, with no hook but the coordinator's, which decides what a push may write and without which none is taken, and checks every object that is pushed.
  - Only the three requests that git's smart HTTP protocol consists of reach it.

## 6. Wire contracts

All signed objects are canonical JSON (sorted keys, no whitespace, undefined dropped). All digests are SHA-256 hex over canonical bytes. All signatures are ECDSA P-256 over SHA-256 of the canonical bytes, encoded base64url. Field lists below are normative; the generated OpenAPI document is their machine-readable form.

### 6.1 Ticket (signed by the coordinator)

**Status:** Built. `workload` is always `eval`, and no worker can meet `requiresAttestation: "apple"` yet.

| Field | Meaning |
|---|---|
| `kind` | `"ticket"` |
| `node` | The node that issued it (§1) |
| `ticketId` | UUID |
| `jobId` | UUID of the job |
| `workload` | `eval` or `recheck` |
| `modelSpecDigest` | The model spec to load |
| `runtimeBuild` | Required runtime artifact digest |
| `inputs` | Ordered list of input blob digests (for `recheck`: the original result digest and execution digests) |
| `samples` | Samples per input |
| `maxTokens` | The job's token limit: the most tokens per answer, reasoning included (§7.2) |
| `seeds` | Coordinator-chosen seed per (input, sample) |
| `release` | Release id and item-set digest (eval only) |
| `workerId`, `machineKeyId`, `operatorId` | Who may redeem it |
| `requiresAttestation` | `apple` or `none` |
| `requester` | Who asked for the job. In v1 the only permitted requester is the owner; the coordinator refuses any other. |
| `nonce` | 256 random bits, base64url |
| `issuedAt` | Coordinator time |
| `acceptBy` | Latest time the worker must accept |
| `expiresAt` | Hard deadline for submission |
| `coordinatorKeyId` | Which logged coordinator key signed it |
| `signature` | Over all other fields |

`requester` is fixed now so that admitting outside requesters later does not change the signed format.

Tickets signed before `maxTokens` existed stay as they were signed; the limit was then in the model spec their digest names.

The **ticket digest** is the digest of the signed ticket including `signature`. Leases (heartbeat state) are coordinator-side rows, not signed objects; a heartbeat is a machine-key-signed request naming the ticket digest and the progress count.

### 6.2 Result body and envelope (signed by the machine key)

**Status:** Partly. Not built: recheck executions and `appAttestAssertion`.

**Result body** (stored at `results/<digest>`): newline-delimited canonical JSON, one header line then one line per execution. Its digest is the SHA-256 of the file bytes.

Header fields: `ticketDigest`, `jobId`, `workload`, `modelSpecDigest`, `workerId`, `hardwareId`, `hardwareProfile`, `runtime` (family, version, backend, artifact digest), `weightsDigests` (computed at load), `chatTemplateDigest` (verified at boot), `startedAt`, `finishedAt`, `workerBuild` digest.

Execution fields: `inputDigest`, `sample`, `seed`, `requestDigest` (the exact request bytes sent to the runtime), `output`, `reasoning`, `rawOutput`, `error`, `finishReason`, `tokens` (ids, logprobs, top-5 per position), `usage` (prompt, cached-prompt, completion and reasoning tokens; cached is part of prompt and reasoning is part of completion), `timing` (time to first token, prefill and decode tokens per second, wall time), `peakMemoryBytes`.

A recheck execution replaces `output`/`tokens` with `claimedLogprobs` and `claimedTop5` over the original's tokens.

**Envelope** (sent to finalize):

| Field | Meaning |
|---|---|
| `kind` | `"result"` |
| `ticketDigest` | Binds to the ticket |
| `resultDigest` | Digest of the result body |
| `executionCount` | Lines after the header |
| `machineKeyId` | Signing key |
| `signedAt` | Worker time |
| `signature` | Machine key over all fields above |
| `appAttestAssertion` | Attested workers only: assertion over SHA-256 of the signed envelope |

### 6.3 Receipt (signed by the coordinator)

**Status:** Partly. The receipt is built. There are no recheck outcomes or withdrawals.

| Field | Meaning |
|---|---|
| `kind` | `"receipt"` |
| `resultDigest`, `ticketDigest` | What it rules on |
| `verdict` | `accepted` or `rejected` |
| `checks` | Ordered list of intake check ids passed; for a rejection, the failed check and a reason string |
| `requester` | Restated from the ticket |
| `receivedAt` | Coordinator time |
| `logIndex` | The transparency log entry recording it |
| `coordinatorKeyId`, `signature` | |

Recheck outcomes and withdrawals are later log entries that reference the receipt's result digest; the receipt never changes.

### 6.4 Enrollment record (signed by the coordinator, logged)

**Status:** Partly. The tier is always `none`, and `calibration` is null.

| Field | Meaning |
|---|---|
| `kind` | `"enrollment"` |
| `workerId` | Short public id |
| `operatorHandle` | Public handle |
| `machinePublicKey` | P-256 SPKI, base64url |
| `machineKeyId` | Digest of the public key |
| `fingerprintWords` | The six words both sides compared |
| `platform` | `macos` or `linux` |
| `attestation` | `{ tier: "apple", appAttestKeyId, attestationDigest, appId }` or `{ tier: "none" }` |
| `hardwareProfile`, `hardwareId`, `hardwareClass` | As probed (by the app on Macs); the profile lists each GPU, sorted by model then memory |
| `workerBuild` | Mac app or Linux image digest, on the manifest |
| `calibration` | Digest of the calibration result |
| `operatorApproval` | Digest of the passkey assertion that confirmed the fingerprint |
| `enrolledAt` | Coordinator time |
| `coordinatorKeyId`, `signature` | |

The App Attest attestation object and the passkey assertion are stored privately; the log carries their digests.

### 6.5 Advertisement (signed by the machine key)

**Status:** Partly. `region` is always `ZZ` (unknown), there are no weekly windows, and no change is logged.

`workerId`, `hardwareClass`, `runtimeBuilds` (digests), `modelSpecs` (digests held on disk with verified weights), `region` (country code), `availability` (`online`/`draining`/`offline` and optional weekly windows), `maxMemoryForJobs`, `signedAt`, `signature`. Each worker has one current advertisement; changes to hardware class or region are logged.

### 6.6 Transparency log entry

**Status:** Partly. Seven types exist: `coordinator-key`, `operator-admitted`, `worker-enrolled`, `key-revoked`, `runtime-build-added`, `model-spec-added` and `receipt`. There are no checkpoints, and nobody outside the node can read the log.

`index`, `prevHash`, `type` (`operator-admitted`, `worker-enrolled`, `worker-reenrolled`, `key-revoked`, `runtime-build-added`, `runtime-build-withdrawn`, `model-spec-added`, `release-published`, `erratum-published`, `receipt`, `warn`, `quarantine`, `quarantine-lifted`, `revoke`, `appeal-filed`, `appeal-resolved`, `result-withdrawn`, `tolerance-version`, `policy-version`, `snapshot-published`, `coordinator-key`), `payload` (type-specific, public fields and digests only), `at`, `hash = SHA-256(prevHash ‖ canonical(entry without hash))`. `runtime-build-added` carries the build's digest and family; entries from before families were recorded carry only the digest; the model specs whose digests were logged then name the family. Every hour, and on every snapshot, the coordinator signs a **checkpoint** `{ index, hash, at }`, writes it to R2 and the site. Any reader can verify the chain from any checkpoint they hold.

### 6.7 Usage record (private to the node)

**Status:** Partly. Nothing writes a correction yet, and no job mixes in canaries.

The coordinator writes one record per ticket, in the same transaction that ends the ticket. Records are append-only and are never published or sent to a worker. A correction, including a later withdrawal, is a new record that references the one it replaces.

| Group | Fields |
|---|---|
| Record | `recordId`, `corrects` (the record this one replaces, or null), `recordedAt` |
| Parties | `node`, `requesterAccount`, `requesterReference`, `operatorId`, `workerId`, `supplierAccount` |
| Work | `jobId`, `ticketId`, `attempt`, `workload`, `purpose` (`requested`, `recheck`, `canary`, `calibration`), `modelSpecDigest`, `runtimeBuild`, `hardwareClass`, `attestationTier` |
| Terms | `tokenLimit` (per execution; the ticket's `maxTokens`), `deadline`, `serviceClass` (`firm` or `interruptible`) |
| Quantity | One line per purpose present in the job: `executionsRequested`, `executionsCompleted`, `executionsTruncated` (stopped at the token limit), `workerCounts` and `nodeCounts` |
| Timing | `queuedAt`, `leasedAt`, `startedAt`, `finishedAt`, `acceptedAt` |
| Outcome | `outcome` (`accepted`, `rejected`, `expired`, `released`, `cancelled`, `withdrawn`), `reason` |

- `workerCounts` holds what the worker reported: input, cached-input, output and reasoning tokens, and compute seconds. `nodeCounts` holds what the node measured itself, with null for anything it did not measure. The node counts output tokens from the token ids in the result. The two are never merged: a bill must not rest on the seller's own number.
- Failed and partial attempts are recorded too. Whether they are billable is a later decision. A field that was never known is null, never zero.
- `requesterReference` is the requester's own id for the job and its idempotency key: a second job from the same requester with the same reference returns the first one.
- `purpose` is never shown to workers or put in the log, because it would reveal canaries. Canaries mixed into an eval job have their own quantity line, so their tokens stay separable from the requester's.
- `startedAt` and `finishedAt` are the worker's clock. The others are the coordinator's.
- Service class is recorded but does not affect scheduling in v1.

### 6.8 Worker requests

**Status:** Built.

Every request a worker makes to the coordinator is a signed object: `kind`, `node`, `machineKeyId`, `signedAt`, the fields below, and `signature`. The coordinator refuses one from an unenrolled or revoked key, one for another node, and one whose `signedAt` is more than 60 seconds from its own clock.

The request path carries the version of these contracts (`/v2/worker/...`), which changes whenever a worker and a node of different versions could misunderstand each other. A node answers a request for an older version with a refusal that tells the worker's operator to update it, never with "no work". A worker whose node does not know its version says that the node must be updated.

| Request | Fields | Response |
|---|---|---|
| `poll` | `advertisement` (§6.5) | A ticket with its model spec and a presigned GET URL per input, or nothing. A worker that already holds a live lease gets the same ticket again. |
| `heartbeat` | `ticketDigest`, `progress` (executions done) | The new lease deadline |
| `release` | `ticketDigest`, `reason` | Nothing |
| `upload` | `ticketDigest`, `resultDigest`, `size` | A presigned PUT URL for one object of that size under `incoming/` |
| `models` | `runtimeBuilds` (digests it holds) | The model specs of the runtime families its registered builds belong to, each with its download sources and their sizes |
| `pause` | | The model specs for which the node gives this worker no ticket because its last ones failed (§4.6), each with its name, how many failed and until when. The worker asks after a ticket that failed, and after it started. A node that does not know this request answers 404, which means nothing |
| `finalize` | `envelope` (§6.2) | A receipt. Repeating a finalize for the same ticket and result returns the receipt already issued and records nothing new, so a lost response loses nothing. |

### 6.9 Worker updates

**Status:** Built.

These objects and paths are frozen: a new format gets new paths, and the node goes on serving these.

**Update** (signed by the release key), served at `GET /updates/update.json`:

| Field | Meaning |
|---|---|
| `kind` | `"worker-update"` |
| `commit` | The git commit workers should run |
| `bundle`, `size` | SHA-256 and size in bytes of a git bundle with the commit as `refs/heads/update`, and all its history |
| `signedAt` | When the owner signed it, which orders updates (§4.16) |
| `releaseKey` | The public half of the key that signed it, so that a worker with another pin can say so. It is never trusted for being here |
| `signature` | Over all other fields |

An update's **id** is the digest of all fields but `signature`. The bundle is at `GET /updates/<bundle>.bundle`. A node without an update answers 404.

**Update status** (signed by the machine key), sent to `POST /updates/status` after each check: `kind` `"update-status"`, `node`, `machineKeyId`, `signedAt`, `commit` (the one it runs, or null if unknown), `mode` (`approve` or `automatic`), `state` (`current`, `waiting`, `failed`, `refused` for an update it may not accept, `no-key` if none is pinned), `signature`. It is what the machine says about itself, for its operator and the owner to see. Nothing depends on it.

## 7. The eval workload

### 7.1 Content

**Status:** Partly. Items are built. A job names a challenge and a release, but nothing makes, freezes or checks one: there are no release candidates, errata or generators.

- **Item:** one prompt (or scripted multi-turn conversation), addressed by the digest of its input blob.
- **Challenge:** a named group of items scored and reported together, with one token limit for every answer in it. No item has a limit of its own.
- **Release** `YYYY.N`: a frozen set of challenges and input blobs, committed by an item-set digest over sorted `(item key, input digest)` pairs and each challenge's token limit. A limit changes only with a new release, not by erratum. Releases are public; items are public; outputs are published with snapshots.
- **Release candidate** `YYYY.N-rcK`: a frozen release dispatched only to the owner's workers and never published. It is how the owner tests a release on the mesh before cutting it.
- **Erratum** `YYYY.N.n`: a published change to a released item's input. Each erratum states how many results and model specs it affects. The eval version of a release is its latest erratum.

### 7.2 Mapping to jobs

**Status:** Partly. Jobs, token limits and complete results are built, from a job file. Grading is outside the node. Releases, canaries and errata are not.

- **Cell** = (model spec, challenge, release). **One eval job is one cell**: every item of the challenge × the release's sample count, plus canaries, under the challenge's token limit.
- **The token limit belongs to the job, not to the model or the machine.** It is a condition of the test: an operator who could lower it would lower scores. The ticket signs it. An answer that reaches it is cut off there and returned as it stands.
- A **complete result** holds every item and sample of its cell. An incomplete result never counts; failures inside a complete result (errors, malformed output, timeouts) stay in it, never filtered out.
- **Errata**: an erratum invalidates the affected cells' results for the new eval version and re-queues those jobs.
- **Grading is the requester's** (§3.5). Neither the node nor a worker has the expected answers, and the result schema has no score field.

### 7.3 Selection and publication

**Status:** Planned: [PLANNED.md](PLANNED.md#73-selection-and-publication).

## 8. User journeys

### 8.1 Operator onboarding

**Status:** Partly. Invite, passkey, handle, installing with the owner's line, `join`, the service, draining and updates are built. There is no identity check (2), Mac app (3), calibration job (6) or availability window (7), and models are chosen on the machine: the console offers no choice (6).

1. The operator receives an invite, opens the console, creates an account with a passkey and chooses a handle.
2. The console sends them through the identity proof; on success the account is an operator and the event is logged (handle only).
3. **Mac:** they install the Mac app (notarized), which opens the console's *Add machine* page in the browser. **Linux**, and a Mac without the app: they install the worker with the line that the owner sent them (§4.16). The console asks for this before *Add machine*, says that the line comes from the owner, and does not show it.
4. They run `schwartz-worker join`, which checks the machine, press *Add machine*, paste the shown command there (the Mac app accepts the token by link), and wait. The console hides a command once it was used.
5. The console shows the pending machine: six fingerprint words, hardware summary, platform, attestation tier. The machine's terminal or app window shows six words. They compare and confirm with their passkey.
6. `join` lists the models that this machine can run, with their download sizes, and asks for one. `schwartz-worker service install` then keeps the worker running. The worker runs its calibration job. On success it becomes `probation` and listed; the console shows its advertisement and which model specs it can serve and lacks weights for, with the download size of each. The worker downloads weights for specs the operator ticks, verifying digests.
7. The worker starts polling. The operator can set availability windows or drain it from the console or the app. A drained worker finishes its current ticket and gets no new one until it is resumed.

8. When the owner publishes an update, the console shows it beside each machine it waits for, with the command that shows what changed. The operator reads it on the machine and approves it there (§4.16). The console cannot approve: it belongs to the node.

### 8.2 Dispatch

**Status:** Built, but for the release in 1.

1. The owner adds a model spec (logged) with its download sources, or publishes a release; the coordinator expands jobs.
2. Workers poll every 30 seconds when idle and receive tickets per §5.4.
3. The owner console shows the queue by release and model spec: queued, leased, accepted, abandoned, and for each queued job why no worker can take it: no worker holds the model; no worker has a registered build for its runtime family; the workers that match are offline, drained, paused for this model after failures in a row or in the retry pause; or it needs an attestation no worker has.
   - If a worker could take it, the console says that it waits for one.
   - The reason comes from the rule that matches jobs (§5.4 step 3). It counts workers and names none.
   - `job show` prints it, and `job add` warns with it.
   - Jobs and these reasons are the owner's; an operator sees only what stops their own machine (§5.6).
4. A worker counts as offline when the coordinator has had no request from it for 90 seconds, three polls. The console shows that in place of the status it last advertised.
5. A job whose model spec is in a format the node no longer runs is `abandoned`, and cannot be queued again; the owner adds the model and the job again.

### 8.3 Verify

**Status:** Partly. The receipt in the console (1) is built. There are no rechecks (2, 3).

1. The operator console shows the receipt of every accepted result.
2. Sampled rechecks appear on the original worker's console as pending, then passed or failed, with the rechecker's operator handle.
3. A failure starts the confirmation recheck; a confirmed failure quarantines the worker and the console says so, with the evidence and what happens next.

### 8.4 Publish

**Status:** Planned: [PLANNED.md](PLANNED.md#84-publish).

### 8.5 Owner authoring

**Status:** Planned: [PLANNED.md](PLANNED.md#85-owner-authoring).

### 8.6 An operator's view of their standing

**Status:** Planned: [PLANNED.md](PLANNED.md#86-an-operators-view-of-their-standing).

## 9. Stack

### 9.1 Choices

**Status:** Partly. There is no OpenAPI document or Mac app, and Postgres cannot be rebuilt from the store.

- **Language:** TypeScript 7 (the native compiler) with **Effect 4** throughout: services as Layers, Schema at every boundary, Scope for every process and connection, Schedule for retries and heartbeats, interruption for lease cancellation.
- **Workspace:** pnpm workspace with Nx for task graph and caching.
- **Database:** Postgres through `effect/sql`, migrations with `PgMigrator`. Postgres holds accounts and registry state (backed up) and indexes that are rebuildable from R2 and the log.
- **API:** Effect `HttpApi`. The OpenAPI document is generated from it, checked in, and is the normative wire contract for the Swift app.
- **Objects:** Cloudflare R2, content-addressed.
- **Mac app:** Swift (SwiftUI, CryptoKit Secure Enclave, DeviceCheck App Attest).
- **Frontends:** React with Vite, static builds.

### 9.2 No sync engine (day-1 decision)

**Status:** Partly. The console works like this. There are no public snapshot or log files.

v1 has no sync engine, no client-side database and no optimistic replication. Public pages are read-only: static snapshot and log files fetched by URL. The operator console reads through `HttpApi` and receives live updates over **one SSE stream** per signed-in session (enrollment pending, receipts, recheck outcomes, ladder steps). Revisit only if the console needs offline editing or multi-writer state, which it does not.

### 9.3 Layout

**Status:** Built.

```
apps/
  site/            public read-only site
  console/         operator and owner console
  worker/          worker daemon entrypoint and Linux image
services/
  coordinator/     HttpApi, queue, leases, intake, standing, log, git repository
packages/
  contracts/       Schemas for every wire object and the HttpApi definition
  worker-core/     runtime supervisor, inference client, executors, result writer
  db-schema/       tables, migrations, row codecs
  artifact-store/  S3/R2 client and presigned URLs; used by services only
```

Two places come with their code: `apps/mac` (the Swift Mac app, which bundles the worker and signed runtimes) and `content/` (item generators, release candidates and frozen releases; input blobs are in R2).

The **worker daemon lives in `apps/`**, not `services/`. `services/` holds what the owner deploys and operates; `apps/` holds what ships to someone else's machine and runs under their control. The daemon is distributed to operators, runs on hardware the network does not own, and is versioned and signed like the Mac app that bundles it. Its logic lives in `packages/worker-core`, so `apps/worker` is a thin entrypoint and image definition.

### 9.4 Lineage

**Status:** Partly. Not copied: the Mac app, the generators, the launch of MLX, the loop detector, the App Attest verifier and the OpenAPI document.

These components are copied from the predecessor project (`testbench/llms`) and ported, not rewritten. Every copy is ported to Effect 4 at copy time (unified `effect` package, the new Schema API, Layers in place of dependency records); no Effect 3 import survives, and each copied test suite must pass after the port without changes to its expectations.

| Component | Copied from | Lands in |
|---|---|---|
| Runtime supervisor (scoped spawn, health gate, SIGTERM → SIGKILL, PID safety net), llama.cpp and MLX launch, chat-template verification, OpenAI-compatible client, reasoning split, loop detector, hardware probe | `main`: `src/llm/`, `src/orchestration/` (run loop, hardware) | `packages/worker-core` |
| Content-addressed result idea: canonical JSON, sealed JSONL with header, verifying reader, open-then-seal resume | `main`: `src/store/` | `packages/worker-core`, `packages/contracts` (format redesigned per §6.2) |
| Challenge-authoring generators | `main`: `scripts/author/` | `content/generators` (not copied yet) |
| Hostile-input checks (size and entry limits, strict decoding, per-result all-or-nothing checks, host-path refusal, replay index) | `main`: `src/contribute/`; `community-curated`: `server/src/ingest/` | `services/coordinator` |
| Coordinator seed: passkeys, sessions, nonces, presigned uploads, ingest queue with retry, allowlist, App Attest verifier, HttpApi with OpenAPI, R2 store, migrations | `community-curated`: `server/` | `services/coordinator`, `packages/db-schema` |
| Mac app: Secure Enclave key, App Attest attest/assert, Swift hardware probe, signing script | `community-curated`: `app/macos/` | `apps/mac` (not copied yet) |

Nothing else is imported: no data, formats, digests or URLs.

## 10. Open questions

**Status:** Planned: [PLANNED.md](PLANNED.md#10-open-questions).
