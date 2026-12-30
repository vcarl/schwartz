# Add your machine to a node

For Linux, or Windows with WSL2, on an x64 machine with an NVIDIA GPU. For a Mac or a machine without a GPU, see [other systems](JOIN-REFERENCE.md#other-systems). It takes about 15 minutes, plus the time to download a model.

**Before you start.** The worker, the program you install, runs models and never runs what they write. It opens no port. But the node's owner writes it and chooses its model files, and a malicious one could attack your machine. Join only if you trust the owner that far: [what the worker can and cannot do](JOIN-REFERENCE.md#what-the-worker-can-and-cannot-do).

## Prepare

You need:

- From the owner, **by phone or message**: a line that installs the worker, and an invite to the node's web page (the console).
- 9 GB of disk, plus your models: often 5 to 50 GB each.
- The NVIDIA driver, 570.124.06 or newer if you can, at least 525.60.13. On Windows it goes on Windows, not inside WSL2.
- On Windows: Ubuntu in WSL2. [Set its memory](JOIN-REFERENCE.md#before-you-join-from-wsl2) first: changing it later means joining again.
- Git and Docker. On Ubuntu:

```sh
sudo apt install git docker.io && sudo usermod -aG docker "$USER"
```

- The [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html), up to and with its part about configuring Docker.

Then **restart the machine**, or on Windows run `wsl --shutdown` and open Ubuntu again: only then may you use Docker. This has to list your GPU:

```sh
docker run --rm --gpus all ubuntu nvidia-smi
```

## Install

Paste the line that the owner sent you. It looks like this, with another address, id and key:

```sh
git clone -n https://node.example.org/schwartz.git schwartz && cd ./schwartz && test $(git rev-parse FULL_COMMIT_ID) = FULL_COMMIT_ID && git reset -q FULL_COMMIT_ID --hard && sh apps/worker/install.sh --release-key=OWNERS_KEY
```

> **Take this line only from the owner, by phone or message. Never from a web page, the node's own included.** The long id in it names the exact code. Git compares it with what it gets, and stops if anything differs. The key at the end is the owner's: from then on the worker takes only updates signed with it. So nobody can give you other code, not even someone who has taken over the node, unless they also choose the line. That is why the console never shows it.

Paste it as one line, without a break. If it was cut off, nothing is installed, or the installer says that the key is missing. **If the installer printed nothing, start again:** the whole line, in a new directory. Never go on with a part of it.

It downloads about 840 MB and takes a few minutes. If something is missing, it says what to type. At the end it says how to go on, and what to type if your terminal does not find `schwartz-worker`.

## Join

```sh
schwartz-worker join
```

1. It checks the machine first. If something is wrong, it says what to do.
2. Open your invite, choose a handle and create a passkey. On the page **Machines**, press **Add machine**, and paste the command it shows where `join` asks for it. The command works once, for 10 minutes. Keep it private.
3. Both sides now show six words.

   > **Compare them.** Confirm on the web page only if all six are the same, in the same order. If not, someone else used your command: discard that machine there, and run `join` again.

4. Choose a model by its number. It should fit in your GPUs' memory together.

If it stops earlier, it says what to do. Running it again does no harm.

If it shows **twelve words** too, the line you installed with did not hold the key that signs updates. Compare them with the owner, by phone or message. If they differ, revoke the machine on the web page and tell the owner.

## Keep it running

```sh
schwartz-worker service install
```

The worker now runs whenever the machine is on, and starts by downloading your model. On Windows, also [keep WSL2 running](JOIN-REFERENCE.md#keep-wsl2-running).

The web page shows your machine as `online`. It gets work when the owner has a job for your model.

## Later

- **How is it doing?** `schwartz-worker doctor` checks everything and says how to fix what is wrong. `schwartz-worker service status` says how to follow the log. Then see [messages](JOIN-REFERENCE.md#when-something-is-wrong).
- **An update waits:** read it with `schwartz-worker update show`, then approve it with the command that prints. None of it runs before that. [What to look for](JOIN-REFERENCE.md#updates).
- **Another model:** `schwartz-worker model choose`.
- **Pause:** press **Drain** on the web page.
- **Leave:** press **Revoke** on the web page, then run `schwartz-worker uninstall`.
- **Someone sends you a new update key:** take it only from the owner, by phone or message, **never from the web page**.
