# schwartz

People's own machines run AI models for a shared network. A **node** hands out the work, checks and stores what comes back, and records which key signed each result. The first use is testing how well models perform: the same questions, on different people's hardware. Whoever asks the questions grades the answers.

**This is an early prototype.** Jobs run from start to finish. Workers take only updates that the node's owner has signed, and unless told otherwise none that their operator has not approved. Nothing has been published yet, nobody is paid, and **nothing checks that a machine really ran the model it names**. Expect changes that break things. Joining is by invitation.

| You want to | Read |
|---|---|
| Add your machine to a node | [docs/JOIN.md](docs/JOIN.md), with the line that its owner sends you, and [docs/JOIN-REFERENCE.md](docs/JOIN-REFERENCE.md) to look things up |
| Decide whether to trust a node, or this software | [docs/TRUST.md](docs/TRUST.md): what is checked today, what is not, and who can do what to whom |
| Run a node of your own | [docs/NODE.md](docs/NODE.md) |
| Work on the code | [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) |
| Know how it is meant to work, and why | [docs/SPEC.md](docs/SPEC.md), where each section says how much of it exists, and [docs/PLANNED.md](docs/PLANNED.md) for what does not |

Every node keeps its own code, in a repository that anyone who can reach it can clone. It may be this code or a fork.

The license is AGPL-3.0-only: [LICENSE](LICENSE), [NOTICE](NOTICE).
