#!/usr/bin/env python3
r"""Snapshot an IMAP mailbox WITHOUT marking anything read.

Why this exists
---------------
The obvious way to triage an IMAP account is `read_emails(account,
search="UNSEEN")` followed by `read_email(uid)` per message. That is a trap: both
tools fetch the message with a plain `FETCH BODY[]` / `RFC822`, and the IMAP spec
says a non-peek body fetch SETS the `\Seen` flag. So the act of reading a message
in order to decide whether it needs the user marks it read — including mail the
user has never opened, which then shows up read on their phone.

Observed in a live workspace: one `read_emails(limit=50)` against Exchange Online
cleared the unread state of all 50 fetched messages, 13 of them genuine unreads,
which had to be restored by hand with `STORE -FLAGS \Seen`.

This script fetches the same data without the side effect, through the engine's
mailbox broker (`lucidos mail`, see mail_broker.py): `sync` lists the newest
summaries and `read` returns each raw message, and neither changes a flag. The
broker holds the password or OAuth token; this script never sees one.

The run then works entirely off the snapshot: rules, AI categorization, the
notified ledger and the output file all read `body_text` / `body_html` from the
JSON rather than touching the mailbox again. `\Seen` is only ever set on purpose,
by a `read` action or a `no_action_clear: "read"` verdict.

Usage
-----
    python data/scripts/inbox-triage/snapshot_imap.py --account "Outlook" [--limit 50]

Config
------
Reads the account block from `artifacts/email-triage/config.json`. `--account`
must also name an email account configured in the engine (password or OAuth);
that is where the broker finds the server and the credential. The block needs:

    {
      "name": "Outlook",
      "slug": "outlook"                 // optional, defaults to the name slugged
    }

Output
------
`artifacts/email-triage/inbox-<slug>.json` — the most recent N inbox messages
regardless of read state, newest first. Not only the unseen ones: a consumer that
offers an "All" view would otherwise be shown a filtered mailbox and lie about it.
The unseen set is `[m for m in snapshot["messages"] if m["unread"]]`.
"""

from __future__ import annotations

import argparse
import email
import email.header
import email.utils
import json
import os
import re
import sys
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from mail_broker import BrokerError, read, summaries  # noqa: E402

CONFIG_PATH = Path("data/artifacts/email-triage/config.json")
OUT_DIR = Path("data/artifacts/email-triage")

# A snapshot of 50 messages with full HTML gets large fast, and no known consumer
# has an attachment UI. Cap the bodies, drop the attachments.
MAX_HTML = 100_000
MAX_TEXT = 100_000
PREVIEW_CHARS = 200


def load_account(name: str) -> dict:
    if not CONFIG_PATH.exists():
        raise SystemExit(f"{CONFIG_PATH} not found — is the plugin set up?")
    accounts = json.loads(CONFIG_PATH.read_text(encoding="utf-8")).get("accounts", {})
    # The app keys accounts by name; tolerate a list of blocks carrying `name` too.
    if isinstance(accounts, dict):
        accounts = [{**block, "name": key} for key, block in accounts.items()]
    for account in accounts:
        if account.get("name") == name:
            return account
    known = ", ".join(a.get("name", "?") for a in accounts)
    raise SystemExit(f"no account named {name!r} in {CONFIG_PATH} (have: {known})")


def decode_header(value: str | None) -> str:
    """Decode a MIME-encoded header (=?utf-8?B?...?=) into plain text."""
    if not value:
        return ""
    out = []
    for chunk, enc in email.header.decode_header(value):
        if isinstance(chunk, bytes):
            try:
                out.append(chunk.decode(enc or "utf-8", errors="replace"))
            except (LookupError, UnicodeDecodeError):
                out.append(chunk.decode("utf-8", errors="replace"))
        else:
            out.append(chunk)
    return "".join(out).strip()


def part_text(part) -> str:
    payload = part.get_payload(decode=True)
    if payload is None:
        return ""
    charset = part.get_content_charset() or "utf-8"
    try:
        return payload.decode(charset, errors="replace")
    except LookupError:
        return payload.decode("utf-8", errors="replace")


def extract_bodies(msg) -> tuple[str, str]:
    """Return (text, html); either may be empty."""
    text_parts: list[str] = []
    html_parts: list[str] = []
    if msg.is_multipart():
        for part in msg.walk():
            if part.get_content_maintype() == "multipart":
                continue
            if "attachment" in str(part.get("Content-Disposition") or "").lower():
                continue
            ctype = part.get_content_type()
            if ctype == "text/plain":
                text_parts.append(part_text(part))
            elif ctype == "text/html":
                html_parts.append(part_text(part))
    else:
        body = part_text(msg)
        (html_parts if msg.get_content_type() == "text/html" else text_parts).append(body)
    return "\n".join(text_parts).strip(), "\n".join(html_parts).strip()


def strip_html(html: str) -> str:
    text = re.sub(r"(?is)<(script|style).*?</\1>", " ", html)
    text = re.sub(r"(?s)<[^>]+>", " ", text)
    for entity, char in (("&nbsp;", " "), ("&amp;", "&"), ("&lt;", "<"),
                         ("&gt;", ">"), ("&quot;", '"'), ("&#39;", "'")):
        text = text.replace(entity, char)
    return re.sub(r"\s+", " ", text).strip()


def parse_date(msg, internal_date: str | None) -> str:
    raw = msg.get("Date")
    if raw:
        try:
            dt = email.utils.parsedate_to_datetime(raw)
            if dt is not None:
                if dt.tzinfo is None:
                    dt = dt.replace(tzinfo=timezone.utc)
                return dt.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
        except (TypeError, ValueError):
            pass
    if internal_date:
        try:
            return (datetime.fromisoformat(internal_date).astimezone(timezone.utc)
                    .isoformat().replace("+00:00", "Z"))
        except ValueError:
            pass
    return ""


def fetch_snapshot(account: dict, limit: int) -> list[dict]:
    name = account["name"]
    try:
        found, validity = summaries(name, "INBOX", limit)
    except BrokerError as e:
        raise SystemExit(f"mailbox broker could not list INBOX for {name!r}: {e}")

    messages: list[dict] = []
    for s in found:  # the broker pages newest first
        try:
            msg, meta = read(name, "INBOX", f"uid:{validity}:{s['uid']}")
        except BrokerError as e:
            if not e.not_found:
                raise SystemExit(f"mailbox broker could not read INBOX uid {s['uid']} for {name!r}: {e}")
            continue  # expunged since the listing
        from_name, from_addr = email.utils.parseaddr(msg.get("From", ""))
        text, html = extract_bodies(msg)

        messages.append({
            "uid": int(s["uid"]),
            "from_name": decode_header(from_name) or from_addr or "(unknown)",
            "from_addr": from_addr,
            "subject": decode_header(msg.get("Subject")),
            "date": parse_date(msg, meta.get("internal_date")),
            "preview": (text or strip_html(html))[:PREVIEW_CHARS].strip(),
            "unread": "Seen" not in s.get("flags", []),
            "body_text": text[:MAX_TEXT],
            "body_html": html[:MAX_HTML],
        })
    return messages


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--account", required=True, help="account 'name' from config.json")
    ap.add_argument("--limit", type=int, default=50, help="most recent N inbox messages")
    ap.add_argument("--stdout", action="store_true", help="print JSON instead of writing the snapshot")
    args = ap.parse_args()

    account = load_account(args.account)
    payload = {
        "account": account["name"],
        "synced_at": datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
        "messages": fetch_snapshot(account, args.limit),
    }

    if args.stdout:
        json.dump(payload, sys.stdout, ensure_ascii=False)
        return 0

    slug = account.get("slug") or re.sub(r"[^a-z0-9]+", "-", account["name"].lower()).strip("-")
    out = OUT_DIR / f"inbox-{slug}.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    unread = sum(1 for m in payload["messages"] if m["unread"])
    print(f"wrote {out} — {len(payload['messages'])} messages, {unread} unread (no flags touched)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
