#!/usr/bin/env python3
"""Assemble the design steward briefing.

The skills are read from disk by the agent, not inlined here: they ship
companion files and a runnable script, and only the paths stay stable. The
template is filled by plain string replacement, so no value is ever interpreted
as a pattern.
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

REQUIRED_TOKENS = (
    "{{RUN_DATE}}",
    "{{BASE_SHA}}",
    "{{SCOPE}}",
    "{{DIFF_SUMMARY}}",
    "{{PRIOR_LOG}}",
    "{{IN_FLIGHT_WORK}}",
    "{{SKILLS}}",
    "{{E2E_PORTS}}",
)


def read(path: Path, what: str) -> str:
    try:
        text = path.read_text(encoding="utf-8")
    except OSError as exc:
        sys.exit(f"build-prompt: cannot read {what} at {path}: {exc}")
    if not text.strip():
        sys.exit(f"build-prompt: {what} at {path} is empty")
    return text


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--template", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--scope", required=True)
    parser.add_argument("--diff", required=True)
    parser.add_argument("--log", required=True)
    parser.add_argument("--in-flight", required=True)
    parser.add_argument("--skills", required=True)
    parser.add_argument("--e2e-ports", required=True)
    parser.add_argument("--base", required=True)
    parser.add_argument("--run-date", required=True)
    args = parser.parse_args()

    skills = Path(args.skills)
    if not skills.is_dir():
        sys.exit(f"build-prompt: skills directory not found at {skills}")

    template = read(Path(args.template), "prompt template")
    missing = [token for token in REQUIRED_TOKENS if token not in template]
    if missing:
        sys.exit(f"build-prompt: template lacks {', '.join(missing)}")

    values = {
        "{{RUN_DATE}}": args.run_date,
        "{{BASE_SHA}}": args.base,
        "{{SCOPE}}": read(Path(args.scope), "scope list"),
        "{{DIFF_SUMMARY}}": read(Path(args.diff), "diff summary"),
        "{{PRIOR_LOG}}": read(Path(args.log), "design log"),
        "{{IN_FLIGHT_WORK}}": read(Path(args.in_flight), "in-flight work report"),
        "{{SKILLS}}": args.skills,
        "{{E2E_PORTS}}": args.e2e_ports,
    }

    prompt = template
    for token, value in values.items():
        prompt = prompt.replace(token, value)

    Path(args.out).write_text(prompt, encoding="utf-8")
    leftover = [token for token in REQUIRED_TOKENS if token in prompt]
    if leftover:
        sys.exit(f"build-prompt: unreplaced tokens: {', '.join(leftover)}")


if __name__ == "__main__":
    main()
