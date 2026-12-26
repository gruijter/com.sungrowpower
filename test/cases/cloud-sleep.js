'use strict';

/* The cloud inverter without new data: asleep at (next to) 0 W, unavailable after a day (SKILL.md section 28). */

const path = require('node:path');
const requireStubbed = require('../stubs');

const CommonDevice = requireStubbed(path.join(__dirname, '..', '..', 'common_device.js'), {
  'homey-oauth2app': { OAuth2Device: class {} },
});

const HOUR = 60 * 60 * 1000;

const makeDevice = (driverId, shown) => {
  const dev = Object.create(CommonDevice.prototype);
  const unavailable = [];
  Object.assign(dev, {
    driver: { id: driverId },
    homey: { __: (key) => key },
    log() {},
    error() {},
    hasCapability: (cap) => cap in shown,
    getCapabilities: () => Object.keys(shown),
    getCapabilityValue: (cap) => shown[cap],
    setCapabilityValue: async (cap, value) => {
      shown[cap] = value; // eslint-disable-line no-param-reassign
    },
    setUnavailable: async (message) => {
      unavailable.push(message);
    },
  });
  return { dev, unavailable };
};

module.exports = async (t) => {
  const shown = {
    measure_power: 10, measure_temperature: 30, meter_power: 100,
  };
  const { dev, unavailable } = makeDevice('inverter', shown);
  dev.lastPoll = Date.now() - 30 * 60 * 1000;
  dev.markStale();
  t.eq(shown.measure_power, 10, 'quiet for 30 minutes: shown as it was');
  dev.lastPoll = Date.now() - 2 * HOUR;
  dev.markStale();
  await Promise.resolve();
  t.eq(JSON.stringify(shown), JSON.stringify({ measure_power: 0, measure_temperature: null, meter_power: 100 }),
    'asleep: power 0, live readings cleared, counters kept');
  t.eq(unavailable.length, 0, 'asleep: available');
  dev.lastPoll = Date.now() - 25 * HOUR;
  dev.markStale();
  t.eq(unavailable.join(), 'No updates from device', 'quiet for over a day: unavailable');

  const producing = makeDevice('inverter', { measure_power: 2000 });
  producing.dev.lastPoll = Date.now() - 2 * HOUR;
  producing.dev.markStale();
  t.eq(producing.dev.getCapabilityValue('measure_power'), 2000, 'quiet at 2 kW: not asleep');

  const hybrid = makeDevice('inverter', { measure_power: 0, measure_temperature: 30 });
  hybrid.dev.deviceType = 14;
  hybrid.dev.lastPoll = Date.now() - 2 * HOUR;
  hybrid.dev.markStale();
  t.ok(!hybrid.dev.sleepShown, 'a hybrid does not sleep');

  const battery = makeDevice('battery', { measure_power: 0 });
  battery.dev.lastPoll = Date.now() - 2 * HOUR;
  battery.dev.markStale();
  t.ok(!battery.dev.sleepShown, 'a battery does not sleep');
};
