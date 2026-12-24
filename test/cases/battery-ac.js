'use strict';

/* The battery on the AC side, cloud and Modbus: AC in the main capabilities with DC next to it, or
   DC with a title that says so; hardware counters exact, calculated ones continued. */

const path = require('node:path');
const requireStubbed = require('../stubs');
const { batteryMap, batteryPoints, batterySides } = require('../../lib/sungrowPointMap');
const { battery } = require('../../lib/sungrowModbusPointMap');
const { batteryTitle, DC_BATTERY_CAPABILITIES } = require('../../lib/batteryTitles');
const manifest = require('../../app.json');

const CommonDevice = requireStubbed(path.join(__dirname, '..', '..', 'common_device.js'), {
  'homey-oauth2app': { OAuth2Device: class {} },
});

const sample = (values) => ({
  p13011: 0, p13003: 0, p13126: 0, p13150: 0, p13141: 0.5, p13143: 25, p13034: 100000, p13035: 90000, ...values,
});

const makeDevice = (shown) => {
  const store = {};
  const dev = Object.create(CommonDevice.prototype);
  Object.assign(dev, {
    driver: { id: 'battery' },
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
  t.eq(watts('measure_power', { p13126: 1000, p13011: 1050 }), undefined, 'charging from the grid with an unsigned AC power: no value');
  t.eq(watts('measure_power', { p13126: 1000, p13011: null }), undefined, 'no AC power: no value');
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
  sides(t);
};
