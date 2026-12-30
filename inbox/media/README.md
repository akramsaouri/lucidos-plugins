# Inbox

**Install Inbox, that's all.** Its setup connects your mailboxes, sets up triage for each, and opens the app.

Inbox is one calm inbox across all your mailboxes, with triage built in. Triage reads each mailbox on a
schedule, applies your rules first, then AI, and sends one notification for what actually needs you. Inbox
splits each account in two: *Needs you*, the mail that survived triage, with the reason it was kept, and *Not
triaged yet*, the mail triage hasn't seen.

**Coming from the old Email Triage plugin?** Uninstall it, and any Inbox older than 1.0.0, then install Inbox
fresh and run its setup. Inbox no longer knows about Email Triage.

## What you get

- **Your rules first**: a rule chain per account, checked top to bottom, first match wins. A rule matches the
  sender, recipients, subject or body and does one thing: skip, mark read, move to Trash, add a reminder, notify
  you, flag, or pass to AI triage.
- **AI triage for the rest**: mail no rule catches is sorted into needs you, FYI or noise. Per account, you pick
  what happens to FYI and noise: mark it read, move it to Trash, or leave it alone.
- **One notification, never twice**: a single push per run, and a ledger so an unread message doesn't ping you
  every hour. A run that finds nothing says nothing.
- **Two zones per account, never mixed**, so a long list never hides what matters.
- **All inboxes**: every account's mail in one list, newest first, each row tagged with its account. Archive and
  reply still go to the right mailbox, and one account failing to load never blanks the rest.
- **Quick actions**: `e` archives, `#` deletes, `z` undoes, or swipe right and left on a touch screen. `?` lists
  every shortcut.
- **Replies with AI help**: **Suggest** drafts a reply in your voice, **Polish** tidies what you wrote, and
  **Summarize** (`s`) condenses a long thread. A sent reply waits 8 seconds, so you can undo it.
- **A hand-off to Lucidos**: `a` starts a Lucidos thread about the email, such as "draft a polite no".
- **Folders and labels** in the sidebar, opening in the same list.
- **A retro that catches triage's mistakes**: twice a week by default, it goes back over the mail triage
  archived or trashed, brings back anything you'd want to see, unread and with the reason, and suggests rule
  changes in its own thread. It never changes your rules unless you let it apply the clearly safe fixes (a
  narrow flag rule that keeps none of the mail it rightly cleared), and each of those can be undone with a reply.
  Switch it on or off, pick how often, or turn on auto-apply in the Triage pane.
- **Triage controls**: each account has a **Triage** entry with its health and next run, Pause / Resume,
  **Triage now**, the rule editor, suggestions from runs and run history. An **All accounts** strip pauses or
  runs every account at once.
- **Careful reading**: looking never marks mail read, in triage or in the app. Remote images stay blocked until
  you allow them.
- **An Inbox widget for Home** that counts what needs you, per account on bigger tiles.

## What it needs

- Lucidos 0.48.0 or later.
- At least one mailbox: Gmail over its API, other mailboxes over IMAP with OAuth or a password. Setup connects
  them. A password mailbox keeps its password in the engine's email accounts, never in a config file, and
  replying from Inbox on one isn't supported yet.
- Push notifications switched on for your device.
- An AI model provider for Suggest, Polish and Summarize: Anthropic or Vertex by default, or OpenAI, OpenRouter,
  xAI or a local model.
- A Mac, only for the reminder rule action, which adds to Apple Reminders.

Each scheduled triage run is a short AI run at low reasoning effort, even when there's no new mail. A retro is
a longer AI run that reads each cleared mail in full. The daily check that decides whether one is due uses no AI.

**Not supported yet:** reading OAuth IMAP accounts such as Outlook and Exchange in the app. They're triaged as
usual and their controls work, but their mail shows as a red dot with the reason, never as an empty inbox.

## What setup asks for

Setup is a conversation, one account at a time. You write no rules or cron expressions yourself.

1. **The mailbox**, if it isn't connected yet.
2. **What you want gone, silenced, or always shown.** Setup turns that into a first chain of 2 to 5 rules.
3. **What happens to mail that needs nothing**: mark read (safe for work or shared mailboxes), Trash, or leave it.
4. **A schedule.** Setup suggests hourly during waking hours plus an early-morning run, and you adjust it.
5. **Your name and reply voice**, a sentence or two on how replies should sound, and an AI provider only if you
   have neither Anthropic nor Vertex.
6. **Whether to turn on the retro, and how often**: twice a week, once a week, or every evening.

Gmail accounts get a proxy checked to read the right mailbox, and Inbox repeats that check before every list, so
it can't archive or reply in the wrong mailbox. Password IMAP accounts get a test sync.

## How it works

Setup creates one cron trigger per account, plus a daily check for the retro when you turn it on. The plugin
ships the triage instructions, the IMAP helpers and three triggers: "Inbox — triage on demand", which **Triage
now** fires, "Inbox — triage retro", and "Inbox — IMAP bridge". An app can't reach a
mailbox, so password IMAP accounts go through the bridge, which talks to the engine's mail broker and never
sees a password. Only the Inbox app can make it change mail, so a crafted email can't trick a triage run into
trashing anything.

Accounts and rules live in `artifacts/email-triage/config.json`, settings in `artifacts/inbox/settings.json`,
and IMAP snapshots in `artifacts/inbox/cache/`, which the workspace repo never commits. Triage logs what it clears
to `artifacts/inbox/retro/`, beside the retro's ledger, so the retro never brings back the same mail twice. Pause is a flag in the
config file, which every run checks first; mail that arrives while paused waits for the first run after you
resume. Drafts stay on the device. A reply still in its undo window when you close the app comes back as a
draft, never sent behind your back.

Uninstalling removes what the plugin shipped, but not the cron triggers setup created: delete those yourself.

## Try first

Open an account's **Triage** entry and press **Triage now**. The first run is quiet unless something needs you.
Then open its *Needs you* list and press `?`, open a thread, press `r` and try **Suggest**, and pin the **Inbox**
widget to Home.
