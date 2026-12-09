# Tracking check

An experiment: can an AI model catch broken product analytics in code review, and fix it?

Analytics break quietly. A redesign stops sending "signed up", a refactor drops a click event, an A/B test records only one group. Nobody notices until a chart looks wrong weeks later. This is a GitHub Action that reads every pull request, says in plain English when a change breaks tracking, and posts the fix as a one-click suggestion. A pull request that touches no tracking gets no comment.

It reads code, not your analytics account, so it works with PostHog, Mixpanel, Segment, Amplitude, Statsig, Sentry or your own wrapper.

## What it does

- **Checks every pull request** for tracking it breaks, and suggests the fix.
- **`/track <what to count>`** in a comment adds a new event and opens a pull request.
- **`/ab <the test>`** sets up the tracking for an A/B test.
- **`tc audit`** maps every event an app already sends and drafts a plain list of what each one means.

It never commits for you, never blocks a merge and never runs your app. A fix is posted only if it changes nothing but tracking lines.

## How it was tested

It was tested on real changes from open-source projects:

- Of 16 real tracking bugs, it caught 11, with no false alarms on 6 clean changes.
- On a later set of 12 bugs it had never seen, it caught about 7.
- It also ran live on a test repository, where it found a dropped event and posted a correct fix.
- Each pull request cost $0.01 to $0.15 in model calls.

It does better on tracking a change breaks than on tracking that was wrong from the start.

## Install

See [INSTALL.md](INSTALL.md). Because this repository is public, `TRACKING_CHECK_SOURCE` can be its plain git address, with no token.

## Status

A side project, shared as is. It is not maintained.
