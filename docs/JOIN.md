# Join a node with your machine

You need an invite from the node's owner. Then one machine takes about 15 minutes, plus the time to download a model.

1. [Check the requirements](#requirements) and [install the worker](#install).
2. [Join](#join): paste one command, compare six words with the console.
   **Twice you compare something with the owner, by phone or message:** 20 characters of the code before you install it, and twelve words of the release key when you join. Only these two show that the node is not lying to you.
3. [Choose models](#choose-models) and [keep it running](#run-unattended).

The worker calls out over HTTPS and never listens for connections from outside, so there is nothing to open in your firewall or router.

## Requirements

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

### Before you join from WSL2

- WSL2 gets half of the machine's memory. To change that, set `memory=` under `[wsl2]` in `%UserProfile%\.wslconfig` and run `wsl --shutdown`. Do it before joining: a machine whose hardware changes has to join again.
- Check that `systemctl is-system-running` answers `running` or `degraded`. If it does not, put `systemd=true` under `[boot]` in `/etc/wsl.conf` and run `wsl --shutdown` in Windows.

## Install

The code comes from the node you join, which may run its own version. Put its address in the first line:

```sh
git clone https://node.example.org/schwartz.git
cd schwartz
git rev-parse --short=20 HEAD
```

**Before you go on, compare the 20 characters** that the last line prints with those the owner tells you, by phone or message. This is the one time that nothing checks the code for you: if the node was taken over, it could hand you anything. Git computes those characters from everything it received, so if all 20 are the same, you have the owner's code. If they differ, stop.

Git may say that you are in a "detached HEAD" state. That is fine: you got the version the owner released, and they have pushed newer code since. If the first line answers `not found`, the node hosts no code of its own: ask its owner where to clone from, and compare the 20 characters all the same. No site is proof of what it sends you, however well known.

If you do not know the owner well, also read the code first, or install a version you have read and let the node's [update](#updates) bring you to theirs. Then:

```sh
sh apps/worker/install.sh
```

This adds a `schwartz-worker` command to `~/.local/bin`. On Linux it builds a container image; with an NVIDIA GPU it downloads about 840 MB of llama.cpp and CUDA. On a Mac it downloads a small llama.cpp build and runs from this checkout, so keep the directory where it is.

If the script says that `~/.local/bin` is not on your PATH, add it and open a new terminal.

## Check

```sh
schwartz-worker doctor
```

Every line should say `ok` or `note`. Under each `WARNING` or `FAILURE` is what to do about it. A failure keeps the machine from joining; a warning does not.

On Linux with NVIDIA, the `gpu` line must name your GPUs. If it does not, `docker run --rm --gpus all ubuntu nvidia-smi` must work first; that is the Container Toolkit's own test.

## Join

1. Open your invite, choose a handle and create a passkey.
2. In the console, press **Add machine**. It shows a command that is good for 10 minutes and works once. Treat it like a password. **Paste it into a text editor first**, not into the terminal: what is copied can differ from what the page shows, and a hidden line break would run it at once. It is one line that starts with `schwartz-worker enroll` and then has only `--coordinator=`, `--coordinator-key=`, `--token=` and perhaps `--release-key=`, whose values hold nothing but letters, digits and `. : / - _`. If you see anything else in it, such as `$`, `;`, `|`, `&`, a quote or a bracket, do not run it: the node may have been taken over. Tell the owner.
3. Run it on the machine. It runs `doctor` first, then shows six words.
4. Compare them with the six words in the console. **Confirm only if they are the same, in the same order.** If they differ, someone else used your command: discard that machine and start again.

The command then says that the machine is enrolled, and to which account it belongs. If the node offers updates, it also shows twelve words: those of the owner's **release key**, which signs them. The key came from the node, so compare the words once with the owner, by phone or message. If they differ, the node may have been taken over: revoke the machine in the console, do not start the worker, and tell the owner. Before you go on, run `schwartz-worker update trust <key>` with the key that the owner gives you.

If the command stops earlier, it says why and what to do; running it again never does harm.

A Mac that joins this way is marked *unattested*, like every Linux machine. It means the node takes your word for what the machine runs. A job may require an attested machine; this one does not get those.

## Choose models

```sh
schwartz-worker model list                  # what this machine could run, with download sizes
schwartz-worker model choose <name>         # or the start of its digest
schwartz-worker weights pull                # download now, and watch the progress
```

Choose only models that fit in memory. A stopped download continues where it was. If you skip `weights pull`, the running worker downloads chosen models while it has no job.

If you already have a model's file, `schwartz-worker weights add <file>` uses it instead of downloading: linked on a Mac, copied into the worker's volume on Linux. For a model in several files, name the first.

`schwartz-worker model drop <name>` forgets a model and deletes its files. Stop the worker first if it is using that model.

## Run unattended

Try `schwartz-worker run` in a terminal first. Ctrl-C stops it, and gives back the job it was working on.

### Linux and WSL2

Create `~/.config/systemd/user/schwartz-worker.service`:

```ini
[Unit]
Description=schwartz worker

[Service]
ExecStart=%h/.local/bin/schwartz-worker run
Restart=always
RestartSec=10
TimeoutStopSec=60

[Install]
WantedBy=default.target
```

```sh
systemctl --user daemon-reload
systemctl --user enable --now schwartz-worker
sudo loginctl enable-linger "$USER"         # start at boot, without a login
journalctl --user -u schwartz-worker -f     # what it is doing
```

Windows shuts WSL2 down when nothing uses it. In an administrator PowerShell, make a task that keeps it up from each login (use your distribution's name from `wsl -l`), then turn off sleep in Windows' power settings:

```powershell
schtasks /create /tn schwartz-wsl /sc onlogon /tr "wsl.exe -d Ubuntu --exec sleep infinity"
```

### Mac

Create `~/Library/LaunchAgents/schwartz-worker.plist`, with your home directory in the three places that say `HOME_DIRECTORY`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>schwartz-worker</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/bin/caffeinate</string>
    <string>-i</string>
    <string>HOME_DIRECTORY/.local/bin/schwartz-worker</string>
    <string>run</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>ExitTimeOut</key><integer>60</integer>
  <key>StandardOutPath</key><string>HOME_DIRECTORY/Library/Logs/schwartz-worker.log</string>
  <key>StandardErrorPath</key><string>HOME_DIRECTORY/Library/Logs/schwartz-worker.log</string>
</dict>
</plist>
```

```sh
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/schwartz-worker.plist
tail -f ~/Library/Logs/schwartz-worker.log
```

It runs while you are logged in. `caffeinate` keeps the Mac awake; a laptop with its lid closed still sleeps.

After a crash or a power cut the worker starts again, and continues the job it had if it is back within about a minute.

## Updates

The node's owner signs each new version of the worker with a key that the node itself does not have. This machine takes nothing else, and by default nothing that you have not approved.

```sh
schwartz-worker update                  # what this machine runs, and what waits
schwartz-worker update show             # what the update changes: every commit and every line
schwartz-worker update approve <id>     # install it after the current job
```

- **You are told** in the worker's log and in the console, beside the machine. None of the update's code runs before you approve it: `show` only fetches it, checks it and prints it.
- **If you wait,** the machine keeps the version it has and keeps getting jobs. If the node one day stops accepting that version, the machine gets no work until you approve. Nothing is ever installed for that reason alone.
- **Installing** builds the new version beside the old one, then tries it. If it does not come up within 5 minutes, or its build fails, everything goes back to how it was, the worker's settings and key included, and `schwartz-worker update` says so. Stopping the worker or the machine while it tries an update also undoes it and marks it as failed: approve it again. Your service starts the worker again, as set up above; without a service, start `schwartz-worker run` again yourself.
- **Your own machines:** if you run the node too, `schwartz-worker update mode automatic` installs signed updates without asking, between two jobs. It still asks about one that does not contain what the machine runs, because it goes back or comes from a fork. Then whoever holds the release key can run anything on the machine with your rights. `update mode approve` goes back, and gives up an update that is just being installed. The node cannot change this setting.
- **Another key:** if the owner changes the release key, they send you the new one. Run `schwartz-worker update trust <key>`, and compare the words it shows. An update that is just being installed under the old key is given up. Take a key only from the owner, by phone or message, **never from the console**: whoever takes over the node can write anything there. A machine that joined before the node offered updates needs this once too.

What to look for in `show`: `apps/worker/install.sh`, `apps/worker/launcher.sh` and `apps/worker/Dockerfile` run on your machine while it installs. `pnpm-lock.yaml`, `apps/worker/image/` and the `FROM` line name, by hash, what they download. A change that removes a hash deserves a question.

## Pause, stop, leave

- **Pause:** press **Drain** for the machine in the console. It finishes its job and gets no new one until you resume it.
- **Stop:** `systemctl --user stop schwartz-worker`, or on a Mac `launchctl bootout gui/$(id -u)/schwartz-worker`. A job in progress goes to another machine, so drain first if you can wait.
- **Update by hand:** only a worker from before [updates](#updates) needs this. Get the code as under [Install](#install) into a new directory, **compare its 20 characters with the owner's**, run `sh apps/worker/install.sh` there, then `systemctl --user restart schwartz-worker`, or on a Mac `launchctl kickstart -k gui/$(id -u)/schwartz-worker`. Then run `schwartz-worker update trust <key>` with the key the node's owner sends you.
  If `doctor` or the worker then says that a model was chosen in an older format, choose it again: `schwartz-worker model list`, then `schwartz-worker model choose <name>`. Its files stay, so nothing is downloaded again. If it says that the node does not know this version of the worker, the node has to be updated first; tell its owner.
- **Changed hardware:** a machine whose processor, memory or GPUs changed must join again. Press **Add machine** and run the new command. Its models stay.
- **Leave:** revoke the machine in the console and stop the service. Then delete the service file, `~/.local/bin/schwartz-worker`, this checkout, `~/.local/share/schwartz-worker` and, on Linux, the data and the program: `docker volume rm schwartz-worker` and `docker image rm $(docker images --format '{{.Repository}}:{{.Tag}}' schwartz-worker)` (or `podman`). Models go with the data.

## What the worker can and cannot do

- **It runs models, not other people's code.** A job is text for a model. What the model writes is sent back and never run on your machine.
- **What it touches:** on Linux, a container without privileges that can write only to its own volume, and sees a file of yours only when you name it to `weights add`, `model add` or `inspect`. On a Mac it is an ordinary program of your user, so it could read what you can; it reads its own checkout and data directory.
- **Model files are the main risk.** The node's owner chooses which model files are offered, and llama.cpp, a large C++ program, reads them. A malicious file could exploit a bug in it. The digest proves only that you got the file the owner chose. On Linux an attack would start inside the container, which has no privileges but does have a network connection and your GPUs. On a Mac it would run with your user's rights and could read your files. Join only a node whose owner you trust that far, or give the worker a machine or a user account of its own.
- **Where it connects:** to the node, to the node's storage and to the sources of your models, over HTTPS. If the node is on the internet, the worker refuses addresses inside your own network.
- **What it downloads:** only models you chose, over HTTPS, each checked against the digest the node published. The node's owner picks which models are offered.
- **What the node learns:** your IP address, the machine's processor, memory, GPUs and system version, which models it holds, how fast it is, and every answer it gives. Never your host name, user name or files: the worker refuses to send a result that contains them.
- **What may become public:** nothing is published yet. Later, the node will publish its log of machines: your handle, and for each machine a short id and its hardware. Someone could recognize you from those together.
- **What you can see:** every prompt and answer that passes through. You are not told which answers are right. Do not change them: every result is signed by your machine and tied to your account, and the node may run samples again elsewhere.
- **What the node cannot do:** log in to your machine, run commands on it, read its files or change its code, as long as you compare the 20 characters of the code and the twelve words of the key when you join. It can offer an update that the owner signed, and it can stop giving the machine work.
- **What the node's owner can do:** write the next version of the worker. It installs with your user's rights, and on Linux as someone who may use Docker, which is as good as root. That is why you read an update before you approve it. A stolen release key is as good as the owner.

## When something is wrong

Run `schwartz-worker doctor` first. It checks everything a job needs and names each fix.

| Message | What to do |
|---|---|
| `another worker is running with this WORKER_HOME` | The service is running. Stop it before running `run` by hand. |
| `the hardware or the runtime's backend changed` | Join again, as above. If you changed nothing, a GPU is missing: `nvidia-smi` shows whether the driver sees it. |
| `model spec ... withdrawn` | The model did not load, and the line says why. It is tried again later by itself. Out of memory is the usual reason: drop the model or close other programs. |
| `these models get no work here` | The lines below it name each model and what to do. `doctor` lists the same. |
| `The node refuses our requests (bad-signature). Update the worker` | The node was updated and this worker was not. `schwartz-worker update` shows what waits. |
| `update ... was not installed on this machine` | The log above it says why. If it was stopped, or did not build or start, `update show` and `update approve <id>` try it again. If the worker's data could not be copied, the log says how to begin again. If the update holds links or submodules, only the owner can help: tell them. |
| `signed with another release key`, `signature is wrong` or `older than` | The node offers something this machine will not take, and it keeps the version it has. Ask the owner, by phone or message, what happened. |
| No jobs for a long time | Run `doctor`: it names every chosen model that cannot get work here, and why. In the console the machine should be `online`; it turns `offline` when the node has not heard from it for 90 seconds. If both are fine, there is no work for your models right now. |
