# In-Home Boxing

An in-home boxing simulator for Meta Quest 3, played in your real home through passthrough. It is built with three.js and WebXR and runs in the Quest Browser.

**Status:** b0.1, the room-scan base. Enter MR scans your house the first time (or loads the scan kept on the headset) and leaves you in it with nothing else in view, ready for the boxing build; hold Y for 2 s to exit. No boxing yet: the boxer and gloves come next. The project started as a mixed-reality shooter (CQC Pass-Through, v0.2–v0.6); that build is in git history on the `wip` branch. See [docs/FEATURES.md](docs/FEATURES.md).

- **Use:** open the site in the Quest Browser, tap **Scan house** (or **Enter MR**), walk the rooms, hold the trigger 2 s; exit by holding Y.
- **Develop:**
    - `node tools/serve.mjs`, then open `http://localhost:8080/?emulate` (Meta's IWER emulator).
    - `npm test` runs the unit tests.
    - `NODE_PATH=$(npm root -g) node tests/e2e/emulate.mjs` runs the emulated end-to-end check (needs Playwright).
- **Docs:** [plan](docs/PLAN.md) · [architecture](docs/ARCHITECTURE.md) · [contracts](docs/CONTRACTS.md) · [decisions](docs/DECISIONS.md) · [device log](docs/DEVICE_LOG.md)

Third-party code: three.js r187 (MIT) and IWER 2.8.0 (MIT, dev only), both in `vendor/`.
