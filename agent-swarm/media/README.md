# Agent Swarm

Say "agent swarm", "swarm it", "spin the big boys" or "throw all the models at it", and Lucidos runs the same
task on three top models at once, as child coding agents, then lays their results side by side and recommends
one.

## What you get

- **One task, three agents, in parallel**: Claude Code (Opus 5.5), Codex (GPT-6.3 Astra) and Neon (Gemini 4 Neon
  on the Pi backend), all at high reasoning effort, all given the same prompt word for word.
- **A side-by-side comparison** once all three report: what each built or found, where they agree, where they
  diverge, and which one to keep. For code, each agent works on its own branch and nothing is pushed, applied
  or merged without your go.
- **Research swarms** too: for a question with no repo involved, the three run as plain threads instead.
- **Fallbacks that ask, not guess**: if a backend isn't installed or a model isn't enabled, you pick whether to
  run with the rest, use a stand-in, or enable it first.

## What it needs

- The Claude Code, Codex and Pi coding-agent backends installed, and the three models available in
  **manage models**. Setup checks which of the three slots work in your workspace and tells you.
- Lucidos 0.48.0 or later.

## How it works

The plugin ships one knowhow file, `agent-swarm`, and nothing else: no triggers, no apps. Lucidos loads it when
you use one of the trigger phrases. A swarm costs about three times a single run, so it only happens when you
ask for it.

To change a slot's model when a newer one lands, edit the roster table in the knowhow.

## Try first

In a thread on a registered repo, say "swarm it: add input validation to the signup form".
