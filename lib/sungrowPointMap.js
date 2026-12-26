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

// https://developer-api.isolarcloud.com/#/document/md?id=12135&project_id=1&version=V2

const { solarAC } = require('./solarAC');
const { batteryAC, batteryFlows } = require('./batteryAC');

const EFFICIENCY_FLOOR_W = 200; // below this DC power the live ratio is noise

const num = (value) => (value === null || value === undefined ? undefined : Number(value));

/** DC -> AC efficiency in % (W in, any sign of `battery`: > 0 charging); undefined when too dark. */
const liveEfficiency = (ac, dc, battery = 0) => {
  const dcIn = Number.isFinite(dc) ? dc - battery : undefined;
  return ac > 0 && dcIn >= EFFICIENCY_FLOOR_W ? (ac / dcIn) * 100 : undefined;
};

/** Solar power on the AC side of a DC-coupled hybrid (solarAC.js); `battery` > 0 while charging. */
const hybridSolarAC = (ac, dc, battery = 0) => {
  const solar = solarAC({
    ac, battery, pv: dc, efficiencyPct: liveEfficiency(ac, dc, battery),
  });
  return solar === undefined ? undefined : Math.round(solar);
};

/** Type 14, the parameters of batteryAC(): Active Power, Battery Charging - Discharging Power, Total DC Power, all W. */
const hybridFlow = (data) => {
  const [ac, pv] = [num(data.p13011), num(data.p13003)];
  const battery = Number(data.p13126) - Number(data.p13150);
  return {
    ac, pv, battery, solar: hybridSolarAC(ac, pv, battery),
  };
};

/** 'dc' without Active Power: the AC side cannot be calculated then. */
const hybridPowerSide = ({ ac }) => (Number.isFinite(ac) ? 'ac' : 'dc');

const watts = (value) => (Number.isFinite(value) ? Math.round(value) : undefined);

/**
 * A DC counter reading for acEnergy(); undefined for a 0 while the AC counter already shows energy,
 * or the first real reading after it would count the whole lifetime as growth.
 */
const dcReading = (device, capability, reading) => (reading > 0 || !(device.getCapabilityValue(capability) > 0)
  ? reading : undefined);

const kWh = (value) => (num(value) === undefined ? undefined : num(value) / 1000);

// set by the device, not from a point: the AC energy it counts from the DC counter (batteryCounters)
const COUNTED = () => undefined;

const batteryMap = {
  14: {
    measure_power: (data) => {
      const flow = hybridFlow(data);
      if (!Number.isFinite(flow.battery) || hybridPowerSide(flow) === 'dc') return watts(flow.battery);
      return watts(batteryAC(flow)) ?? null; // unknown: not the last value
    },
    'measure_power.dc_battery': (data) => hybridFlow(data).battery,
    measure_battery: (data) => Number(data.p13141) * 100, // Battery Level (SOC) %
    'meter_power.charged': COUNTED,
    'meter_power.discharged': COUNTED,
    'meter_power.dc_charged': (data) => kWh(data.p13034), // Total Battery Charging Energy Wh
    'meter_power.dc_discharged': (data) => kWh(data.p13035), // Battery Discharging Energy Wh
    measure_temperature: (data) => Number(data.p13143), // Battery Temperature °C
  },
  43: {
    measure_power: (data) => Math.round(-Number(data.p58601) * Number(data.p58602)), // -Battery Voltage V *  Battery Current A
    measure_battery: (data) => Number(data.p58604) * 100, // Battery Level (SOC) %
    'meter_power.charged': (data) => Number(data.p58606) / 1000, // Total Battery Charging Energy Wh
    'meter_power.discharged': (data) => Number(data.p58607) / 1000, // Battery Discharging Energy Wh
    measure_temperature: (data) => Number(data.p58603), // Battery Temperature °C
  },
};

// The side of each battery type's main capabilities, for the titles; 43 is a battery's own voltage x current.
const batterySides = { 14: 'ac', 43: 'dc' };

/** The side of measure_power in this answer. */
const batteryPowerSide = (deviceType, data) => (batterySides[deviceType] === 'ac'
  ? hybridPowerSide(hybridFlow(data)) : batterySides[deviceType]);

/** The parameters of acEnergy() (batteryAC.js) for the AC counters of a type with side 'ac'. */
const batteryCounters = (deviceType, data) => {
  if (batterySides[deviceType] !== 'ac') return [];
  const flows = batteryFlows(hybridFlow(data));
  return ['charged', 'discharged'].map((flow) => ({
    capability: `meter_power.${flow}`,
    dcCapability: `meter_power.dc_${flow}`,
    flow,
    reading: batteryMap[deviceType][`meter_power.dc_${flow}`](data),
    ...flows[flow],
  }));
};

const batteryPoints = {
  // Battery Charging Power W, Battery Discharging Power W, Battery Level (SOC) %, charged and discharged energy Wh, Battery Temperature °C, Active Power W, Total DC Power W
  14: ['13126', '13150', '13141', '13034', '13035', '13143', '13011', '13003'],
  // Battery Voltage V, Battery Current A, Battery Level (SOC) %, Total Battery Charging Energy Wh, Battery Discharging Energy Wh, Battery Temperature °C
  43: ['58601', '58602', '58604', '58606', '58607', '58603'],
};

const chargerMap = {
  51: {
    measure_power: (data) => Number(data.p33708), // Charging Power W
    evcharger_charging: (data) => (Number(data.p33716) === 3), // Charging State 3 = Charging
    evcharger_charging_state: (data) => {
      const status = Number(data.p33716);
      switch (status) {
        case 1: return 'plugged_out'; // Idle (not plugged in)
        case 2: return 'plugged_in'; // Standby (plugged in)
        case 3: return 'plugged_in_charging'; // Charging
        case 4: return 'plugged_in_paused'; // Charging paused (station)
        case 5: return 'plugged_in_paused'; // Charging paused (vehicle)
        case 6: return 'plugged_in'; // Charging completed
        case 7: return 'plugged_out'; // Reserved
        case 8: return 'plugged_out'; // Disabled
        case 9: return 'plugged_out'; // Fault
        default: return 'plugged_out'; // Unknown status
      }
    },
  },
};

const chargerPoints = {
  51: ['33708', '33716'], // Charging Power W, Charging Status
};

const inverterMap = {
  // plant: {
  //   measure_power: (data) => Number(data.p83033), // Plant Power W
  //   meter_power: (data) => Number(data.p83024) / 1000, // Plant total yield
  //   'meter_power.today': (data) => Number(data.p83022) / 1000, // Plant daily yield
  // },
  1: {
    measure_power: (data) => Number(data.p24), // Total Active Power W
    meter_power: (data) => Number(data.p2) / 1000, // Total Yield Wh
    'meter_power.today': (data) => Number(data.p1) / 1000, // Yield Today Wh
    measure_temperature: (data) => Number(data.p4), // Internal Air Temperature °C
  },
  14: {
    // Active Power W (AC) with Battery Charging/Discharging Power W, capped at Total DC Power W
    // without Active Power (null or not a number): Total DC Power as before, else 0
    measure_power: (data) => hybridSolarAC(num(data.p13011), num(data.p13003), (num(data.p13126) || 0) - (num(data.p13150) || 0))
      ?? (num(data.p13003) || 0),
    meter_power: (data) => Number(data.p13134) / 1000, // Total PV Yield Wh
    'meter_power.today': (data) => Number(data.p13112) / 1000, // Daily PV yield Wh
    measure_temperature: (data) => Number(data.p13019), // Internal Air Temperature °C
  },
  55: {
    measure_power: (data) => Number(data.p51305), // Total DC Power W
    meter_power: (data) => Number(data.p51302) / 1000, // Total PV Yield Wh
    'meter_power.today': (data) => Number(data.p51346) / 1000, // Daily PV yield Wh
  },
};

const inverterPoints = {
  // plant: ['83033', '83024', '83022'], // Plant Power W, Plant total yield Wh, Plant daily yield Wh
  1: ['24', '2', '1', '4'], // Total Active Power W, Total Yield Wh, Yield Today Wh, Internal Air Temperature °C
  // Active Power W, Total DC Power W, Battery Charging Power W, Battery Discharging Power W, Total PV Yield Wh, Daily PV yield Wh, Internal Air Temperature °C
  14: ['13011', '13003', '13126', '13150', '13134', '13112', '13019'],
  55: ['51305', '51302', '51346'], // Total DC Power W, Total PV Yield Wh, Daily PV yield Wh
};

const meterMap = {
  7: {
    measure_power: (data) => Number(data.p8018), // Power W
    meter_power: (data) => Number(data.p8085) / 1000, // Total Energy consumed Wh
    measure_frequency: (data) => Number(data.p8064), // Frequency
    'measure_voltage.1': (data) => Number(data.p8000), // Voltage Phase 1 Hz
    'measure_voltage.2': (data) => Number(data.p8001), // Voltage Phase 2 Hz
    'measure_voltage.3': (data) => Number(data.p8002), // Voltage Phase 3 Hz
    'meter_power.imported': (data) => Number(data.p8030) / 1000, // Imported Energy Wh
    'meter_power.exported': (data) => Number(data.p8031) / 1000, // Exported Energy Wh
  },
  14: {
    measure_power: (data) => {
      if (data.p13149 !== null && data.p13149 !== undefined && data.p13121 !== null && data.p13121 !== undefined) {
        return Number(data.p13149) - Number(data.p13121);
      }
      if (data.p83033 !== null && data.p83033 !== undefined) {
        return Number(data.p83033);
      }
      return undefined;
    },
    meter_power: (data) => {
      const imp = (data.p13148 !== null && data.p13148 !== undefined) ? data.p13148 : data.p83105;
      const exp = (data.p13125 !== null && data.p13125 !== undefined) ? data.p13125 : data.p83075;
      if (imp !== null && imp !== undefined && exp !== null && exp !== undefined) {
        return (Number(imp) - Number(exp)) / 1000;
      }
      return undefined;
    },
    measure_frequency: (data) => Number(data.p13007), // Frequency
    'measure_voltage.1': (data) => Number(data.p18108), // Voltage Phase 1 Hz
    'measure_voltage.2': (data) => Number(data.p18109), // Voltage Phase 2 Hz
    'measure_voltage.3': (data) => Number(data.p18110), // Voltage Phase 3 Hz
    'meter_power.imported': (data) => {
      const imp = (data.p13148 !== null && data.p13148 !== undefined) ? data.p13148 : data.p83105;
      return (imp !== null && imp !== undefined) ? Number(imp) / 1000 : undefined;
    },
    'meter_power.exported': (data) => {
      const exp = (data.p13125 !== null && data.p13125 !== undefined) ? data.p13125 : data.p83075;
      return (exp !== null && exp !== undefined) ? Number(exp) / 1000 : undefined;
    },
  },
};

const meterPoints = {
  // Power W, Total Energy consumed Wh, Frequency, Voltage Phase 1 Hz, Voltage Phase 2 Hz, Voltage Phase 3 Hz, Imported Energy Wh, Exported Energy Wh
  7: ['8018', '8085', '8064', '8000', '8001', '8002', '8030', '8031'],
  // Power W, Total Energy consumed Wh, Frequency, Voltage Phase 1 Hz, Voltage Phase 2 Hz, Voltage Phase 3 Hz, Imported Energy Wh, Exported Energy Wh
  14: ['13149', '13121', '13148', '13125', '13007', '18108', '18109', '18110', '13148', '13125'],
};

// The side (AC/DC) of each inverter type's solar readings, for the titles: string inverters
// report AC, a microinverter only its DC power. "PV yield" (types 14, 55) is left unmarked: its
// side is not documented.
const inverterSides = {
  1: { measure_power: 'ac', meter_power: 'ac', 'meter_power.today': 'ac' },
  14: { measure_power: 'ac' },
  55: { measure_power: 'dc' },
};

module.exports = {
  liveEfficiency,
  hybridSolarAC,
  inverterSides,
  inverterMap,
  inverterPoints,
  meterMap,
  meterPoints,
  chargerMap,
  chargerPoints,
  batteryMap,
  batteryPoints,
  batterySides,
  batteryPowerSide,
  batteryCounters,
  dcReading,
};
