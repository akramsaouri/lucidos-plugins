#!/usr/bin/env python3
"""IMAP helper for triage accounts with `"fetch": "imap"` (no Gmail API).

Never marks mail read as a side effect: `list` and `peek` use the broker's
`sync`/`find`/`read`, which never change flags. Only `mark-read` and
`archive` set \\Seen (`archive` then moves the mail to the Archive folder), `trash`
moves it to Trash, and `restore` (the triage retro's) moves it back from either.

Messages are addressed by their Message-ID header, which survives sessions and
folder moves. A message with no Message-ID gets `uid:<uid_validity>:<n>`, which is
only good until the server renumbers the folder (then the broker refuses it).

Usage (cwd = workspace root):
  python data/scripts/inbox-triage/imap_helper.py list      --account NAME [--since YYYY-MM-DD | --unseen]
  python data/scripts/inbox-triage/imap_helper.py peek      --account NAME --id '<abc@host>'
  python data/scripts/inbox-triage/imap_helper.py mark-read --account NAME --id '<abc@host>' [--id ...]
  python data/scripts/inbox-triage/imap_helper.py archive   --account NAME --id '<abc@host>' [--id ...]
  python data/scripts/inbox-triage/imap_helper.py trash     --account NAME --id '<abc@host>' [--id ...]
  python data/scripts/inbox-triage/imap_helper.py peek      --account NAME --from-trash --id '<abc@host>'
  python data/scripts/inbox-triage/imap_helper.py peek      --account NAME --from-archive --id '<abc@host>'
  python data/scripts/inbox-triage/imap_helper.py restore   --account NAME [--from-archive] --id '<abc@host>' [--id ...]

`list` prints JSON [{id, from, to, cc, subject, date, seen, snippet}], oldest
first, capped at --limit. `peek` prints one JSON line per id with the body text.
`mark-read` / `archive` / `trash` / `restore` print one JSON line per id with `ok`, and exit 1 if any failed.
`restore` moves a message from Trash (or, with --from-archive, the Archive folder) back to the inbox and
clears \\Seen, so it comes back unread.

Every mailbox operation goes through the engine's mailbox broker (`lucidos mail`,
see mail_broker.py): the engine holds the password or OAuth token, this script
never does. `--account` is the account name, which is also its name in the
engine's email account settings. Folder settings come from the account's `imap`
block in data/artifacts/email-triage/config.json:
  {"mailbox", "trash_folder", "archive_folder"}
and can be overridden on the command line.
"""
import argparse, datetime as dt, json, os, re, sys
from email.header import decode_header, make_header

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from mail_broker import BrokerError, identity, mail, read, special_folder, summaries, summary_id, summary_uid  # noqa: E402

CONFIG = os.path.join(os.environ.get("LUCIDOS_WORKSPACE", "."), "data/artifacts/email-triage/config.json")
FIELDS = ("mailbox", "trash_folder", "archive_folder")


def hdr(v):
    try:
        return str(make_header(decode_header(v or "")))
    except Exception:
        return v or ""


def account_block(name):
    accounts = json.load(open(CONFIG)).get("accounts", {})
    if isinstance(accounts, list):  # tolerate a list of blocks carrying `name`
        accounts = {a.get("name"): a for a in accounts}
    if name not in accounts:
        sys.exit(f"no account {name!r} in {CONFIG} (have: {', '.join(map(str, accounts))})")
    return accounts[name]


def settings(a):
    c = dict(account_block(a.account).get("imap") or {})
    c.update({k: getattr(a, k) for k in FIELDS if getattr(a, k) is not None})
    c["account"] = a.account
    return c


def text_of(msg, limit=None):
    parts = msg.walk() if msg.is_multipart() else [msg]
    plain = html = None
    for p in parts:
        ct = p.get_content_type()
        if str(p.get("Content-Disposition", "")).startswith("attachment"):
            continue
        if ct in ("text/plain", "text/html"):
            try:
                t = p.get_payload(decode=True).decode(p.get_content_charset() or "utf-8", "replace")
            except Exception:
                continue
            if ct == "text/plain" and plain is None:
                plain = t
            elif ct == "text/html" and html is None:
                html = re.sub(r"<[^>]+>", " ", t)
    t = re.sub(r"\s+", " ", plain or html or "").strip()
    return t[:limit] if limit else t


def trash_folder(c):
    return special_folder(c["account"], "Trash", c.get("trash_folder", "Trash"))


def archive_folder(c):
    return special_folder(c["account"], "Archive", c.get("archive_folder", "Archive"))


def cmd_list(c, criteria, limit):
    folder = c.get("mailbox", "INBOX")
    found, validity = summaries(c["account"], folder, limit, " ".join(criteria + ["UNDELETED"]))
    out = []
    for s in reversed(found):  # the broker pages newest first; print oldest first
        ident = summary_id(s, validity)
        try:  # by UID: a Message-ID can match more than one copy
            m, _ = read(c["account"], folder, summary_uid(s, validity))
        except BrokerError as e:
            if not e.not_found:
                raise
            continue  # expunged since the search
        out.append({
            "id": ident,
            "from": hdr(m["From"]), "to": hdr(m["To"]), "cc": hdr(m["Cc"]),
            "subject": hdr(m["Subject"]), "date": m["Date"],
            "seen": "Seen" in s.get("flags", []),
            "snippet": text_of(m, 400),
        })
    print(json.dumps(out, ensure_ascii=False, indent=1))
    return 0


def cmd_peek(c, ids, from_trash=False, from_archive=False):
    folder = trash_folder(c) if from_trash else archive_folder(c) if from_archive else c.get("mailbox", "INBOX")
    for i in ids:
        try:
            m, _ = read(c["account"], folder, i)
        except BrokerError as e:
            print(json.dumps({"id": i, "error": "not found" if e.not_found else str(e)}))
            continue
        print(json.dumps({"id": i, "body": text_of(m, 8000)}, ensure_ascii=False))
    return 0


def step(verb, c, folder, ident, *extra):
    """(ok, error) for one broker mutation."""
    try:
        mail(verb, c["account"], "--folder", folder, "--message", identity(ident), *extra)
        return True, None
    except BrokerError as e:
        return False, str(e)


def cmd_write(c, ids, action):
    folder = c.get("mailbox", "INBOX")
    dest = trash_folder(c) if action == "trash" else archive_folder(c) if action == "archive" else None
    failed = 0
    for i in ids:
        if action in ("mark-read", "archive"):
            ok, err = step("seen", c, folder, i)
            if ok and action == "archive":  # read first, so a failed move still leaves it read, never lost
                ok, err = step("archive", c, folder, i, "--destination", dest)
        else:
            ok, err = step("trash", c, folder, i, "--destination", dest)
        failed += not ok
        print(json.dumps({"id": i, "ok": ok, "action": action, **({"error": err} if not ok else {})}))
    return 1 if failed else 0


def cmd_restore(c, ids, from_archive=False):
    """The triage retro's undo of `trash` (or, from_archive, of `archive`): back to the inbox, unread."""
    source = archive_folder(c) if from_archive else trash_folder(c)
    failed = 0
    for i in ids:
        ok, err = step("restore", c, source, i)  # the broker always restores to INBOX, whatever `mailbox` says
        if ok:
            if i.startswith("uid:"):  # the UID changed with the move; only a Message-ID finds it again
                ok, err = False, "restored to the inbox but could not mark it unread (no Message-ID)"
            elif not step("unread", c, "INBOX", i)[0]:
                ok, err = False, "restored to the inbox but could not mark it unread"
        failed += not ok
        print(json.dumps({"id": i, "ok": ok, "action": "restore", **({"error": err} if not ok else {})}))
    return 1 if failed else 0


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0],
                                 epilog="Never use read_email on these accounts: it sets \\Seen.")
    ap.add_argument("cmd", choices=["list", "peek", "mark-read", "archive", "trash", "restore"])
    ap.add_argument("--account", required=True, help="account name (key under `accounts` in config.json)")
    ap.add_argument("--since", help="list: YYYY-MM-DD, default today - 2 days")
    ap.add_argument("--unseen", action="store_true", help="list: every unread message instead of a date window")
    ap.add_argument("--limit", type=int, default=50, help="list: newest N messages (default 50)")
    ap.add_argument("--id", action="append", default=[], help="Message-ID (or uid:<uid_validity>:<n>); repeatable")
    ap.add_argument("--mailbox", help="default INBOX")
    ap.add_argument("--trash-folder", help="used only when the server has no \\Trash SPECIAL-USE folder")
    ap.add_argument("--archive-folder", help="used only when the server has no \\Archive SPECIAL-USE folder")
    ap.add_argument("--from-trash", action="store_true", help="peek: read the message in Trash instead of the inbox")
    ap.add_argument("--from-archive", action="store_true",
                    help="peek: read the message in the Archive folder; restore: bring it back from there, not Trash")
    a = ap.parse_args()
    if a.cmd != "list" and not a.id:
        ap.error(f"{a.cmd} needs at least one --id")

    c = settings(a)
    if a.cmd == "list":
        since = dt.date.fromisoformat(a.since) if a.since else dt.date.today() - dt.timedelta(days=2)
        return cmd_list(c, ["UNSEEN"] if a.unseen else ["SINCE", since.strftime("%d-%b-%Y")], a.limit)
    if a.cmd == "peek":
        return cmd_peek(c, a.id, a.from_trash, a.from_archive)
    if a.cmd == "restore":
        return cmd_restore(c, a.id, a.from_archive)
    return cmd_write(c, a.id, a.cmd)


if __name__ == "__main__":
    sys.exit(main())
