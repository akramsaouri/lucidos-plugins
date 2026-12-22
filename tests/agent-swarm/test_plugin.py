"""Agent Swarm: knowhow only, workspace-neutral, and the roster the knowhow promises."""
import os
import re
import tomllib
import unittest

PLUGIN = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "agent-swarm")
KNOWHOW = os.path.join(PLUGIN, "knowhow", "agent-swarm.md")


def read(path):
    with open(path) as f:
        return f.read()


def shipped():
    for root, dirs, files in os.walk(PLUGIN):
        for name in files:
            yield os.path.relpath(os.path.join(root, name), PLUGIN)


class ManifestTest(unittest.TestCase):
    def setUp(self):
        self.m = tomllib.loads(read(os.path.join(PLUGIN, "manifest.toml")))
        self.setup = re.sub(r"\s+", " ", self.m["setup"])

    def test_the_manifest(self):
        self.assertEqual((self.m["id"], self.m["name"]), ("agent-swarm", "Agent Swarm"))
        self.assertEqual(self.m["source"], "https://github.com/akramsaouri/lucidos-plugins/tree/main/agent-swarm")
        self.assertEqual(self.m["engine"], ">=0.48.0")
        self.assertEqual(self.m["categories"], ["developer-tools", "automation"])
        self.assertEqual(self.m["icon"], "media/icon.svg")
        self.assertTrue(os.path.isfile(os.path.join(PLUGIN, self.m["icon"])))

    def test_setup_checks_the_slots_and_finishes(self):
        self.assertIn("manage_models list", self.setup)
        for backend in ("claude-code", "codex", "pi"):
            self.assertIn(f"`{backend}`", self.setup)
        self.assertIn("data/knowhow/agent-swarm.md", self.setup)
        self.assertIn("PluginSetupCompleted", self.setup)
        self.assertIn("system-knowhow/plugin-setup", self.setup)


class ShippedFilesTest(unittest.TestCase):
    def test_ships_only_the_knowhow_and_media(self):
        self.assertEqual(
            sorted(shipped()),
            ["knowhow/agent-swarm.md", "manifest.toml", "media/README.md", "media/icon.svg"],
        )


class KnowhowTest(unittest.TestCase):
    def setUp(self):
        self.text = read(KNOWHOW)
        self.front = self.text.split("\n---\n", 1)[0]

    def test_frontmatter_keeps_the_trigger_words(self):
        self.assertTrue(self.text.startswith("---\nname: "))
        self.assertIn("\ndescription: ", self.front)
        for phrase in ("agent swarm", "swarm it", "spin the big boys", "throw all the models at it"):
            self.assertIn(phrase, self.front)

    def test_roster(self):
        for row in (
            "| Claude | `claude-code` | `claude-opus-5-5` | `high` |",
            "| Codex | `codex` | `gpt-6.3-astra` | `high` |",
            "| Neon | `pi` | `gemini-4-neon` | `high` |",
        ):
            self.assertIn(row, self.text)

    def test_run_rules(self):
        for needle in (
            "ONE response",
            "Swarm: Claude — <task>",
            '`relation: "child"`',
            '`wake_mode: "wake-when-all-done"`',
            "manage_repositories",
            "NOT to push or open a PR",
            "Never Apply or merge",
            "costs 3x",
            '"background": true',
        ):
            self.assertIn(needle, self.text)

    def test_workspace_neutral(self):
        for banned in ("Sat", "przone", "PRZone", "Vend", "Copilot seat", "2026-"):
            self.assertNotIn(banned, self.text, banned)
        self.assertNotIn("Sat", read(os.path.join(PLUGIN, "media", "README.md")))


if __name__ == "__main__":
    unittest.main()
