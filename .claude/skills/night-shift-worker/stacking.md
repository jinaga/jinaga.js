# Stacking a pull request on a lower layer

A dispatch names the **issue** you stack on, never the branch, because the branch carries a slug only its own worker chooses. Resolve it by pattern, and expect to wait.

## Resolving a base branch that is not ready yet

The lower branch can fail to serve in two ways: it is absent, or it is present but lacks work your issue needs. Both mean the same thing, that the lower worker is not finished, and both get the same wait. **Re-check every 5 minutes for up to 90 minutes from your first look, re-arming a check-in rather than blocking.** That one window covers both states. There are two exceptions, and both are cases where no worker is coming. A branch that is absent cuts the window short when its issue's claim has been edited to `released` since your first look or since its dispatch, or when 15 minutes after your first look its issue still shows no live claim, per *Reading the claim of an absent branch* below. At your first look, no claim is normal, so it does not end the wait on its own. Work that merged after the lower branch was cut sends you straight to the question, per step 3.

1. `git fetch origin`, then match `origin/claude/issue-<M>-*`. Confirm against the hosting API rather than a cached ref.
2. **No match means the lower worker has not pushed yet, or that no worker is coming.** Tell them apart by #M's claims, per *Reading the claim of an absent branch* below. While #M holds a live claim, its session is running concurrently with yours, so re-check inside the window.
3. **Once it matches, check that it carries what your issue depends on**, for every other issue on your issue's **Depends on** line.
   - **One that has not merged:** match its branch the same way and confirm it is an ancestor of #M's branch: `git merge-base --is-ancestor origin/<dependency-branch> origin/<M-branch>`. One that is not means #M's worker based its layer wrongly. It often corrects itself within minutes, so re-check inside the window. **A dependency that has not merged and has no branch is missing work too**: its worker has not pushed yet, or nobody is working it. Read its claims the same way, per *Reading the claim of an absent branch* below, and while it holds a live claim, re-check it inside the same window.
   - **One that has merged:** merging puts the work on the default branch, not on a branch cut before the merge. Read the dependency's merged pull request from the hosting API (by `merged_at`, not `merged`), and confirm that its `merge_commit_sha` **or** its `head.sha` is an ancestor of #M's branch. Accept either: a squash or rebase merge writes a new commit, so a branch cut from the dependency's own branch holds the work but never the merge commit. A commit git cannot find after the fetch is not an ancestor. If neither is an ancestor, #M's branch lacks the work, and waiting will not add it, because nothing tells #M's worker that a merge happened below it. Go to step 6 now, without waiting out the window.
4. Once the branch matches and every check passes, branch from it and set it as your pull request base.
5. If the window closes with no branch, or #M's claims show no worker is coming, record a question per *When to stop and ask instead* in `SKILL.md`, naming #M, that it produced no branch, and the claim you read: the comment id of the claim that is not live and its state (released, stood down, finished, or posted more than six hours ago), or that none was posted, and **open no pull request**. Record it with `raiseQuestion`, not `findNoChange`: your issue is blocked, not finished, and it needs #M's work before anyone can work it.
6. If the window closes with the branch still missing a dependency, or step 3 finds it lacks a merged one, record a question per *When to stop and ask instead* in `SKILL.md`, naming #M and the issue whose work its branch lacks, and **open no pull request**.

Idle waiting is the correct behavior here. A layer that gives up and branches from `main` produces a diff that deletes the layer below it. A layer that bases on the dependency's branch instead of #M's makes itself a sibling of #M, and the chain forks the moment #M's worker corrects its own base.

### Reading the claim of an absent branch

A missing branch looks the same whether its worker has not pushed yet or no worker is coming, and only the second ends early. The lower issue's claims tell them apart: a worker claims its issue in its first minutes, releases the claim when it stops without a pull request, and marks it `finished` when it stops with one (*Claim the issue before any other work*, in `SKILL.md`, which also defines a **live** claim). A `finished` claim is not live. Read the claims of the issue whose branch is absent, #M or the dependency, at each re-check:

| What the issue shows | What it means | What to do |
|---|---|---|
| A live claim | Its worker is running and has not pushed yet | Re-check inside the window, as above. |
| A claim edited to `released` since your first look, or since its dispatch | Its worker stopped without a pull request, and no branch is coming | Stop now: step 5 for #M, step 6 for a dependency. Name the released claim. |
| No live claim 15 minutes after your first look, whether none was posted or every one is stood down, finished or more than six hours old | No worker is running, and none is coming | Stop now, the same way. Name each claim you read and its state, or say that none was posted. |

**At your first look, no claim is normal.** The lower and upper workers are fired seconds apart, and a session takes minutes to start and claim. That is what the 15 minutes is for. Too short strands a lower worker that started slowly, and too long only costs the wait this check exists to cut, so err long. The 90-minute window is unchanged: a live claim gets all of it.

## When the lower layer moves

A lower layer can gain a commit after you branched from it, most often a fix from its own review round. Merge it in: `git merge origin/<lower branch>`, keeping your layer's own change where the two conflict, then check that `git diff origin/<lower branch> HEAD` shows your layer's change and nothing else. **Never rebase onto the new head and force-push.** The layers above yours were cut from your pre-rebase head, so every one of them would hold commits the rebase rewrote: each goes silently conflicted, and CI cannot run on it. That silence reads like a missing `synchronize` event, and it is not one.

After the merge, confirm CI ran on your layer by its `event`, below. A layer above yours needs nothing from you. As the stack merges, the morning review brings each layer above up to date, including one that a restack strands, as *The layer above a restacked one* in `night-shift-review`'s `merging.md` says.

## Registering the stack

Setting base branches is necessary but not sufficient. Until the chain is registered as a stack, the host treats the pull requests as ordinary ones with unusual bases.

Registration buys three things always: the chain merges bottom-up as one operation, reviewers get a stack map, and when a lower layer merges the host retargets the layers above it and rebases them onto the default branch itself. Where branch protection is configured, it buys a fourth — the host evaluates a stacked pull request against the base of the stack rather than the branch it targets, so protections, required checks and code ownership all resolve against `main`.

**Register the moment the upper layer's pull request exists.** The Stacks API takes pull request numbers, so the upper pull request opens first and joins a stack second.

Run the script from the repository root. Execute it; do not read it and reimplement it.

```
bash .claude/skills/night-shift-worker/scripts/register-stack.sh list
bash .claude/skills/night-shift-worker/scripts/register-stack.sh create <lower-pr> <upper-pr> [...]
bash .claude/skills/night-shift-worker/scripts/register-stack.sh add <stack-number> <pr>
```

`create` takes pull request numbers bottom to top and needs at least two. Use it when yours is the second layer and no stack exists. Use `add` when a stack already holds your base's pull request. **Run it once and report its exact output and HTTP status. Never retry.**

The script reads the repository from `git remote get-url origin`. Set `STACK_REPO=owner/name` only when the remote is not the repository you mean.

### When stacks are not available

Stacked pull requests are enabled per repository, so run `list` once before you open the upper pull request. **Exit status 3 means they are not enabled here.** That is not a failure of your run:

1. Set the base branch correctly anyway. The chain is still a chain.
2. Call neither `create` nor `add`.
3. Say in the pull request body that the chain is correctly based but unregistered, and name the layer below.
4. Continue to CI and the review round as normal.

Exit 1 is a usage or precondition error and needs fixing before you proceed. **A wrong stack number is exit 1, not exit 3**: `add` distinguishes them by probing the collection, so a 404 that means *this number does not exist* does not get read as *this repository cannot stack*. Check the number with `list` and run `add` again. Exit 0 is success.

## Confirm a run happened, by its `event`

Read each layer's run through its `event` field, not its conclusion. A green check says a run passed. It does not say which trigger produced it, and a layer whose only run came from a manual dispatch is not being checked by its own pull request.

This matters most right after registration. A workflow triggers only on `opened`, `synchronize` and `reopened`; joining a stack fires none of the three, so a layer keeps whatever checks its `opened` event produced. Whether that was a full set depends on the workflow, which the config's `## CI workflow` names.

Scope the lookup to one workflow and one branch. An unscoped listing returns tens of kilobytes and will overflow a tool result. Address the workflow by its **file name**, taken from the config, not by matching a display name: a run's `name` is the *run* name, which a workflow can override, so a name filter that stops matching returns nothing, which reads exactly like "CI never ran."

The filter takes a **branch**. Match `head_sha` yourself against the rows it returns rather than asking the filter for a SHA.

Only if a layer shows no run at all, dispatch the workflow yourself and **report that as a finding** rather than as routine. Never push an empty commit, and never close and reopen a pull request, to provoke a run.

This is the same genus of mistake as reading a pull request's `merged` field without `merged_at`. A surface field that reads like an answer is not one until you know what populates it.
