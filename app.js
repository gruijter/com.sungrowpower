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

// Each iSolarCloud region has its own API gateway, authorization host and cloudId (values as in the
// Home Assistant iSolarCloud integration). applicationId is the app registered on that region's
// portal: outside EU it comes from env.json, with that region's appkey.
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

  static OAUTH2_CLIENT = SungrowOAuth2Client;
  static OAUTH2_DEBUG = true;
  static OAUTH2_MULTI_SESSION = true;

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
    this.everyXminutes(5);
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
            this.log(`Syncing fresh OAuth2 token from session '${sessionId}' to session '${sId}' (${sourcePsList.length} plants)`);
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
              // no active client for this session yet
            }
          }
        }
      }

      if (updated) {
        this.homey.settings.set('OAuth2Sessions', savedSessions);
        this.log(`Successfully synced fresh token across all devices for account (${sourcePsList.length} plants)`);
      }
    } catch (err) {
      this.error('Error syncing OAuth2 token across sessions:', err);
    }
  }

  // The pick_region pair step selects the configId. 'default' mirrors EU for devices paired on v1.0.2.
  // API_URL/TOKEN_URL stay null in the client, or the library registers its own 'default'.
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
      if (this.hasConfig({ configId })) return;
      this.setOAuth2Config({ configId, ...buildConfig(region) });
      this.log(`Registered OAuth2 config '${configId}' (${region.apiUrl})`);
    };

    for (const region of REGIONS) register(region.configId, region);

    const eu = REGIONS.find((r) => r.configId === 'eu');
    register('default', eu);
  }

  async onOAuth2Uninit() {
    this.log('app onUninit called');
    if (this._everyXminutesTimeoutId) {
      this.homey.clearTimeout(this._everyXminutesTimeoutId);
    }
  }

  // All Homeys share one appkey: a random offset per app start keeps them from polling in the same
  // second and running into its rate limit (429).
  everyXminutes(interval) {
    const slot = interval * 60 * 1000;
    const offset = Math.round(30000 + Math.random() * (slot - 60000));
    const scheduleNextXminutes = () => {
      if (this._everyXminutesTimeoutId) {
        this.homey.clearTimeout(this._everyXminutesTimeoutId);
      }
      const now = Date.now();
      let next = Math.floor(now / slot) * slot + offset;
      if (next <= now) next += slot;
      this._everyXminutesTimeoutId = this.homey.setTimeout(() => {
        this.everyXminutesHandler().catch((error) => this.error(error));
        scheduleNextXminutes();
      }, next - now);
    };
    scheduleNextXminutes();
    this.log(`everyXminutes job started, offset ${Math.round(offset / 1000)}s`);
  }

  async everyXminutesHandler() {
    this.homey.emit('everyXminutes');
  }

};
