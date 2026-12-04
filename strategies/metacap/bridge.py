import json
import sys
from collections import OrderedDict

import upstream

if not upstream._HAVE_EVAL7:
    raise SystemExit("Metacap requires eval7. Install strategies/metacap/requirements.txt.")

contexts = OrderedDict()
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
        key = request["context"]
        if request["remember"]:
            context = contexts.pop(key, None)
            if context is None:
                context = ({}, {}, {})
            contexts[key] = context
            if len(contexts) > 18:
                contexts.popitem(last=False)
        else:
            context = ({}, {}, {})
        upstream.PLAYER_STATS, upstream._APPLIED, upstream.LAST_READ = context
        result = upstream.decide(request["state"])
        print(json.dumps(result), flush=True)
    except (KeyError, TypeError, ValueError, AttributeError):
        print("{}", flush=True)
