"""Replace WorkerRole in a deployed directory template with the reviewed definition."""
import json
from pathlib import Path
import sys

START, END = "  WorkerRole:\n", "  Profile:\n"


def split(template):
    if template.count("\n" + START) != 1 or template.count("\n" + END) != 1:
        raise SystemExit("Unrecognized directory template")
    before, rest = template.split(START)
    role, after = rest.split(END, 1)
    return before, role, after


def without_rotation(role):
    """The role as deployed before the two-week slot existed."""
    head, separator, tail = role.rpartition("              - Effect: Allow\n")
    if not separator or "s3:GetObject" not in tail or "/weekly/shared.sqlite" not in tail:
        raise SystemExit("Missing the reviewed rotation statement")
    return "".join(line for line in head.splitlines(True) if "/biweekly/" not in line)


def as_installed(role):
    """The production role in the stack's first template. Verse uploads were then
    added to the live role directly, so the stored template never listed them."""
    return "".join(line for line in without_rotation(role).splitlines(True) if "/verses.sqlite" not in line)


def patch(live, reviewed):
    before, deployed, after = split(live)
    role = split(reviewed)[1]
    if deployed.split() == role.split():
        return live
    # Never drop a permission somebody added to the live role.
    if deployed.split() not in (without_rotation(role).split(), as_installed(role).split()):
        raise SystemExit("The live directory role differs from the reviewed one. Compare them before updating.")
    return before + START + role + END + after


if __name__ == "__main__":
    source, reviewed, output = map(Path, sys.argv[1:])
    live = json.loads(source.read_text())["TemplateBody"]
    template = patch(live, reviewed.read_text())
    output.write_text(template)
    print("current" if template == live else "changed")
