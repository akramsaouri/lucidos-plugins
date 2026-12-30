# Inbox changelog

## 1.4.0

- **The retro can apply the clearly safe rule fixes itself.** A new "Apply safe rule fixes automatically" toggle in
  the Triage pane's Retro section (`retro.auto_apply` in the settings, off unless you turn it on) lets the retro add
  a rule to `config.json` when it passes a strict test: a `flag` action, one narrow `from` or `subject` condition,
  inserted just above the rule that cleared the mail (or at the top for an AI clear), keeping at least one restored
  mail and none of the mail triage rightly cleared in the last 30 days, no identical rule already there, and no
  `notify` or `todo` rule below it that it could take mail away from. Every
  other suggestion still waits for you, now with the reason it wasn't applied.
- **Applied rules are labelled and undoable.** Each one carries a `_comment` saying the retro added it, when and
  why. The retro's reply lists them as `A1`, `A2`, …; reply "revert A1" in its thread to remove exactly that rule.
  The Retro section shows the last retro's applied rules apart from its suggestions.
- Setup asks about auto-apply alongside the retro's schedule on a fresh install (default off). Existing installs
  keep the retro as it was.

## 1.3.0

- **IMAP accounts work again on current engines.** Engines no longer hand stored credentials to scripts, so
  the IMAP bridge and the triage helpers (`imap_helper.py`, `snapshot_imap.py`) now reach every IMAP mailbox
  through the engine's mail broker, `lucidos mail`, which holds the password itself. An account's key in
  `config.json` must match its name in the engine's email accounts; setup checks it. The `imap_credentials.py`
  files and `credential_env` keys earlier setups wrote are no longer read and can be deleted, along with the
  `host`, `port`, `ssl` and `username` in an account's `imap` block.
- **Replying from Inbox on an IMAP account is unsupported for now.** The broker's send needs a chat thread to
  confirm in, which the bridge doesn't have, so Inbox says so and keeps your draft. Reply from a Lucidos chat
  instead. Gmail replies are unchanged.
- IMAP syncs reuse each message already in the last snapshot and only refresh its flags, so a resync reads
  only new mail.

## 1.2.1

- **Expanding a message in a long thread keeps your place.** Opening or collapsing a message near the bottom
  of a thread used to jump the reader back to the top, because every message was rebuilt and every mail frame
  shrank back to its default height. Now only the message you clicked is redrawn, and its header stays where
  it was on screen.

## 1.2.0

- **IMAP accounts log in again on current engines.** The engine hands a script a credential only when a file
  names it, so setup now writes each IMAP account's credential name beside the IMAP bridge and the triage
  helpers (`imap_credentials.py`, a workspace file the plugin doesn't ship). Existing installs are asked to
  re-run setup once.
- **Setup spots triggers that would fire twice**: an on-demand triage, IMAP bridge or scheduled retro made
  before Inbox. It asks which to keep, and changes nothing without an answer. It also moves reply voices and
  the AI model from an older hand-built Inbox's settings into the current shape.
- **Archive works end to end.** The Triage pane offered "Archive it" for no-action mail, and archive and label
  rules, but the triage engine had no such actions. Now it does: `archive` takes mail out of the inbox and
  marks it read without trashing it (on Gmail and on password IMAP, through a new `imap_helper.py archive`),
  and `label` files Gmail mail under a label, then triages it. The retro brings archived IMAP mail back too.
  New rules no longer offer calendar or Notion, which the engine never ran; a rule that already uses one
  still shows it, and triage now flags such mail to you instead of guessing.
- **The layout follows your UI scale.** Inbox picks one, two or three panes from the room it has in theme
  units, so a larger UI scale drops to fewer panes instead of squeezing the reader.
- Touch screens no longer keep a stuck hover after a tap.
- The Inbox widget stays covered until its first real render, so it never flashes an empty card.
- Reason lines name archive, label, calendar and Notion rules, and a label or calendar rule counts as
  keeping the mail.

## 1.1.0

- **Triage retro.** Twice a week by default, a retro goes back over the mail triage archived or trashed on every
  account, brings back anything you'd want to see (unread, with the reason), and suggests rule changes in its own
  thread. It never changes your rules, and it never brings back the same mail twice.
- **A Retro section in the Triage pane** (All accounts): switch the retro on or off, pick twice a week, once a
  week or every evening, see when it runs next, and run it now. The last retro's summary and suggestions show
  there too.
- **Setup asks about the retro**, and existing installs are asked once after updating. Turning it on adds a
  daily check that uses no AI and starts a retro only when one is due.
- Triage now logs every mail it archives or trashes to `artifacts/inbox/retro/`, and leaves a mail the retro
  brought back alone.
- The IMAP helper can restore a message from Trash to the inbox, unread.

## 1.0.0

- Inbox stands alone: the old Email Triage plugin is gone, and Inbox no longer migrates from it.
