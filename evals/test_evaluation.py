"""Tests for the agent loop's limits, with a fake model client and a fake MCP connection. No model call.

Run from evals/: python -m unittest test_evaluation -v
"""

import asyncio
import unittest
from types import SimpleNamespace

from evaluation import agent_loop


class AlwaysCallsATool:
    """A fake Anthropic client whose model asks for a tool on every turn, so the loop never ends by itself."""

    def __init__(self):
        self.calls = []
        self.messages = SimpleNamespace(create=self.create)

    def create(self, **kwargs):
        self.calls.append(kwargs)
        tool_use = SimpleNamespace(type="tool_use", id=f"t{len(self.calls)}", name="osrs_get_briefing", input={"boss": "Maggot King"})
        return SimpleNamespace(stop_reason="tool_use", content=[tool_use])


class FakeConnection:
    async def call_tool(self, name, arguments):
        return [SimpleNamespace(type="text", text="notes")]


class AgentLoopLimitsTest(unittest.TestCase):
    def test_a_model_that_never_stops_is_stopped_at_the_step_limit(self):
        client = AlwaysCallsATool()

        response, tool_metrics = asyncio.run(agent_loop(client, "fake-model", "Brief me", [], FakeConnection(), max_steps=3))

        self.assertEqual(len(client.calls), 3)
        self.assertIn("step limit", response)
        self.assertEqual(tool_metrics["osrs_get_briefing"]["count"], 3)

    def test_each_model_call_has_a_timeout(self):
        client = AlwaysCallsATool()

        asyncio.run(agent_loop(client, "fake-model", "Brief me", [], FakeConnection(), max_steps=2))

        self.assertTrue(all(call.get("timeout") for call in client.calls), client.calls)


if __name__ == "__main__":
    unittest.main()
