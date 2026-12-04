#!/usr/bin/env python3
"""install/_verify.py: the coordinator check only applies when there is a coordinator."""
import contextlib
import io
import json
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "install"))
import _plan  # noqa: E402
import _verify  # noqa: E402

BASE = {
    "models": {"providers": {"anthropic": {"models": [{"id": m, "contextTokens": 200000} for m, _ in _plan.MODELS]}}},
    "tools": {"loopDetection": {"enabled": True}},
    "plugins": {"entries": {"token-guard": {"enabled": True}}},
}


def run(config):
    with tempfile.TemporaryDirectory() as tmp:
        config = json.loads(json.dumps(config))
        # no workspace on disk: the per-agent AGENTS.md checks are not what this test is about
        config.setdefault("agents", {}).setdefault("defaults", {}).update(
            {"compaction": {"timeoutSeconds": 900}, "workspace": os.path.join(tmp, "missing")})
        path = os.path.join(tmp, "openclaw.json")
        with open(path, "w", encoding="utf-8") as fh:
            json.dump(config, fh)
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            _verify.main(["--config", path])
        return out.getvalue()


class CoordinatorCheck(unittest.TestCase):
    def test_solo_setup_is_not_failed_for_a_missing_coordinator(self):
        out = run(BASE)
        self.assertNotIn("allows task_inbox", out)
        self.assertIn("INFO  no agent called 'coordinator' here", out)

    def test_a_coordinator_without_the_inbox_still_fails(self):
        cfg = dict(BASE, agents={"list": [{"id": "coordinator"}]})
        self.assertRegex(run(cfg), r"FAIL  .*allows task_inbox")

    def test_a_coordinator_with_the_inbox_passes(self):
        cfg = dict(BASE, agents={"list": [{"id": "coordinator", "tools": {"alsoAllow": ["task_inbox"]}}]})
        self.assertRegex(run(cfg), r"PASS  .*allows task_inbox")


    def test_a_team_without_conversation_access_fails(self):
        cfg = dict(BASE, agents={"list": [{"id": "coordinator", "tools": {"alsoAllow": ["task_inbox"]}}]})
        self.assertRegex(run(cfg), r"FAIL  .*allowConversationAccess")

    def test_a_team_with_conversation_access_passes(self):
        cfg = dict(BASE, agents={"list": [{"id": "coordinator", "tools": {"alsoAllow": ["task_inbox"]}}]},
                   plugins={"entries": {"token-guard": {"enabled": True, "hooks": {"allowConversationAccess": True}}}})
        self.assertRegex(run(cfg), r"PASS  .*allowConversationAccess")

    def test_one_person_is_not_asked_for_conversation_access(self):
        self.assertNotIn("allowConversationAccess", run(BASE))

if __name__ == "__main__":
    unittest.main()
