/*
Copyright 2025 - 2026, Robin de Gruijter (rmdegruijter@gmail.com)

This file is part of com.sungrowpower.

com.sungrowpower is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

com.sungrowpower is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU General Public License for more details.

You should have received a copy of the GNU General Public License
along with com.sungrowpower.  If not, see <http://www.gnu.org/licenses/>.
*/

'use strict';

// const Homey = require('homey');
const util = require('util');
const { OAuth2Device } = require('homey-oauth2app');

const sungrowPointMap = require('./lib/sungrowPointMap');
const DeviceMigrator = require('./lib/DeviceMigrator');
const { solarTitle } = require('./lib/solarTitles');
const { batteryTitles } = require('./lib/batteryTitles');
const { acEnergy } = require('./lib/batteryAC');
const {
  ASLEEP_BELOW_W, MAX_SLEEP_MS, asleepValues, isNetworkError, monotonic,
} = require('./lib/deviceHelpers');

// lifetime counters of a DC-sided battery, kept from falling for Homey Energy (deviceHelpers.monotonic);
// countAC() already does so for the others
const LIFETIME_COUNTERS = ['meter_power.charged', 'meter_power.discharged'];

const setTimeoutPromise = util.promisify(setTimeout);

// no new data this long at (next to) 0 W: an inverter asleep for the night (as com.foxess)
const ASLEEP_AFTER_MS = 61 * 60 * 1000;

// Two non-obvious rules govern every this.homey.__() + setUnavailable() pair below. Getting
// either wrong leaves a broken device looking perfectly healthy, with nothing logged:
//
//  1. homey.__() resolves dots as a PATH, so locales/*.json must nest these keys
//     ({ "error": { "reauthorize_required": ... } }). A flat "error.reauthorize_required"
//     key packages and validates fine, then silently returns null at runtime.
//  2. setUnavailable(null) is a silent no-op. getAvailable() flips to false locally, so the
//     app believes it succeeded, while Homey keeps the device available with no message.
//
// Together those two hid a dead OAuth token behind stale readings. Verified on a Homey Pro
// 2023 (2026-09-07): flat key -> msg=null -> available stayed true; nested key -> available
// false with the message. Do not flatten these keys.

// SungrowOAuth2Client flags this precisely on the error it throws; the message checks are a
// fallback for failures raised elsewhere (e.g. straight from homey-oauth2app).
const isReauthRequired = (error) => !!error && (error.reauthRequired === true
  || (typeof error.message === 'string'
    && (error.message.includes('refresh token') || error.message.includes('invalid_grant'))));

module.exports = class MyDevice extends OAuth2Device {

  async onOAuth2Init() {
    try {
      this.restarting = false;
      this.lastPoll = this.lastPoll || Date.now();
      await this.setAvailable();
      this.startListeners();

      // data.id is the ps_id for a plant, but the ps_key (<ps_id>_<type>_..) for other devices
      const { id } = this.getData();
      this.psId = String(id).includes('_') ? String(id).split('_')[0] : id;
      this.psKey = this.getSettings().psKey;
      this.deviceType = this.getSettings().deviceType;
      this.pointIdList = sungrowPointMap[`${this.driver.id}Points`][this.deviceType];
      let migrated = false;
      if (this.driver.id === 'battery') {
        // paired before the DC capabilities
        migrated = await DeviceMigrator.migrateCapabilities(this, Object.keys(sungrowPointMap.batteryMap[this.deviceType]))
          .catch((error) => this.error(error));
      }
      await DeviceMigrator.syncCapabilityOptions(this, this.capabilityOptions(), { force: Boolean(migrated) }).catch((error) => this.error(error));
      // poll once
      await this.eventListenerEveryXminutes().catch((error) => this.error(error));
      this.log(this.getName(), 'has been initialized');
    } catch (error) {
      const msg = error.message && error.message.includes('"msg":') ? JSON.parse(error.message).msg : (error && error.message) || String(error || 'Initialization failed');
      this.error(error);
      this.setUnavailable(msg).catch((err) => this.error(err));
      this.restarting = false;
      this.restartDevice(60 * 1000).catch((err) => this.error(err));
    }
  }

  _t(key, fallback) {
    try {
      if (this.homey && typeof this.homey.__ === 'function') {
        const translated = this.homey.__(key);
        if (translated && translated !== key) return translated;
      }
    } catch {
      // fall through
    }
    return fallback;
  }

  async onOAuth2Deleted() {
    this.destroyListeners();
    this.log('Device was deleted', this.getName());
  }

  async onUninit() {
    this.log('unInit', this.getName());
    this.destroyListeners();
    await setTimeoutPromise(2000).catch((error) => this.error(error)); // wait 2 secs
  }

  async onAdded() {
    this.log('added', this.getName());
  }

  async onSettings({ oldSettings, newSettings, changedKeys }) {
    this.log('Settings changed', this.getName(), newSettings);
    this.restartDevice(1000).catch((error) => this.error(error));
  }

  async onRenamed(name) {
    this.log('Device was renamed', name);
  }

  async restartDevice(delay) {
    this.destroyListeners();
    if (this.restarting) return;
    this.restarting = true;
    const dly = delay || 1000 * 5;
    this.log(`Device will restart in ${dly / 1000} seconds`);
    await setTimeoutPromise(dly);
    this.onOAuth2Init().catch((error) => this.error(error));
  }

  /** The AC/DC side in the title of a battery's (batterySides) or an inverter's solar capabilities (inverterSides). */
  capabilityOptions() {
    if (this.driver.id === 'battery') {
      const { measure_power: power } = batteryTitles(this.powerSide());
      return { ...batteryTitles(sungrowPointMap.batterySides[this.deviceType]), measure_power: power };
    }
    const sides = (this.driver.id === 'inverter' && sungrowPointMap.inverterSides[this.deviceType]) || {};
    return Object.fromEntries(Object.entries(sides).map(([cap, side]) => [cap, { title: solarTitle(cap, side) }]));
  }

  /** The side of a battery's measure_power as last read. */
  powerSide() {
    return this.getStoreValue('powerSide') || sungrowPointMap.batterySides[this.deviceType];
  }

  /** Keep the title of a battery's measure_power on the side it is read from. */
  async showPowerSide(data) {
    const side = sungrowPointMap.batteryPowerSide(this.deviceType, data);
    if (side === this.powerSide()) return;
    this.log(`battery power is now ${side.toUpperCase()}`);
    await this.setStoreValue('powerSide', side);
    await DeviceMigrator.syncCapabilityOptions(this, this.capabilityOptions());
  }

  async setCapability(capability, value) {
    if (this.hasCapability(capability) && value !== undefined) {
      await this.setCapabilityValue(capability, value).catch((error) => {
        this.log(error, capability, value);
      });
    }
  }

  setSetting(setting, value) {
    const settings = this.getSettings();
    if (value !== undefined && settings && settings[setting] !== value) {
      const newSettings = {};
      newSettings[setting] = value;
      this.log('New setting:', newSettings);
      this.setSettings(newSettings).catch((error) => {
        this.log(error, setting, value);
      });
    }
  }

  async handleData(data) {
    // before the first await: the poll checks it right after calling this
    this.lastPoll = Date.now();
    this.sleepShown = false;
    await this.setAvailable();
    // map the data to homey capabilities
    const capFuncs = sungrowPointMap[`${this.driver.id}Map`][this.deviceType];
    const values = Object.fromEntries(Object.entries(capFuncs).map(([cap, func]) => [cap, func(data)]));
    if (this.driver.id === 'battery') {
      await this.countAC(values, data);
      await this.holdLifetimeCounters(values);
      await this.showPowerSide(data).catch((error) => this.error(error));
    }
    for (const [cap, value] of Object.entries(values)) this.setCapability(cap, value).catch((error) => this.error(error));
    // set settings that have changed
    // const newSettings = {
    //   plantName: data.ps_name,
    // };
    // for (const [key, value] of Object.entries(newSettings)) this.setSetting(key, value);
  }

  /**
   * The AC energy iSolarCloud does not count, from the DC counters. An unchanged reading counts as
   * none, as in holdLifetimeCounters().
   * @param {object} values capability values, changed in place
   */
  async countAC(values, data) {
    if (!this.lastCounterReadings) this.lastCounterReadings = {};
    for (const counter of sungrowPointMap.batteryCounters(this.deviceType, data)) {
      const { capability, dcCapability } = counter;
      const reading = sungrowPointMap.dcReading(this, capability, counter.reading);
      const changed = Number.isFinite(reading) && reading !== this.lastCounterReadings[dcCapability];
      if (changed) this.lastCounterReadings[dcCapability] = reading;
      const energy = await acEnergy(this, { ...counter, reading: changed ? reading : undefined }).catch((error) => {
        this.error(error);
        return undefined;
      });
      Object.assign(values, { [capability]: energy?.ac, [dcCapability]: energy?.dc });
    }
  }

  /**
   * Lifetime counters through monotonic(). An unchanged reading is skipped: the cloud can answer
   * the same data twice, and a repeated low reading would confirm a fall on its own.
   * @param {object} values capability values, changed in place
   */
  async holdLifetimeCounters(values) {
    if (sungrowPointMap.batterySides[this.deviceType] !== 'dc') return;
    if (!this.lastCounterReadings) this.lastCounterReadings = {};
    for (const cap of LIFETIME_COUNTERS) {
      const reading = values[cap];
      if (!Number.isFinite(reading) || reading === this.lastCounterReadings[cap]) {
        delete values[cap];
        continue;
      }
      this.lastCounterReadings[cap] = reading;
      values[cap] = await monotonic(this, cap, reading).catch((error) => {
        this.error(error);
        return reading;
      });
    }
  }

  /** An inverter whose last reading was (next to) 0 W, not a hybrid (14); not verified that iSolarCloud stops answering at night. */
  asleep() {
    if (this.driver.id !== 'inverter' || String(this.deviceType) === '14') return false;
    const power = this.getCapabilityValue('measure_power');
    return Number.isFinite(power) && Math.abs(power) < ASLEEP_BELOW_W;
  }

  /** No new data: asleep shows power 0 and no live readings; unavailable after a day. */
  markStale(error) {
    const age = Date.now() - this.lastPoll;
    if (age > MAX_SLEEP_MS) {
      const message = isNetworkError(error)
        ? this._t('error.no_connection', 'iSolarCloud not reachable')
        : this._t('error.no_updates', 'No updates from device');
      this.setUnavailable(message).catch((err) => this.error(err));
      return;
    }
    if (age <= ASLEEP_AFTER_MS || this.sleepShown || !this.asleep()) return;
    this.sleepShown = true;
    this.log('asleep: stays available');
    for (const [capability, value] of Object.entries(asleepValues(this.getCapabilities()))) {
      this.setCapability(capability, value).catch((err) => this.error(err));
    }
  }

  // start listeners
  startListeners() {
    this.destroyListeners();
    this.log('starting listeners', this.getName());
    this.eventListenerEveryXminutes = async () => {
      if (this.isPolling) return;
      this.isPolling = true;
      try {
        // poll plant data
        if (this.deviceType === 'plant') {
          const plantInfo = await this.driver.pollPlants({
            client: this.oAuth2Client, psIdList: [this.psId], pointIdList: this.pointIdList,
          });
          if (plantInfo && plantInfo.length > 0) {
            this.handleData(plantInfo[0]).catch((error) => this.error(error));
          }
        }
        // poll device data
        if (this.deviceType !== 'plant') {
          let data = null;
          if (this.driver.id === 'meter' && this.usePlantFallback) {
            const [devicesInfo, plantData] = await Promise.all([
              this.driver.pollDeviceType({
                client: this.oAuth2Client, psKeyList: [this.psKey], pointIdList: this.pointIdList, deviceType: this.deviceType,
              }),
              this.driver.pollPlants({
                client: this.oAuth2Client, psIdList: [this.psId], pointIdList: ['83033', '83024', '83022', '83105', '83075'],
              }).catch((error) => this.error(error)),
            ]);
            const deviceInfo = devicesInfo.find((info) => info.device_point.ps_key === this.psKey);
            if (deviceInfo) {
              data = { ...deviceInfo.device_point };
              if (plantData && plantData.length > 0) {
                Object.assign(data, plantData[0]);
              }
              if (data.p13149 !== null && data.p13149 !== undefined) {
                this.usePlantFallback = false;
              }
            }
          } else {
            const devicesInfo = await this.driver.pollDeviceType({
              client: this.oAuth2Client, psKeyList: [this.psKey], pointIdList: this.pointIdList, deviceType: this.deviceType,
            });
            const deviceInfo = devicesInfo.find((info) => info.device_point.ps_key === this.psKey);
            if (deviceInfo) {
              data = { ...deviceInfo.device_point };
              if (this.driver.id === 'meter' && (data.p13149 === null || data.p13149 === undefined)) {
                this.usePlantFallback = true;
                const plantData = await this.driver.pollPlants({
                  client: this.oAuth2Client,
                  psIdList: [this.psId],
                  pointIdList: ['83033', '83024', '83022', '83105', '83075'],
                }).catch((error) => this.error(error));
                if (plantData && plantData.length > 0) {
                  Object.assign(data, plantData[0]);
                }
              }
            }
          }
          if (data) {
            this.handleData(data).catch((error) => this.error(error));
          }
        }
        this.markStale();
      } catch (error) {
        this.error(error);
        if (isReauthRequired(error)) {
          this.setUnavailable(this._t('error.reauthorize_required', 'Login expired. Repair this device to log in again.')).catch((err) => this.error(err));
        } else {
          this.markStale(error);
        }
      } finally {
        this.isPolling = false;
      }
    };
    this.homey.on('everyXminutes', this.eventListenerEveryXminutes);

    if (this.oAuth2Client) {
      this.tokenUpdatedHandler = () => {
        if (this.isPolling) return;
        if (this._tokenUpdateTimer) this.homey.clearTimeout(this._tokenUpdateTimer);
        this._tokenUpdateTimer = this.homey.setTimeout(() => {
          this._tokenUpdateTimer = null;
          if (this.isPolling) return;
          if (this.lastPoll && (Date.now() - this.lastPoll) < 10000) return;
          this.log('OAuth2 token updated, triggering poll on', this.getName());
          this.eventListenerEveryXminutes().catch((error) => this.error(error));
        }, 2000);
      };
      this.oAuth2Client.on('token_updated', this.tokenUpdatedHandler);

      this.authFailedHandler = (reason) => {
        this.error('Authorization failed, re-authorization required:', reason);
        this.setUnavailable(this._t('error.reauthorize_required', 'Login expired. Repair this device to log in again.')).catch((err) => this.error(err));
      };
      this.oAuth2Client.on('auth_failed', this.authFailedHandler);
    }
  }

  // remove listeners
  destroyListeners() {
    this.log('removing listeners', this.getName());
    if (this._tokenUpdateTimer) {
      this.homey.clearTimeout(this._tokenUpdateTimer);
      this._tokenUpdateTimer = null;
    }
    if (this.eventListenerEveryXminutes) this.homey.removeListener('everyXminutes', this.eventListenerEveryXminutes);
    if (this.tokenUpdatedHandler && this.oAuth2Client) {
      this.oAuth2Client.removeListener('token_updated', this.tokenUpdatedHandler);
      this.tokenUpdatedHandler = null;
    }
    if (this.authFailedHandler && this.oAuth2Client) {
      this.oAuth2Client.removeListener('auth_failed', this.authFailedHandler);
      this.authFailedHandler = null;
    }
  }

};
