import json
import sys

import upstream

if not upstream._HAVE_EVAL7:
    raise SystemExit("Metacap requires eval7. Install strategies/metacap/requirements.txt.")

range_equity = upstream.equity_vs_range
random_equity = upstream.equity_vs_random


def bounded_equity(hole, board, state, opponents, rng):
    equity = range_equity(hole, board, state, time_budget=0.022, rng=rng)
    if equity is not None:
        return equity
    return random_equity(hole, board, opponents, time_budget=0.022, rng=rng)


upstream._hero_equity = bounded_equity
upstream.decide({"type": "warmup"})
print(json.dumps({"ready": True}), flush=True)

for line in sys.stdin:
    try:
        request = json.loads(line)
        state = request["state"]
        profile = request.get("profile") or {}
        upstream.PLAYER_STATS = {}
        observed = profile.get("observed", 0)
        for identity, stats in profile.get("stats", {}).items():
            counters = upstream.default_stats()
            counters.update(stats)
            if observed:
                counters["_last_hand"] = state["hand_id"]
            upstream.PLAYER_STATS[identity] = counters
        upstream._APPLIED = {state["hand_id"]: observed} if observed else {}
        upstream.LAST_READ = {}
        result = upstream.decide(state)
        print(json.dumps(result), flush=True)
    except (KeyError, TypeError, ValueError, AttributeError):
        print("{}", flush=True)
