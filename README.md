# schwartz

A mesh of operator-run machines that run inference workloads, starting with LLM evaluation, under a deter-and-detect trust model. [`docs/SPEC.md`](docs/SPEC.md) is the authoritative description of the system.

To run a machine for a node, follow [`docs/JOIN.md`](docs/JOIN.md), with the line that its owner sends you.

## Run a node

A node is the coordinator, Postgres, an S3-compatible store and a git repository with the code it runs. The coordinator serves the console, the workers' API and the repository over plain HTTP on one local port. An HTTPS proxy goes in front of it.

**`compose.yaml` in this repository is not for a node that is meant to last.** It keeps Postgres and the object store in memory (`tmpfs`), so all of it is lost whenever their containers are stopped or recreated. Such a node needs a named volume for each of the two.

### Settings

The coordinator (`node services/coordinator/src/main.ts <command>`) reads these from the environment:

| Setting | Meaning |
|---|---|
| `DATABASE_URL` | Postgres, `postgres://user:password@host/database` |
| `S3_ENDPOINT` | The store, as the coordinator reaches it |
| `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | The bucket, which `migrate` creates if it is missing, and its credentials |
| `S3_PUBLIC_ENDPOINT` | The store as workers reach it. Default: `S3_ENDPOINT`. Must be https, except on localhost. |
| `COORDINATOR_KEY_FILE` | The node's signing key, which `keygen` creates. Back it up: it is the node's identity. |
| `ORIGIN` | The console's address, such as `https://node.example.org`. Passkeys are bound to its host name, so changing that locks everyone out. Default: `http://localhost:<PORT>`. Must be https, except on `localhost`. |
| `PUBLIC_URL` | The coordinator as workers reach it. Default: `ORIGIN`. Must be https, except on localhost. |
| `TRUSTED_PROXY` | The IP address your proxy connects from (`127.0.0.1` on the same machine), or `none`. Required when `ORIGIN` is https. The coordinator limits requests by address and shows you where a new machine is; only this proxy is believed about either. |
| `CONSOLE_DIR` | The console's build, `apps/console/dist`. Without it only the API is served. |
| `RELEASE_KEY` | The public half of your release key, `releaseKey` in what `keygen` prints: [Worker updates](#worker-updates). The node offers only releases signed with it, and gives it to new workers. Without it, it does neither. |
| `REPOSITORY_DIR` | The node's git repository, which `repository create` makes: [The node's code](#the-nodes-code). Needs git on the node. Without it the node hosts no code and offers its workers no updates. |
| `HOST`, `PORT` | Where to listen. Default: `127.0.0.1` and any free port, so set `PORT`. |
| `ACCEPT_SECONDS`, `LEASE_SECONDS`, `TICKET_SECONDS`, `RETRY_SECONDS` | How long a worker has to accept a ticket (120), how long a lease lasts between heartbeats (60), how long a ticket lives (21600), and how long a worker is not offered a job it failed (600), which is also the first pause of a machine that keeps failing |
| `ALLOW_HTTP` | `1` drops the https rule for `PUBLIC_URL` and `S3_PUBLIC_ENDPOINT`. For development only; it logs a warning at every start. |

### First start

In a clone of this repository or a fork, that you have read or otherwise decided to trust, with the Node version in `.node-version` and the settings above in the shell's environment. The first two lines get pnpm: npm, which comes with Node.js, checks it against the hash that this repository pins, so the registry is not trusted for it. The `export` holds for one terminal, so repeat it in a new one.

```sh
npm ci --prefix apps/worker/image/pnpm
export PATH="$PWD/apps/worker/image/pnpm/node_modules/.bin:$PATH"
pnpm install
pnpm --filter @schwartz/console build
node services/coordinator/src/main.ts keygen
node services/coordinator/src/main.ts migrate
node services/coordinator/src/main.ts repository create .    # the node's own copy of this code
node services/coordinator/src/main.ts serve
node services/coordinator/src/main.ts invite --role owner    # in another terminal; open the link it prints
```

Operators get their invites from the console. If somebody loses a passkey, or it is stolen:

```sh
node services/coordinator/src/main.ts account reset <handle>   # removes passkeys and sessions, keeps machines
node services/coordinator/src/main.ts invite --for <handle>    # a link that adds a new passkey to the account
```

The link is full access to the account and lasts one hour, so send it only to its holder.

`account reset` also prints the machines the account enrolled and the accounts it invited. If the passkey was stolen, the thief may have added some. Go through both lists with the account's holder, and for each one that nobody recognizes:

```sh
node services/coordinator/src/main.ts revoke <workerId>          # a machine
node services/coordinator/src/main.ts account reset <handle>     # an invited account; then look at its machines too
```

### Models, builds and jobs

```sh
node services/coordinator/src/main.ts runtime add-supported                             # once, before anyone joins
node services/coordinator/src/main.ts runtime add <family> <digest>                     # another build, e.g. llamacpp
node services/coordinator/src/main.ts model add modelspec.json --sources sources.json
node services/coordinator/src/main.ts job add job.json
node services/coordinator/src/main.ts job show <jobId>                                  # and why it waits, if it does
```

- **A build** is one platform's runtime. `runtime add-supported` registers every llama.cpp build that `install.sh` can install. For any other, `schwartz-worker doctor` prints its digest. A model runs on every build registered for its family, so a new platform or runtime version takes one `runtime add` and changes no model.
- **A model spec** says what the model is: `kind`, `name`, `weightsDigests`, `runtimeFamily`, `chatTemplateDigest`, `sampling`, `systemPrompt` and `contextSize`, the smallest context the runtime must provide. `schwartz-worker inspect <file.gguf>` prints the digests.
- **Its sources** are a separate file, `[{"digest": "...", "size": 123, "url": "https://..."}]`, with at most one entry per weights file. To move a download, run `model add` again with the same spec and new sources: the model keeps its digest, and idle workers pick up the address within about 10 minutes, busy ones once they have no job. Without `--sources` the ones it has stay.
- **A job** sets `maxTokens`, the most tokens for each answer, reasoning included. It must be below the model's `contextSize`. Operators cannot change it. A job file holds no expected answers: the node does not grade, so keep them, and grade what comes back, yourself.
- If no worker can take a new job, `job add` warns and says why. The console's Jobs page and `job show` say the same for as long as it waits.

### The node's code

A node keeps its code itself, in one git repository, and hosts it at `<ORIGIN>/schwartz.git`. Anyone who can reach the node can clone it with its whole history, so **push no commit with a secret anywhere in its history**. Only you can push.

**A new node** has its repository from [First start](#first-start). Go on with the push token.

**No host is trusted for code**, neither the node, GitHub nor a mirror. They only carry it. What you trust is your own copy, on your own computer, with code that you have accepted. Where that first copy came from is your decision and rests on your own review, not on the site. Whatever you fetch later, from anywhere, compare by its **full** commit id with one that you learned elsewhere, or read what changed, before you run any of it. `pnpm install` runs it too.

**A node that runs a version from before this feature** gets a repository like this. First make the [release key](#worker-updates) on your own computer. In your copy there, with the version checked out that the node should run, `git rev-parse HEAD` prints its full commit id. Below, put it in place of `FULL_COMMIT_ID`, and the public key in place of `PUBLIC_KEY`. Back up Postgres, and stop `serve`. Then on the node, in the checkout it runs from, with the node's settings in the shell's environment:

```sh
export RELEASE_KEY=PUBLIC_KEY REPOSITORY_DIR="$HOME/schwartz.git" &&
git fetch origin &&
git checkout --detach FULL_COMMIT_ID &&
npm ci --prefix apps/worker/image/pnpm &&
export PATH="$PWD/apps/worker/image/pnpm/node_modules/.bin:$PATH" &&
pnpm install &&
pnpm --filter @schwartz/console build &&
node services/coordinator/src/main.ts migrate &&
node services/coordinator/src/main.ts repository create . &&
node services/coordinator/src/main.ts repository token
```

It does not matter whom `origin` belongs to: git gives you the commit with that id, or everything stops there. `REPOSITORY_DIR` is outside the checkout. Add it and `RELEASE_KEY` to the settings of `serve`, then start it again. If `create` says that the checkout has only part of the history, run `git fetch --unshallow origin` and repeat it.

- **`repository create <from>`** copies what is checked out in the clone you name, with its history and no other branch, and calls it `main`. Instead of `.` it takes the address of a repository, but then you trust its host for what it sends: compare the `commit` it prints with your own copy. `REPOSITORY_DIR` cannot be a mounted volume itself: name a directory inside it.
- **`repository token`** prints the push token, once. Keep it in your password manager. Making another ends this one, and `repository revoke` ends it without a new one. Whoever has it can add code to `main`, but neither rewrite it nor make a worker run anything, nor choose what a clone gets.

**On your own computer**, which is where you push and release from, use the copy you have. It needs [Node.js](https://nodejs.org) in the version that `.node-version` names. In it, once:

```sh
npm ci --prefix apps/worker/image/pnpm    # pnpm, checked against the hash that your copy pins
export PATH="$PWD/apps/worker/image/pnpm/node_modules/.bin:$PATH"
pnpm install
git remote add node https://owner@node.example.org/schwartz.git
```

The remote is there to push to. After a commit, `git push node main` sends it, and git asks for a password: the push token. Do not pull from it: whoever takes over the node or steals the push token can add commits there, and the next command in this copy could hand them your release key. The same goes for a copy cloned from the node.

A push can write branches and releases, and no branch can be deleted or rewritten by one. Tags are refused: if you have set `push.followTags`, use `git push --no-follow-tags node main`. To begin again with another history, stop `serve`, move the repository away and run `repository create`. Back it up with Postgres: a copy of the directory, or `git clone --mirror`.

### Worker updates

Pushing code changes no worker. Workers run what you **release**: a commit that you signed with a key the node does not have. Whoever takes over the node can then neither change the code nor sign other code. So make the key and the releases on a machine that is **not the node**.

**Once, make the release key**, in your own copy on your own computer:

```sh
node tools/update/src/main.ts keygen ~/schwartz-release.key
```

This prints the public key, its twelve words, and three commands that put the public key into the code, as `apps/worker/release.pub`. Run those in your copy: whoever installs a worker from a commit trusts the key in it, and `release` refuses a commit without yours. A fork has the key of the project it came from there, or none. Set the public key as `RELEASE_KEY` on the node. Store the file in your password manager as a document, then delete it. With 1Password:

```sh
op document create ~/schwartz-release.key --title "schwartz release key"
rm ~/schwartz-release.key
```

With a password manager that only works in the browser or as an app, copy the whole file into a **secure note**, not into a password field: it has several lines, and all of them count. Then delete the file.

Never copy it to the node, and never paste it into a web page other than your password manager, the node's console included. Operators whose machines were installed before the key was in the code need it from you once, for `schwartz-worker update trust <key>`, **by phone or message and not through the node**.

**For each release:**

1. If the new version changes the node too, update that first: [Update a node](#update-a-node).
2. On your own computer, check out what the workers should run, and release it. The key goes from the password manager to the command, and into no file:

   ```sh
   op document get "schwartz release key" | node tools/update/src/main.ts release node --key -
   ```

   From a secure note, copy its whole text and hand over the clipboard, then clear that. On a Mac:

   ```sh
   pbpaste | node tools/update/src/main.ts release node --key -
   pbcopy < /dev/null
   ```

   Turn off clipboard history and sync first (in Windows under Settings, System, Clipboard; on a Mac, Handoff and any clipboard app): they keep the key after you clear it. A password manager with a command-line tool avoids the clipboard.

   Under WSL2, where Windows has the clipboard:

   ```sh
   powershell.exe -NoProfile -Command Get-Clipboard | node tools/update/src/main.ts release node --key -
   powershell.exe -NoProfile -Command 'Set-Clipboard $null'
   ```

   `node` after `release` is the git remote from above. This signs the commit you are on, or the one you name at the end, and pushes it: to `main` if it is not there yet, and as the release. It asks for the push token as `git push` does; if you mistype it, run the command again. It fails if the node does not offer the result, and warns if the node's `main` has commits that yours does not.
3. It prints one line that installs a worker, with the full id of the commit in it. Send that to whoever installs one, together with their invite, **by phone or message, and never through the node**: whoever names the commit chooses the code, which is why the console does not show it. If the node is reached at another address than the one you push to, `line` prints it for that: `node tools/update/src/main.ts line https://node.example.org/schwartz.git`. The same command prints it again later. On the phone, the first 20 characters of the id do ([how](docs/JOIN-REFERENCE.md#the-owners-line)). Until the next release, a plain `git clone` from the node gives them that commit, even if `main` has moved on. Before the first release it gives them the commit that the node was set up with. A node set up with an older version let clones follow `main` until then: on its first start with this version, it gives them the commit it runs itself.

Workers ask every 10 minutes. Nothing has to be copied to the node or restarted there.

- **Other runtime builds** in the new version: run `runtime add-supported` on the updated node.
- **Partners approve** each update on their machine. The console's Machines page shows which ones wait, or undid an update. Before a change that old workers cannot follow, give them time: a machine that has not updated gets no work.
- **Your own machines:** `schwartz-worker update mode automatic`, on the machine.
- **To go back,** release the earlier commit again: `release node --key - <commit>`. It has to hold your present key. Every machine then asks its operator, in automatic mode too, because the update does not contain what the machine runs. To avoid that, undo the change with `git revert` and release that. A machine also asks when you move it to a fork. To make machines retry one that failed, release it again too. To offer none at all, `git push node :refs/schwartz/release`.
- **Lost or stolen key:** make another, put it into the code, set it as `RELEASE_KEY` on the node, restart `serve`, release with it, and have every operator run `schwartz-worker update trust <key>`. Until then their machines keep the version they have. If it was stolen, tell them at once: with the key and the node together, a thief can run code on every machine in automatic mode.

### Update a node

If Postgres and the object store run from this repository's `compose.yaml`, [everything in them is in memory](#run-a-node), and a `docker compose up` after its image lines changed recreates both containers, which loses all of it. Copy both to named volumes before you run it.

Back up Postgres and `REPOSITORY_DIR` first. In your own copy, with the new version checked out, `git push node HEAD:main` sends it and `git rev-parse HEAD` prints its full commit id. Stop `serve`. Then, in the checkout that the node runs from, with the node's settings in the shell's environment, put that id in place of `FULL_COMMIT_ID`. Never check out `main` itself: someone else may have added to it. A node from before it had a repository does [this](#the-nodes-code) instead, once.

```sh
git fetch "$REPOSITORY_DIR" main &&
git checkout --detach FULL_COMMIT_ID &&
npm ci --prefix apps/worker/image/pnpm &&
export PATH="$PWD/apps/worker/image/pnpm/node_modules/.bin:$PATH" &&
pnpm install &&
pnpm --filter @schwartz/console build &&
node services/coordinator/src/main.ts migrate
```

Start `serve` again.

After the update that took grading out of the node: stop the verifier for good and remove its service, before `migrate`. Take `scorer` out of every item in your job files, or `job add` refuses them. Jobs, results and receipts stay, and so do old grades and expected answers in Postgres, which nothing reads any more.

After the update that moved the token limit to the job (`/v2/worker`):

- `migrate` keeps every ticket, result, receipt, grade, log entry and usage record as it was. It cancels tickets that were running and marks unfinished jobs `abandoned`: their model specs are in the old format, and can neither run nor be queued again.
- Take `runtimeBuilds`, `weightsSources` and `maxTokens` out of each model spec, put the sources in a file of their own, and add the model again. Two old specs that differed only in those fields are now one model. Put `maxTokens` in the job files, use the new model digest and a new `requesterReference`, and add the jobs again.
- `migrate` takes each build's family from the old specs. It cannot for a build that no spec named, or that specs of two families named: it warns about each, on every run, until you run `runtime add <family> <digest>`. For the others that changes nothing. The families it takes over get no log entry: nobody registered anything anew, and the digests of the old specs, which hold both the builds and the family, are in the log already.
- Every worker has to be updated too, and its operator has to choose the models again ([`docs/JOIN.md`](docs/JOIN.md)). Until then an old worker logs `The node refuses our requests (bad-signature). Update the worker`.

### Behind a proxy

The proxy must put the client's address last in `X-Forwarded-For`, pass on the `Host` header, which signed storage addresses depend on, and not buffer `/v1/console/events`. For pushes to the node's repository it must also allow a request of up to 512 MiB, or as large as your history is (nginx stops at 1 MB unless `client_max_body_size` says more). [Caddy](https://caddyserver.com) does all of it as it comes, and gets the certificates:

```
node.example.org {
	reverse_proxy 127.0.0.1:8080
}
s3.example.org {
	reverse_proxy 127.0.0.1:9000
}
```

```sh
ORIGIN=https://node.example.org
S3_PUBLIC_ENDPOINT=https://s3.example.org
TRUSTED_PROXY=127.0.0.1
PORT=8080
```

### On a private network

With [Tailscale](https://tailscale.com/kb/1242/tailscale-serve), `tailscale serve` is the simple way to get HTTPS without opening anything to the internet. Every worker and every browser must be on the same tailnet, with HTTPS certificates enabled for it.

```sh
tailscale serve --bg --https=443 http://127.0.0.1:8080
tailscale serve --bg --https=8443 http://127.0.0.1:9000
```

```sh
ORIGIN=https://<machine>.<tailnet>.ts.net
S3_PUBLIC_ENDPOINT=https://<machine>.<tailnet>.ts.net:8443
TRUSTED_PROXY=127.0.0.1
PORT=8080
```

## Development

Requires the Node version in `.node-version` and pnpm, which the first two lines under [First start](#first-start) get in the pinned version.

```sh
pnpm install
pnpm check        # everything CI runs
pnpm fix          # apply formatting, lint fixes and import sorting
```

| Command | Checks |
|---|---|
| `pnpm lint` | Biome: formatting, lint rules, import order, no Effect 3 imports |
| `pnpm boundaries` | Workspace dependency rules derived from the spec (`tools/boundaries.mjs`) |
| `pnpm typecheck` | TypeScript 7, strict, per project (Nx-cached) |
| `pnpm test` | Vitest per project (Nx-cached) |
| `pnpm e2e` | Tests in `test-e2e/`. `tools/e2e` starts and removes its own compose stack (project `e2e`, ports 55433 and 58083; override with `SCHWARTZ_STACK`, `SCHWARTZ_PG_PORT`, `SCHWARTZ_S3_PORT`) and runs the real coordinator and worker (browser tests need Chromium: set `CHROMIUM`, or `playwright-core install chromium`; `join-linux` needs Docker and network, and `join-macos` runs only on a Mac); other projects' e2e tests need `docker compose up -d --wait` first |
| `pnpm smoke <model.gguf>` | The first real run (needs `RUNTIME_DIR` and `SCHWARTZ_ALLOW_MODEL_RUN=1`; refuses while any llama-server, oMLX server or `main.ts run` process is running). Crashes the worker after 2 of 6 executions and requires the restart to keep its ticket |
| `REVIEW_DIR=/tmp/review pnpm e2e` | Also records, for judging a change by looking: `videos.html`, `traces/`, `screenshots.html`, `transcript/join-transcript.md` (and `logs/` for failed tests). Needs Playwright's ffmpeg (`playwright-core install ffmpeg`); without it the video is skipped with a message. `REVIEW_DIR=/tmp/review pnpm demo` adds `demo.md`. CI uploads these |
| `pnpm demo` | One job through the same harness; prints the receipt and usage record |

## Layout

See SPEC §9.3. In short: `apps/` ships to other people's machines or browsers, `services/` is what the owner deploys and `packages/` is shared code. Only `packages/*` may be depended on.
