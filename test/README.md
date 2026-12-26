# Offline tests

```bash
node test/run.js            # everything
node test/run.js battery    # one case file, matched by substring
```

`npm test` runs them, then checks the files shared with the sister apps.

| File | What it protects |
| --- | --- |
| `cases/modbus.js` | The Modbus drivers against a fake Modbus TCP server (`units.js`): manifests against the point map, pairing with its detection, no migration right after pairing, decoded values. |
| `cases/battery-control.js` | Battery control in External EMS mode: register order, heartbeat, a heartbeat gap, another writer taking over, handing back, SoC limits. |
| `cases/inverter-limits.js` | Power and feed-in limit per model: register order, full scale off, the daily write cap, release on delete. |
| `cases/battery-ac.js` | The battery on the AC side: power, energy counters without jumps, titles. |
| `cases/cloud-sleep.js` | The cloud inverter without new data. |
| `cases/privacy-texts.js` | No plant ids in the log, short error texts. |
| `cases/modbus-replay.js` | Real register captures (`zzz_responses/modbus/`) replayed: each driver pairs, detects and decodes as it did at that installation. |

## Captures from a diagnostics report

`lib/registerCapture.js` logs the raw registers (tag `SUNGROW-MODBUS`) of each unit probed at
pairing, and of each device's identity, detection and first poll at device start and repair. Ask the
user to restart the app, wait two minutes, then send the diagnostics report.

`node test/from-modbus-logs.js <report.txt>` writes them into `zzz_responses/modbus/<serial>.json`
(`--site`, `--dry`, `--force`); `cases/modbus-replay.js` then serves them. `zzz_responses/` is
gitignored: captures hold serial numbers. `test/` is in `.homeyignore`.

Battery control logs each step as text: `control`, `EMS <mode>: ...`, `EMS read back`,
`heartbeat gap`, `EMS taken over`, `running state`, `EMS registers`, and one `hardware:` line per start.
