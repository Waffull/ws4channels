# CLAUDE.md — Waffull/ws4channels (fork of rice9797/ws4channels)

Brief for Claude Code. Written 2026-12-11 from Marc's decisions. Follow it; ask Marc before
changing a decision recorded here. This repo is PUBLIC: never commit hostnames, IPs, ZIP codes,
tokens or other details of Marc's network.

## Goal
Add an opt-in ON-DEMAND mode to ws4channels: the WeatherStar stream is encoded only while
someone is watching, instead of 24/7. Then offer it upstream as a pull request.

Why: in Marc's homelab the channel is rarely watched, yet the always-on encoder uses about 56% of
one CPU core and about 450 MB of RAM around the clock (FRAME_RATE 5, 1280x720, limited to 1 core).

Upstream context: the owner declined on-demand in upstream issue #30 (his own attempt took 12–15 s
to tune in; "no plan to change this"). Marc decided to build it and submit the PR anyway; upstream
may reject it, and the fork must work fine either way. As of 2026-12-11 no upstream PR (all 32
checked) contains on-demand code; PR #34 (closed) only made interval videos.

## Requirements for the feature
1. **Off by default.** With the new setting unset, behavior must be exactly upstream's.
   Suggested env vars (final names are your call, document them in README):
   `ON_DEMAND=false` (default) and `ON_DEMAND_IDLE_MINUTES=5`.
2. **Chrome stays warm:** the headless browser stays running with the page loaded and the ZIP
   code entered, so a viewer's first picture arrives as fast as possible. Screenshots and ffmpeg
   run only while someone watches. Measure and report the time from first request to a playable
   stream; aim to beat upstream's 12–15 s by a wide margin.
3. **Start** on the first request for the video stream itself (HLS playlist or segments), NOT on
   `/playlist.m3u`, `/guide.xml` or `/health`. Clients such as Jellyfin fetch the M3U and guide
   on a schedule; those must not start the encoder. Check whether Jellyfin probes the stream
   when it refreshes tuners/guide, and avoid treating such a probe as a viewer if you can.
4. **Stop** after `ON_DEMAND_IDLE_MINUTES` with no stream requests; clean up ffmpeg and old
   segments; Chrome stays warm.
5. **Several viewers** share one encoder (Jellyfin may restream to more than one user).
6. **`/health` returns HTTP 200 while idle** in on-demand mode (idle is healthy), with the
   mode and state (idle / starting / streaming) in its JSON. It returns 503 only when something
   is really broken, e.g. Chrome is dead and can't recover, or streaming was requested and
   doesn't start. Marc's setup uses /health as a Docker healthcheck with autoheal.
7. The first viewer must not time out while the stream starts (the client must get a valid
   response fast enough that Jellyfin doesn't give up).

## Keep the fork low-maintenance (Marc maintains ONLY the on-demand change)
- Put the on-demand code in its own file(s); keep the hooks into upstream's `index.js` as few
  and as small as possible, so upstream changes rarely conflict.
- **Branches** (decided by Marc 2026-12-11: keep it to two):
  - `master`: the fork's default branch (scheduled workflows only run on the default branch).
    It's upstream `master` plus the on-demand feature, this CLAUDE.md and the fork's workflows.
    Images are built from it. Upstream changes are merged straight in. The fork has no separate
    pure copy of upstream; workflows fetch upstream directly. Upstream's old, unused `main`
    branch isn't in the fork and must never be merged in.
  - `on-demand`: the upstream PR branch. It's upstream `master` plus ONLY the feature and its
    README section, with no CLAUDE.md and no fork workflows.
- **Automatic upstream sync** (scheduled workflow, e.g. daily): merge upstream `master` into
  the fork's `master`, and rebuild and push the image if anything changed. On a
  merge conflict or a failed build, it must fail loudly, e.g. open a GitHub issue so Marc gets
  an email. It must never stop without telling him. Handle these known traps:
  - GitHub turns scheduled workflows off after 60 days without repo activity. Prevent that, or
    make sure Marc is told.
  - Pushing a merge that changes files under `.github/workflows/` with the default
    GITHUB_TOKEN is refused. Choose a solution, e.g. a fine-grained token stored as a repo
    secret, and tell Marc exactly what to create: name, scope and expiry.
  - Upstream's own workflows exist in the fork. Make sure they don't publish images or do
    anything unwanted here, without editing upstream files if possible.
- **Image:** `ghcr.io/waffull/ws4channels`, a public package. Tags: `latest`, plus one tag that
  identifies the upstream version and fork build. amd64 only is enough.
- **Free tier only:** Marc doesn't pay for GitHub. A public repo, public package and standard
  runners fit that; don't add anything that costs money.

## Done means
1. The feature works with `ON_DEMAND=true`: idle CPU near zero, Chrome warm, stream starts on
   demand, stops after idle. Report measured start time and idle CPU/RAM.
2. Default (unset) behavior is unchanged.
3. The sync and build workflows run passed at least once; the image is on ghcr.
4. README documents the new settings.
5. The `on-demand` branch is ready to PR, but **ask Marc before opening the upstream PR.**
   Polite PR text that references issue #30 and states it's opt-in and off by default.

## Working with Marc
- Concise. One step or question at a time. Say "passed/failed", never colors (he's
  colorblind); refer to UI items by label or position. He uses a Chromebook.
- Anything he must do on GitHub: exact clicks, in order.
- Deployment in his homelab (compose change, redeploy, Jellyfin test) is NOT done here; it's
  handled in his homelab chat. Just report the image tag to use and any new env vars.
