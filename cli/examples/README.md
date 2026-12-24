# SiteMedic examples

Two small projects with real bugs, for trying SiteMedic end to end. Build the CLI first:

```bash
cd cli && npm install && npm run build
export GEMINI_API_KEY=...   # or: ant auth login + --provider claude (or ANTHROPIC_API_KEY)
                            # without a model you still get warnings, but no fixes
```

## node-shop: a dev-server crash and a failing test

```bash
cd examples/node-shop
npm run medic:dev    # sitemedic watch -- npm run dev   → crashes on startup (config typo)
npm run medic:test   # sitemedic run -- npm test        → total() returns NaN (wrong field name)
```

## python-cart: a failing pytest

```bash
cd examples/python-cart
python3 -m venv .venv && .venv/bin/pip install pytest
node ../../dist/cli.js run -- .venv/bin/python -m pytest -q   # coupon applied as an amount, not a percentage
```

Run `git checkout -- .` (or `node ../../dist/cli.js undo`) to put the bugs back.
