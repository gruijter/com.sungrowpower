'use strict';

/* The inverter's output limits against fake units: active power limit (13089, 13090) and feed-in
   limit (13087, 13074, 13088; 31222 on SH-CX), per model. Addresses in the expected writes are
   register - 1. */

const {
  brand, logs, serve, pairAndStart, stop,
} = require('../modbus-harness');
const { unit, SH10RT_INPUT } = require('../units');

const { controls } = brand.pointMap.inverter_modbus;
const powerControl = controls.find((control) => control.capabilities.includes('target_power'));
const exportControl = controls.find((control) => control.capabilities.includes('export_limit'));
const RANGE = { 5622: [0, 1060] }; // 0-10.6 kW

const run = async (input, holding, test) => {
  const {
    server, writes, reads, port,
  } = await serve(unit(input, holding));
  const { device, offer } = await pairAndStart('inverter_modbus', port);
  try {
    await test({
      device, offer, reads, writes: () => JSON.stringify(writes.splice(0)),
    });
  } finally {
    stop(device);
    server.close();
  }
};

module.exports = async (t) => {
  await run({ ...SH10RT_INPUT, ...RANGE }, { 13074: [8000], 13087: [0x55, 0, 0x55, 1000] }, async ({
    device, offer, reads, writes,
  }) => {
    t.ok(offer.capabilities.indexOf('target_power') === 1 && offer.capabilities.indexOf('export_limit') === 2, 'SH10RT: paired with both limits, after measure_power');
    t.eq(device.getCapabilityValue('target_power'), 10000, 'power limit off shows the rated power');
    t.eq(device.getCapabilityValue('export_limit'), 10600, 'feed-in limit off shows the highest limit');

    reads.length = 0;
    for (let n = 0; n < 3; n += 1) await device.poll(); // eslint-disable-line no-await-in-loop
    t.ok(reads.every((read) => read.startsWith('4:')), 'polls read no holding registers');

    await device.writeControl(powerControl, { target_power: 4000 });
    t.eq(writes(), '[[13088,170],[13089,400]]', 'power limit: on, then the ratio');
    t.eq(device.getStoreValue('powerLimited'), true, 'remembered for a delete');
    await device.writeControl(powerControl, { target_power: 4000 });
    t.eq(writes(), '[]', 'same power limit: no write');
    await device.poll();
    t.eq(device.getCapabilityValue('target_power'), 4000, 'power limit read back');
    await device.writeControl(powerControl, { target_power: 10000 });
    t.eq(writes(), '[[13088,85]]', 'full scale switches the power limit off');

    await device.writeControl(exportControl, { export_limit: 2500 });
    t.eq(writes(), '[[13086,170],[13073,2500],[13087,250]]', 'feed-in limit: on, W, then the ratio that would win');
    await device.writeControl(exportControl, { export_limit: 2500 });
    t.eq(writes(), '[]', 'same feed-in limit: no write');
    await device.poll();
    t.eq(device.getCapabilityValue('export_limit'), 2500, 'feed-in limit read back');
    t.ok(logs.some((line) => line.includes('limit registers: 13087=170, 13074=2500')), 'limit registers logged');
    await device.writeControl(exportControl, { export_limit: 60000 });
    t.eq(writes(), '[[13086,85]]', 'above the highest limit switches the feed-in limit off');

    // the daily cap counts write sessions, not refused or unchanged ones
    await device.setStoreValue('limitWrites', Array(24).fill(Date.now()));
    const refused = await device.writeControl(powerControl, { target_power: 3000 }).then(() => null, (error) => error);
    t.ok(refused?.refusal, 'too many limit changes in a day are refused');
    t.eq(writes(), '[]', 'a refused change writes nothing');
    await device.setStoreValue('limitWrites', [Date.now() - 25 * 60 * 60 * 1000]);
    await device.writeControl(powerControl, { target_power: 3000 });
    t.eq(device.getStoreValue('limitWrites').length, 1, 'writes older than a day no longer count');
    writes();

    await powerControl.release({ client: device.client, device, deleted: false });
    t.eq(writes(), '[]', 'an app stop leaves the power limit');
    await powerControl.release({ client: device.client, device, deleted: true });
    t.eq(writes(), '[[13088,85]]', 'a deleted device switches the power limit off');
    t.ok(logs.some((line) => line.includes('power limit off: device deleted')), 'the release is logged');
  });

  // a write that fails halfway: the old ratio (10 %) must not stay active
  await run({ ...SH10RT_INPUT, ...RANGE }, { 13074: [8000], 13087: [0x55, 0, 0x55, 100] }, async ({ device, writes }) => {
    const { client } = device;
    const writeRegister = client.writeRegister.bind(client);
    const failAt = (address) => {
      client.writeRegister = async (at, value) => {
        if (at === address) throw Error('Timeout');
        return writeRegister(at, value);
      };
    };
    failAt(13089);
    const failed = await device.writeControl(powerControl, { target_power: 8000 }).then(() => null, (error) => error);
    t.ok(failed, 'power limit: the failure is reported');
    t.eq(writes(), '[[13088,170],[13088,85]]', 'power limit: off again when the ratio fails');
    t.eq(device.getStoreValue('powerLimited'), true, 'power limit: still switched off on a delete');
    failAt(13073);
    await device.writeControl(exportControl, { export_limit: 2500 }).catch(() => null);
    t.eq(writes(), '[[13086,170],[13086,85]]', 'feed-in limit: off again when the value fails');
    client.writeRegister = writeRegister;

    await device.adoptUnit('', { replaced: true });
    t.eq(device.getStoreValue('powerLimited'), null, 'a replaced inverter is not ours to switch off');
  });

  // no rated power: no share to write, 0 would block all export
  await run({ ...SH10RT_INPUT, ...RANGE, 5000: [0xE03, 0, 1] }, { 13074: [8000], 13087: [0x55, 0, 0x55, 1000] }, async ({ device, writes }) => {
    await device.writeControl(exportControl, { export_limit: 5000 });
    t.eq(writes(), '[[13086,170],[13073,5000]]', 'no rated power: feed-in limit without the ratio');
  });

  // 13088-13090 are refused, and the model does not have them
  const SH10RL = { ...SH10RT_INPUT, 5000: [0xD2E, 100, 1] };
  await run(SH10RL, { 13074: [8000], 13087: [0x55] }, async ({ device, offer, writes }) => {
    t.ok(!offer.capabilities.includes('target_power'), 'SH10RL: no power limit');
    t.eq(device.getCapabilityValue('export_limit'), 10000, 'SH10RL: without a range the rated power is the highest limit');
    await device.writeControl(exportControl, { export_limit: 2500 });
    t.eq(writes(), '[[13086,170],[13073,2500]]', 'SH10RL: feed-in limit without the ratio');
  });

  // the ratios answer, but the protocol says this model has none: not used
  await run(SH10RL, { 13074: [8000], 13087: [0x55, 0, 0x55, 1000] }, async ({ offer }) => {
    t.ok(!offer.capabilities.includes('target_power'), 'SH10RL: the model decides over an answer');
  });

  const SH125CX = { ...SH10RT_INPUT, 5000: [0xE3D, 1250, 1], 5622: [0, 12500] };
  await run(SH125CX, { 13087: [0xaa], 31222: [8000] }, async ({ device, offer, writes }) => {
    t.ok(!offer.capabilities.includes('target_power'), 'SH125CX: no power limit');
    t.eq(device.getCapabilityValue('export_limit'), 80000, 'SH125CX: wide register in 0.01 kW');
    await device.writeControl(exportControl, { export_limit: 70000 });
    t.eq(writes(), '[[31221,7000]]', 'SH125CX: written in the wide register');
  });

  // older firmware without any of it
  await run(SH10RT_INPUT, {}, async ({ offer }) => {
    t.ok(!offer.capabilities.includes('target_power') && !offer.capabilities.includes('export_limit'), 'no limit registers: no limits offered');
  });
};
