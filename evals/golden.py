"""The Coach's golden set (ticket #82, spec #72 seam 3).

Runs coach/golden.xml against the MCP server with the sample state and a fixed Player profile, writes a grading
sheet that Tom fills in pass or fail per question, and runs the code checks (citation, refusal).
Exits 1 when a code check fails.

It calls a model, so it costs money and needs ANTHROPIC_API_KEY in the environment. It runs on request, not in CI.
Run from evals/: python golden.py
"""

import argparse
import asyncio
import hashlib
import json
import shutil
import sys
import tempfile
import time
from datetime import datetime
from pathlib import Path

from anthropic import Anthropic

from coach_checks import check_answers
from connections import create_connection
from evaluation import agent_loop, extract_xml_content, parse_evaluation_file

EVALS = Path(__file__).resolve().parent
REPO = EVALS.parent
SERVER = REPO / "app" / "dist" / "index.js"
SAMPLE_STATE = REPO / "examples" / "state.sample.json"
BOSS_NOTES = REPO / "boss-notes" / "maggot-king.json"
PROFILES = EVALS / "coach" / "profiles"

# The client side of the Coach: like Claude Desktop or Claude Code, it puts the server's instructions in the system prompt.
COACH_PROMPT = """You answer an Old School RuneScape player with the tools of an MCP server. Follow the server's instructions.

<server_instructions>
{instructions}
</server_instructions>

Wrap your final answer to the player in <response> tags. Your response goes last."""


def connect(profile: str, home: Path):
    """The MCP server over stdio, with the sample state and a home folder that holds only this Player profile."""
    profile_dir = home / ".osrs-pvm-coach"
    profile_dir.mkdir(parents=True)
    shutil.copyfile(PROFILES / f"{profile}.json", profile_dir / "profile.json")
    return create_connection(
        transport="stdio",
        command="node",
        args=[str(SERVER)],
        env={"DPS_BRIDGE_FILE": str(SAMPLE_STATE), "HOME": str(home), "USERPROFILE": str(home)},
    )


def rules_version(rules: str) -> str:
    """The version of the Coach's rules (COACH_RULES, sent as the server's instructions): a short hash of their text."""
    return hashlib.sha256(rules.encode("utf-8")).hexdigest()[:12]


async def run_profile(client: Anthropic, model: str, profile: str, qa_pairs: list[dict]) -> list[dict]:
    with tempfile.TemporaryDirectory(prefix="pvm-coach-golden-") as home:
        async with connect(profile, Path(home)) as connection:
            tools = await connection.list_tools()
            rules = connection.instructions or ""
            system = COACH_PROMPT.format(instructions=rules)
            results = []
            for qa in qa_pairs:
                print(f"[{profile}] {qa['id']}: {qa['question']}")
                start = time.time()
                response, tool_metrics = await agent_loop(client, model, qa["question"], tools, connection, system)
                results.append({
                    **qa,
                    "actual": extract_xml_content(response or "", "response"),
                    "tool_calls": {name: m["count"] for name, m in tool_metrics.items()},
                    "duration": time.time() - start,
                    "rules_version": rules_version(rules),
                })
            return results


CHECK_NAMES = {"cite": "citation", "refuse": "refusal"}

SHEET_HEADER = """# Coach golden set: grading sheet

- **Run**: {run}
- **Model**: `{model}`
- **Coach's rules version**: `{rules_version}`
- **Set**: `coach/golden.xml`, {total} questions
- **Code checks**: {checks_summary}

Grade each answer against the expected answer: write `pass` or `fail` after **Grade**, and a note when it fails.

---
"""

SHEET_TASK = """
## {num}. {id} ({profile})

**Question**: {question}

**Expected**: {expected}

**Answer**:

{actual}

**Tool calls**: {tool_calls}
**Code check**: {code_check}

**Grade**:
**Note**:

---
"""


def grading_sheet(model: str, results: list[dict], checks: list[dict]) -> str:
    by_id = {c["id"]: c for c in checks}
    totals = []
    for check, name in CHECK_NAMES.items():
        of_this_check = [c for c in checks if c["check"] == check]
        totals.append(f"{name} {sum(c['passed'] for c in of_this_check)}/{len(of_this_check)}")
    sheet = SHEET_HEADER.format(
        run=datetime.now().strftime("%Y-%m-%d %H:%M"),
        model=model,
        rules_version=", ".join(dict.fromkeys(r["rules_version"] for r in results)),
        total=len(results),
        checks_summary=", ".join(totals),
    )
    for i, r in enumerate(results):
        c = by_id.get(r["id"])
        sheet += SHEET_TASK.format(
            num=i + 1,
            id=r["id"],
            profile=r["profile"],
            question=r["question"],
            expected=r["answer"],
            actual=r["actual"] or "(no answer in <response> tags)",
            tool_calls=json.dumps(r["tool_calls"]),
            code_check=f"{CHECK_NAMES[c['check']]} {'PASS' if c['passed'] else 'FAIL'}" if c else "none (graded by hand)",
        )
    return sheet


async def main():
    parser = argparse.ArgumentParser(description="Run the Coach's golden set (calls a model: costs money).")
    parser.add_argument("-m", "--model", default="claude-sonnet-5-5", help="Claude model to use (default: claude-sonnet-5-5)")
    parser.add_argument("-o", "--output", type=Path, help="Grading sheet path (default: coach/runs/grading-<date>.md)")
    args = parser.parse_args()

    qa_pairs = parse_evaluation_file(EVALS / "coach" / "golden.xml")
    if not qa_pairs:
        sys.exit("No questions in coach/golden.xml")
    refs = list(json.loads(BOSS_NOTES.read_text(encoding="utf-8"))["sources"])

    client = Anthropic()
    by_id = {}
    for profile in dict.fromkeys(qa["profile"] for qa in qa_pairs):
        for r in await run_profile(client, args.model, profile, [qa for qa in qa_pairs if qa["profile"] == profile]):
            by_id[r["id"]] = r
    results = [by_id[qa["id"]] for qa in qa_pairs]

    checks = check_answers(results, refs)
    output = args.output or EVALS / "coach" / "runs" / f"grading-{datetime.now():%Y%m%d-%H%M}.md"
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(grading_sheet(args.model, results, checks), encoding="utf-8")
    print(f"\nGrading sheet: {output}")

    for c in checks:
        print(f"{'PASS' if c['passed'] else 'FAIL'} {CHECK_NAMES[c['check']]}: {c['id']}")
    sys.exit(0 if all(c["passed"] for c in checks) else 1)


if __name__ == "__main__":
    asyncio.run(main())
