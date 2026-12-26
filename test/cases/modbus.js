'use strict';

/* The local Modbus drivers outside Homey, against a fake Modbus TCP server: manifests against the
   point map, pairing (with its detection), a first start without migration, and decoded values.
   Register values are synthetic, laid out as the hybrid protocol V1.1.17 documents them. */

const {
  DRIVERS, manifest, brand, logs, homey, registerCapture, INPUT, serve, pairAndStart, stop,
} = require('../modbus-harness');

const {
  ascii, unit, SH10RT_INPUT, SH10RT, SH5RS,
} = require('../units');

const capturesOf = (served) => {
  const { captures, errors } = registerCapture.parseLog(logs.join('\n'));
  const asServed = Object.values(captures).every((capture) => [...registerCapture.fromRuns(capture.registers)]
    .every(([address, word]) => (address >= INPUT ? served.input[address - INPUT] : served.holding[address]) === word));
  return { captures, errors, asServed };
};

module.exports = async (t) => {
  for (const id of DRIVERS) {
    const listed = manifest.drivers.find((item) => item.id === id).capabilities;
    const mapped = Object.keys(brand.pointMap[id].capabilities);
    t.ok(JSON.stringify(listed) === JSON.stringify(mapped), `${id}: manifest and point map list the same capabilities`);
  }

  const cases = [
    {
      name: 'SH10RT with battery and 3-phase meter',
      served: SH10RT,
      expect: {
        inverter_modbus: {
          'measure_power.dc_solar': 3000,
          'measure_power.ac_inverter': 2500,
          'meter_power.today': 15,
          meter_power: 5123.4,
          'meter_power.ac_inverter': 12345.6,
          'measure_voltage.pv2': 340,
          'measure_current.pv1': 4.5,
          'measure_power.pv1': 1575,
          'measure_voltage.3': 230.3,
          'measure_current.2': 3.1,
          measure_frequency: 50,
          measure_temperature: 45.2,
          alarm_problem: false,
        },
        battery_modbus: {
          measure_power: 441,
          'measure_power.dc_battery': 450,
          measure_battery: 67.1,
          battery_charging_state: 'charging',
          'meter_power.charged': 345.6,
          'meter_power.discharged': 321,
          'meter_power.dc_charged': 345.6,
          'meter_power.dc_discharged': 321,
          measure_voltage: 523,
          measure_temperature: 25.1,
          measure_soh: 98.5,
        },
        meter_modbus: {
          measure_power: -300, 'measure_power.1': -100, 'meter_power.imported': 987.6, 'meter_power.exported': 543.2,
        },
      },
      absent: { inverter_modbus: ['measure_power.pv3', 'measure_power.pv4'] },
    },
    {
      name: 'SH5.0RS without battery, 1-phase meter',
      served: SH5RS,
      expect: {
        inverter_modbus: { measure_power: 1950, 'measure_power.dc_solar': 2000 },
        meter_modbus: { measure_power: 250 },
      },
      absent: {
        inverter_modbus: ['meter_power.ac_inverter', 'measure_voltage.2', 'measure_current.3'],
        meter_modbus: ['measure_power.1'],
      },
      unpairable: ['battery_modbus'],
    },
  ];

  for (const unitCase of cases) {
    const { server, reads, port } = await serve(unitCase.served); // eslint-disable-line no-await-in-loop
    try {
      for (const id of DRIVERS) {
        logs.length = 0;
        reads.length = 0;
        const started = await pairAndStart(id, port); // eslint-disable-line no-await-in-loop
        const { captures, errors, asServed } = capturesOf(unitCase.served);
        const prefix = id.replace(/[^A-Za-z]/g, '');
        t.eq(errors.join('; '), '', `${unitCase.name}: ${id} captures parse from the log`);
        t.ok(asServed, `${unitCase.name}: ${id} captures hold the registers as served`);
        t.ok(captures[`${prefix}PairIdentity`], `${unitCase.name}: ${id} pairing captures its identity registers`);
        if (id === 'meter_modbus') t.ok(reads.every((read) => read.startsWith('4:')), `${unitCase.name}: ${id} reads input registers only`);
        if ((unitCase.unpairable || []).includes(id)) {
          t.ok(started === null, `${unitCase.name}: ${id} is not offered`);
          continue;
        }
        t.ok(started, `${unitCase.name}: ${id} is offered`);
        if (!started) continue;
        const { device, offer } = started;
        t.ok(Array.isArray(offer.capabilities), `${unitCase.name}: ${id} paired with its capabilities`);
        t.eq(device.migrations.join(' '), '', `${unitCase.name}: ${id} does not migrate right after pairing`);
        t.eq(device.problems.join('; '), '', `${unitCase.name}: ${id} started without problems`);
        for (const [cap, value] of Object.entries(unitCase.expect[id] || {})) {
          t.eq(device.getCapabilityValue(cap), value, `${unitCase.name}: ${id} ${cap}`);
        }
        for (const cap of (unitCase.absent || {})[id] || []) {
          t.ok(!device.hasCapability(cap), `${unitCase.name}: ${id} has no ${cap}`);
        }
        stop(device);
      }
    } finally {
      server.close();
    }
  }

  // solar power on the AC side: AC output minus what the battery took from the strings
  const full = await serve(SH10RT);
  const { device } = await pairAndStart('inverter_modbus', full.port);
  const solar = device.getCapabilityValue('measure_power');
  t.ok(solar > 2500 && solar <= 3000, `SH10RT: solar power ${solar} W lies between AC output and DC power`);
  t.eq(device.getSetting('deviceModel'), 'SH10RT', 'SH10RT: model from the device type code');
  t.eq(device.getSetting('deviceSn'), 'A2212345678', 'SH10RT: serial number');
  stop(device);
  full.server.close();

  // a lost answer is asked for again
  const busy = unit(SH10RT_INPUT);
  const busyServer = await serve(busy);
  const { inverter_modbus: definition } = brand.pointMap;
  definition.requestTimeout = 100;
  const { device: retried } = await pairAndStart('inverter_modbus', busyServer.port);
  delete definition.requestTimeout;
  busy.ignore = 1;
  await retried.poll();
  t.ok(busy.ignore === 0 && !retried.failures && !retried.blocks.some((block) => block.failures), 'one lost answer fails no block');
  stop(retried);
  busyServer.server.close();

  // the meter is read through the inverter: asleep with it
  const night = await serve(SH5RS);
  const { device: sleeper } = await pairAndStart('meter_modbus', night.port);
  const { endpoint } = sleeper;
  homey.drivers = { getDriver: (id) => ({ getDevices: () => (id === 'inverter_modbus' ? [{ endpoint, failures: 3, outage: { asleep: true } }] : []) }) };
  sleeper.client.readRegisters = async () => {
    throw Error('Timeout');
  };
  sleeper.client.readInputRegisters = sleeper.client.readRegisters;
  for (let n = 0; n < 3; n += 1) await sleeper.poll(); // eslint-disable-line no-await-in-loop
  t.ok(sleeper.failures >= 3 && sleeper.getAvailable(), 'the meter stays available while its inverter sleeps');
  delete homey.drivers;
  stop(sleeper);
  night.server.close();

  // an unknown device type code (e.g. an SG string inverter) is not offered
  const sg = unit({ 4990: ascii('S0000000001 '.padEnd(20, '\0')), 5000: [0x2C, 50, 0] });
  const other = await serve(sg);
  t.ok(await pairAndStart('inverter_modbus', other.port) === null, 'unknown device type: inverter not offered');
  other.server.close();
  homey.app.pool.destroy();
};
