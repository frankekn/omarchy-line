## What changes

<!-- What changes for the user, and why. -->

## How you tested it

<!-- Mark applicable checks. Name any skips and missing tools. -->
- [ ] `(cd daemon && deno task check && deno task no-any && deno task lint && deno task lint:architecture && deno task lint:docs && deno task fmt && deno task test)`
- [ ] `node tests/qml/run.js`
- [ ] `tests/qml/keytest/run.sh`
- [ ] `python3 tests/qml/supervisor_test.py` with Quickshell
- [ ] `omarchy plugin validate .` when available
- [ ] `python3 daemon/stub_test.py`
- [ ] Web changes exercised in Chromium and WebKit, with stub screenshots for UI changes
- [ ] Session or storage changes tested under relevant failures from `docs/development.md`
- [ ] Checked on real hardware (describe below), or not needed

## Checklist

- [ ] Follows the safety rules in CONTRIBUTING.md
- [ ] `SAFETY.md` and `SAFETY.zh-TW.md` cover the resulting behavior
- [ ] English and 繁體中文 docs updated together, if docs changed
- [ ] No mids, names, message text, tokens, or real-chat screenshots
