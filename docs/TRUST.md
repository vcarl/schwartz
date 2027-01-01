# What you can trust

For anyone deciding whether to join a node. It covers only what the code does today. Each part names the tests or code that show it.

## Checked today

- **Which key signed a result,** that it answers a job given to that key, on time, and only once.
- **That a result is complete:** every question, asked with the node's own settings. A machine that builds its requests wrongly is caught; a dishonest one is not.
- **Model files.** The worker loads only files that match the digest the node named.
- **Updates.** The worker installs only what the owner's release key signed, and by default only what you approved. On Linux nothing of an update runs outside the worker's container, not even while it is installed.
- **Your home network,** on Linux: a filter that the worker cannot change keeps its container away from private addresses, but for those you allowed. It is tested before each start.

The node stores the answers and does not grade them. Whoever asks the questions does that, elsewhere. Neither the node nor your machine runs code that a model wrote.

Shown by: `services/coordinator/test-e2e/tickets.test.ts`, `packages/worker-core/src/llamacpp.ts`, `packages/contracts/src/job-file.ts`, which has no place for a right answer, `tools/e2e/test-e2e/update.test.ts`, `tools/e2e/test-e2e/update-docker.test.ts`, `apps/worker/test/contained.test.ts`.

## Not checked

- **Which model wrote an answer,** or whether one did. No result is run again elsewhere.
- **Who anyone is.** An invite and a passkey make an account.
- **What a machine says about itself:** its hardware, its speed and its version.
- **The owner.** The node keeps a log of machines and results, but nobody outside can read it yet, so nobody would notice if it were rewritten.

Shown by: `packages/contracts/src/primitives.ts`, where `eval` is the only kind of work; `services/coordinator/src/enrollment.ts`, where every machine is recorded as unattested; `services/coordinator/src/console.ts`, which has no way to read the log.

## What a bad owner can do

- **Choose the model files that your machine reads.** One could exploit a bug in llama.cpp. On a Mac it would have your user's rights. On Linux it would start in a container without privileges, which can write only to its own volume. That container reaches the internet, and in your home network only the addresses you allowed, each with all of its ports: the node's own, if that is private, and any you named. If the node runs on a machine with other services, such as SSH, file shares or a database, the worker reaches those too. It also has your GPUs, the key that signs this machine's results, and no limit on memory. You pick from the models on offer.
- **Write the next version of your worker.** On Linux it runs in the same container, with the same limits, which an update cannot change. In automatic mode it needs no approval. On a Mac, if you approve it, it has your user's rights; there is no automatic mode.
- **Write the version that you install by hand.** That one runs with your rights, which on Linux with Docker is as good as root. A later version can need a new installation by hand. It comes with a line from the owner, as the first one did.
- **See** your IP address, your hardware, and every answer.
- **Shut you out.**

Shown by: `apps/worker/launcher.sh`, `services/coordinator/src/enrollment.ts`, `tools/e2e/test-e2e/update-docker.test.ts`, `tools/e2e/test-e2e/update-automatic.test.ts`.

The container and its filter were attacked with Docker Desktop on a Mac, by versions made to break out. On Ubuntu with Docker only the tests of this repository run, at every change: forbidden private addresses are refused, the worker ends with its filter, and a bad update is undone.

On Windows with WSL2 (Ubuntu, Docker Desktop's engine) and an NVIDIA GPU, ordinary use was tried: installing, joining again with a machine that was enrolled already, GPU jobs, and one update that the operator approved. The filter refused private addresses. When it was removed, even in the middle of a job, the worker ended, and both came back.

Not tried yet:

- on WSL2: versions made to break out, and joining as a new machine with the six words,
- anywhere: rootless Podman, a restart of Docker on Linux, and a machine that has a public address itself.

What the container does not hold back:

- a bug in the Linux kernel or in Docker,
- your router, if it answers under your home's public address, as many do, and any device at home that has a public address of its own,
- questions to your name server, which is often the router,
- the disk: it can fill the space that Docker has.

**A bad version can say that it works.** It is then kept, and nothing goes back by itself. The way back is an installation by hand, with a line from an owner you trust. It could also copy the key that signs this machine's results, so the machine has to join as a new one ([how](JOIN-REFERENCE.md#pause-stop-leave)).

**Rely on nothing that a bad version prints.** The worker never asks for a password. What `schwartz-worker update` and its commands print does not come from the version that runs.

## What a hacked node can do

All of the above, but for one thing: **it cannot sign an update.** It can offer models, give out jobs, hold updates back, or offer one the owner signed that is newer than yours.

That rests on two things when you join:

- **The line that installs the worker came from the owner,** by phone or message, and not from the node. It names the exact code and the owner's update key, and git stops if it gets other code. If the line held no key, `join` shows twelve words, and you have to compare them with the owner.
- **You gave the console's command to `schwartz-worker join`.** It reads the command as data and runs nothing from it. Only what arrives after a pause of more than a second, as over a slow line, could still reach the shell. You can also still paste it straight at the shell prompt. Then a hacked node can run anything there, as you.

Shown by: `tools/e2e/test-e2e/update-node.test.ts`, `packages/worker-core/test/update.test.ts`, `apps/worker/test/command.test.ts`.

## What a bad worker can do

- **Lie about the model:** answer with a smaller one, or make answers up. Nothing notices.
- **See every question** it is given, and keep it.
- **Drop jobs.** Each one is recorded. After three failures in a row for a model, the machine gets no work for it for a while.

It cannot see the right answers, since the node does not have them, answer another machine's job, or answer the same one twice.

Shown by: `services/coordinator/test-e2e/tickets.test.ts`, `packages/contracts/src/job-file.ts`.

What is meant to close these gaps is in [PLANNED.md](PLANNED.md).
