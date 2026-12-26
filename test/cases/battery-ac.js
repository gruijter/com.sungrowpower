'use strict';

/* The battery on the AC side, cloud and Modbus: AC in the main capabilities with DC next to it, or
   DC with a title that says so; hardware counters exact, calculated ones continued. */

const path = require('node:path');
const requireStubbed = require('../stubs');
const { batteryMap, batteryPoints, batterySides } = require('../../lib/sungrowPointMap');
const { battery } = require('../../lib/sungrowModbusPointMap');
const { batteryTitle, DC_BATTERY_CAPABILITIES } = require('../../lib/batteryTitles');
const { INPUT } = require('../../lib/registers');
const manifest = require('../../app.json');

const CommonDevice = requireStubbed(path.join(__dirname, '..', '..', 'common_device.js'), {
  'homey-oauth2app': { OAuth2Device: class {} },
});

const sample = (values) => ({
  p13011: 0, p13003: 0, p13126: 0, p13150: 0, p13141: 0.5, p13143: 25, p13034: 100000, p13035: 90000, ...values,
});

const makeDevice = (shown, store = {}) => {
  const dev = Object.create(CommonDevice.prototype);
  Object.assign(dev, {
    driver: { id: 'battery', manifest: {} },
    deviceType: 14,
    log() {},
    error() {},
    getName: () => 'battery',
    setAvailable: async () => {},
    hasCapability: () => true,
    getCapabilityValue: (cap) => shown[cap] ?? null,
    setCapabilityValue: async (cap, value) => {
      shown[cap] = value; // eslint-disable-line no-param-reassign
    },
    options: {},
    getCapabilityOptions: (cap) => dev.options[cap],
    setCapabilityOptions: async (cap, options) => {
      dev.options[cap] = options;
    },
    getStoreValue: (key) => store[key] ?? null,
    setStoreValue: async (key, value) => {
      store[key] = value;
    },
  });
  return dev;
};

const cloudPower = (t) => {
  const watts = (cap, values) => batteryMap[14][cap](sample(values));
  t.eq(watts('measure_power', { p13150: 200 }), 0, 'own use at 0 W output is no discharge');
  t.eq(watts('measure_power.dc_battery', { p13150: 200 }), -200, 'and still seen on DC');
  t.eq(watts('measure_power', { p13150: 1000, p13011: 960 }), -960, 'discharging');
  t.eq(watts('measure_power', { p13126: 1000, p13011: -1050 }), 1050, 'charging from the grid');
  t.eq(watts('measure_power', { p13126: 1000, p13011: 1050 }), null, 'charging from the grid with an unsigned AC power: cleared');
  t.eq(watts('measure_power', { p13126: 1000, p13011: null }), 1000, 'no AC power: the DC power');
  for (const point of ['13011', '13003']) t.ok(batteryPoints[14].includes(point), `point ${point} is asked for`);
};

const cloudEnergy = async (t) => {
  const shown = { 'meter_power.charged': 100, 'meter_power.discharged': 90 };
  const dev = makeDevice(shown);
  const run = { p13150: 200 }; // own use only
  await dev.handleData(sample(run));
  t.eq(shown['meter_power.discharged'], 90, 'an existing device continues from the shown value');
  await dev.handleData(sample({ ...run, p13035: 91000 }));
  await dev.handleData(sample({ ...run, p13035: 91000 }));
  t.eq(shown['meter_power.discharged'], 90, 'own use is not counted on AC');
  t.eq(shown['meter_power.dc_discharged'], 91, 'DC equals the hardware counter');
  t.eq(shown['meter_power.dc_charged'], 100, 'also when it did not move');
};

/** Counters that must not jump: a stored offset from before the AC counters, and a first reading that is missing or 0. */
const cloudCounters = async (t) => {
  const shown = { 'meter_power.charged': 150, 'meter_power.discharged': 90 };
  const store = { 'meter_power.chargedLast': 100, 'meter_power.chargedOffset': 50 };
  for (let start = 1; start <= 3; start += 1) {
    await makeDevice(shown, store).handleData(sample({})); // eslint-disable-line no-await-in-loop
    t.eq(shown['meter_power.charged'], 150, `start ${start}: an old offset is not added again`);
  }

  for (const first of [null, 0]) {
    const values = { 'meter_power.charged': 500, 'meter_power.discharged': 90 };
    const dev = makeDevice(values);
    await dev.handleData(sample({ p13034: first })); // eslint-disable-line no-await-in-loop
    await dev.handleData(sample({ p13034: 500000 })); // eslint-disable-line no-await-in-loop
    t.eq(values['meter_power.charged'], 500, `first reading ${first}: the lifetime total is not growth`);
    t.eq(values['meter_power.dc_charged'], 500, `first reading ${first}: DC follows the hardware`);
  }

  // type 43 has no DC counters next to it: still held when it falls
  const dc = { 'meter_power.charged': 100 };
  const dev = makeDevice(dc);
  dev.deviceType = 43;
  for (const p58606 of [100000, 20000]) await dev.handleData({ p58606 }); // eslint-disable-line no-await-in-loop
  t.eq(dc['meter_power.charged'], 100, 'type 43: a fall is held');
};

const modbusCounters = async (t) => {
  const shown = { 'meter_power.charged': 500 };
  const dev = makeDevice(shown);
  const read = async (kWh) => {
    const regs = new Map([[INPUT + 13040, kWh * 10], [INPUT + 13041, 0]]);
    return battery.capabilities['meter_power.charged'](regs, dev);
  };
  t.eq(await read(0), undefined, 'Modbus: a first 0 is no reading');
  t.eq(await read(500), 500, 'Modbus: the lifetime total is not growth');
};

const cloudPowerSide = async (t) => {
  const shown = {};
  const store = {};
  const dev = makeDevice(shown, store);
  const title = () => dev.options.measure_power?.title.en;
  await dev.handleData(sample({ p13150: 2000, p13011: null }));
  t.eq(shown.measure_power, -2000, 'no AC power: DC shown');
  t.eq(title(), 'Battery power (DC)', 'and the title says so');
  t.eq(makeDevice(shown, store).capabilityOptions().measure_power.title.en, 'Battery power (DC)', 'also after a restart');
  await dev.handleData(sample({ p13150: 2000, p13011: 1900 }));
  t.eq(shown.measure_power, -1900, 'AC power back: AC shown');
  t.eq(title(), 'Battery power (AC)', 'and the title follows');
};

const sides = (t) => {
  for (const [type, map] of Object.entries(batteryMap)) {
    const side = batterySides[type];
    t.ok(['ac', 'dc'].includes(side), `type ${type}: its side is recorded`);
    t.eq(DC_BATTERY_CAPABILITIES.filter((cap) => cap in map).length, side === 'ac' ? 3 : 0, `type ${type}: DC capabilities only next to AC ones`);
    const dev = makeDevice({});
    dev.deviceType = type;
    t.eq(dev.capabilityOptions().measure_power.title.en, `Battery power (${side.toUpperCase()})`, `type ${type}: the title says so`);
  }
  for (const id of ['battery', 'battery_modbus']) {
    const { capabilitiesOptions } = manifest.drivers.find((driver) => driver.id === id);
    for (const cap of ['measure_power', 'meter_power.charged', 'meter_power.discharged', ...DC_BATTERY_CAPABILITIES]) {
      t.eq(JSON.stringify(capabilitiesOptions[cap]?.title), JSON.stringify(batteryTitle(cap, 'ac')), `${id}: title of ${cap}`);
    }
  }
  t.eq(battery.capabilityOptions({}).measure_power.title.en, 'Battery power (AC)', 'Modbus: an existing device gets the title');
};

module.exports = async (t) => {
  cloudPower(t);
  await cloudEnergy(t);
  await cloudCounters(t);
  await modbusCounters(t);
  await cloudPowerSide(t);
  sides(t);
};
