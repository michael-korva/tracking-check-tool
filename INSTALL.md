# Tracking check: install in 5 minutes

## What it does

- **Checks every pull request for broken tracking.** It reads the change and finds tracking it breaks without meaning to: an analytics event no longer sent, sent twice, or sent with the wrong details; a sign-up or purchase credited to the wrong place; an A/B test that records one group but not the other; error reports that stop. A clean pull request gets no comment at all.
- **Writes the fix for you.** When it finds a break, it writes the fix and posts it on the pull request as a suggestion you accept with one click (at most 2 per pull request).
- **Answers three commands** in a comment, from the repository's owners, members and collaborators:
  - `/fix` on a pull request tries the fix again, for example after new commits.
  - `/track <what to count>`, e.g. `/track how often people open the export menu`, adds a new event and opens a pull request with it.
  - `/ab <the test>`, e.g. `/ab test the green Pay button against the current one`, sets up the tracking for an A/B test on your own experiment or feature-flag system.
- **Works with whatever you use.** It reads your code, not your analytics account, so it works with PostHog, Mixpanel, Segment, Amplitude, Statsig, Sentry, Bugsnag, Crashlytics or your own wrapper around them. With PostHog you can also give it a read-only key so it says which saved charts read each event.
- **Never blocks a merge.** It comments; it does not fail your build.

## Install

**1. Copy the two workflow files** into your repository:

```
github/tracking-check.yml     ->  .github/workflows/tracking-check.yml
github/tracking-commands.yml  ->  .github/workflows/tracking-commands.yml
```

**2. Add two secrets** under Settings > Secrets and variables > Actions:

- `AI_GATEWAY_API_KEY`: a Vercel AI Gateway key. Model calls are billed to this key.
- `TRACKING_CHECK_SOURCE`: where the workflows get the tool, as a git address with a read-only token in it: `https://x-access-token:<token>@github.com/<owner>/tracking-check-tool.git`. The address is never printed in logs, and the token is removed from the copy after it is fetched.
  Or skip this secret and put the tool in your repository instead: copy `cli/` and `package.json` into `.github/tracking-check/`. The workflows read that copy from the base branch, so a pull request can never change the tool that checks it.

Optional: to use another model, add two repository variables (Settings > Secrets and variables > Actions > Variables), and set both together: `TRACKING_CHECK_MODEL` (an AI Gateway model name, default `openai/gpt-6.1-terra`) and `TRACKING_CHECK_PRICE` (its price in US dollars per million tokens: input, cached input, output; default `1,0.05,5`). The price is what keeps each run under its ceiling, so a wrong one makes the ceilings wrong.

For `/track` and `/ab`, also turn on Settings > Actions > General > Workflow permissions > "Allow GitHub Actions to create and approve pull requests", so the workflow can open its pull request.

**3. Optional: map your tracking first.** On your machine, in your repository:

```bash
AI_GATEWAY_API_KEY=<your key> node <path to the tool>/cli/tc.mjs audit --repo=. --model=openai/gpt-6.1-terra --price=1,0.05,5 --max-usd=5
```

This writes `tracking/inventory.json` (every event, where it is sent and what it carries) and drafts `tracking/guide.md` (your team's tracking preferences, which the check follows) and `tracking/definitions.md`. It never overwrites a guide or definitions file you already have. Edit the guide, then commit the `tracking/` folder. Its working files go in `.tracking-check/`; add that folder to `.gitignore`. An audit has cost $1.70 to $4.12 on five real repositories.

**4. Open a test pull request.** Remove one analytics call somewhere, open a pull request, and within a few minutes the check comments with the problem and a one-click fix. A pull request that touches no tracking gets no comment.

## What it costs

- **The check on every pull request:** on 24 real open-source changes, reading the change cost $0.01 to $0.15 (half under $0.06). On a small repository a clean pull request cost under $0.01. Writing a fix adds a few cents.
- **Hard ceilings:** $3 per pull request run, at most $0.75 per fix, $2 per `/track` or `/ab` request. Every run stops after 10 minutes.
- **No waste:** a newer push to the same pull request cancels the run before it. Lockfiles, images and other assets are left out of what the model reads, and a change with thousands of files is read file by file instead of all at once.

## What it will and won't change

- **A fix is posted only if it changes nothing but tracking lines.** Before it is posted, every fix is checked: it must match the pull request's code exactly, keep brackets balanced, apply cleanly, change no line of the app other than tracking, and add no migration, schema, route or model. A fix that would change the app's own logic is never posted as a suggestion: it is listed as **Needs manual fix**, with the steps and the file and line to change.
- **Nothing is committed for you.** Fixes are suggestions you accept; `/track` and `/ab` open a pull request you review and merge.
- **It does not build or run your app.** `/track` and `/ab` write and safety-check the change without running your tests, since the runner has none of your dependencies installed. Run your own CI before you merge.

## Where your code goes

The workflows run on your GitHub runner. Your code is sent only to the model provider behind your `AI_GATEWAY_API_KEY`. The optional PostHog key is used only for read requests.

## When it does nothing (on purpose)

- **A pull request from a fork** is skipped, because GitHub does not give it your secrets. A `/fix`, `/track` or `/ab` comment on one gets a single reply saying commands do not run on forks; the fork's code is never checked out.
- **A run that can't read `AI_GATEWAY_API_KEY`** (a Dependabot pull request, or a key not set yet) ends green with one notice in the run's log. A command gets one reply saying what to set up.
- **With no tool found** (no `.github/tracking-check` copy and no `TRACKING_CHECK_SOURCE`), runs end green the same way.
- **A branch deleted or force-pushed while the check runs** ends green: the next push is checked.
