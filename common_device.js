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
const { solarTitle } = require('./lib/solarTitles');

const setTimeoutPromise = util.promisify(setTimeout);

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

      this.psId = this.getData().id;
      this.psKey = this.getSettings().psKey;
      this.deviceType = this.getSettings().deviceType;
      this.pointIdList = sungrowPointMap[`${this.driver.id}Points`][this.deviceType];
      await this.applySolarTitles().catch((error) => this.error(error));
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
    } catch (err) {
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

  /** The AC/DC side in the title of an inverter's solar capabilities (sungrowPointMap.inverterSides). */
  async applySolarTitles() {
    const sides = (this.driver.id === 'inverter' && sungrowPointMap.inverterSides[this.deviceType]) || {};
    const manifestOptions = this.driver.manifest.capabilitiesOptions || {};
    for (const [capability, side] of Object.entries(sides)) {
      if (!this.hasCapability(capability)) continue;
      const title = solarTitle(capability, side);
      let current = {};
      try {
        current = this.getCapabilityOptions(capability) || {};
      } catch {
        // no options of its own: the manifest's apply
        current = manifestOptions[capability] || {};
      }
      if (JSON.stringify(current.title) === JSON.stringify(title)) continue;
      // eslint-disable-next-line no-await-in-loop
      await this.setCapabilityOptions(capability, { ...(manifestOptions[capability] || {}), title });
    }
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
    await this.setAvailable();
    this.lastPoll = Date.now();
    // map the data to homey capabilities
    const capFuncs = sungrowPointMap[`${this.driver.id}Map`][this.deviceType];
    for (const [cap, func] of Object.entries(capFuncs)) this.setCapability(cap, func(data)).catch((error) => this.error(error));
    // set settings that have changed
    // const newSettings = {
    //   plantName: data.ps_name,
    // };
    // for (const [key, value] of Object.entries(newSettings)) this.setSetting(key, value);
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
        // check if data is very old
        if ((Date.now() - this.lastPoll) > 24 * 60 * 60 * 1000) {
          this.setUnavailable(this._t('error.no_updates', 'No updates from device')).catch((error) => this.error(error));
        }
      } catch (error) {
        this.error(error);
        if (isReauthRequired(error)) {
          this.setUnavailable(this._t('error.reauthorize_required', 'Login expired. Repair this device to log in again.')).catch((err) => this.error(err));
        } else if ((Date.now() - this.lastPoll) > 24 * 60 * 60 * 1000) {
          this.setUnavailable(this._t('error.no_updates', 'No updates from device')).catch((err) => this.error(err));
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
