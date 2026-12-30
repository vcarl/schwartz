# What you can trust

For anyone deciding whether to join a node. It covers only what the code does today. Each part names the tests or code that show it.

## Checked today

- **Which key signed a result,** that it answers a job given to that key, on time, and only once.
- **That a result is complete:** every question, asked with the node's own settings. A machine that builds its requests wrongly is caught; a dishonest one is not.
- **Grades.** The node computes them from the answers. Machines never see the right ones.
- **Code that models write** runs only on the node, in a container without a network, never on your machine.
- **Model files.** The worker loads only files that match the digest the node named.
- **Updates.** The worker installs only what the owner's release key signed, and by default only what you approved.

Shown by: `services/coordinator/test-e2e/tickets.test.ts`, `services/verifier/test-e2e/grade.test.ts`, `packages/scorers/test-e2e/sandbox.test.ts`, `packages/worker-core/src/llamacpp.ts`, `tools/e2e/test-e2e/update.test.ts`.

## Not checked

- **Which model wrote an answer,** or whether one did. No result is run again elsewhere.
- **Who anyone is.** An invite and a passkey make an account.
- **What a machine says about itself:** its hardware, its speed and its version.
- **The owner.** The node keeps a log of machines and results, but nobody outside can read it yet, so nobody would notice if it were rewritten.

Shown by: `packages/contracts/src/primitives.ts`, where `eval` is the only kind of work; `services/coordinator/src/enrollment.ts`, where every machine is recorded as unattested; `services/coordinator/src/console.ts`, which has no way to read the log.

## What a bad owner can do

- **Choose the model files that your machine reads.** One could exploit a bug in llama.cpp. On a Mac it would have your user's rights. On Linux it would start in a container without privileges, but with a network connection, from which it can try the devices in your home network, with your GPUs, and with the key that signs this machine's results. You pick from the models on offer.
- **Write the next version of your worker.** If you approve it, it installs with your rights. On Linux with Docker that is as good as root. In automatic mode it needs no approval.
- **See** your IP address, your hardware, and every answer.
- **Give wrong grades,** or shut you out.

Shown by: `apps/worker/launcher.sh`, `services/coordinator/src/enrollment.ts`, `tools/e2e/test-e2e/update.test.ts`.

## What a hacked node can do

All of the above, but for one thing: **it cannot sign an update.** It can offer models, give out jobs, hold updates back, or offer one the owner signed that is newer than yours.

That holds only if you compared the code and the release key with the owner when you joined, as [JOIN.md](JOIN.md) says, and never pasted a command from the console that does more than enroll. Otherwise the node could have given you any program and any key.

Shown by: `packages/worker-core/test/update.test.ts`, `tools/e2e/test-e2e/update.test.ts`.

## What a bad worker can do

- **Lie about the model:** answer with a smaller one, or make answers up. Nothing notices.
- **See every question** it is given, and keep it.
- **Drop jobs.** Each one is recorded, and after 5 tries a job waits for the owner.

It cannot send a grade, answer another machine's job, or answer the same one twice.

Shown by: `services/coordinator/test-e2e/tickets.test.ts`, `packages/contracts/src/result.ts`, which has no field for a score.

What is meant to close these gaps is in [PLANNED.md](PLANNED.md).
