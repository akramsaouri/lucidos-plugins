#!/usr/bin/env python3
"""IMAP bridge for the Inbox app (apps/inbox), for triage accounts with `"fetch": "imap"`.

An app frame cannot reach a mailbox, so the app emits an event and the "Inbox — IMAP bridge" script trigger
runs this file. Every request names its account (the key in triage's config.json, which is also its name in
the engine's email account settings), and every answer is an `InboxImapResult` event carrying the same
request_id and account:

  InboxImapSyncRequested    {request_id, account?}     no account: every IMAP account
  InboxImapActionRequested  {request_id, account, op: read|unread|archive|trash, ids}
  InboxImapActionRequested  {request_id, account, op: restore, ids, from_folder: archive|trash, mark_unread}
  InboxImapActionRequested  {request_id, account, op: send, ...}            -> refused, see SEND_UNSUPPORTED
  InboxImapActionRequested  {request_id, account, op: folders}               -> payload.folders
  InboxImapActionRequested  {request_id, account, op: folder, folder, limit} -> payload.file (one folder's snapshot)
  EmailTriageCompleted      a triage run finished: resync each IMAP account in its account_results

Every mailbox call goes through the engine's mailbox broker (`lucidos mail`, wrapped in imap_mail.py): the
engine holds the password, this script never does. `sync`, `find` and `read` never change flags, so nothing
here marks anything read by looking.

Every request except the two read-only folder ops (and the refused send) ends with a fresh snapshot of that
account's INBOX in artifacts/inbox/cache/imap-<slug>.json (attachments in cache/imap-<slug>-att/). `folder`
writes the newest `limit` messages of that folder to cache/imap-<slug>-folder-<folder>-<hash>.json
(attachments in cache/imap-<slug>-folder-att/). A broker call takes seconds, so a message already in the
previous snapshot under the same UID and UIDVALIDITY keeps its parsed body and only its flags are refreshed.
The cache holds mail bodies, so it is written straight to disk, never through `lucidos data write`, and
carries its own `.gitignore` so the workspace repo never commits it.
"""
import base64, email, hashlib, json, os, re, subprocess, sys, time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from email import policy

sys.dont_write_bytecode = True  # no __pycache__ in the plugin's app folder, which would read as a local edit
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import imap_mail as I  # noqa: E402

os.chdir(I.ROOT)
CACHE_DIR = os.path.join("data", "artifacts", "inbox", "cache")
CACHE_URL = "artifacts/inbox/cache/"
SEEN_DIR = os.path.join(CACHE_DIR, ".requests")
MAX_ATT, MAX_INLINE, MAX_MSGS, MAX_FOLDER_MSGS = 5 << 20, 400 << 10, 100, 50
PARALLEL = 6  # concurrent broker reads; each round trip takes a few seconds
WRITE_OPS = {"read", "unread", "archive", "trash", "restore"}
FOLDER_OPS = {"folders", "folder"}
# `lucidos mail send` only opens a confirmation form in the calling thread, and a script trigger has no thread,
# so the broker refuses it here. Say so plainly rather than fail silently.
SEND_UNSUPPORTED = "sending from Inbox isn't supported for IMAP accounts yet"


def slug_for(name):
    """Triage's sidecar slug: lowercased and hyphenated, with only a "Gmail - " prefix dropped."""
    return re.sub(r"[^a-z0-9]+", "-", re.sub(r"^Gmail\s*-\s*", "", name, flags=re.I).strip().lower())


def ensure_cache():
    os.makedirs(CACHE_DIR, exist_ok=True)
    ignore = os.path.join(CACHE_DIR, ".gitignore")
    if not os.path.exists(ignore):
        with open(ignore, "w") as f:
            f.write("# Inbox's mail cache: message bodies and attachments. Never commit it.\n*\n")


def first_time(request_id):
    """True once per request_id. A second bridge trigger (say, one registered by hand before the plugin) gets
    False, so the same request is never handled twice."""
    if not request_id:
        return True
    os.makedirs(SEEN_DIR, exist_ok=True)
    now = time.time()
    for f in os.listdir(SEEN_DIR):
        try:
            if now - os.path.getmtime(os.path.join(SEEN_DIR, f)) > 86400:
                os.remove(os.path.join(SEEN_DIR, f))
        except OSError:
            pass
    try:
        os.close(os.open(os.path.join(SEEN_DIR, hashlib.sha1(str(request_id).encode()).hexdigest()), os.O_CREAT | os.O_EXCL | os.O_WRONLY))
        return True
    except FileExistsError:
        return False


def emit(payload):
    ok, err = payload.get("ok"), str(payload.get("error") or "")[:200]
    who = payload.get("account") or "?"
    payload["summary"] = f"Inbox IMAP bridge: {payload.get('op') or '?'} for {who} {'ok' if ok else 'failed'}" + ("" if ok or not err else f" ({err})")
    subprocess.run(["lucidos", "events", "emit", "InboxImapResult", "--payload", json.dumps(payload, ensure_ascii=False)],
                   capture_output=True, timeout=30)


def decode_part(p):
    raw = p.get_payload(decode=True) or b""
    try:
        return raw.decode(p.get_content_charset() or "utf-8", "replace")
    except LookupError:
        return raw.decode("utf-8", "replace")


def save_att(data, name, ct, att_dir, att_url):
    ext = re.sub(r"[^A-Za-z0-9.]", "", os.path.splitext(name)[1])[:10] or "." + ct.split("/")[-1][:8]
    fname = hashlib.sha1(data).hexdigest()[:16] + ext
    path = os.path.join(att_dir, fname)
    if not os.path.exists(path):
        with open(path, "wb") as f:
            f.write(data)
    return att_url + fname


def parse(m, att_dir, att_url):
    """-> (html, text, attachments). Small inline (cid:) images are folded into the html as data: URLs."""
    html = text = None
    atts, cids = [], {}
    for p in (m.walk() if m.is_multipart() else [m]):
        if p.is_multipart():
            continue
        ct = p.get_content_type()
        disp = (p.get_content_disposition() or "").lower()
        name = I.hdr(p.get_filename()) if p.get_filename() else ""
        cid = (p.get("Content-ID") or "").strip().strip("<>")
        if ct in ("text/html", "text/plain") and not name and disp != "attachment":
            if ct == "text/html" and html is None:
                html = decode_part(p)
                continue
            if ct == "text/plain" and text is None:
                text = decode_part(p)
                continue
        data = p.get_payload(decode=True) or b""
        if cid and ct.startswith("image/") and len(data) <= MAX_INLINE:
            cids[cid] = f"data:{ct};base64," + base64.b64encode(data).decode()
            if disp != "attachment":
                continue
        if not name and not cid:
            continue
        name = name or f"{cid or 'attachment'}.{ct.split('/')[-1]}"
        item = {"name": name, "type": ct, "size": len(data)}
        if data and len(data) <= MAX_ATT:
            item["path"] = save_att(data, name, ct, att_dir, att_url)
        atts.append(item)
    if html and cids:
        html = re.sub(r"cid:([^\"'\s)>]+)", lambda mm: cids.get(mm.group(1), mm.group(0)), html)
    return html, text, atts


def flag_set(flags):
    return {str(f).lstrip("\\").lower() for f in flags or []}


def epoch_ms(*stamps):
    for s in stamps:
        try:
            return int(datetime.fromisoformat(str(s).replace("Z", "+00:00")).timestamp() * 1000)
        except (TypeError, ValueError):
            continue
    return None


def read_one(name, folder, s, validity, att_dir, att_url):
    """One message, read through the broker (flags untouched), in the snapshot's shape. None if it's gone."""
    ident = I.uid_identity(s["uid"], validity)
    try:
        msg = I.mail("read", name, "--folder", folder, "--message", ident)["message"]
    except I.BrokerError as e:
        if e.not_found:
            return None  # expunged since the listing
        raise
    out = {"date": epoch_ms(msg.get("internal_date"), msg.get("date"), s.get("date"))}
    if msg.get("raw_base64"):
        m = email.message_from_bytes(base64.b64decode(msg["raw_base64"]), policy=policy.compat32)
        html, text, atts = parse(m, att_dir, att_url)
        out.update({
            "from": I.hdr(m["From"]), "to": I.hdr(m["To"]), "cc": I.hdr(m["Cc"]), "reply_to": I.hdr(m["Reply-To"]),
            "subject": I.hdr(m["Subject"]), "references": (m["References"] or "").strip(),
            "in_reply_to": (m["In-Reply-To"] or "").strip(), "snippet": I.text_of(m, 300),
            "html": html, "text": text, "attachments": atts,
        })
        return out
    # No raw source: the decoded text body, with attachments fetched one by one.
    text = msg.get("body") or ""
    atts = []
    for idx, a in enumerate(msg.get("attachments") or []):
        nm = a.get("filename") or a.get("name") or f"attachment-{idx + 1}"
        ct = a.get("content_type") or a.get("mime_type") or "application/octet-stream"
        size = a.get("size")
        item = {"name": nm, "type": ct, "size": size or 0}
        if isinstance(size, int) and 0 < size <= MAX_ATT:
            try:
                data = I.attachment(name, folder, ident, a.get("index", idx))
                item.update(size=len(data), path=save_att(data, nm, ct, att_dir, att_url))
            except I.BrokerError:
                pass  # listed without a download; the row still names it
        atts.append(item)
    out.update({
        "from": msg.get("from") or s.get("from") or "", "to": msg.get("to") or "", "cc": msg.get("cc") or "",
        "reply_to": "", "subject": msg.get("subject") or s.get("subject") or "", "references": "", "in_reply_to": "",
        "snippet": re.sub(r"\s+", " ", text or s.get("preview") or "").strip()[:300],
        "html": None, "text": text, "attachments": atts,
    })
    return out


def previous(path, validity):
    """{uid: message} from the last snapshot at `path`, if it was taken in the same UIDVALIDITY epoch."""
    try:
        snap = json.load(open(path, encoding="utf-8"))
    except Exception:
        return {}
    if snap.get("uid_validity") != validity:
        return {}
    return {str(m.get("uid")): m for m in snap.get("messages") or []}


def fetch(name, folder, limit, att_dir, att_url, prev_path):
    """The newest `limit` undeleted messages of `folder`, newest last, plus the folder's uid_validity."""
    found, validity = I.summaries(name, folder, limit)
    prev = previous(prev_path, validity)
    found.reverse()  # the broker pages newest first; snapshots are oldest first

    def one(s):
        uid = str(s["uid"])
        old = prev.get(uid)
        if old and all(os.path.exists(os.path.join(att_dir, a["path"].rsplit("/", 1)[-1]))
                       for a in old.get("attachments") or [] if a.get("path")):
            base = {k: v for k, v in old.items() if k not in ("seen", "answered", "flagged")}
        else:
            base = read_one(name, folder, s, validity, att_dir, att_url)
            if base is None:
                return None
        flags = flag_set(s.get("flags"))
        mid = I.msg_id(s, validity)
        return {**base, "id": mid, "uid": uid, "message_id": mid if mid.startswith("<") else "",
                "seen": "seen" in flags, "answered": "answered" in flags, "flagged": "flagged" in flags}

    with ThreadPoolExecutor(PARALLEL) as pool:
        msgs = [m for m in pool.map(one, found) if m]
    return msgs, validity


def write_json(target, data):
    with open(target + ".tmp", "w") as f:
        json.dump(data, f, ensure_ascii=False)
    os.replace(target + ".tmp", target)


def now_iso():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def sync(name, c):
    slug = slug_for(name)
    att_dir = os.path.join(CACHE_DIR, f"imap-{slug}-att")
    os.makedirs(att_dir, exist_ok=True)
    target = os.path.join(CACHE_DIR, f"imap-{slug}.json")
    msgs, validity = fetch(name, c.get("mailbox", "INBOX"), MAX_MSGS, att_dir, f"{CACHE_URL}imap-{slug}-att/", target)
    keep = {a["path"].rsplit("/", 1)[-1] for m in msgs for a in m["attachments"] if a.get("path")}
    for f in os.listdir(att_dir):
        if f not in keep:
            os.remove(os.path.join(att_dir, f))
    write_json(target, {"account": name, "synced_at": now_iso(), "uid_validity": validity, "messages": msgs})
    return len(msgs)


def mutf7(s):
    """Decode an IMAP modified UTF-7 mailbox name (RFC 3501 5.1.3) for display; a decoded name passes through."""
    def dec(mm):
        b = mm.group(1)
        if not b:
            return "&"
        b = b.replace(",", "/")
        try:
            return base64.b64decode(b + "=" * (-len(b) % 4)).decode("utf-16-be")
        except Exception:
            return mm.group(0)
    return re.sub(r"&([A-Za-z0-9+,]*)-", dec, s)


def cache_name(slug, path):
    fslug = re.sub(r"[^a-z0-9]+", "-", mutf7(path).lower()).strip("-")[:40] or "folder"
    return f"imap-{slug}-folder-{fslug}-{hashlib.sha1(path.encode()).hexdigest()[:6]}.json"


def list_folders(name, slug, status=True):
    """-> [{path, name, delim, flags, special, messages, unseen, cache}]. `path` is the name to send back to the
    broker; `name` is it decoded for display. \\Noselect containers are left out."""
    out = []
    for f in I.mail("folders", name).get("folders") or []:
        path = f.get("name") or ""
        attrs = I.folder_attrs(f)
        if not path or {a.lower() for a in attrs} & {"\\noselect", "\\nonexistent"}:
            continue
        delim = f.get("delimiter")
        shown = mutf7(path)
        leaf = shown.rsplit(delim, 1)[-1] if delim else shown
        out.append({"path": path, "name": shown, "delim": delim, "flags": attrs, "special": I.special_of(attrs, leaf),
                    "cache": cache_name(slug, path)})
    if status:
        def counts(item):
            try:
                item["messages"] = int(I.mail("folder", name, "--folder", item["path"]).get("exists") or 0)
                unseen, _ = I.summaries(name, item["path"], I.MAX_PAGE, "UNSEEN UNDELETED")
                item["unseen"] = len(unseen)  # capped at one page: a badge, not an audit
            except Exception:
                pass  # a count is a nicety; the folder still opens
        with ThreadPoolExecutor(PARALLEL) as pool:
            list(pool.map(counts, [i for i in out if i["path"].upper() != "INBOX"]))
    return out


def fetch_folder(name, p):
    """Snapshot the newest messages of one folder into its cache file, without touching flags."""
    slug = slug_for(name)
    path = str(p.get("folder") or "")
    if not path or path.upper() == "INBOX":
        raise ValueError("folder must name a folder other than INBOX")
    if path not in {f["path"] for f in list_folders(name, slug, status=False)}:
        raise ValueError(f"no folder {path!r} on the server")
    try:
        limit = max(1, min(MAX_FOLDER_MSGS, int(p.get("limit") or 30)))
    except (TypeError, ValueError):
        limit = 30
    att_dir = os.path.join(CACHE_DIR, f"imap-{slug}-folder-att")
    os.makedirs(att_dir, exist_ok=True)
    fname = cache_name(slug, path)
    target = os.path.join(CACHE_DIR, fname)
    msgs, validity = fetch(name, path, limit, att_dir, f"{CACHE_URL}imap-{slug}-folder-att/", target)
    write_json(target, {"account": name, "folder": path, "synced_at": now_iso(), "uid_validity": validity, "messages": msgs})
    keep, prefix = set(), f"imap-{slug}-folder-"
    for snap in os.listdir(CACHE_DIR):
        if snap.startswith(prefix) and snap.endswith(".json"):
            try:
                for m in json.load(open(os.path.join(CACHE_DIR, snap))).get("messages", []):
                    keep.update(a["path"].rsplit("/", 1)[-1] for a in m.get("attachments", []) if a.get("path"))
            except Exception:
                pass
    for f in os.listdir(att_dir):
        if f not in keep:
            os.remove(os.path.join(att_dir, f))
    return {"folder": path, "file": fname, "count": len(msgs)}


def act(name, c, op, ids, source=None, mark_unread=False):
    """Apply one write op to each id. Each Message-ID is resolved to its current UID right before the write."""
    inbox = c.get("mailbox", "INBOX")
    folders = I.mail("folders", name).get("folders") or [] if op in ("archive", "trash", "restore") else []
    if op == "restore":
        if source not in ("archive", "trash"):
            raise ValueError(f"restore only from archive or trash, not {source!r}")
        folder = I.special_folder(folders, c, source)
    else:
        folder = inbox
    dest = I.special_folder(folders, c, op) if op in ("archive", "trash") else None
    res = []
    for i in ids:
        try:
            if op == "restore" and i.startswith("uid:"):
                raise I.BrokerError("no Message-ID, so it can't be found again after the move")
            ident = I.resolve(name, folder, i)
            if not ident:
                res.append({"id": i, "ok": False, "error": f"not in {folder}"})
                continue
            step = lambda verb, *extra: I.mail(verb, name, "--folder", folder, "--message", ident, *extra)  # noqa: E731
            if op == "read":
                step("seen")
            elif op == "unread":
                step("unread")
            elif op == "archive":
                step("seen")  # read first, so a failed move still leaves it read, never lost
                step("archive", "--destination", dest)
            elif op == "trash":
                step("trash", "--destination", dest)
            elif op == "restore":
                step("restore")  # the broker always restores to INBOX
            r = {"id": i, "ok": True}
            if op == "restore" and mark_unread:
                try:
                    back = I.resolve(name, "INBOX", i)
                    if not back:
                        raise I.BrokerError("not found in INBOX after the move")
                    I.mail("unread", name, "--folder", "INBOX", "--message", back)
                except I.BrokerError as e:
                    r["warning"] = f"restored, but not marked unread: {e}"[:200]
            res.append(r)
        except I.BrokerError as e:
            res.append({"id": i, "ok": False, "error": str(e)[:200]})
    return res


def handle(name, op, p):
    out = {"request_id": p.get("request_id"), "account": name, "op": op, "ids": p.get("ids") or []}
    try:
        c = I.settings(name)
    except ValueError as e:  # not an IMAP account
        out.update(ok=False, error=str(e))
        return out
    if op == "send":
        out.update(ok=False, error=SEND_UNSUPPORTED)
        return out
    try:
        if op in WRITE_OPS:
            out["results"] = act(name, c, op, out["ids"], p.get("from_folder"), bool(p.get("mark_unread")))
            out["ok"] = bool(out["results"]) and all(r["ok"] for r in out["results"])
            if not out["ok"]:
                out["error"] = "; ".join(f"{r['id']}: {r.get('error')}" for r in out["results"] if not r["ok"]) or "no ids"
        elif op == "folders":
            out["folders"] = list_folders(name, slug_for(name))
            out["ok"] = True
        elif op == "folder":
            out.update(fetch_folder(name, p))
            out["ok"] = True
        elif op == "sync":
            out["ok"] = True
        else:
            out.update(ok=False, error=f"unknown op {op!r}")
            return out
        if op not in FOLDER_OPS:  # browsing a folder changes nothing, so INBOX needs no fresh snapshot
            try:
                out["count"], out["synced"] = sync(name, c), True
            except Exception as e:
                out["sync_error"] = str(e)[:200]
                if op == "sync":
                    out.update(ok=False, error=f"sync failed: {e}"[:300])
    except Exception as e:
        out.update(ok=False, error=str(e)[:300])
    return out


def main():
    raw = json.loads(os.environ.get("TRIGGER_EVENT_PAYLOAD") or "{}")
    ours = any(k in raw for k in ("op", "request_id", "account", "account_results"))
    p = raw if ours or not isinstance(raw.get("payload"), dict) else raw["payload"]
    etype = os.environ.get("TRIGGER_EVENT_TYPE") or ""
    op = p.get("op") or ("sync" if etype in ("InboxImapSyncRequested", "EmailTriageCompleted") else "")
    # The trigger only fires actions for a device (the Inbox app); refuse here too, so a bridge trigger registered
    # without that condition still won't move mail for an agent or script. `actor` is the engine's, never the
    # emitter's. A payload with no actor at all is left to the trigger's condition.
    kind = (p.get("actor") or {}).get("kind")
    if op in WRITE_OPS | {"send"} and kind and kind != "device":
        emit({"request_id": p.get("request_id"), "account": p.get("account"), "op": op, "ok": False,
              "error": f"refused: only the Inbox app can ask the bridge to change or send mail, not a {kind} emit"})
        return
    ensure_cache()
    served = I.imap_accounts()
    if etype == "EmailTriageCompleted":
        # Fires on every triage run; only an IMAP account's run needs a resync, and the rest exit silently.
        targets = [n for n in (p.get("account_results") or {}) if n in served]
    elif p.get("account"):
        targets = [p["account"]]
    elif op == "sync":
        targets = served
    else:
        emit({"request_id": p.get("request_id"), "op": op, "ok": False, "error": "the request names no account"})
        return
    if not targets or not first_time(p.get("request_id")):
        return
    for name in targets:
        emit(handle(name, op, p))


if __name__ == "__main__":
    main()
