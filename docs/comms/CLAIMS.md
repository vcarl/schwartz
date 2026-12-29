# What we may claim

Public copy about Schwartz states only the facts listed here: site, posts, newsletter and replies. How it sounds is in [`VOICE.md`](VOICE.md).

## Rules

1. **If a claim isn't here, don't publish it.** Add it with evidence first.
2. **Shorten or rephrase freely, but never say more than the approved wording.** When a claim has a limit, don't contradict it or leave readers assuming otherwise.
3. **Status decides the tense.**
   - `working`: on `main`, and covered by the evidence shown.
   - `unmerged`: built on a branch. Say "in development".
   - `planned`: not built. Say so in the same sentence, so that the sentence stays true when quoted alone.
4. **[`SPEC.md`](../SPEC.md) alone is not evidence that something works.** It describes the finished system in the present tense, including parts that don't exist yet.
5. **A change that makes a claim true or false updates this file in the same pull request.**

## Working

| ID | Approved wording | Evidence | Limit |
|---|---|---|---|
| `what` | Schwartz is an early prototype of a network where people's own machines run AI models. The first use is testing how well models perform. | [`README.md`](../../README.md) | Don't state or suggest the size of the network. |
| `open` | The code is public under the AGPL-3.0. | [`LICENSE`](../../LICENSE) | |
| `author` | Schwartz is built by Carl Vitullo. | [`NOTICE`](../../NOTICE) | |
| `join` | An invited person can add a machine with one command, then check that the same six words appear on both screens. | [`join-linux.test.ts`](../../tools/e2e/test-e2e/join-linux.test.ts), [`JOIN.md`](../JOIN.md) | Installing the worker comes first. Invite-only, and not taking new operators now. |
| `platforms` | The worker is written for Linux, for Windows through WSL2, and for Macs with Apple silicon. | [`JOIN.md`](../JOIN.md) | The automated join test covers Linux on a CPU. The Mac test covers only installing and the self-check, and isn't part of CI. No automated test covers NVIDIA GPUs or WSL2, so don't say "tested on" for those. |
| `runtime` | Models run on llama.cpp. | [`llamacpp.ts`](../../packages/worker-core/src/llamacpp.ts), [`runtime.test.ts`](../../tools/e2e/test-e2e/runtime.test.ts) | The automated tests use a stand-in for llama.cpp. |
| `assigned` | The node assigns the work; operators don't pick their jobs. | [`job.test.ts`](../../tools/e2e/test-e2e/job.test.ts) | Operators do choose which models their machine holds. |
| `signed` | Each result is signed by the machine that sent it. The node gives a signed receipt for each one it checks, whether it accepts or rejects it. | [`job.test.ts`](../../tools/e2e/test-e2e/job.test.ts), [`refused.test.ts`](../../tools/e2e/test-e2e/refused.test.ts) | Shows which key sent a result, not which model produced it. A result that is late or from an unknown key is refused without a receipt. |
| `graded` | The node grades the answers. Machines send back what the model wrote and measurements of the run, never a score. | [`job.test.ts`](../../tools/e2e/test-e2e/job.test.ts), [`rules.test.ts`](../../tools/boundaries/src/rules.test.ts) | A grade judges the answer. It doesn't show which model wrote it. |
| `sandbox` | Code written by a model is graded in a sandbox without network access, on the node's side. | [`sandbox.test.ts`](../../packages/scorers/test-e2e/sandbox.test.ts) | |
| `text-only` | Your machine runs the model, but never runs code that the model writes. | [`JOIN.md`](../JOIN.md), [`rules.test.ts`](../../tools/boundaries/src/rules.test.ts) | Model files are the main risk: a malicious one could exploit a bug in llama.cpp. Link to `JOIN.md` when discussing safety. |
| `outbound` | The worker only makes outgoing connections, so there is no port to open in your router. | [`JOIN.md`](../JOIN.md), [`network.test.ts`](../../packages/worker-core/test/network.test.ts) | |
| `recovery` | If a machine crashes partway through a job and isn't back in time, the job goes back in the queue, where another machine that has the model can take it. | [`crash.test.ts`](../../tools/e2e/test-e2e/crash.test.ts) | If the machine is back in time, it continues the job itself. By default a job stops after five failed attempts, until the node's owner queues it again. |
| `updates` | Worker updates are signed by the node's owner. Unless you choose otherwise, your machine installs one only after you approve it, and you can read every change first. | [`update.test.ts`](../../tools/e2e/test-e2e/update.test.ts), [`JOIN.md`](../JOIN.md) | The owner still writes the code, and it runs with your rights. The first install isn't covered: there you compare a code with the owner. |
| `own-code` | A node can host its own code in its own git repository, for anyone who can reach it to clone. | [`repository.test.ts`](../../services/coordinator/test-e2e/repository.test.ts) | Only the node's owner can push to it. |
| `evals` | Earlier work, at vcarl.com/evals, tests dozens of open-weight models on one workstation. | <https://vcarl.com/evals/llms.txt> | It is the predecessor's data, not Schwartz's. For exact counts, read the page that day and give the date. |
| `why` | A benchmark score describes one setup: the weights, quantization, runtime and settings. Speed and memory use also depend on the machine. Yours is probably a different setup. | <https://vcarl.com/evals/llms/methodology.md> | Don't say that the same setup answers better or worse on other hardware. We have no results that show it. |

## Unmerged

| ID | Approved wording | Evidence |
|---|---|---|
| | Nothing at the moment. | |

## Planned

| ID | Approved wording |
|---|---|
| `results` | We plan to publish results that show how the same model files perform across different people's machines. Schwartz has published none yet. |
| `variance` | We want those results to show how quantizations and fine-tunings of a model differ. |
| `hosting` | The long-term plan is for people to host their own inference on it. |
| `capacity` | The long-term plan includes selling capacity you don't use and buying more for a burst. None of that is built. |
| `many-nodes` | We expect more than one node, run by different people. Links between nodes aren't designed yet. |
| `patches` | The plan is for a node to take patches to its code from the people in its network. |
| `maintenance` | One idea for later, not designed or built: some of the work a network hands out could be maintaining the network itself. |
| `people` | Further out, we want nodes to help coordinate people as well as machines. |

## Never say

- **That we catch cheating, or verify which model ran.** Rechecks aren't built, and an early experiment found cheats they would miss.
- **That any of these exist:** identity checks, canary items, automatic enforcement, a public log, public standing, the Mac app, a marketplace or payments.
- **That operators earn, or will earn, anything.** No income, credits, perks or priority. The `capacity` wording is a plan, not an offer.
- **That it is safe, secure, private, trustless or decentralized,** without saying exactly what is meant. Use the specific claim instead.
- **When something will ship or when nodes will open,** unless Carl has given a date.
- **Anything about a particular operator or machine:** names, hardware, location or addresses, unless its owner agreed to that publication.
