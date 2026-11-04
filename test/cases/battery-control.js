'use strict';

/* Battery control in External EMS mode against a fake SH10RT: what is written in which order,
   the heartbeat, a gap, another writer taking over, handing back, and the SoC limits. Addresses in
   the expected writes are register - 1 (13049 = EMS mode 13050). */

const {
  brand, logs, homey, serve, pairAndStart, stop,
} = require('../modbus-harness');
const { s16, unit, SH10RT_INPUT } = require('../units');

const holding = {
  13050: [0, 0xcc, 0], // self-consumption, stop
  13058: [1000, 50], // max SoC 100 %, min SoC 5 %
  33047: [1060, 1060], // 10.6 kW
};

const { controls } = brand.pointMap.battery_modbus;

module.exports = async (t) => {
  const served = unit({ ...SH10RT_INPUT, 5628: [100] }, holding); // BDC rated power 10.0 kW
  const {
    server, writes, reads, port,
  } = await serve(served);
  try {
    const { device, offer } = await pairAndStart('battery_modbus', port);
    const pairs = () => JSON.stringify(writes.splice(0));
    t.ok(offer.capabilities.includes('target_power'), 'paired with battery control');
    t.eq(offer.store.detected.chargeLimit, 10000, 'charge limit from the BDC rated power');
    t.eq(device.getCapabilityValue('target_power_mode'), 'self_consumption', 'mode read from 13050');
    t.eq(device.getCapabilityValue('battery_min_soc'), 0.05, 'min SoC from 13059');
    t.eq(device.getCapabilityValue('battery_max_soc'), 1, 'max SoC from 13058');
    t.eq(device.problems.join('; '), '', 'started without problems');

    // the holding registers are not read every poll
    reads.length = 0;
    for (let n = 0; n < 3; n += 1) await device.poll(); // eslint-disable-line no-await-in-loop
    t.ok(reads.every((read) => read.startsWith('4:')), 'polls read no holding registers');

    const [power, soc] = controls;
    await device.writeControl(power, { target_power: 2000 });
    t.eq(pairs(), '[[13079,60],[13051,2000],[13050,170],[13049,3]]', 'charge 2000 W: heartbeat, power, command, mode');
    t.eq(device.getStoreValue('remoteMode'), 'homey', 'Homey in control');
    t.ok(logs.some((line) => line.includes('EMS read back: mode 3, charge 2000 W') && !line.includes('NOT')), 'read back logged');

    await device.writeControl(power, { target_power: -1234 });
    t.eq(pairs(), '[[13079,60],[13051,1230],[13050,187]]', 'discharge: only what changed, in 10 W steps');

    await device.writeControl(power, { target_power: 50000 });
    t.eq(pairs(), '[[13079,60],[13051,10000],[13050,170]]', 'clamped to the charge limit');

    await device.keepAlive();
    t.eq(pairs(), '[[13079,60]]', 'keep-alive writes the heartbeat only');

    // a gap longer than the heartbeat: read back, then everything again
    device.writeTimes[13080] = Date.now() - 61000;
    reads.length = 0;
    await device.keepAlive();
    t.ok(reads.includes('3:13049:3'), 'a gap reads the EMS registers first');
    t.eq(pairs(), '[[13079,60],[13051,10000],[13050,170],[13049,3]]', 'a gap rewrites everything');
    t.ok(logs.some((line) => line.includes('heartbeat gap of')), 'the gap is logged');

    // another writer sets self-consumption: the running state hints, the EMS read decides
    device.emsEnteredAt = Date.now() - 61000;
    await device.poll(); // reads the EMS registers once more after the writes: still ours
    t.eq(device.getCapabilityValue('alarm_generic.control'), false, 'no alarm while ours');
    served.holding[13049] = 0;
    await device.poll();
    t.ok(logs.some((line) => line.includes('running state 0x0000 in External EMS')), 'a suspect running state is logged');
    await device.poll();
    t.eq(device.getCapabilityValue('alarm_generic.control'), true, 'take-over raises the alarm');
    await new Promise((resolve) => {
      setTimeout(resolve, 10); // eslint-disable-line homey-app/global-timers
    });
    await device.keepAlive();
    t.eq(pairs(), '[]', 'no heartbeat after a take-over');

    // taking control while another energy manager runs is refused
    served.holding[13049] = 4;
    const refused = await device.writeControl(power, { target_power_mode: 'homey' }).then(() => null, (error) => error);
    t.ok(refused?.refusal && refused.message === homey.__('errors.otherEms'), 'refused over a VPP');
    t.eq(pairs(), '[]', 'nothing written when refused');

    await device.writeControl(power, { target_power_mode: 'self_consumption' });
    t.eq(pairs(), '[[13049,0],[13050,204]]', 'self-consumption: mode, then stop');
    t.eq(device.getStoreValue('remoteMode'), false, 'Homey no longer in control');
    t.eq(device.getStoreValue('controlOverridden'), false, 'alarm cleared');

    // after the hand-back, taking control writes every register again
    await device.writeControl(power, { target_power_mode: 'force_discharge' });
    t.eq(pairs(), '[[13079,60],[13051,10000],[13050,187],[13049,3]]', 'force discharge at the limit');
    await device.releaseControls({ deleted: true });
    t.eq(pairs(), '[[13049,0],[13050,204]]', 'deleting the device hands back');

    await device.writeControl(soc, { battery_min_soc: 0.15 });
    t.eq(pairs(), '[[13058,150]]', 'min SoC 15 % to 13059');
    const bad = await device.writeControl(soc, { battery_max_soc: 0.4 }).then(() => null, (error) => error);
    t.ok(bad?.refusal, 'max SoC below 50 % refused');
    t.eq(pairs(), '[]', 'nothing written for a refused SoC limit');
    stop(device);
  } finally {
    server.close();
  }

  // no BDC rating, no max power settings: no control
  const blind = await serve(unit({ ...SH10RT_INPUT, 13000: [0x0000, 0b10011, s16(0)] }, { 13050: [0, 0xcc, 0] }));
  const started = await pairAndStart('battery_modbus', blind.port);
  t.ok(started && !started.offer.capabilities.includes('target_power'), 'no limits known: no control');
  t.ok(started && !started.offer.capabilities.includes('battery_min_soc'), 'SoC block refused: no SoC limits');
  if (started) stop(started.device);
  blind.server.close();
  homey.app.pool.destroy();
};
