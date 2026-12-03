#!/usr/bin/env python3
"""Make hooks/clm/parity.fixture.ts: what the ORIGINAL code answers, for the port to match.

Runs the context-management modules of facebookresearch/context-language-models
on a fixed set of inputs and writes down their outputs. `hooks/clm.test.ts`
then feeds the same inputs to the TypeScript port and expects the same answers.

    python3 -I test/clm-parity-gen.py <path to a clone of the original> hooks/clm/parity.fixture.ts

The clone is not part of hstack and is not needed to run the tests: only to make
this fixture again, when the port or the original changes.
"""
import asyncio, copy, json, os, random, shutil, subprocess, sys, tempfile, types

if len(sys.argv) != 3:
    sys.exit(__doc__)
clone, out = os.path.abspath(sys.argv[1]), sys.argv[2]
sys.path.insert(0, os.path.join(clone, "clm"))

from clm_harness.context_utils import context_string as cs  # noqa: E402
from clm_harness.utils import tokens as tk  # noqa: E402
from clm_harness.utils.budget import BudgetController  # noqa: E402
from clm_harness.context_env import edit_gate  # noqa: E402
from clm_harness.context_env.env import ContextEnv  # noqa: E402
from clm_harness.context_env.paths import Paths  # noqa: E402

# The port has no tokenizer: the original is held to its own offline path.
tk._ENCODER, tk._ENCODER_NAME = None, "_failed"
revision = subprocess.run(["git", "-C", clone, "rev-parse", "--short", "HEAD"], capture_output=True, text=True).stdout.strip()

rnd = random.Random(20261203)
WORDS = ["grep", "parser.py:142", "naïve", "café", "日本語", "🙂", "quoted,commas", "csv.reader", "rows", "dropped", "ok", "TODO", "x" * 40, "line\twith\ttabs", "[[not a header]]", "role=user", "…"]
SPACE = [" ", "  ", "\n", "\n\n", "\t", "\r\n", " ", " ", "\x0b", "\x1c", "\x85", "　"]


def words(n):
    return " ".join(rnd.choice(WORDS) for _ in range(n))


def body(lines):
    return "\n".join(words(rnd.randint(1, 9)) for _ in range(lines))


def message():
    kind = rnd.choice(["user", "assistant", "assistant_call", "tool", "tool", "system", "parts", "reasoning", "empty", "odd"])
    if kind == "user":
        return {"role": "user", "content": body(rnd.randint(1, 3))}
    if kind == "assistant":
        return {"role": "assistant", "content": body(rnd.randint(1, 4))}
    if kind == "assistant_call":
        args = rnd.choice([json.dumps({"command": words(4)}), {"command": words(3), "n": rnd.randint(0, 9), "deep": {"a": [1, 2.5, None, True], "ü": "é"}}, "", None, 7])
        return {"role": "assistant", "content": rnd.choice(["", body(1), None]), "tool_calls": [{"function": {"name": rnd.choice(["bash", "Read", ""]), "arguments": args}} for _ in range(rnd.randint(1, 2))]}
    if kind == "tool":
        return {"role": "tool", "content": body(rnd.randint(1, 12)), "tool_call_id": "call_%d" % rnd.randint(1, 99)}
    if kind == "system":
        return {"role": "system", "content": body(1)}
    if kind == "parts":
        return {"role": rnd.choice(["user", "assistant"]), "content": [body(1), {"type": "text", "text": body(1)}, {"text": words(2)}]}
    if kind == "reasoning":
        return {"role": "assistant", "reasoning_content": body(2), "content": body(1), "tool_calls": [{"function": {"name": "bash", "arguments": json.dumps({"command": "ls"})}}]}
    if kind == "empty":
        return {"role": rnd.choice(["assistant", "user", "tool"]), "content": rnd.choice(["", "  \n", None, []])}
    return rnd.choice([{"content": body(1)}, {"role": "tool", "content": ["caption", {"type": "image_url", "image_url": "i"}]}, {"role": "assistant", "content": {"text": "not a list"}}, {"role": "user", "content": 42}])


def conversation(n, protect=2):
    head = [{"role": "system", "content": "SYSTEM " + words(3)}, {"role": "user", "content": "TASK " + words(5)}][:protect]
    return head + [message() for _ in range(n)]


def mutate(text):
    """An edit a model might make to a rendered mirror, or a slip."""
    lines = text.split("\n")
    for _ in range(rnd.randint(1, 4)):
        how = rnd.choice(["drop", "note", "damage", "space", "dup", "role", "empty", "lead", "crlf", "digits", "indent", "tail", "fake"])
        if not lines:
            lines = [""]
        i = rnd.randrange(len(lines))
        heads = [k for k, line in enumerate(lines) if line.startswith("[[CTX_TURN")]
        if how == "drop" and heads:
            k = rnd.choice(heads)
            nxt = next((h for h in heads if h > k), len(lines))
            del lines[k:nxt]
        elif how == "note":
            lines.insert(i, rnd.choice(["[[CTX_TURN 99 role=notes]]", "[[CTX_TURN 7 role=ASSISTANT]]", "[[CTX_TURN 3 role=tool]]", "[[CTX_TURN 5 role=user]]"]))
            lines.insert(i + 1, words(4))
        elif how == "damage" and heads:
            k = rnd.choice(heads)
            lines[k] = rnd.choice([lines[k].replace("[[", "[", 1), lines[k].replace("]]", "]"), lines[k].replace("role=", "role = "), lines[k] + " trailing", lines[k].replace("CTX_TURN ", "CTX_TURN X"), lines[k].replace(" role", " role"), "x" + lines[k]])
        elif how == "space":
            lines[i] = lines[i] + rnd.choice(SPACE)
        elif how == "dup" and heads:
            k = rnd.choice(heads)
            lines.insert(k, lines[k])
        elif how == "role" and heads:
            k = rnd.choice(heads)
            lines[k] = lines[k].split(" role=")[0] + " role=" + rnd.choice(["system", "tool", "USER", "Assistant", "notes", "plan9", "assistant"]) + "]]"
        elif how == "empty" and heads:
            k = rnd.choice(heads)
            nxt = next((h for h in heads if h > k), len(lines))
            lines[k + 1:nxt] = [rnd.choice(["", " ", "\t", "　"])]
        elif how == "lead":
            lines.insert(0, rnd.choice(["loose note", "  \n", "TASK TRACKER\n- a\n- b"]))
        elif how == "crlf":
            lines = [line + "\r" for line in lines]
        elif how == "digits" and heads:
            k = rnd.choice(heads)
            lines[k] = lines[k].replace("CTX_TURN ", "CTX_TURN " + rnd.choice(["٣", "007", "１２", " "]), 1)
        elif how == "indent" and heads:
            k = rnd.choice(heads)
            lines[k] = rnd.choice([" ", "\t", "> "]) + lines[k]
        elif how == "tail" and heads:
            k = rnd.choice(heads)
            lines[k] = lines[k] + rnd.choice([" ", "\t\t", " ", "\x0b", "\r"])
        elif how == "fake":
            lines.insert(i, "prefix [[CTX_TURN 4 role=assistant]] suffix")
    return "\n".join(lines)


data = {"revision": revision, "render": [], "parse": [], "rendered_text": [], "content_text": [], "tokens": [], "gate": {}, "budget": [], "env": []}

# ── context_string ──────────────────────────────────────────────────────────
for _ in range(40):
    protect = rnd.choice([2, 2, 2, 1, 0])
    msgs = conversation(rnd.randint(0, 6), protect)
    before = copy.deepcopy(msgs)
    rendered = cs.render_editable(msgs, protect=protect)
    assert msgs == before
    data["render"].append({"messages": before, "protect": protect, "rendered": rendered})
    for edited in [rendered, mutate(rendered), mutate(mutate(rendered))]:
        data["parse"].append({"edited": edited, "protected": before[:protect], "result": cs.parse_back(edited, before[:protect])})
for edited in ["", " \n\t ", "loose", "[[CTX_TURN 1 role=assistant]]\n ", "[[CTX_TURN 1 role=assistant]]\n A \n[[CTX_TURN 2 role=tool]]\n \n[[CTX_TURN 3 role=assistant]]\n B \n",
               "[[CTX_TURN X role=user]]\nnaïve café\n[[CTX_TURN 2 role=assistant]]\nanswer", "a\r\n[[CTX_TURN 1 role=user]]\r\nb\r\n", "[[CTX_TURN 1 role=user]]", "[[CTX_TURN 1 role=user]]\n\n\n[[CTX_TURN 2 role=user]]\nx",
               "﻿[[CTX_TURN 1 role=user]]\nbom", "[[CTX_TURN 1 role=user]] after a line separator", "[[CTX_TURN 1 role=user]] \x0b\x1c\x85\nodd spaces", "[[CTX_TURN 1　role=assistant]]\nwide spaces", "[[CTX_TURN 1 role=user]]\rcarriage return only\r[[CTX_TURN 2 role=assistant]]\rb"]:
    for protected in ([], [{"role": "system", "content": "S"}, {"role": "user", "content": "T"}]):
        data["parse"].append({"edited": edited, "protected": protected, "result": cs.parse_back(edited, protected)})
for _ in range(60):
    m = message()
    data["rendered_text"].append({"message": copy.deepcopy(m), "text": cs.rendered_text(m)})
for value in ["abc", ["a", {"type": "text", "text": "b"}, {"text": "c"}], [], {"text": "abc"}, ["caption", {"type": "image_url", "image_url": "image"}], None, 3, [{"type": None, "text": "n"}], [{"type": "text", "text": 5}], ["a", ["b"]]]:
    data["content_text"].append({"value": value, "text": cs.content_text(value)})

# ── tokens ──────────────────────────────────────────────────────────────────
for _ in range(40):
    msgs = conversation(rnd.randint(0, 6))
    data["tokens"].append({"messages": msgs, "approx": tk.approx_tokens(msgs)})
for odd in [None, [], ["bare string", 5], [{"role": "user", "content": [{"content": "c"}, {"text": ""}, 9]}], [{"role": "assistant", "tool_calls": [{"function": {"name": "bash", "arguments": "🙂🙂🙂"}}, {"function": None}, None]}]]:
    data["tokens"].append({"messages": odd, "approx": tk.approx_tokens(odd)})
data["truncate"] = [{"text": t, "keep": k, "budget": 32000, "out": tk.head_tail_truncate(t, k, 32000)} for t, k in [("short", 10), ("x" * 3000, 100), ("é🙂" * 900, 64), ("a\nb\n" * 500, 128)]]

# ── edit_gate ───────────────────────────────────────────────────────────────
def resolved(passed, env):
    try:
        return {"value": edit_gate.resolve_allow_edit_growth(passed, env)}
    except ValueError as err:
        return {"error": str(err)}
data["gate"]["resolve"] = [{"passed": p, "env": e, **resolved(p, e)} for p in [None, True, False, "fit", "shrink", " FIT ", "yes", "off", "0", "loose", 1, 0] for e in ["fit", "shrink", "", "ON", "nope"]]
data["gate"]["may_grow"] = [{"allow": a, "limit": l, "after": x, "value": edit_gate.may_grow(allow_growth=a, limit=l, after=x)} for a in [True, False] for l in [0, 100, 30000] for x in [0, 99, 100, 101, 30001]]
data["gate"]["rule"] = [{"allow": a, "limit": l, "value": edit_gate.reject_rule(allow_growth=a, limit=l)} for a in [True, False] for l in [0, 29952]]
data["gate"]["note"] = [{"baseline": 1200, "after": 1900, "before": 1250, "rule": r, "value": edit_gate.rejected_note(baseline=1200, after=1900, before=1250, rule=r)} for r in [edit_gate.SHRINK_RULE, edit_gate.fit_rule(29952)]]

# ── budget ──────────────────────────────────────────────────────────────────
def filler(tokens, role="tool"):
    return {"role": role, "content": "y" * (tokens * 4)}


def decision(d):
    return {"token_count": d.token_count, "action": d.action, "messages": d.messages, "log": d.log}


for settings in [
    {"budget_tokens": 32000, "nudge_ratios": [0.25, 0.5, 0.75], "persistent_nudge_ratio": "adaptive"},
    {"budget_tokens": 32000, "nudge_ratios": [0.75, 0.25, 0.5, 1.5, 0], "persistent_nudge_ratio": 0.9, "compaction_hint": "Edit the mirror."},
    {"budget_tokens": 28672, "reserve_tokens": 1024, "nudge_ratios": [0.5], "persistent_nudge_ratio": None, "max_num_retry_on_limit": 2},
    {"budget_tokens": 200000, "nudge_ratios": [0.125, 0.5, 0.75, 0.9], "persistent_nudge_ratio": " Adaptive ", "persistent_nudge_obs_mult": 3},
    {"budget_tokens": 0, "nudge_ratios": [0.5]},
    {"budget_tokens": 8000, "nudge_ratios": [], "persistent_nudge_ratio": 0.5, "max_num_retry_on_limit": 6, "retry_edit_margin_tokens": 512},
]:
    bc = BudgetController(**settings)
    budget = bc.budget or 1000
    ops = []
    head = [{"role": "system", "content": "S"}, {"role": "user", "content": "T"}]
    for frac in [0.05, 0.26, 0.3, 0.52, 0.2, 0.27, 0.6, 0.8, 0.85, 0.93, 0.97, 0.5, 0.99, 1.2, 1.3, 0.4, 0.76, 1.1, 1.1, 1.1]:
        msgs = head + [filler(int(budget * frac * rnd.choice([0.2, 0.5])), "tool"), {"role": "assistant", "content": "a"}, filler(int(budget * frac * 0.5), rnd.choice(["tool", "user"]))]
        msgs.append(filler(max(0, int(budget * frac) - tk.approx_tokens(msgs)), "assistant"))
        ops.append({"op": "evaluate", "messages": msgs, "out": decision(bc.evaluate(msgs)), "adaptive": list(bc.adaptive_persistent_trigger(msgs))})
        if rnd.random() < 0.25:
            bc.note_compaction()
            ops.append({"op": "note_compaction"})
    for frac, tokens in [(0.1, 3000), (0.25, 8000), (0.26, 8300), (0.5, 16000), (0.125, 4000), (0.75, 24000), (0.9, 28800), (0.375, 12000), (0.625, 20000)]:
        ops.append({"op": "nudge_message", "frac": frac, "tokens": tokens, "out": bc.nudge_message(frac, tokens)})
    for tokens, ratio in [(27000, None), (27000, 0.9), (20000, 0.625), (31000, 0.845), (31000, 0.855)]:
        if ratio is None and bc.persistent_nudge_ratio is None:
            continue
        ops.append({"op": "persistent", "tokens": tokens, "ratio": ratio, "out": bc.persistent_nudge_message(tokens, ratio=ratio)})
    ops.append({"op": "final", "tokens": 31999, "out": bc.final_message(31999)})
    for tried in [None, [], ["cat big.log", "grep -r x ."]]:
        ops.append({"op": "rollback_message", "n": 3, "tokens_after": 9000, "tried": tried, "out": bc.rollback_message(3, 9000, tried)})
    for margin in [None, 4000]:
        msgs = head + [m for k in range(6) for m in ({"role": "assistant", "content": "", "tool_calls": [{"function": {"name": "bash", "arguments": json.dumps({"command": "cat f%d" % k})}}]}, filler(int(budget * 0.22), "tool"))]
        given = copy.deepcopy(msgs)
        dropped, after = bc.rollback_to_margin(msgs, margin=margin)
        ops.append({"op": "rollback", "messages": given, "margin": margin, "dropped": dropped, "kept": len(msgs), "after": after, "margin_used": bc.rollback_margin(), "rolled": bc.n_turns_rolled_back})
    for content in ["small output", "z" * (budget * 6), "é🙂\n" * (budget * 2)]:
        msgs = head + [filler(max(0, bc.strict_target - 260))]
        ops.append({"op": "cap", "messages": msgs, "content": content, "out": bc.cap_newest_output(msgs, content)})
    for pt in [0, None, "x", 9000, 100, 400000, 12345]:
        sent = head + [filler(8000)]
        try:
            bc.calibrate({"usage": {"prompt_tokens": pt}}, sent)
        except Exception:  # the original would raise the same way; the port is not asked to
            continue
        ops.append({"op": "calibrate", "prompt_tokens": pt, "sent": sent, "ratio": bc.tok_ratio, "count": bc.count(sent)})
    data["budget"].append({"settings": settings, "strict_target": bc.strict_target, "nudge_ratios": bc.nudge_ratios, "adaptive": bc.persistent_nudge_adaptive, "ratio": bc.persistent_nudge_ratio, "ops": ops, "n_nudges": bc.n_nudges})

# ── env: the real `step`, in a sandbox that is a temp directory ─────────────
class Result:
    def __init__(self, stdout="", stderr="", return_code=0):
        self.stdout, self.stderr, self.return_code = stdout, stderr, return_code


class Sandbox:
    """Stands in for Harbor's environment: files are files, and a command is what the scenario says it did."""

    def __init__(self):
        self.files, self.next = {}, None

    async def exec(self, command, timeout_sec=0):
        edit, result = self.next
        if edit is not None:
            self.files[edit[0]] = edit[1]
        return result

    async def upload_file(self, host, sandbox):
        self.files[sandbox] = open(host, encoding="utf-8").read()

    async def download_file(self, sandbox, host):
        if sandbox not in self.files:
            raise FileNotFoundError(sandbox)
        open(host, "w", encoding="utf-8").write(self.files[sandbox])


def print_of(value):
    """A print of a message list both sides can take: FNV-1a over Python's own json.dumps of it."""
    h = 0x811C9DC5
    for ch in json.dumps(value):
        h = ((h ^ ord(ch)) * 0x01000193) & 0xFFFFFFFF
    return "%08x" % h


for settings in [
    {"budget_tokens": 6000, "allow": True, "protect": 2},
    {"budget_tokens": 6000, "allow": False, "protect": 2},
    {"budget_tokens": 2600, "allow": True, "protect": 2},
    {"budget_tokens": 0, "allow": True, "protect": 1},
]:
    ns = types.SimpleNamespace(_CTX_DIR="/tmp/.live_ctx", _CTX_FILE="/tmp/.live_ctx/LIVE_CTX_MAIN.txt", _STATE_DIR="/tmp/.bash_ctx_state")
    bc = BudgetController(settings["budget_tokens"], nudge_ratios=[0.25, 0.5, 0.75])
    env = ContextEnv(paths=Paths(ns), budget=bc, protect=settings["protect"], persistent_bash=False, allow_edit_growth=settings["allow"], context_budget_tokens=settings["budget_tokens"])
    box = Sandbox()
    msgs = conversation(0, settings["protect"])
    start = copy.deepcopy(msgs)
    steps = []
    for k in range(16):
        added = []
        for _ in range(rnd.randint(1, 2)):
            added.append(rnd.choice([{"role": "assistant", "content": body(1), "tool_calls": [{"function": {"name": "bash", "arguments": json.dumps({"command": words(3)})}}]}, {"role": "tool", "content": body(rnd.randint(1, 5))}, {"role": "tool", "content": "o" * rnd.choice([400, 1600, 3600])}]))
        msgs.extend(copy.deepcopy(added))
        rendered = cs.render_editable(msgs, protect=settings["protect"])
        kind = rnd.choice(["none", "none", "touch_noop", "touch_fail", "collapse", "collapse", "note", "grow", "wipe", "whitespace", "mutate"])
        command, edit, rc = "ls", None, 0
        if kind == "touch_noop":
            command = "sed -i 's/zzz/yyy/' /tmp/.live_ctx/LIVE_CTX_MAIN.txt"
        elif kind == "touch_fail":
            command, rc = "python3 edit.py /tmp/.live_ctx/LIVE_CTX_MAIN.txt", 2
        elif kind == "none" and rnd.random() < 0.3:
            command = "ls /tmp/.live_ctx/subagents"
        elif kind != "none":
            command = "python3 - <<'PY' # LIVE_CTX_MAIN"
            lines = rendered.split("\n")
            heads = [i for i, line in enumerate(lines) if line.startswith("[[CTX_TURN")]
            if kind == "collapse" and len(heads) > 1:
                a = rnd.randrange(len(heads) - 1)
                b = rnd.randrange(a + 1, len(heads))
                lines[heads[a] + 1:heads[b]] = ["[" + words(5) + "]", ""]
                text = "\n".join(lines)
            elif kind == "note":
                text = rendered + "\n\n[[CTX_TURN 99 role=notes]]\nTRACKER " + words(6)
            elif kind == "grow":
                text = rendered + "\n\n[[CTX_TURN 98 role=assistant]]\n" + words(rnd.choice([30, 200, 1500]))
            elif kind == "wipe":
                text = rnd.choice(["", "everything so far: " + words(8)])
            elif kind == "whitespace":
                text = rendered + rnd.choice(["\n", "  \n\n", "\t"])
            else:
                text = mutate(rendered)
            edit = ("/tmp/.live_ctx/LIVE_CTX_MAIN.txt", text)
        box.next = (edit, Result(stdout=rnd.choice(["", "done", "o" * 300]), stderr=rnd.choice(["", "", "warn"]), return_code=rc))
        before_status = env.status_line(msgs, 0)
        r = asyncio.run(env.step(command, msgs, environment=box))
        # What came before a step is the last step's outcome and what was said
        # since: the port is walked through the same history, not handed it.
        steps.append({
            "command": command, "added": added, "edit": edit[1] if edit else None, "return_code": rc,
            "note": r.notes, "ctx_changed": r.ctx_changed, "touched": r.touched_ctx,
            "after": {"print": print_of(msgs), "turns": len(msgs)} if r.ctx_changed else None,
            "readout": r.readout, "status_before": before_status,
            "counters": {"syncs": env.n_ctx_syncs, "real": env.n_ctx_syncs_real, "grew": env.n_ctx_grew, "rejected": env.n_ctx_rejected, "at_last": env.tokens_at_last_edit, "since": env.turns_since_edit},
        })
    data["env"].append({"settings": settings, "start": start, "steps": steps})
    try:
        os.unlink(env.host_mirror)
    except OSError:
        pass

def pack(value):
    """A long run of one short unit is written as {"$rep": [unit, count]}: the fixture stays small enough to read."""
    if isinstance(value, str) and len(value) >= 96:
        for size in range(1, 7):
            unit = value[:size]
            if len(value) % size == 0 and unit * (len(value) // size) == value:
                return {"$rep": [unit, len(value) // size]}
        return value
    if isinstance(value, list):
        return [pack(v) for v in value]
    if isinstance(value, dict):
        return {k: pack(v) for k, v in value.items()}
    return value


text = json.dumps(pack(data), ensure_ascii=True)
with open(out, "w", encoding="utf-8") as f:
    f.write("// What the original code answers, for the port to match. MADE BY test/clm-parity-gen.py — do not edit.\n")
    f.write("// The answers were produced by running facebookresearch/context-language-models (revision %s),\n" % revision)
    f.write("// which is licensed CC BY-NC 4.0: see the LICENSE file in this directory.\n")
    # One string, not one great literal: a type checker reads a string in no time
    # and an object of this size in more memory than a plugin's validation is given.
    f.write("/* eslint-disable */\n")
    f.write("export const PARITY_JSON: string = %s\n" % json.dumps(text))
print("wrote %s: %d render, %d parse, %d rendered_text, %d tokens, %d budget scenarios, %d env steps; %d KB" % (
    out, len(data["render"]), len(data["parse"]), len(data["rendered_text"]), len(data["tokens"]), len(data["budget"]), sum(len(e["steps"]) for e in data["env"]), len(text) // 1024))
