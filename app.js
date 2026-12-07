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

const Homey = require('homey');
const { OAuth2App } = require('homey-oauth2app');
const SungrowOAuth2Client = require('./lib/SungrowOAuth2Client');
const ModbusPool = require('./lib/ModbusPool');
const { pollEvent: MODBUS_POLL_EVENT } = require('./lib/modbusBrand');

const REDIRECT_URL = 'https://gruijter.github.io/sungrow-oauth-redirect/';

const getEnv = (key) => {
  return (Homey.env && key in Homey.env) ? Homey.env[key] : undefined;
};

// iSolarCloud runs parallel regional stacks, each with its own API gateway + web authorization
// host and a numeric cloudId that the authorization page uses to route to the correct cloud.
// Gateways come from the iSolarCloud OpenAPI server list; auth hosts + cloudIds are confirmed
// against the working Home Assistant iSolarCloud integration (China=1, International=2, EU=3,
// Australia=7).
//
// applicationId identifies the *registered developer app* on that region's portal and is unique
// per registration. EU uses 1162 (Robin's app, from the v1.0.2 release). For other regions it
// must be supplied via env.json (e.g. APPLICATION_ID_AU), together with that region's appkey
// (CLIENT_ID_AU / CLIENT_SECRET_AU) if it differs from the default.
//
// The auto-registered `default` config mirrors EU so devices paired with v1.0.2 keep working.
const REGIONS = [
  {
    configId: 'eu', name: 'Europe', apiUrl: 'https://gateway.isolarcloud.eu', authHost: 'web3.isolarcloud.eu', cloudId: '3', applicationId: '1162',
  },
  {
    configId: 'au', name: 'Australia', apiUrl: 'https://augateway.isolarcloud.com', authHost: 'auweb3.isolarcloud.com', cloudId: '7',
  },
  {
    configId: 'intl', name: 'International', apiUrl: 'https://gateway.isolarcloud.com.hk', authHost: 'web3.isolarcloud.com.hk', cloudId: '2',
  },
];

module.exports = class SungrowApp extends OAuth2App {

  static OAUTH2_CLIENT = SungrowOAuth2Client; // Default: OAuth2Client
  static OAUTH2_DEBUG = true; // Default: false
  static OAUTH2_MULTI_SESSION = true; // Default: false
  // static OAUTH2_DRIVERS = ['inverter', 'battery']; // Default: all drivers

  async onOAuth2Init() {
    // the local Modbus devices on one inverter share its Modbus TCP connection
    this.pool = new ModbusPool();
    this.registerRegionConfigs();
    this.homey.flow.getActionCard('set_soc_limits')
      .registerRunListener(({ device, min, max }) => device.setSocLimits({ min, max }));
    this.homey.flow.getActionCard('set_export_limit')
      .registerRunListener(({ device, watts }) => device.setExportLimit(watts));
    // Homey makes no "is on" condition for a boolean sub-capability
    this.homey.flow.getConditionCard('alarm_generic.control_is')
      .registerRunListener(async ({ device }) => device.getCapabilityValue('alarm_generic.control') === true);
    this.homey.flow.getActionCard('force_poll').registerRunListener(async () => {
      this.log('Flow action force_poll called.');
      this.homey.emit('everyXminutes');
      this.homey.emit(MODBUS_POLL_EVENT);
    });
    this.everyXminutes(5); // start time trigger emitter
    this.log('Sungrow app has been initialized with OAuth2');
  }

  saveOAuth2Client({ configId, sessionId, client }) {
    super.saveOAuth2Client({ configId, sessionId, client });

    const token = client.getToken();
    if (!token || !token.access_token) return;

    const sourcePsList = Array.isArray(token.auth_ps_list) ? token.auth_ps_list : null;
    if (!sourcePsList || sourcePsList.length === 0) return;

    try {
      const savedSessions = this.getSavedOAuth2Sessions();
      let updated = false;

      for (const [sId, sess] of Object.entries(savedSessions)) {
        if (sId !== sessionId && sess) {
          const isSameRegion = (sess.configId === configId || (configId === 'default' && sess.configId === 'eu') || (configId === 'eu' && sess.configId === 'default'));
          const targetPsList = sess.token && Array.isArray(sess.token.auth_ps_list) ? sess.token.auth_ps_list : null;
          const isSameAccount = isSameRegion && targetPsList && sourcePsList.some((id) => targetPsList.includes(id));

          if (isSameAccount) {
            this.log(`Syncing fresh OAuth2 token from session '${sessionId}' to session '${sId}' (Account PS: ${sourcePsList.join(',')})`);
            sess.token = (token.toJSON ? token.toJSON() : token);
            updated = true;

            try {
              if (this.hasOAuth2Client({ configId: sess.configId, sessionId: sId })) {
                const activeClient = this.getOAuth2Client({ configId: sess.configId, sessionId: sId });
                if (activeClient) {
                  activeClient.setToken({ token });
                  activeClient.emit('token_updated');
                }
              }
            } catch {
              // Ignore if client is not instantiated yet
            }
          }
        }
      }

      if (updated) {
        this.homey.settings.set('OAuth2Sessions', savedSessions);
        this.log(`Successfully synced fresh token across all devices for account (${sourcePsList.join(',')})`);
      }
    } catch (err) {
      this.error('Error syncing OAuth2 token across sessions:', err);
    }
  }

  // Register one OAuth2 config per iSolarCloud region. The driver's pick_region pair step
  // selects which configId a new pairing uses, swapping gateway + authorization host together.
  //
  // IMPORTANT (homey-oauth2app@3.7.2 quirk): setOAuth2Config()'s duplicate-check passes a bare
  // string to hasConfig(), which JS resolves to the 'default' key. The practical effect is that
  // once a 'default' config exists, every further setOAuth2Config() throws "Duplicate Config ID".
  // So: the client leaves API_URL/TOKEN_URL null (suppressing the library's automatic 'default'
  // registration at init), we register every regional config FIRST, and register 'default' LAST.
  // 'default' mirrors EU so devices paired on v1.0.2 (which stored OAuth2ConfigId 'default') keep
  // working.
  registerRegionConfigs() {
    const buildConfig = (region) => {
      const suffix = region.configId.toUpperCase();
      const cloudId = getEnv(`CLOUD_ID_${suffix}`) || region.cloudId;
      const applicationId = getEnv(`APPLICATION_ID_${suffix}`) || region.applicationId || getEnv('APPLICATION_ID') || getEnv('APPLICATION_ID_EU');
      return {
        clientId: getEnv(`CLIENT_ID_${suffix}`) || getEnv('CLIENT_ID') || getEnv('CLIENT_ID_EU'),
        clientSecret: getEnv(`CLIENT_SECRET_${suffix}`) || getEnv('CLIENT_SECRET') || getEnv('CLIENT_SECRET_EU'),
        apiUrl: region.apiUrl,
        tokenUrl: `${region.apiUrl}/openapi/apiManage/token`,
        authorizationUrl: `https://gruijter.github.io/sungrow-oauth-redirect/?authHost=${region.authHost}&cloudId=${cloudId}&applicationId=${applicationId}&redirectUrl=${REDIRECT_URL}`,
        redirectUrl: REDIRECT_URL,
      };
    };

    const register = (configId, region) => {
      if (this.hasConfig({ configId })) return; // idempotent if init runs twice
      this.setOAuth2Config({ configId, ...buildConfig(region) });
      this.log(`Registered OAuth2 config '${configId}' (${region.apiUrl})`);
    };

    // Regional configs first...
    for (const region of REGIONS) register(region.configId, region);

    // ...then 'default' (EU) LAST, for backward compatibility with v1.0.2 devices.
    const eu = REGIONS.find((r) => r.configId === 'eu');
    register('default', eu);
  }

  async onOAuth2Uninit() {
    this.log('app onUninit called');
    if (this._everyXminutesTimeoutId) {
      this.homey.clearTimeout(this._everyXminutesTimeoutId);
    }
  }

  // Every Homey on this app shares one appkey. Polling on the exact 5-minute mark makes them all hit
  // iSolarCloud in the same second, and a token refresh caught in that 429 burst gets its refresh
  // token invalidated. A random offset per app start spreads the load.
  everyXminutes(interval) {
    const slot = interval * 60 * 1000;
    const offset = Math.round(30000 + Math.random() * (slot - 60000));
    const scheduleNextXminutes = () => {
      if (this._everyXminutesTimeoutId) {
        this.homey.clearTimeout(this._everyXminutesTimeoutId); // Clear any existing timeout
      }
      const now = Date.now();
      let next = Math.floor(now / slot) * slot + offset;
      if (next <= now) next += slot;
      this._everyXminutesTimeoutId = this.homey.setTimeout(() => {
        this.everyXminutesHandler().catch((error) => this.error(error));
        scheduleNextXminutes(); // Schedule the next X minutes
      }, next - now);
    };
    scheduleNextXminutes();
    this.log(`everyXminutes job started, offset ${Math.round(offset / 1000)}s`);
  }

  async everyXminutesHandler() {
    this.homey.emit('everyXminutes'); // emit trigger to homey devices
  }

};
