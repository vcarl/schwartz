# Run a node

A node is the coordinator, the verifier, Postgres, an S3-compatible store and a git repository with the code it runs. Operators join it with their machines, and you give those machines work.

It is an early prototype. You need a machine that stays on, with Docker, Git and the Node.js version in [`.node-version`](../.node-version). **Docker is not optional:** the verifier runs code that models wrote, and only ever in a container. The commands are for bash or zsh.

1. [First start](#first-start), on one machine, for yourself.
2. [Let others reach it](#let-others-reach-it) over HTTPS.
3. [Make a release key](#release-to-workers) on another computer, and release the code that workers run.
4. [Invite operators](#what-to-tell-operators), and [give them work](#models-and-jobs).
5. [Back up](#back-up).

## First start

Begin in a clone of this repository or a fork, with code that you have read or otherwise decided to trust. Nothing checks this first copy for you.

**Settings.** This makes a directory for all that the node keeps outside Docker, and a file in it with the settings and two new passwords:

```sh
mkdir -m 700 ~/schwartz-node &&
db=$(openssl rand -hex 24) s3=$(openssl rand -hex 24) &&
cat > ~/schwartz-node/settings <<END
export POSTGRES_PASSWORD=$db
export DATABASE_URL=postgres://schwartz:$db@127.0.0.1:5432/schwartz
export S3_ENDPOINT=http://127.0.0.1:9000
export S3_BUCKET=schwartz
export S3_ACCESS_KEY_ID=schwartz
export S3_SECRET_ACCESS_KEY=$s3
export COORDINATOR_KEY_FILE=\$HOME/schwartz-node/coordinator.key
export REPOSITORY_DIR=\$HOME/schwartz-node/repository.git
export CONSOLE_DIR=apps/console/dist
export PORT=8080
END
```

**Storage.** Postgres and the object store, each with a named volume, which outlives its container. Do not use this repository's `compose.yaml`: it is for tests, and keeps everything in memory.

```sh
. ~/schwartz-node/settings
docker run -d --name schwartz-postgres --restart unless-stopped \
  -p 127.0.0.1:5432:5432 -v schwartz-postgres:/var/lib/postgresql \
  -e POSTGRES_USER=schwartz -e POSTGRES_PASSWORD \
  postgres:18.1@sha256:1090bc3a8ccfb0b55f78a494d76f8d603434f7e4553543d6e807bc7bd6bbd17f
docker run -d --name schwartz-s3 --restart unless-stopped \
  -p 127.0.0.1:9000:80 -v schwartz-s3:/data \
  -e S3PROXY_IDENTITY="$S3_ACCESS_KEY_ID" -e S3PROXY_CREDENTIAL="$S3_SECRET_ACCESS_KEY" \
  andrewgaul/s3proxy:4.3.0@sha256:5158d3f0ffb7412b44017819219e2b261bfad2ea2e94d845ce6306a40a30fc1b
until docker exec schwartz-postgres pg_isready -q -h 127.0.0.1 -U schwartz; do sleep 1; done
until curl -fs http://127.0.0.1:9000/healthz > /dev/null; do sleep 1; done
```

Another Postgres or S3-compatible store will do too: put its address in the settings. **Not Amazon S3:** the node signs its requests for the region `auto`, as Cloudflare R2 wants it, and Amazon refuses that.

**The node.** The first two lines get pnpm, checked against the hash that this repository pins.

```sh
npm ci --prefix apps/worker/image/pnpm
export PATH="$PWD/apps/worker/image/pnpm/node_modules/.bin:$PATH"
pnpm install
pnpm --filter @schwartz/console build
node services/coordinator/src/main.ts keygen
node services/coordinator/src/main.ts migrate
node services/coordinator/src/main.ts repository create .    # the node's own copy of this code
```

**Start it.** Each line in a terminal of its own, in this directory, after `. ~/schwartz-node/settings`:

```sh
node services/coordinator/src/main.ts serve                  # the coordinator, with the console
node services/verifier/src/main.ts run                       # the verifier: without it nothing is graded
node services/coordinator/src/main.ts invite --role owner    # prints a link: open it and sign up
```

For a node that is to last, let a service manager run the first two and start them again when they end. Both need the settings, `git` and `docker` on their `PATH`, and this directory.

## Let others reach it

The coordinator speaks plain HTTP on one local port, for the console, the workers and git alike. An HTTPS proxy goes in front of it, and in front of the store, from which workers fetch and to which they upload. Add this to `~/schwartz-node/settings`, with your own names, and start both services again:

```sh
export ORIGIN=https://node.example.org
export S3_PUBLIC_ENDPOINT=https://s3.example.org
export TRUSTED_PROXY=127.0.0.1
```

Settle on `ORIGIN` before people sign up: passkeys are bound to its host name. If you signed up at `localhost`, use `invite --for <your handle>` to add a passkey for the new address.

**On the internet,** [Caddy](https://caddyserver.com) gets the certificates and needs only this:

```
node.example.org {
	reverse_proxy 127.0.0.1:8080
}
s3.example.org {
	reverse_proxy 127.0.0.1:9000
}
```

Any other proxy must put the client's address last in `X-Forwarded-For`, pass on the `Host` header, which signed storage addresses depend on, and not buffer `/v1/console/events`. For pushes to the node's repository it must allow a request of up to 512 MiB, or as large as your history is (nginx stops at 1 MB unless `client_max_body_size` says more).

**On a private network,** [Tailscale](https://tailscale.com/kb/1242/tailscale-serve) gives you HTTPS without opening anything to the internet. Every worker and every browser must be on the same tailnet, with HTTPS certificates enabled for it. Then `ORIGIN` is `https://<machine>.<tailnet>.ts.net` and `S3_PUBLIC_ENDPOINT` the same with `:8443`.

```sh
tailscale serve --bg --https=443 http://127.0.0.1:8080
tailscale serve --bg --https=8443 http://127.0.0.1:9000
```

## Release to workers

Workers run what you **release**: a commit signed with a key that the node does not have. Pushing code changes no worker. Why it works this way, and what it protects against, is in [SPEC §4.16](SPEC.md#416-worker-updates).

**Do all of this on another computer, never on the node,** in your own copy of the code. It needs the Node.js version in `.node-version`.

Once, on the node, make the push token. It is printed once, so keep it in your password manager:

```sh
node services/coordinator/src/main.ts repository token
```

Once, in your copy:

```sh
npm ci --prefix apps/worker/image/pnpm
export PATH="$PWD/apps/worker/image/pnpm/node_modules/.bin:$PATH"
pnpm install
git remote add node https://owner@node.example.org/schwartz.git
node tools/update/src/main.ts keygen ~/schwartz-release.key
```

The last line prints the public key and its twelve words. On the node, add `export RELEASE_KEY=<the public key>` to the settings and start `serve` again. Never paste the key itself into anything but your password manager, the console included. With 1Password, store the file under the title that the command below reads, and delete it:

```sh
op document create ~/schwartz-release.key --title "schwartz release key" &&
rm ~/schwartz-release.key
```

With another password manager, copy the whole file, all its lines, into a secure note, and then delete it.

**For each release,** check out what workers should run. If it changes the node too, [update that](#update-the-node) first. Then:

```sh
op document get "schwartz release key" | node tools/update/src/main.ts release node --key -
```

That is for 1Password. With another password manager, copy the note and put `pbpaste` (Mac) or `powershell.exe -NoProfile -Command Get-Clipboard` (WSL2) in place of `op ...`, with clipboard history and sync off, and clear the clipboard afterwards.

It asks for the push token, pushes the commit to `main` if it is not there yet, and fails if the node does not offer the result. Then:

- A plain `git clone` from the node gets this commit until the next release. `commitToCompare` is its first 20 characters.
- Workers ask every 10 minutes. Operators approve each update on their machine; the Machines page shows which ones wait, or undid one. On your own machines, `schwartz-worker update mode automatic` takes them unasked.
- New runtime builds in it need a [`runtime add`](#models-and-jobs) each.

**In your copy, never pull from the node** or run what others may have pushed there. Whatever you fetch, from anywhere, compare its full commit id with one you learned elsewhere, or read what changed, before you run anything, `pnpm install` included.

**To go back,** use `release node --key - <commit>`: every machine asks its operator first. To avoid that, `git revert` the change and release. To make machines retry an update that failed, release it again. To offer nothing, `git push node :refs/schwartz/release`.

**A lost or stolen release key:** make another, set it as `RELEASE_KEY`, restart `serve`, release with it, and send every operator the new public key: `schwartz-worker update trust <key>`. If it was stolen, tell them at once.

Anyone who can reach the node can clone its whole history: **push no commit that ever held a secret.** Tags are refused; use `git push --no-follow-tags node main` if you have set `push.followTags`. No push can rewrite `main`: to begin again with another history, stop `serve`, move `~/schwartz-node/repository.git` away and run `repository create` from a clone that has it.

## What to tell operators

Make an invite on the console's Owner page, or with `invite --role operator`. It works once, for 7 days. Send it with a link to [JOIN.md](JOIN.md) ([more detail](JOIN-REFERENCE.md)).

**Send these two yourself, by phone or message and not through the node.** They are all that protects a new operator if the node was taken over:

- **The commit:** `commitToCompare` of your last release. Before the first release, `git rev-parse --short=20 HEAD` in the copy that you made the node from.
- **The release key's twelve words,** from `keygen`. Before you have a release key there are none, and the machine needs the public key later, for `update trust`.

Also tell them what they take on: you choose which model files their machine loads and write the next version of its program. [TRUST.md](TRUST.md) says what that means.

## Models and jobs

### A build

Each platform's runtime has a digest, which `schwartz-worker doctor` prints on a machine. Register it, for the family that models name:

```sh
node services/coordinator/src/main.ts runtime add llamacpp <digest>
```

### A model

`modelspec.json` says what the model is. `schwartz-worker inspect <file.gguf>` prints its two digests.

```json
{
  "kind": "model-spec",
  "name": "example-1b-q4",
  "weightsDigests": ["1111111111111111111111111111111111111111111111111111111111111111"],
  "runtimeFamily": "llamacpp",
  "chatTemplateDigest": "2222222222222222222222222222222222222222222222222222222222222222",
  "sampling": { "temperature": 0, "topP": 1, "topK": 0, "minP": 0 },
  "systemPrompt": null,
  "contextSize": 8192
}
```

`sources.json` says where workers download it. It is not part of the model, so you can change it later: run `model add` again with the same spec.

```json
[
  {
    "digest": "1111111111111111111111111111111111111111111111111111111111111111",
    "size": 807694464,
    "url": "https://models.example.org/example-1b-q4.gguf"
  }
]
```

```sh
node services/coordinator/src/main.ts model add modelspec.json --sources sources.json
```

Operators then choose the model on their machine. It gets work only once a machine holds it.

### A job

A job asks one model a list of questions and grades the answers. `job.json`:

```json
{
  "requester": "owner",
  "requesterReference": "first-job",
  "workload": "eval",
  "purpose": "requested",
  "modelSpecDigest": "3333333333333333333333333333333333333333333333333333333333333333",
  "release": {
    "id": "2027.1-rc1",
    "itemSetDigest": "4444444444444444444444444444444444444444444444444444444444444444"
  },
  "requiresAttestation": "none",
  "samples": 2,
  "maxTokens": 1024,
  "terms": { "deadline": null, "serviceClass": "interruptible" },
  "items": [
    {
      "key": "arithmetic/sum",
      "input": {
        "kind": "input",
        "messages": [{ "role": "user", "content": "What is 17 + 25? End with 'Answer: ' and the number." }]
      },
      "scorer": { "kind": "exact-match", "expected": "42", "extract": "Answer:\\s*(\\d+)" }
    },
    {
      "key": "python/double",
      "input": {
        "kind": "input",
        "messages": [{ "role": "user", "content": "Write a Python function double(n) that returns 2 * n." }]
      },
      "scorer": { "kind": "code-exec", "language": "python", "testCode": "assert double(21) == 42" }
    }
  ]
}
```

| Field | Meaning |
|---|---|
| `requesterReference` | Your own name for the job. Adding the same one again changes nothing and returns the first job. |
| `modelSpecDigest` | What `model add` printed |
| `release` | A name such as `2027.1` or `2027.1-rc1`, and any SHA-256 that tells you which list of questions this was. The node only passes them on. |
| `samples` | How often each question is asked: up to 100 times, and 10,000 answers in one job |
| `maxTokens` | The most tokens for each answer, reasoning included. Below the model's `contextSize`. |
| `items` | Up to 2,000 questions, no two the same, each with a `key` of its own. `messages` may be a whole conversation that ends with `user`. |
| `scorer`, `exact-match` | Compares the answer with `expected`, or what the pattern `extract` last found in it. Optional: `ignoreCase` and `aliases`, other right answers. |
| `scorer`, `code-exec` | Runs the Python in the answer, then `testCode`, in a container without a network. Optional: `timeoutMs`, up to 30,000. |

Leave the other fields as they are. `deadline` and `serviceClass` are recorded, and change nothing yet.

```sh
node services/coordinator/src/main.ts job add job.json
node services/coordinator/src/main.ts job show <jobId>
```

If no machine can take the job, `job add` says why. `job show` and the console's Jobs page say it for as long as it waits.

## Commands

`node services/coordinator/src/main.ts <command>`, with the settings loaded. Each prints JSON; `--help` lists them.

| Command | What it does |
|---|---|
| `keygen` | Makes the node's signing key, once. That key is the node's identity. |
| `migrate` | Prepares the database and the bucket. Safe to repeat. |
| `serve` | Runs the coordinator |
| `invite --role owner` or `operator` | Prints a sign-up link: once, 7 days |
| `invite --for <handle>` | Prints a link that adds a passkey to an account. It is full access to it, for one hour: send it only to its holder. |
| `account reset <handle>` | Removes an account's passkeys and sessions, if one was lost or stolen. Its machines stay. |
| `revoke <workerId>` | Bars a machine's key for good. The job it holds goes back to the queue when its lease ends. |
| `enroll <request.json> --operator <handle>` | Enrolls a machine without the console. Nobody compares its words then. |
| `runtime add`, `model add`, `job add`, `job show` | [Above](#models-and-jobs) |
| `job requeue <jobId>` | Gives a job that was tried 5 times in vain 5 more tries |
| `usage <jobId>` | Prints who ran each try of a job, how much and how it ended |
| `repository create <from>` | Makes the node's repository from what is checked out in a clone |
| `repository token`, `repository revoke` | Makes a push token, which ends the one before; or ends it |

`node services/verifier/src/main.ts run` grades until it is stopped; with `--once`, until nothing is left.

**After a stolen passkey,** `account reset` lists the account's machines and the accounts it invited. Go through both with its holder, `revoke` and `reset` what nobody recognizes, then send a link from `invite --for`.

## Back up

Four things make the node: Postgres, the object store, which holds the results themselves, the repository, and the signing key. The last two are in `~/schwartz-node`. Run this in the directory that the node runs from, and not while you push to it. Each backup gets a new directory. Postgres goes first, so that every result it names is in the copy of the store.

```sh
backup=~/schwartz-backup/$(date +%Y-%m-%d-%H%M%S)
mkdir -p -m 700 ~/schwartz-backup &&
mkdir -m 700 "$backup" &&
docker exec schwartz-postgres pg_dump -U schwartz -Fc schwartz > "$backup/postgres.dump" &&
docker cp schwartz-s3:/data - > "$backup/store.tar" &&
cp -R ~/schwartz-node "$backup/node" &&
git rev-parse HEAD > "$backup/commit" &&
echo "Complete: $backup"
```

A backup that did not say `Complete` is none. Keep the copies on another machine, and private: they hold the node's key and passwords. The release key is not in them.

The node deletes one kind of object itself: an upload of a try that failed, after 7 days ([SPEC §5.5](SPEC.md#55-operations)).

### Restore

On a machine with Docker, Git and the Node.js version in `.node-version`, but without a `~/schwartz-node`, or containers or volumes called `schwartz-postgres` and `schwartz-s3`. **Do not run `keygen`, `migrate` or `repository create`:** the key, the tables and the repository come from the backup, and new ones would stand in their way.

First the node's directory, and its code at the commit that it ran. Put the backup's name in place of `BACKUP`:

```sh
backup=~/schwartz-backup/BACKUP
[ ! -e ~/schwartz-node ] &&
cp -R "$backup/node" ~/schwartz-node &&
git clone --no-checkout ~/schwartz-node/repository.git schwartz &&
cd schwartz &&
git checkout --detach "$(cat "$backup/commit")" &&
npm ci --prefix apps/worker/image/pnpm &&
export PATH="$PWD/apps/worker/image/pnpm/node_modules/.bin:$PATH" &&
pnpm install &&
pnpm --filter @schwartz/console build
```

Then the **Storage** step of [First start](#first-start), for two empty containers, and into them, in the same terminal:

```sh
docker exec -i schwartz-postgres pg_restore -U schwartz -d schwartz < "$backup/postgres.dump" &&
docker cp - schwartz-s3:/ < "$backup/store.tar"
```

Start both services as in [First start](#first-start). If the machine is a new one, set up the [proxy](#let-others-reach-it) there and point the node's names at it. Keep the names, or passkeys and workers no longer find the node. If you put absolute paths into `~/schwartz-node/settings`, check them.

## Update the node

[Back up](#back-up) first. In your own copy, with the new version checked out, `git push node HEAD:main` sends it and `git rev-parse HEAD` prints its full commit id. Stop both services. Then, in the directory that the node runs from, with the settings loaded and that id in place of `FULL_COMMIT_ID`:

```sh
git fetch "$REPOSITORY_DIR" main &&
git checkout --detach FULL_COMMIT_ID &&
npm ci --prefix apps/worker/image/pnpm &&
export PATH="$PWD/apps/worker/image/pnpm/node_modules/.bin:$PATH" &&
pnpm install &&
pnpm --filter @schwartz/console build &&
node services/coordinator/src/main.ts migrate
```

Never check out `main` itself: someone else may have added to it. Start both services again.

## Settings

| Setting | Used by | Meaning |
|---|---|---|
| `DATABASE_URL` | both | Postgres, `postgres://user:password@host/database` |
| `S3_ENDPOINT` | both | The store, as these services reach it |
| `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | both | The bucket, which `migrate` creates if it is missing, and its credentials |
| `S3_PUBLIC_ENDPOINT` | coordinator | The store as workers reach it. Default: `S3_ENDPOINT`. Must be https, except on localhost. |
| `COORDINATOR_KEY_FILE` | coordinator | The node's signing key, which `keygen` creates |
| `ORIGIN` | coordinator | The console's address, such as `https://node.example.org`. Default: `http://localhost:<PORT>`. Must be https, except on `localhost`. |
| `PUBLIC_URL` | coordinator | The coordinator as workers reach it. Default: `ORIGIN`. Must be https, except on localhost. |
| `TRUSTED_PROXY` | coordinator | The IP address your proxy connects from (`127.0.0.1` on the same machine), or `none`. Required when `ORIGIN` is https. The coordinator limits requests by address and shows you where a new machine is; only this proxy is believed about either. |
| `CONSOLE_DIR` | coordinator | The console's build, `apps/console/dist`. Without it only the API is served. |
| `RELEASE_KEY` | coordinator | The public half of your release key. The node offers only releases signed with it, and gives it to new workers. Without it, it does neither. |
| `REPOSITORY_DIR` | coordinator | The node's git repository. It cannot be a mounted volume itself, only a directory inside one. Without it the node hosts no code and offers no updates. |
| `HOST`, `PORT` | coordinator | Where to listen. Default: `127.0.0.1` and any free port, so set `PORT`. |
| `ACCEPT_SECONDS`, `LEASE_SECONDS`, `TICKET_SECONDS`, `RETRY_SECONDS` | coordinator | How long a worker has to accept a ticket (120), how long a lease lasts between heartbeats (60), how long a ticket lives (21600), and how long a worker is not offered a job it gave up (600) |
| `ALLOW_HTTP` | coordinator | `1` drops the https rule for `PUBLIC_URL` and `S3_PUBLIC_ENDPOINT`. For development only; it logs a warning at every start. |
