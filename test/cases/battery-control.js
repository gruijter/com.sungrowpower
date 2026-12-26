'use strict';

/* Battery control in External EMS mode against a fake SH10RT: what is written in which order,
   the heartbeat, a gap, another writer taking over, handing back, and the SoC limits. Addresses in
   the expected writes are register - 1 (13049 = EMS mode 13050). */

const {
  brand, logs, homey, serve, pairAndStart, stop, INPUT,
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
    await device.poll();
    t.eq(device.getCapabilityValue('target_power_mode'), 'self_consumption', 'after a take-over the mode is read again');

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

    // a failed read-back after taking control does not fail the write
    const { client } = device;
    const readRegisters = client.readRegisters.bind(client);
    client.readRegisters = async (start, ...rest) => {
      if (start === 13049) throw Error('Timeout');
      return readRegisters(start, ...rest);
    };
    await device.writeControl(power, { target_power: 1000 });
    client.readRegisters = readRegisters;
    t.eq(pairs(), '[[13079,60],[13051,1000],[13050,170],[13049,3]]', 'charge 1000 W written');
    t.eq(device.getStoreValue('remoteMode'), 'homey', 'in control despite a failed read-back');
    t.ok(logs.some((line) => line.includes('EMS read back failed')), 'failed read-back logged');

    // a keep-alive that resumes while the app stops: the hand-back comes last
    device.writeTimes[13080] = Date.now() - 61000;
    await Promise.all([device.keepAlive(), device.releaseControls()]);
    t.eq(JSON.stringify(writes.splice(0).slice(-2)), '[[13049,0],[13050,204]]', 'release waits for the keep-alive');

    // our own registers left in External EMS (a write that failed halfway) do not block a retry
    await device.setStoreValue('remoteMode', false);
    Object.assign(served.holding, { 13049: 3, 13050: 170, 13051: 500 });
    await device.noteWrites({ 13050: 3, 13051: 170, 13052: 500 });
    await device.writeControl(power, { target_power: 600 });
    t.eq(device.getStoreValue('remoteMode'), 'homey', 'retry over our own External EMS allowed');
    await device.releaseControls();
    pairs();

    // another inverter after a repair: not controlled until the user asks
    await device.writeControl(power, { target_power_mode: 'force_charge' });
    pairs();
    Object.assign(served.holding, { 13049: 0, 13050: 0xcc, 13051: 0 });
    await device.adoptUnit('', { replaced: true });
    await device.keepAlive();
    t.eq(pairs(), '[]', 'nothing written to a replaced inverter');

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

  // detection could not tell: the SoC and EMS registers are still read for their capabilities
  const starts = brand.pointMap.battery_modbus.blocks(0, {}).filter((b) => !b.input).map((b) => b.start);
  t.eq(JSON.stringify(starts), '[13049,13057]', 'unknown EMS and SoC support: their blocks are read');

  // meter without 5601 (protocol V1.1.5 and older): Export power 13010, < 0 importing
  const meterPower = brand.pointMap.meter_modbus.capabilities.measure_power;
  const regs = (words) => new Map(Object.entries(words).map(([register, word]) => [INPUT + Number(register) - 1, word]));
  t.eq(meterPower(regs({
    5601: 0, 5602: 0, 13010: 0xfc18, 13011: 0xffff,
  })), 1000, 'importing 1000 W from 13010');
  t.eq(meterPower(regs({
    5601: 0xfe0c, 5602: 0xffff, 13010: 0, 13011: 0,
  })), -500, '5601 when it has a value');
};
