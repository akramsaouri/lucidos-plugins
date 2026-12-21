"""Thin wrapper over `lucidos mail`, the engine's mailbox broker.

The engine holds the mailbox password or OAuth token and talks IMAP itself; a
script never sees a credential (workspace-layout knowhow, § Credentials in
subprocesses). Every call here shells out to `lucidos mail <verb> --account ...`
and returns its JSON. A broker error exits nonzero and raises `BrokerError`,
never an empty result.

Message identities: a Message-ID (with or without angle brackets), or a UID
pinned to its folder epoch, written `uid:<uid_validity>:<uid>`. A bare
`uid:<n>` carries no epoch, so it is refused rather than guessed.
"""
import base64
import email
import json
import subprocess

MAX_PAGE = 100  # the broker's page cap


class BrokerError(RuntimeError):
    @property
    def not_found(self):
        """The message is not in the folder, as opposed to a broker, auth or network failure."""
        return "not found" in str(self).lower()


def mail(verb, account, *args):
    r = subprocess.run(["lucidos", "mail", verb, "--account", account, *args],
                       capture_output=True, text=True)
    if r.returncode != 0:
        raise BrokerError((r.stderr or r.stdout).strip() or f"lucidos mail {verb} exited {r.returncode}")
    return json.loads(r.stdout)


def identity(ident):
    """JSON `--message` argument for a Message-ID or a `uid:<validity>:<uid>` id."""
    if ident.startswith("uid:"):
        parts = ident.split(":")
        if len(parts) != 3:
            raise BrokerError(f"{ident!r}: UID ids need their folder epoch (uid:<uid_validity>:<uid>); re-list")
        return json.dumps({"kind": "uid", "uid": int(parts[2]), "uid_validity": int(parts[1])})
    return json.dumps({"kind": "message-id", "message_id": ident})


def summary_uid(summary, uid_validity):
    """The epoch-pinned UID id for a summary, to read exactly the message just listed."""
    return f"uid:{uid_validity}:{summary['uid']}"


def summary_id(summary, uid_validity):
    """Stable id for a summary: its Message-ID in angle brackets, else an epoch-pinned UID."""
    mid = (summary.get("message_id") or "").strip()
    if mid:
        return mid if mid.startswith("<") else f"<{mid}>"
    return summary_uid(summary, uid_validity)


def summaries(account, folder, limit, search=None):
    """Newest `limit` message summaries in `folder`, newest first, plus the folder's uid_validity."""
    out, before, validity = [], None, None
    while len(out) < limit:
        args = ["--folder", folder, "--limit", str(min(MAX_PAGE, limit - len(out)))]
        if search:
            args += ["--search", search]
        if before is not None:
            args += ["--before-uid", str(before), "--uid-validity", str(validity)]
        page = mail("find" if search else "sync", account, *args)
        validity = page["uid_validity"]
        out += page["messages"]
        before = page.get("next_before_uid")
        if before is None:
            break
    return out[:limit], validity


def read(account, folder, ident):
    """(email.message.Message, broker message dict) for one message. Never changes flags."""
    msg = mail("read", account, "--folder", folder, "--message", identity(ident))["message"]
    return email.message_from_bytes(base64.b64decode(msg["raw_base64"])), msg


def special_folder(account, use, fallback):
    """The folder carrying the SPECIAL-USE attribute `use` (Trash, Archive), else `fallback`."""
    for f in mail("folders", account)["folders"]:
        if use in f.get("attributes", []):
            return f["name"]
    return fallback
