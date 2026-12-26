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

/* eslint-disable camelcase */

'use strict';

const { OAuth2Driver } = require('homey-oauth2app');

const sungrowPointMap = require('./lib/sungrowPointMap');

module.exports = class MyBrandDriver extends OAuth2Driver {

  async onOAuth2Init() {
    this.log('Inverter driver has been initialized with OAuth2');
  }

  /**
   * Pair flow with a region picker: the stock onPair() fixes the configId up front, so `set_region`
   * rebuilds the pair client before login_oauth2 asks for the authorization URL.
   * @param {PairSession} socket
   */
  onPair(socket) {
    let configId = this.getOAuth2ConfigId(); // 'default' (EU) until the user picks a region
    let sessionId = null;
    let client;

    const newPairClient = () => {
      if (client) {
        try {
          client.destroy();
        } catch (err) {
          this.error(err);
        }
      }
      client = this.homey.app.createOAuth2Client({
        sessionId: `pair-${Date.now()}-${Math.round(Math.random() * 1e9)}`,
        configId,
      });
    };

    newPairClient();

    const onSetRegion = async (regionId) => {
      if (!this.homey.app.hasConfig({ configId: regionId })) {
        throw new Error(`Unknown region: ${regionId}`);
      }
      configId = regionId;
      this.log(`Pairing region selected: ${configId}`);
      newPairClient();
      return true;
    };

    const onShowViewLoginOAuth2 = async () => {
      try {
        const authorizationUrl = client.getAuthorizationUrl();
        const oAuth2Callback = await this.homey.cloud.createOAuth2Callback(authorizationUrl);
        oAuth2Callback
          .on('url', (url) => {
            this.log('Authorization URL sent to pair window');
            socket.emit('url', url).catch(this.error);
          })
          .on('code', (code) => {
            client.getTokenByCode({ code })
              .then(async () => {
                const session = await client.onGetOAuth2SessionInformation();
                const token = client.getToken();
                const { title } = session;
                sessionId = session.id;

                // the final client, which can be saved
                client.destroy();
                client = this.homey.app.createOAuth2Client({ sessionId, configId });
                client.setTitle({ title });
                client.setToken({ token });

                socket.emit('authorized').catch(this.error);
              })
              .catch((err) => socket.emit('error', err.message || err.toString()).catch(this.error));
          });
      } catch (err) {
        socket.emit('error', err.message || err.toString()).catch(this.error);
      }
    };

    const onShowView = async (viewId) => {
      if (viewId === 'login_oauth2') await onShowViewLoginOAuth2();
    };

    const onListDevices = async () => {
      // Homey ends this handler after 30 s; the shorter budget shows the real error instead
      client.startPairBudget();
      try {
        const devices = await this.onPairListDevices({ oAuth2Client: client });
        return devices.map((device) => ({
          ...device,
          store: {
            ...device.store,
            OAuth2SessionId: sessionId,
            OAuth2ConfigId: configId,
          },
        }));
      } catch (err) {
        // the dialog shows it too, but a diagnostics report needs it in the log
        this.error('Pairing failed while listing devices:', (err && err.message) || err);
        throw err;
      } finally {
        client.clearPairBudget();
      }
    };

    const onAddDevice = async () => {
      this.log(`At least one device has been added, saving the '${configId}' client...`);
      client.save();
    };

    socket
      .setHandler('set_region', onSetRegion)
      .setHandler('showView', onShowView)
      .setHandler('list_devices', onListDevices)
      .setHandler('add_device', onAddDevice)
      .setHandler('disconnect', async () => this.log('Pair session disconnected', sessionId ? '' : '(no authorization received)'));
  }

  async onPairListDevices({ oAuth2Client }) {
    const devices = [];
    const result = await oAuth2Client.getPlantList();
    if (!result || !result.result_data || !result.result_data.pageList) return devices;
    const validTypes = Object.keys(sungrowPointMap[`${this.id}Points`]);
    const token = oAuth2Client.getToken();
    let sites = result.result_data.pageList;
    if (token && Array.isArray(token.auth_ps_list)) {
      sites = sites.filter((site) => token.auth_ps_list.includes(site.ps_id.toString()));
    }
    const plantPointIdList = sungrowPointMap[`${this.id}Points`]['plant'];
    for (const site of sites) {
      if (plantPointIdList) {
        const data = await oAuth2Client.getPlantRealTimeData({ psIdList: [site.ps_id], pointIdList: plantPointIdList })
          .catch((err) => this.error(err));
        const plantInfo = data?.result_data?.device_point_list?.[0];
        const hasDesiredData = plantInfo && plantPointIdList.every((pointId) => plantInfo[`p${pointId}`] !== null);
        if (hasDesiredData && validTypes.includes('plant')) {
          const capabilities = Object.keys(sungrowPointMap[`${this.id}Map`]['plant']);
          const device = {
            name: site.ps_name,
            data: {
              id: site.ps_id,
            },
            capabilities,
            settings: {
              plantId: site.ps_id.toString(),
              plantName: site.ps_name,
              deviceName: '',
              psKey: plantInfo.ps_key,
              deviceSn: '',
              deviceType: 'plant',
              deviceModelCode: '',
            },
          };
          devices.push(device);
        }
      }
      const deviceList = await oAuth2Client.getDeviceList({ psId: site.ps_id }).catch((err) => this.error(err));
      const list = deviceList?.result_data?.pageList;
      if (!list || !Array.isArray(list)) continue;
      for (const dev of list) {
        if (validTypes.includes(dev.device_type.toString())) {
          const capabilities = Object.keys(sungrowPointMap[`${this.id}Map`][dev.device_type]);
          const device = {
            name: `${site.ps_name} ${dev.device_name}`,
            data: {
              id: dev.ps_key,
            },
            capabilities,
            settings: {
              plantId: site.ps_id.toString(),
              plantName: site.ps_name,
              deviceName: dev.device_name,
              psKey: dev.ps_key,
              deviceSn: dev.device_sn || '',
              deviceType: dev.device_type,
              deviceModelCode: dev.device_model_code || '',
            },
          };
          devices.push(device);
        }
      }
    }
    this.log(devices);
    return Promise.all(devices);
  }

  async pollPlants({ client, psIdList, pointIdList }) {
    try {
      const data = await client.getPlantRealTimeData({ psIdList, pointIdList });
      const plantInfo = data?.result_data?.device_point_list || [];
      return Promise.resolve(plantInfo);
    } catch (error) {
      this.error(error);
      return Promise.reject(error);
    }
  }

  async pollDeviceType({
    client,
    psKeyList,
    pointIdList,
    deviceType,
  }) {
    try {
      if (deviceType === 'plant') throw new Error('Device type "plant" should not be used in pollDeviceType, use pollPlants instead');
      const data = await client.getDeviceRealTimeData({ deviceType, psKeyList, pointIdList });
      const deviceInfo = data?.result_data?.device_point_list || [];
      return Promise.resolve(deviceInfo);
    } catch (error) {
      this.error(error);
      return Promise.reject(error);
    }
  }

};
