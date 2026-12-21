"""The Inbox IMAP bridge reaches every mailbox through the engine's mail broker (`lucidos mail`), never a stored
credential: sends are refused plainly, Message-IDs resolve to an epoch-pinned UID, and folder attributes normalize."""
import importlib.util
import json
import os
import sys
import tempfile
import unittest
from unittest import mock

SCRIPTS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "inbox", "apps", "inbox", "scripts")


def load(name):
    spec = importlib.util.spec_from_file_location(name, os.path.join(SCRIPTS, name + ".py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class BridgeTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # The bridge chdirs into the workspace at import, so give it a throwaway one with an IMAP account.
        cls.cwd = os.getcwd()
        cls.ws = tempfile.TemporaryDirectory()
        cfg = os.path.join(cls.ws.name, "data", "artifacts", "email-triage")
        os.makedirs(cfg)
        with open(os.path.join(cfg, "config.json"), "w") as f:
            json.dump({"accounts": {"Work": {"fetch": "imap", "imap": {"archive_folder": "Old mail"}},
                                    "Mail": {"fetch": "gmail-api"}}}, f)
        with mock.patch.dict(os.environ, {"LUCIDOS_WORKSPACE": cls.ws.name}):
            sys.modules.pop("imap_mail", None)
            cls.B = load("imap_bridge")
        cls.I = cls.B.I

    @classmethod
    def tearDownClass(cls):
        os.chdir(cls.cwd)
        cls.ws.cleanup()

    def test_send_is_refused_without_touching_the_broker(self):
        with mock.patch.object(self.I, "mail", side_effect=AssertionError("no broker call")):
            out = self.B.handle("Work", "send", {"request_id": "r1", "to": "a@example.com", "body": "hi"})
        self.assertEqual((out["ok"], out["error"]), (False, self.B.SEND_UNSUPPORTED))

    def test_a_non_imap_account_is_refused(self):
        out = self.B.handle("Mail", "sync", {"request_id": "r2"})
        self.assertFalse(out["ok"])
        self.assertIn("not an IMAP account", out["error"])

    def test_imap_accounts_are_the_config_keys(self):
        self.assertEqual(self.I.imap_accounts(), ["Work"])

    def test_every_broker_call_names_the_account(self):
        run = mock.Mock(return_value=mock.Mock(returncode=0, stdout='{"folders": []}', stderr=""))
        with mock.patch.object(self.I.subprocess, "run", run):
            self.assertEqual(self.I.mail("folders", "Work"), {"folders": []})
        self.assertEqual(run.call_args[0][0], ["lucidos", "mail", "folders", "--account", "Work"])

    def test_a_broker_failure_raises_never_an_empty_answer(self):
        run = mock.Mock(return_value=mock.Mock(returncode=1, stdout="", stderr="message not found"))
        with mock.patch.object(self.I.subprocess, "run", run), self.assertRaises(self.I.BrokerError) as e:
            self.I.mail("read", "Work")
        self.assertTrue(e.exception.not_found)

    def test_a_message_id_resolves_to_the_newest_exact_match(self):
        page = {"uid_validity": 9, "messages": [{"uid": 3, "message_id": "<a@x>"}, {"uid": 8, "message_id": "<a@x>"},
                                                {"uid": 12, "message_id": "<a@x.other>"}]}
        with mock.patch.object(self.I, "mail", return_value=page) as m:
            ident = self.I.resolve("Work", "INBOX", "<a@x>")
        self.assertEqual(json.loads(ident), {"kind": "uid", "uid": 8, "uid_validity": 9})
        self.assertIn('HEADER Message-ID "a@x"', m.call_args[0])

    def test_uid_ids_need_their_epoch(self):
        self.assertEqual(json.loads(self.I.resolve("Work", "INBOX", "uid:9:4")), {"kind": "uid", "uid": 4, "uid_validity": 9})
        with self.assertRaises(self.I.BrokerError):
            self.I.resolve("Work", "INBOX", "uid:4")

    def test_folder_attributes_normalize_and_pick_special_folders(self):
        folders = [{"name": "INBOX", "attributes": ['Extension("\\\\HasNoChildren")']},
                   {"name": "Bin", "attributes": ["\\Trash"]}]
        self.assertEqual(self.I.folder_attrs(folders[0]), ["\\HasNoChildren"])
        self.assertEqual(self.I.special_folder(folders, {}, "trash"), "Bin")
        self.assertEqual(self.I.special_folder(folders, {"archive_folder": "Old mail"}, "archive"), "Old mail")


if __name__ == "__main__":
    unittest.main()
