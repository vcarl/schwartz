# Worker reference

Everything that [adding a machine](JOIN.md) leaves out. Look things up here; there is no need to read it through.

## Other systems

The steps are those of [JOIN.md](JOIN.md), with these differences.

| | Linux with NVIDIA | Linux on CPU | Windows (WSL2) | Mac |
|---|---|---|---|---|
| Processor | x64 | x64 or arm64 | x64 | Apple silicon |
| System | A distribution still in standard support | The same | Windows 11 or a supported Windows 10, with WSL2 | macOS 13.3 or newer |
| Software | Git, Docker or Podman, NVIDIA driver, [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html) | Git, Docker or Podman | An Ubuntu distribution, set up as Linux; the NVIDIA driver goes on Windows, not inside WSL | Git, and Node.js, at least the version in `.node-version` |

- **NVIDIA driver:** 525.60.13 is the minimum. Install 570.124.06 or newer if you can: some GPUs need it.
- **Memory:** a model has to fit in your GPUs' memory together, or in the machine's memory without a GPU. On a Mac the GPU can use most, not all, of the machine's memory.
- **Disk:** about 1 GB for a CPU install and 6 GB for an NVIDIA one, plus your models (often 5 to 50 GB each) and 3 GB to spare.
- **Clock:** synchronized. Every current system does this by default.

A virtual machine works too, with its GPUs passed through.

On a Mac, `install.sh` downloads a small llama.cpp build and runs from this checkout, so keep the directory where it is. On Linux with an NVIDIA GPU it downloads about 840 MB of llama.cpp and CUDA.

**Without an NVIDIA GPU,** leave out the driver and the Container Toolkit. Everything else is the same.

**On a Mac,** Git comes with `xcode-select --install`, and Node.js with `brew install node`. There is no Docker and no container.

**On Fedora and others with `dnf`,** `sudo dnf install git podman` is enough: Podman needs no group and no restart. For its GPU access, follow the Container Toolkit's part about CDI.

A Mac and every Linux machine join as *unattested*: the node takes your word for what the machine runs. A job may require an attested machine; these do not get those.

### Before you join from WSL2

- WSL2 gets half of the machine's memory. To change that, set `memory=` under `[wsl2]` in `%UserProfile%\.wslconfig` and run `wsl --shutdown`. Do it before joining: a machine whose hardware changes has to join again.
- Check that `systemctl is-system-running` answers `running` or `degraded`. If it does not, put `systemd=true` under `[boot]` in `/etc/wsl.conf` and run `wsl --shutdown` in Windows.

### Keep WSL2 running

Windows shuts WSL2 down when nothing uses it. In an administrator PowerShell, make a task that keeps it up from each login (use your distribution's name from `wsl -l`), then turn off sleep in Windows' power settings:

```powershell
schtasks /create /tn schwartz-wsl /sc onlogon /tr "wsl.exe -d Ubuntu --exec sleep infinity"
```

### The service

`schwartz-worker service install` makes a systemd service of your user, `~/.config/systemd/user/schwartz-worker.service`, and lets it start without a login. On a Mac it makes `~/Library/LaunchAgents/schwartz-worker.plist`. There the worker runs while you are logged in, and keeps the Mac awake; a laptop with its lid closed still sleeps.

```sh
schwartz-worker service status     # whether it runs, and how to see its log
schwartz-worker service install    # also starts it again
schwartz-worker service remove
```

After a crash or a power cut the worker starts again, and continues the job it had if it is back within about a minute. To watch it in a terminal instead, remove the service and use `schwartz-worker run`; Ctrl-C stops it, and gives back the job it was working on.

"Services of this user may not use Docker yet" means that Linux still has the groups from before you were added to `docker`. The terminal may be ahead of it. A restart of the machine cures it, or of WSL2 with `wsl --shutdown`.

## The owner's line

```sh
git clone -n https://node.example.org/schwartz.git schwartz && cd ./schwartz && test $(git rev-parse FULL_COMMIT_ID) = FULL_COMMIT_ID && git reset -q FULL_COMMIT_ID --hard && sh apps/worker/install.sh --release-key=OWNERS_KEY
```

- **`-n`** fetches the code without putting any of it on your disk as files. **`test`** makes sure that git takes the id for an id: a hostile node could give a branch that very name. **`git reset`** then takes the one commit with that id, which `git checkout` would not do for sure. Git computes the id from everything the commit holds, so no other code can have it. The rest of the line runs only if all of that worked.
- **`--release-key=`** is the public half of the owner's release key, which signs updates. Installing pins it on your machine, unless one is pinned already. Without it, `join` shows twelve words to compare with the owner.
- **"neither a complete release key":** the line was cut off or changed on the way, often by a chat program that broke it in two. Nothing was installed. Copy it again, or ask the owner to send it again, as code or as a file. This message comes from the owner's code, so what git fetched is right, and in the directory `schwartz` you need only the last part, from `sh apps/worker/install.sh` on. If you see no message of the installer, use the whole line again, in a new directory.
- **It ends with a warning that a name `is ambiguous`:** the node did just that. Do not go on, and tell the owner.
- **`Could not parse object`:** the node does not have that commit. Nothing was run. Ask the owner; delete the `schwartz` directory before you try again.
- **`already exists`:** there is a directory `schwartz` here. If the line got as far as `install.sh` before, go on with the command that it printed. Otherwise use the line in another directory.
- **`not found`:** the node hosts no code of its own. Its owner sends a line with another address. No site is proof of what it sends you, however well known; the id is.
- **If you do not know the owner well,** use the line without its last part, from the last `&&` on, read the code, then run that last part.
- **If the owner can only tell you,** they read out the first 20 characters of the id:

```sh
git clone -n https://node.example.org/schwartz.git schwartz && cd ./schwartz && git rev-parse --short=20 HEAD
```

**Compare all 20 characters** with the owner's. Only if they are the same: `git reset -q --hard && sh apps/worker/install.sh`. `join` then shows twelve words of the update key to compare, too. Fewer characters would not do: whoever took over the node could make other code that has the same first 10.

Instead of `schwartz-worker join`, you can paste the console's whole command into the terminal. `join` is safer: it reads the command as data, and a page can put more into your clipboard than it shows. In the terminal, all of that would run.

## Models

```sh
schwartz-worker model list                  # what this machine could run, with download sizes
schwartz-worker model choose                # asks for one; or name it, or the start of its digest
schwartz-worker model drop <name>           # forgets a model and deletes its files
schwartz-worker weights pull                # downloads chosen models now, and shows the progress
```

Choose only models that fit in memory. A stopped download continues where it was. If you skip `weights pull`, the running worker downloads chosen models while it has no job.

If you already have a model's file, `schwartz-worker weights add <file>` uses it instead of downloading: linked on a Mac, copied into the worker's volume on Linux. For a model in several files, name the first.

Stop the worker before you drop a model that it is using.

## Updates

The node's owner signs each new version of the worker with a key that the node itself does not have. This machine takes nothing else, and by default nothing that you have not approved.

```sh
schwartz-worker update                  # what this machine runs, and what waits
schwartz-worker update show             # what the update changes: every commit and every line
schwartz-worker update approve <id>     # install it after the current job
```

- **You are told** in the worker's log and in the console, beside the machine. None of the update's code runs before you approve it: `show` only fetches it, checks it and prints it.
- **If you wait,** the machine keeps the version it has and keeps getting jobs. If the node one day stops accepting that version, the machine gets no work until you approve. Nothing is ever installed for that reason alone.
- **Installing** builds the new version beside the old one, on Linux in a container, then tries it. If it does not come up within 5 minutes, or its build fails, everything goes back to how it was, the worker's settings and key included, and `schwartz-worker update` says so. Stopping the worker or the machine while it tries an update also undoes it and marks it as failed: approve it again. The service starts the worker again; without one, start `schwartz-worker run` again yourself.
- **Your own machines:** if you run the node too, `schwartz-worker update mode automatic` installs signed updates without asking, between two jobs. It still asks about one that does not contain what the machine runs, because it goes back or comes from a fork. Then whoever holds the release key can run anything in the worker's container, and nothing outside it. A Mac has no container and so no automatic mode. `update mode approve` goes back, and gives up an update that is just being installed. The node cannot change this setting.
- **Another key:** if the owner changes the release key, they send you the new one. Run `schwartz-worker update trust <key>`, and compare the words it shows. An update that is just being installed under the old key is given up. Take a key only from the owner, by phone or message, **never from the console**: whoever takes over the node can write anything there. A machine that joined before the node offered updates needs this once too.

- **"Update by hand this time":** the update needs a newer `schwartz-worker` command, or a newer image under it, and no update can change those on Linux. Ask the owner for their line, and [update by hand](#pause-stop-leave).

What to look for in `show`: it starts with what the worker runs; the rest, such as the node and the documents, comes after.

- **On Linux** none of it runs outside the worker's container, neither while it installs nor later. `apps/worker/install.sh`, `launcher.sh` and `Dockerfile` do nothing in an update. They count when you install by hand.
- **On a Mac** it has your user's rights, and `apps/worker/install.sh` and `launcher.sh` run while it installs.
- `pnpm-lock.yaml` and `apps/worker/image/` name, by hash, what is downloaded. A change that removes a hash deserves a question.

## Your home network

On Linux the worker reaches the internet and nothing in your own network, but for the addresses you allow. If the node is at a private address, as with Tailscale or on your own network, `join` allows that one and says so.

```sh
schwartz-worker network                     # the private addresses it may reach
schwartz-worker network allow 192.168.1.20  # one more, with all of its ports
schwartz-worker network forbid 192.168.1.20
```

- **You need this** if the node's storage is at another private address. The worker's log then names the address that it was refused. Allow it only if you know that it is the node or its storage: a hacked node could name your router.
- **How it works:** a small container, `schwartz-worker-guard`, owns the worker's network and filters what leaves it. Your firewall is not touched. The worker does not start without it, and ends with it.
- **If the node moves,** its owner sends you the new address: `schwartz-worker node https://node.example.org`. **Take it only from the owner, by phone or message.** The command checks that this machine's node answers there, but someone in between could pass that answer on. They could then offer you model files of their own, and hide updates. Nothing else changes. A private address is then allowed by itself, and the old one is forbidden again. Run it with the same address if only the private address behind the name has changed.
- **After you join another node,** the old node's private address is forbidden, too. Addresses that you allowed yourself stay, and so does that of a node you joined before the worker wrote it down: see `schwartz-worker network`.
- **All ports** of an allowed address are open to the worker. If the node runs on a machine with other services, protect those with a password or that machine's firewall.
- **It does not cover** your router under your home's public address, nor devices that have a public IPv4 address of their own. Set a good password on the router. The worker uses no IPv6.
- **On a Mac** there is no such guard.

## Pause, stop, leave

- **Pause:** press **Drain** for the machine in the console. It finishes its job and gets no new one until you resume it.
- **Stop:** `schwartz-worker service remove`. A job in progress goes to another machine, so drain first if you can wait.
- **Go back from a version that does not work:** one that fails its trial is undone by itself. If one was kept and works badly, ask the owner for a line that installs another version, and update by hand as below. The machine stays the same machine.
- **Go back from a version that you do not trust:** it could copy the key that signs this machine's results, so installing over it is not enough.
  1. Press **Revoke** for the machine in the console.
  2. `schwartz-worker uninstall`, and answer `yes`. That deletes the key, the models and all that the version could have left.
  3. Install with a line from an owner you trust, by phone or message, and [join](JOIN.md) again. If their release key may be stolen, the line must hold a new one.

  Until then, type no password that a worker command asks for: the worker never needs one. Only `service install` may ask for yours, through `sudo`.
- **Update by hand:** when `update show` or the log says so, and once for a Linux worker whose updates still replaced the `schwartz-worker` command. Use the [owner's line](#the-owners-line) in a new directory, then run `schwartz-worker service install`. The machine keeps its identity, its settings and its models. If your node is at a private address and the machine joined before the [guard](#your-home-network) existed, allow that address too: `schwartz-worker network allow <address>`. If the installer says that this machine trusts another release key, stop, and ask the owner by phone or message which key is theirs.
  If `doctor` or the worker then says that a model was chosen in an older format, choose it again with `schwartz-worker model choose`. Its files stay, so nothing is downloaded again. If it says that the node does not know this version of the worker, the node has to be updated first; tell its owner.
- **Changed hardware:** a machine whose processor, memory or GPUs changed must join again, with `schwartz-worker join`. Its models stay.
- **Leave:** press **Revoke** for the machine in the console, then:

```sh
schwartz-worker uninstall
```

It removes the service, the program and all its versions. It asks whether to delete the machine's identity and its models too: say `yes` when you leave for good, and Enter if you want to install again and go on as the same machine. It leaves alone what it did not make: Docker, the image it was built on, the cache of the build, and the directory with the code. It names them.

## What the worker can and cannot do

- **It runs models, not other people's code.** A job is text for a model. What the model writes is sent back and never run on your machine.
- **What it touches:** on Linux, a container without privileges that can write only to its own volume, reaches nothing in your [home network](#your-home-network) that you did not allow, and sees a file of yours only when you name it to `weights add`, `model add` or `inspect`. On a Mac it is an ordinary program of your user, so it could read what you can; it reads its own checkout and data directory.
- **Model files are the main risk.** The node's owner chooses which model files are offered, and llama.cpp, a large C++ program, reads them. A malicious file could exploit a bug in it. The digest proves only that you got the file the owner chose. On Linux an attack would start inside the container, which has no privileges but does have your GPUs, the machine's key and a connection to the internet. On a Mac it would run with your user's rights and could read your files. Join only a node whose owner you trust that far, or give the worker a machine or a user account of its own.
- **Where it connects:** to the node, to the node's storage and to the sources of your models, over HTTPS. If the node is on the internet, the worker refuses addresses inside your own network, and on Linux a filter outside its reach does too.
- **What it downloads:** only models you chose, over HTTPS, each checked against the digest the node published. The node's owner picks which models are offered.
- **What the node learns:** your IP address, the machine's processor, memory, GPUs and system version, which models it holds, how fast it is, and every answer it gives. Never your host name, user name or files: the worker refuses to send a result that contains them.
- **What may become public:** nothing is published yet. Later, the node will publish its log of machines: your handle, and for each machine a short id and its hardware. Someone could recognize you from those together.
- **What you can see:** every prompt and answer that passes through. The node does not grade: whoever asked for the job judges the answers, elsewhere. Do not change them: every result is signed by your machine and tied to your account, and later the node may run samples again elsewhere.
- **What the node cannot do:** log in to your machine, run commands on it, read its files or change its code, as long as the line you installed with came from the owner and not from the node, and you gave the console's command to `join` and not to the terminal. It can offer an update that the owner signed, and it can stop giving the machine work.
- **What the node's owner can do:** write the next version of the worker. On Linux that stays inside the worker's container. On a Mac it has your user's rights, and so has any version that you install by hand, which on Linux with Docker is as good as root. That is why you read an update before you approve it. A stolen release key is as good as the owner.

## When something is wrong

Run `schwartz-worker doctor` first. It checks everything a job needs and names each fix.

| Message | What to do |
|---|---|
| The service ended with status 137, and the log says no more | The network filter ended, and the worker with it, so that it never runs without one. That is normal when Docker starts again. The service starts both within seconds. If it happens over and over, look at Docker's own log. A machine that ran out of memory can cause the same status. |
| `another worker is running with this WORKER_HOME` | The service is running. For `run` by hand, remove it first: `schwartz-worker service remove`. |
| `The node offers this machine no model` | Tell the owner what the message says about your build: its name and digest. They know the command that registers it, once for all machines like yours. |
| `the hardware or the runtime's backend changed` | Join again, as above. If you changed nothing, a GPU is missing: `nvidia-smi` shows whether the driver sees it. |
| `model spec ... withdrawn` | The model did not load, and the line says why. It is tried again later by itself. Out of memory is the usual reason: drop the model or close other programs. |
| `these models get no work here` | The lines below it name each model and what to do. `doctor` lists the same. |
| `The node refuses our requests (bad-signature). Update the worker` | The node was updated and this worker was not. `schwartz-worker update` shows what waits. |
| `update ... was not installed on this machine` | The log above it says why. If it was stopped, or did not build or start, `update show` and `update approve <id>` try it again. If the worker's data could not be copied, the log says how to begin again. If the update holds links or submodules, only the owner can help: tell them. |
| `signed with another release key`, `signature is wrong` or `older than` | The node offers something this machine will not take, and it keeps the version it has. Ask the owner, by phone or message, what happened. |
| `The node gives this machine no jobs for ...` | The last jobs for that model all failed here, so the node waits, longer each time. The worker's log says how each ended. Once the cause is fixed, press **Resume** in the console. Other models go on. |
| `What is offered as an update has an odd form` | It is not used. Tell the owner. |
| An update that you no longer trust runs | Go back from [a version that you do not trust](#pause-stop-leave). |
| `This machine has not joined a node since its schwartz-worker command was installed` | Run `schwartz-worker join` with a new command from the console. It stays the same machine. |
| `The guard that keeps the worker out of your home network does not work` | The lines above it say why. Restarting Docker, or the machine, often helps. If `nft` complains, the system's kernel may lack nftables; tell the owner. |
| `..., a private address, and this machine does not let the worker into private networks` | See [Your home network](#your-home-network). |
| No jobs for a long time | Run `doctor`: it names every chosen model that cannot get work here, and why. In the console the machine should be `online`; it turns `offline` when the node has not heard from it for 90 seconds. If both are fine, there is no work for your models right now. |
