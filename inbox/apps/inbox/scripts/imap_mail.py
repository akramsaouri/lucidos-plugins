#!/usr/bin/env python3
"""Mailbox helpers for the Inbox bridge (imap_bridge.py, beside this file).

Every mailbox operation goes through the engine's mailbox broker, `lucidos mail`: the engine holds the
password and talks IMAP itself, and this script never sees a credential. `--account` is the account's name,
which is both its key in triage's data/artifacts/email-triage/config.json and its name in the engine's email
account settings.

Never marks mail read as a side effect: `sync`, `find` and `read` leave flags alone. Messages are addressed by
their Message-ID header (stable across sessions and folder moves) and resolved to a UID pinned to its folder's
UIDVALIDITY just before a write. A message with no Message-ID gets `uid:<uid_validity>:<uid>`, good only until
the server renumbers the folder (then the broker refuses it rather than guess).

From the account's `imap` block only the folder fallbacks are read: `mailbox` (default INBOX), and
`archive_folder` / `trash_folder` for a server that flags no RFC 6154 special-use folder.
"""
import base64, json, os, re, subprocess
from email.header import decode_header, make_header

ROOT = os.environ.get("LUCIDOS_WORKSPACE") or os.getcwd()
CONFIG = os.path.join(ROOT, "data", "artifacts", "email-triage", "config.json")
MAX_PAGE = 100  # the broker's page cap
# RFC 6154 special-use attributes, and the names servers use when they send none.
SPECIAL_ATTRS = {"archive": "archive", "sent": "sent", "drafts": "drafts", "junk": "junk", "trash": "trash"}
SPECIAL_NAMES = {"archive": "archive", "sent": "sent", "sent items": "sent", "sent messages": "sent", "drafts": "drafts",
                 "spam": "junk", "junk": "junk", "trash": "trash", "deleted items": "trash", "deleted messages": "trash"}
FALLBACK = {"archive": ("archive_folder", "Archive"), "trash": ("trash_folder", "Trash")}


class BrokerError(RuntimeError):
    @property
    def not_found(self):
        """The message is not in the folder, as opposed to a broker, auth or network failure."""
        return "not found" in str(self).lower()


def accounts():
    """Triage's accounts as {name: block}. The config keys them by name; tolerate a list of blocks too."""
    raw = json.load(open(CONFIG, encoding="utf-8")).get("accounts", {})
    if isinstance(raw, list):
        raw = {a.get("name"): a for a in raw}
    return raw


def imap_accounts():
    """Names of the accounts the bridge serves: `"fetch": "imap"`."""
    return [n for n, b in accounts().items() if isinstance(b, dict) and b.get("fetch") == "imap"]


def settings(name):
    """The account's `imap` block (folder fallbacks only). Raises ValueError for an unknown or non-IMAP account."""
    block = accounts().get(name)
    if not isinstance(block, dict):
        raise ValueError(f"no account {name!r} in the triage config")
    if block.get("fetch") != "imap":
        raise ValueError(f"{name!r} is not an IMAP account (fetch is {block.get('fetch')!r})")
    return dict(block.get("imap") or {})


def mail(verb, account, *args):
    """One `lucidos mail` call -> its JSON. A nonzero exit raises BrokerError, never an empty result."""
    try:
        r = subprocess.run(["lucidos", "mail", verb, "--account", account, *args],
                           capture_output=True, text=True, timeout=120)
    except subprocess.TimeoutExpired:
        raise BrokerError(f"lucidos mail {verb} timed out")
    if r.returncode != 0:
        raise BrokerError((r.stderr or r.stdout).strip()[:400] or f"lucidos mail {verb} exited {r.returncode}")
    return json.loads(r.stdout)


def uid_identity(uid, uid_validity):
    return json.dumps({"kind": "uid", "uid": int(uid), "uid_validity": int(uid_validity)})


def msg_id(summary, uid_validity):
    """Stable id for a broker summary: its Message-ID in angle brackets, else an epoch-pinned UID."""
    mid = (summary.get("message_id") or "").strip()
    if mid:
        return mid if mid.startswith("<") else f"<{mid}>"
    return f"uid:{uid_validity}:{summary['uid']}"


def summaries(account, folder, limit, search="UNDELETED"):
    """Newest `limit` summaries in `folder`, newest first, plus the folder's uid_validity."""
    out, before, validity = [], None, None
    while len(out) < limit:
        args = ["--folder", folder, "--limit", str(min(MAX_PAGE, limit - len(out))), "--search", search]
        if before is not None:
            args += ["--before-uid", str(before), "--uid-validity", str(validity)]
        page = mail("sync", account, *args)
        validity = page["uid_validity"]
        out += page.get("messages") or []
        before = page.get("next_before_uid")
        if before is None:
            break
    return out[:limit], validity


def resolve(account, folder, ident):
    """The `--message` identity (UID + UIDVALIDITY) of `ident` in `folder` right now, or None if it isn't there.
    A Message-ID is searched for and the newest exact match wins; a `uid:` id is taken as it stands."""
    if ident.startswith("uid:"):
        parts = ident.split(":")
        if len(parts) != 3 or not parts[1].isdigit() or not parts[2].isdigit():
            raise BrokerError(f"{ident!r}: a UID id needs its folder epoch (uid:<uid_validity>:<uid>); resync")
        return uid_identity(parts[2], parts[1])
    bare = ident.strip().strip("<>")
    if not bare or re.search(r'[\x00-\x1f"\\]', bare):
        raise BrokerError(f"{ident!r} is not a usable Message-ID")
    page = mail("find", account, "--folder", folder, "--search", f'HEADER Message-ID "{bare}"', "--limit", "20")
    hits = [m for m in page.get("messages") or [] if (m.get("message_id") or "").strip().strip("<>") == bare]
    if not hits:
        return None
    return uid_identity(max(int(m["uid"]) for m in hits), page["uid_validity"])


def attachment(account, folder, identity, index):
    """Bytes of one attachment, by its zero-based index in `read`'s list."""
    d = mail("attachment", account, "--folder", folder, "--message", identity, "--index", str(index))
    for k in ("data_base64", "base64", "content_base64", "data", "content"):
        if isinstance(d.get(k), str):
            return base64.b64decode(d[k])
    inner = d.get("attachment")
    if isinstance(inner, dict):
        for k in ("data_base64", "base64", "content_base64", "data", "content"):
            if isinstance(inner.get(k), str):
                return base64.b64decode(inner[k])
    raise BrokerError("the broker's attachment answer carries no base64 data")


def folder_attrs(f):
    """A broker folder's attributes, normalized to `\\Name` (`Extension("\\\\HasNoChildren")` -> `\\HasNoChildren`)."""
    out = []
    for a in f.get("attributes") or []:
        mm = re.match(r'^Extension\("(.*)"\)$', a)
        name = (mm.group(1) if mm else a).replace("\\\\", "\\").lstrip("\\")
        if name:
            out.append("\\" + name)
    return out


def special_of(attrs, leaf):
    low = {a.lstrip("\\").lower() for a in attrs}
    return next((SPECIAL_ATTRS[a] for a in low if a in SPECIAL_ATTRS), "") or SPECIAL_NAMES.get(leaf.lower(), "")


def special_folder(folders, c, role):
    """The folder flagged for `role` (archive | trash), else the configured name, else the common default."""
    for f in folders:
        if role in {a.lstrip("\\").lower() for a in folder_attrs(f)}:
            return f["name"]
    key, default = FALLBACK[role]
    return c.get(key) or default


def hdr(v):
    try:
        return str(make_header(decode_header(v or "")))
    except Exception:
        return v or ""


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
