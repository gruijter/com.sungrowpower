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

/*
 * Register maps for Sungrow SH hybrid inverters over Modbus TCP through the Ethernet port of a
 * WiNet-S/S2 (port 502), from "Communication Protocol of Residential and Small Industrial Hybrid
 * Inverter" V1.1.17. Not verified on hardware.
 * - Registers are named as documented; the address is the register - 1 (§1.2).
 * - Running data are input registers (0x04), at INPUT + address in the register map.
 * - U32/S32 low word first. Unavailable: 0xFFFF / 0xFFFFFFFF, 0x7FFF / 0x7FFFFFFF.
 * - Holding (RW) registers "do not support frequent periodic reading and setting" through a
 *   WiNet-S (§1.2): read every few minutes at most, written only on a change. Only the External
 *   EMS heartbeat is meant to be written often (§3.5), and it alone is lost at power down (V1.0.23).
 */

const {
  u16, i16, u32le, i32le, str, round, blockKey, readBlock, INPUT,
} = require('./registers');
const { monotonic } = require('./deviceHelpers');
const { showTargetPowerMode, targetPowerMode } = require('./modbusOverride');
const { liveEfficiency, hybridSolarAC, dcReading } = require('./sungrowPointMap');
const { batteryDecoders } = require('./batteryAC');
const { batteryTitles } = require('./batteryTitles');

/** The register map key of input register `register`. */
const R = (register) => INPUT + register - 1;

/** An input block from register `first` to `last`. */
const block = (first, last, extra = {}) => ({
  start: first - 1, count: last - first + 1, input: true, ...extra,
});

/** A holding block from register `first` to `last`; holding registers sit at their address. */
const holdingBlock = (first, last, extra = {}) => ({ start: first - 1, count: last - first + 1, ...extra });

/** Holding register `register`, undefined when not read or unavailable. */
const H16 = (regs, register) => {
  const value = u16(regs, register - 1);
  return value === 0xffff ? undefined : value;
};

// readers that leave an unavailable register out (undefined)
const U16 = (regs, register) => {
  const value = u16(regs, R(register));
  return value === 0xffff ? undefined : value;
};
const S16 = (regs, register) => {
  const value = i16(regs, R(register));
  return value === 0x7fff ? undefined : value;
};
const U32 = (regs, register) => {
  const value = u32le(regs, R(register));
  return value === 0xffffffff ? undefined : value;
};
const S32 = (regs, register) => {
  const value = i32le(regs, R(register));
  return value === 0x7fffffff ? undefined : value;
};

const hex = (value) => (value === undefined ? '?' : `0x${value.toString(16).padStart(4, '0')}`);

/** `value` in `gain` steps, rounded. */
const per = (value, gain, decimals = 1) => (value === undefined ? undefined : round(value / gain, decimals));

/** Device type code (Appendix 1) -> model and MPPT count. */
const MODELS = {
  0xD17: ['SH3.0RS', 2],
  0xD0D: ['SH3.6RS', 2],
  0xD18: ['SH4.0RS', 2],
  0xD0F: ['SH5.0RS', 2],
  0xD10: ['SH6.0RS', 2],
  0xD1A: ['SH8.0RS', 4],
  0xD1B: ['SH10RS', 4],
  0xE00: ['SH5.0RT', 2],
  0xE01: ['SH6.0RT', 2],
  0xE02: ['SH8.0RT', 2],
  0xE03: ['SH10RT', 2],
  0xE10: ['SH5.0RT-20', 2],
  0xE11: ['SH6.0RT-20', 2],
  0xE12: ['SH8.0RT-20', 2],
  0xE13: ['SH10RT-20', 2],
  0xE0C: ['SH5.0RT-V112', 2],
  0xE0D: ['SH6.0RT-V112', 2],
  0xE0E: ['SH8.0RT-V112', 2],
  0xE0F: ['SH10RT-V112', 2],
  0xE08: ['SH5.0RT-V122', 2],
  0xE09: ['SH6.0RT-V122', 2],
  0xE0A: ['SH8.0RT-V122', 2],
  0xE0B: ['SH10RT-V122', 2],
  0xE20: ['SH5T', 2],
  0xE21: ['SH6T', 2],
  0xE22: ['SH8T', 2],
  0xE23: ['SH10T', 2],
  0xE24: ['SH12T', 2],
  0xE25: ['SH15T', 3],
  0xE26: ['SH20T', 3],
  0xE28: ['SH25T', 3],
  0xD27: ['MG5RL', 2],
  0xD28: ['MG6RL', 2],
  0xD31: ['MG7.5RL', 3],
  0xD29: ['MG8RL', 3],
  0xD2A: ['MG10RL', 3],
  0xD2F: ['MG12RL', 3],
  0xD41: ['SH3RL', 2],
  0xD42: ['SH3.6RL', 2],
  0xD43: ['SH4RL', 2],
  0xD2B: ['SH5RL', 2],
  0xD2C: ['SH6RL', 2],
  0xD2D: ['SH8RL', 3],
  0xD2E: ['SH10RL', 3],
  0xE51: ['SH50CX', 10],
  0xE52: ['SH80CX', 10],
  0xE39: ['SH100CX', 10],
  0xE3A: ['SH110CX', 10],
  0xE3D: ['SH125CX', 10],
  0xE53: ['MG10TL', 3],
  0xE54: ['MG12TL', 3],
  0xE55: ['MG15TL', 3],
  0xE56: ['MG20TL', 3],
  0xE57: ['MG25TL', 3],
};

const dtcOf = (regs) => U16(regs, 5000);

/** SH50~125CX: total output energy (5004) in kWh instead of 0.1 kWh. */
const isCX = (dtc) => /CX$/.test(MODELS[dtc]?.[0] || '');

// --- identity -----------------------------------------------------------------------------

const IDENTITY = [
  block(4990, 5002), // SN, device type code, nominal output power, output type
  block(13250, 13294, { optional: true }), // firmware: inverter, communication module, battery
  block(4952, 4983, { optional: true }), // protocol version, ARM and DSP certification versions
];

/** 0x01010700 -> "V1.1.7". */
const protocolOf = (regs) => {
  const value = U32(regs, 4952);
  if (!value) return undefined;
  return `V${value >>> 24}.${(value >>> 16) & 0xff}.${(value >>> 8) & 0xff}`;
};

/** Model, serial number and versions; the extra fields only land in the register captures. */
const identity = (regs) => {
  const dtc = dtcOf(regs);
  const serialNumber = str(regs, R(4990), 10);
  return {
    model: MODELS[dtc]?.[0] || (dtc !== undefined ? `0x${dtc.toString(16).toUpperCase()}` : undefined),
    serialNumber,
    unitSerial: serialNumber,
    manufacturer: 'Sungrow',
    firmware: [str(regs, R(13250), 15), str(regs, R(13265), 15)].filter(Boolean).join(' / ') || undefined,
    dtc: dtc === undefined ? undefined : `0x${dtc.toString(16).toUpperCase()}`,
    protocol: protocolOf(regs),
    arm: str(regs, R(4954), 15),
    dsp: str(regs, R(4969), 15),
    batteryFirmware: str(regs, R(13280), 15),
  };
};

const knownModel = (regs) => Boolean(str(regs, R(4990), 10)) && Boolean(MODELS[dtcOf(regs)]);

// --- battery readings ---------------------------------------------------------------------

/** Power Flow Status (13001, Appendix 3): bit 1 charging, bit 2 discharging. */
const flowOf = (regs) => {
  const flow = U16(regs, 13001);
  if (flow === undefined) return undefined;
  if (flow & 0b10) return 'charging';
  if (flow & 0b100) return 'discharging';
  return 'idle';
};

/**
 * Battery power in W, > 0 charging as Homey. The size from 5214 (13022 before V1.1.7, S16 on the
 * SH-RS), the direction from the power flow: the sign of 5214 is not documented.
 */
const batteryNet = (regs) => {
  const flow = flowOf(regs);
  let power = S32(regs, 5214);
  if (power === undefined && u16(regs, R(13022)) !== 0xffff) power = i16(regs, R(13022));
  if (flow === undefined || power === undefined) return undefined;
  if (flow === 'charging') return Math.abs(power);
  if (flow === 'discharging') return -Math.abs(power);
  return 0;
};

// --- detection ----------------------------------------------------------------------------

/** Any value above 0; undefined when none was read. */
const anyAboveZero = (values) => {
  if (values.every((value) => value === undefined)) return undefined;
  return values.some((value) => value > 0);
};

/** A battery is connected or ever was (lifetime counters), so an idle or offline one still counts. */
const hasBattery = (regs) => anyAboveZero([U16(regs, 13020), U16(regs, 13023), U32(regs, 13027), U32(regs, 13041)]);

/** A meter directly on the inverter: it measured grid power or import at some point (note 1). */
const hasMeter = (regs) => {
  const power = S32(regs, 5601);
  return anyAboveZero([power === undefined ? undefined : Math.abs(power), U32(regs, 13037)]);
};

/** 3 when the meter reports per phase (only a three-phase meter does, note 1), 1 when only in total. */
const meterPhases = (regs) => {
  const phases = [5603, 5605, 5607].map((register) => S32(regs, register));
  if (phases.some((power) => power)) return 3;
  if (S32(regs, 5601)) return 1;
  return undefined;
};

const BATTERY_BLOCK = block(13000, 13042, { optional: true });
const METER_BLOCK = block(5601, 5608, { optional: true });

const DETECT_BLOCKS = [...IDENTITY, BATTERY_BLOCK, METER_BLOCK];

/** A fact not read is left out, so its stored verdict stands (ModbusDevice.runDetection). */
const detect = (regs) => {
  const dtc = dtcOf(regs);
  const rated = U16(regs, 5001);
  const outputType = U16(regs, 5002);
  const facts = {
    dtc,
    mppt: MODELS[dtc]?.[1],
    ratedPower: rated > 0 ? rated * 100 : undefined,
    outputType: [0, 1, 2].includes(outputType) ? outputType : undefined,
    hasBattery: hasBattery(regs),
    hasMeter: hasMeter(regs),
    meterPhases: meterPhases(regs),
  };
  return Object.fromEntries(Object.entries(facts).filter(([, value]) => value !== undefined));
};

/** One line per start for diagnostics reports, which may have rolled the register captures off. */
const logHardware = (device) => {
  if (device.hardwareLogged) return;
  device.hardwareLogged = true;
  const { deviceModel, firmware } = device.getSettings();
  const { dtc, ...facts } = device.detected;
  device.log(`hardware: ${deviceModel || '?'} (${dtc === undefined ? '?' : hex(dtc)}), firmware ${firmware || '?'}, ${JSON.stringify(facts)}`);
};

const common = {
  port: 502,
  unitId: 1,
  usesUnitId: true, // the inverter's address, 1 unless changed
  readGapMs: 1000, // §1.2: wait up to 1000 ms for an answer
  timeoutRetries: 1,
  pollInterval: 15,
  identity,
  identityBlocks: () => IDENTITY,
  detectBlocks: () => DETECT_BLOCKS,
  detect,
  afterData: async (regs, device) => logHardware(device),
};

/** A lifetime counter (U32, 0.1 kWh) that never falls, for Homey Energy. */
const counter = (name, register) => async (regs, device) => {
  const value = per(U32(regs, register), 10, 2);
  if (value === undefined) return undefined;
  return monotonic(device, name, value);
};

// --- inverter -----------------------------------------------------------------------------

const PV_STRINGS = 4;
/** MPPT 1-3 at 5011, MPPT 4 at 5115: voltage then current, 0.1 V and 0.1 A. */
const mpptAt = (n) => (n <= 3 ? 5011 + 2 * (n - 1) : 5115 + 2 * (n - 4));
const pvVoltage = (n) => (regs) => per(U16(regs, mpptAt(n)), 10);
const pvCurrent = (n) => (regs) => per(U16(regs, mpptAt(n) + 1), 10);
const pvPower = (n) => (regs) => {
  const voltage = pvVoltage(n)(regs);
  const current = pvCurrent(n)(regs);
  return voltage === undefined || current === undefined ? undefined : Math.round(voltage * current);
};
const pvStringCapabilities = (n) => [`measure_power.pv${n}`, `measure_voltage.pv${n}`, `measure_current.pv${n}`];
const pvStrings = () => Object.fromEntries(Array.from({ length: PV_STRINGS }, (_, i) => i + 1).flatMap((n) => [
  [`measure_power.pv${n}`, pvPower(n)],
  [`measure_voltage.pv${n}`, pvVoltage(n)],
  [`measure_current.pv${n}`, pvCurrent(n)],
]));

const AC_INVERTER_CAPABILITIES = ['measure_power.ac_inverter', 'meter_power.ac_inverter'];

const acPower = (regs) => S32(regs, 13034);
const dcPower = (regs) => U32(regs, 5017);
const inverterBattery = (regs, device) => (device.detected.hasBattery ? batteryNet(regs) : 0);

/** Solar power on the AC side: the AC output without a battery, else the battery's share taken out. */
const solarPower = (regs, device) => {
  const ac = acPower(regs);
  if (ac === undefined) return undefined;
  if (!device.detected.hasBattery) return ac;
  const battery = inverterBattery(regs, device);
  if (battery === undefined) return undefined;
  return hybridSolarAC(ac, dcPower(regs), battery);
};

/** DC -> AC efficiency in %, null while no AC is produced; undefined keeps the last value. */
const efficiency = (regs, device) => {
  const ac = acPower(regs);
  const battery = inverterBattery(regs, device);
  if (ac === undefined || battery === undefined) return undefined;
  if (!(ac > 0)) return null;
  const pct = liveEfficiency(ac, dcPower(regs), battery);
  return pct > 0 && pct <= 100 ? round(pct, 1) : undefined;
};

/** Running state 13000 (Appendix 2): fault is 0x5500, or 0x0100 in the newer coding. */
const inFault = (regs) => {
  const state = U16(regs, 13000);
  if (state === undefined) return undefined;
  return state === 0x5500 || state === 0x0100;
};

/** Holding registers are read at most this often (§1.2), and again after each write. */
const SETTINGS_EVERY_MS = 10 * 60 * 1000;

const writeHolding = (client, register, value) => client.writeRegister(register - 1, value);

/** Whether a holding block answered: true when read, false when refused, undefined when unknown. */
const answered = (regs, refused, holding) => {
  if (regs.has(holding.start)) return true;
  return refused?.has(blockKey(holding)) ? false : undefined;
};

/*
 * Output limits (§3.1): the active power limit acts at the inverter's AC port, the feed-in limit at
 * the grid meter (without a meter also at the AC port). Full scale switches a limit off (§3.1.1).
 * 13088 wins over 13074 (§2.2 note 2), so it is written too, as a share of the rated power (assumed).
 * V1.0.23 marks only the heartbeat as lost at power down, so these are stored (assumed): only a
 * change is written, at most LIMIT_DAILY_WRITES a day. Not verified on hardware.
 */
const FEED_IN_VALUE = 13074; // W
const FEED_IN_WIDE = 31222; // 0.01 kW; SH-CX, as 13074 ends at 65.535 kW
const FEED_IN_SWITCH = 13087;
const FEED_IN_RATIO = 13088; // 0.1 %
const POWER_SWITCH = 13089;
const POWER_RATIO = 13090; // 0.1 %
const LIMIT_ON = 0xaa;
const LIMIT_OFF = 0x55;
const FULL_SCALE = 1000;
const LIMIT_DAILY_WRITES = 24;
const DAY_MS = 24 * 60 * 60 * 1000;

const limitBlock = (first, last) => holdingBlock(first, last, { optional: true, everyMs: SETTINGS_EVERY_MS });
const FEED_IN_VALUE_BLOCK = limitBlock(FEED_IN_VALUE, FEED_IN_VALUE);
const FEED_IN_WIDE_BLOCK = limitBlock(FEED_IN_WIDE, FEED_IN_WIDE);
const FEED_IN_SWITCH_BLOCK = limitBlock(FEED_IN_SWITCH, FEED_IN_SWITCH);
const LIMIT_RATIO_BLOCK = limitBlock(FEED_IN_RATIO, POWER_RATIO);
const FEED_IN_RANGE_BLOCK = block(5622, 5623, { optional: true }); // 0.01 kW

/** 13088-13090 are not on MG5-12RL, SH3-10RL and SH50-125CX (§2.2). */
const hasLimitRatios = (dtc) => !/(RL|CX)$/.test(MODELS[dtc]?.[0] || '');

const feedInBlocks = (detected) => [FEED_IN_SWITCH_BLOCK, isCX(detected.dtc) ? FEED_IN_WIDE_BLOCK : FEED_IN_VALUE_BLOCK];
const feedInMin = (detected) => detected.feedInMin || 0;
const feedInMax = (detected) => detected.feedInMax || detected.ratedPower;

/** answered(), with a `register` that reads as unavailable counted as refused. */
const present = (regs, refused, holding, register) => {
  const answer = answered(regs, refused, holding);
  return answer && H16(regs, register) === undefined ? false : answer;
};

const shareOf = (watts, whole) => Math.round(Math.max(0, Math.min(1, Number(watts) / whole)) * FULL_SCALE);

/** target_power in W; off is the rated power. */
const powerLimit = (regs, device) => {
  const { ratedPower } = device.detected;
  const on = H16(regs, POWER_SWITCH);
  if (on === undefined || !(ratedPower > 0)) return undefined;
  if (on !== LIMIT_ON) return ratedPower;
  const ratio = H16(regs, POWER_RATIO);
  return ratio === undefined ? undefined : Math.round((Math.min(ratio, FULL_SCALE) / FULL_SCALE) * ratedPower);
};

/** export_limit in W; off is the highest limit. */
const feedInLimit = (regs, device) => {
  const { detected } = device;
  const max = feedInMax(detected);
  const on = H16(regs, FEED_IN_SWITCH);
  if (on === undefined || !(max > 0)) return undefined;
  if (on !== LIMIT_ON) return max;
  const watts = isCX(detected.dtc) ? per(H16(regs, FEED_IN_WIDE), 0.1, 0) : H16(regs, FEED_IN_VALUE);
  return watts === undefined ? undefined : Math.min(watts, max);
};

/**
 * Write the [register, value] pairs that differ from `regs`, as one write session of the day. The
 * switch goes first: a string inverter drops a value written while its limit is off (evcc), not
 * verified for a hybrid. When a value then fails, a limit just switched on goes off again, or it
 * would run on an old value.
 * @param {function(): Promise} [beforeWrite]
 */
const writeLimits = async (client, device, regs, wanted, beforeWrite) => {
  const changes = wanted.filter(([register, value]) => H16(regs, register) !== value);
  if (changes.length === 0) return;
  const recent = (device.getStoreValue('limitWrites') || []).filter((at) => Date.now() - at < DAY_MS);
  if (recent.length >= LIMIT_DAILY_WRITES) {
    throw Object.assign(Error(device.homey.__('errors.limitWrites', { count: LIMIT_DAILY_WRITES })), { refusal: true });
  }
  await beforeWrite?.();
  try {
    for (const [register, value] of changes) {
      // eslint-disable-next-line no-await-in-loop
      await writeHolding(client, register, value);
    }
  } catch (error) {
    const [register, value] = changes[0];
    if ([FEED_IN_SWITCH, POWER_SWITCH].includes(register) && value === LIMIT_ON) {
      device.log(`limit not written, ${register} off again: ${error.message}`);
      await writeHolding(client, register, LIMIT_OFF).catch((offError) => device.error(offError));
    }
    throw error;
  }
  await device.setStoreValue('limitWrites', [...recent, Date.now()]);
};

const LIMIT_REGISTERS = [FEED_IN_SWITCH, FEED_IN_VALUE, FEED_IN_WIDE, FEED_IN_RATIO, POWER_SWITCH, POWER_RATIO];

const inverter = {
  ...common,
  // off for the night when it stops answering at (next to) 0 W: ModbusDevice.asleep
  sleeps: true,
  unitStore: ['powerLimited', 'limitWrites'],
  pairable: knownModel,
  detectBlocks: () => [...DETECT_BLOCKS, FEED_IN_RANGE_BLOCK, FEED_IN_SWITCH_BLOCK, LIMIT_RATIO_BLOCK],
  detect: (regs, previous, base, refused) => {
    const facts = {
      feedInMin: per(U16(regs, 5622), 0.1, 0),
      feedInMax: per(U16(regs, 5623), 0.1, 0),
      feedInControl: present(regs, refused, FEED_IN_SWITCH_BLOCK, FEED_IN_SWITCH),
      limitRatios: hasLimitRatios(dtcOf(regs)) ? present(regs, refused, LIMIT_RATIO_BLOCK, POWER_SWITCH) : false,
    };
    return {
      ...detect(regs),
      ...Object.fromEntries(Object.entries(facts).filter(([, value]) => value !== undefined)),
    };
  },
  blocks: (base, detected) => {
    const blocks = [
      block(5001, 5036), // output energy, temperature, MPPT 1-3, DC power, voltages, frequency
      block(13000, 13035), // state, power flow, PV energy, battery, currents, active power
    ];
    if (detected.hasBattery) blocks.push(block(5214, 5215, { optional: true }));
    if (detected.mppt >= 4) blocks.push(block(5115, 5116));
    if (detected.feedInControl !== false) blocks.push(...feedInBlocks(detected));
    if (detected.limitRatios !== false) blocks.push(LIMIT_RATIO_BLOCK);
    return blocks;
  },
  capabilities: {
    measure_power: solarPower,
    target_power: powerLimit,
    export_limit: feedInLimit,
    'measure_power.dc_solar': dcPower,
    'measure_power.ac_inverter': acPower,
    measure_efficiency: efficiency,
    meter_power: async (regs, device) => {
      const value = per(U32(regs, 13003), 10, 2);
      return value === undefined ? undefined : monotonic(device, 'meter_power', value);
    },
    'meter_power.today': (regs) => per(U16(regs, 13002), 10, 2),
    // includes battery discharge
    'meter_power.ac_inverter': (regs, device) => per(U32(regs, 5004), isCX(device.detected.dtc) ? 1 : 10, 2),
    measure_temperature: (regs) => per(S16(regs, 5008), 10),
    'measure_voltage.1': (regs) => per(U16(regs, 5019), 10),
    'measure_voltage.2': (regs) => per(U16(regs, 5020), 10),
    'measure_voltage.3': (regs) => per(U16(regs, 5021), 10),
    'measure_current.1': (regs) => per(S16(regs, 13031), 10),
    'measure_current.2': (regs) => per(S16(regs, 13032), 10),
    'measure_current.3': (regs) => per(S16(regs, 13033), 10),
    measure_frequency: (regs) => per(U16(regs, 5036), 10),
    ...pvStrings(),
    alarm_problem: inFault,
  },

  /** For diagnostics reports: the limit registers, each time they change. */
  afterData: async (regs, device) => {
    logHardware(device);
    if (H16(regs, FEED_IN_SWITCH) === undefined && H16(regs, POWER_SWITCH) === undefined) return;
    const limits = LIMIT_REGISTERS.map((register) => `${register}=${H16(regs, register) ?? '?'}`).join(', ');
    if (limits !== device.limitsLogged) device.log(`limit registers: ${limits}`);
    device.limitsLogged = limits;
  },

  capabilityOptions: (detected) => {
    const options = {};
    const rated = detected.ratedPower;
    const max = feedInMax(detected);
    if (rated > 0) options.target_power = { min: 0, max: rated, step: Math.max(1, Math.round(rated / 100)) };
    if (max > 0) options.export_limit = { min: feedInMin(detected), max, step: Math.max(1, Math.round(max / 100)) };
    return options;
  },

  controls: [
    {
      capabilities: ['target_power'],
      rereads: [LIMIT_RATIO_BLOCK],
      write: async ({ client, device, values }) => {
        const rated = device.detected.ratedPower;
        const ratio = shareOf(values.target_power, rated);
        const regs = await readBlock(new Map(), client, LIMIT_RATIO_BLOCK);
        const wanted = ratio >= FULL_SCALE ? [[POWER_SWITCH, LIMIT_OFF]] : [[POWER_SWITCH, LIMIT_ON], [POWER_RATIO, ratio]];
        const limited = ratio < FULL_SCALE;
        // before the write: one that fails halfway may leave the limit on
        await writeLimits(client, device, regs, wanted, limited ? () => device.setStoreValue('powerLimited', true) : undefined);
        await device.setStoreValue('powerLimited', limited);
        device.log(`power limit ${ratio / 10} % of ${rated} W`);
      },
      // on delete only: the limit stays in the inverter otherwise, with nothing left to show it
      release: async ({ client, device, deleted }) => {
        if (!deleted || !device.getStoreValue('powerLimited')) return;
        await writeHolding(client, POWER_SWITCH, LIMIT_OFF);
        device.log('power limit off: device deleted');
      },
    },
    {
      capabilities: ['export_limit'],
      rereads: [FEED_IN_SWITCH_BLOCK, FEED_IN_VALUE_BLOCK, FEED_IN_WIDE_BLOCK, LIMIT_RATIO_BLOCK],
      write: async ({ client, device, values }) => {
        const { detected } = device;
        const max = feedInMax(detected);
        const watts = Math.round(Math.max(feedInMin(detected), Math.min(max, Number(values.export_limit))));
        const ratios = detected.limitRatios === true;
        const regs = new Map();
        for (const holding of [...feedInBlocks(detected), ...(ratios ? [LIMIT_RATIO_BLOCK] : [])]) {
          // eslint-disable-next-line no-await-in-loop
          await readBlock(regs, client, holding);
        }
        const value = isCX(detected.dtc) ? [[FEED_IN_WIDE, Math.round(watts / 10)]] : [[FEED_IN_VALUE, watts]];
        const ratio = ratios && detected.ratedPower > 0 ? [[FEED_IN_RATIO, shareOf(watts, detected.ratedPower)]] : [];
        const wanted = watts >= max ? [[FEED_IN_SWITCH, LIMIT_OFF]] : [[FEED_IN_SWITCH, LIMIT_ON], ...value, ...ratio];
        await writeLimits(client, device, regs, wanted);
        device.log(`feed-in limit ${watts >= max ? 'off' : `${watts} W`}`);
      },
    },
  ],

  unsupported: (detected) => {
    const drop = [];
    if (detected.limitRatios === false || !(detected.ratedPower > 0)) drop.push('target_power');
    if (detected.feedInControl === false || !(feedInMax(detected) > 0)) drop.push('export_limit');
    if (!detected.hasBattery) drop.push(...AC_INVERTER_CAPABILITIES);
    const strings = Math.min(detected.mppt || PV_STRINGS, PV_STRINGS);
    for (let n = strings + 1; n <= PV_STRINGS; n += 1) drop.push(...pvStringCapabilities(n));
    // 5019-5021 are line voltages on 3P3L
    if (detected.outputType === 2) drop.push('measure_voltage.1', 'measure_voltage.2', 'measure_voltage.3');
    if (detected.outputType === 0) drop.push('measure_voltage.2', 'measure_voltage.3', 'measure_current.2', 'measure_current.3');
    return drop;
  },
};

// --- battery ------------------------------------------------------------------------------

/*
 * Battery control in External EMS mode (§3.5): 13050 = 3, command 13051 and power 13052 (W).
 * The inverter returns to self-consumption when the heartbeat (13080) is not rewritten within its
 * value in seconds (V1.1.6+); V1.0.20 and V1.0.23 say it then stops. Compulsory mode (2) is not
 * used: it has no such watchdog and stays after a reboot. Not verified on hardware.
 */
const EMS_MODE = 13050;
const EMS_COMMAND = 13051;
const EMS_POWER = 13052;
const HEARTBEAT = 13080;
const MAX_SOC = 13058;
const MIN_SOC = 13059;

const SELF_CONSUMPTION = 0;
const COMPULSORY = 2;
const EXTERNAL_EMS = 3;
const VPP = 4;
const CHARGE = 0xaa;
const DISCHARGE = 0xbb;
const STOP = 0xcc;

/** The heartbeat timeout written to 13080; kept alive every BATTERY_KEEP_ALIVE_S, so 3 may be missed. */
const HEARTBEAT_S = 60;
const HEARTBEAT_MS = HEARTBEAT_S * 1000;
const BATTERY_KEEP_ALIVE_S = 15;
/** After entering External EMS, the running state is not judged for this long. */
const SETTLE_MS = 60 * 1000;
/** A running state that suggests another writer triggers an EMS read at most this often. */
const SUSPECT_EVERY_MS = 60 * 1000;

/** Running state 13000 (Appendix 2): on-grid and compulsory mean something else runs the battery. */
const RUNNING_NOT_EMS = [0x0000, 0x0040, 0x0800];

const EMS_BLOCK = holdingBlock(EMS_MODE, EMS_POWER, { optional: true, everyMs: SETTINGS_EVERY_MS });
const SOC_BLOCK = holdingBlock(MAX_SOC, MIN_SOC, { optional: true, everyMs: SETTINGS_EVERY_MS });
// BDC rated power (0.1 kW) bounds 13052; max charge/discharge power (0.01 kW) where it reads 0
const LIMIT_BLOCKS = [block(5628, 5628, { optional: true }), holdingBlock(33047, 33048, { optional: true })];

const EMS_REGISTERS = [EMS_MODE, EMS_COMMAND, EMS_POWER];

const COMMANDS = { [CHARGE]: 'charge', [DISCHARGE]: 'discharge', [STOP]: 'stop' };
/** "mode 3, charge 2000 W" for the log. */
const describe = (ems) => `mode ${ems[EMS_MODE] ?? '?'}, ${COMMANDS[ems[EMS_COMMAND]] || hex(ems[EMS_COMMAND])} ${ems[EMS_POWER] ?? '?'} W`;

/** register -> value of 13050-13052 in `regs`. */
const emsOf = (regs) => Object.fromEntries(EMS_REGISTERS.map((register) => [register, H16(regs, register)]));

/** 13050-13052 as read now. */
const readEms = async (client) => emsOf(await readBlock(new Map(), client, EMS_BLOCK));

/** Whether `ems` holds what this app last wrote. */
const emsOurs = (device, ems) => {
  const written = device.getStoreValue('writtenRegisters') || {};
  return written[EMS_MODE] !== undefined && EMS_REGISTERS.every((register) => ems[register] === written[register]?.value);
};

/** Charge and discharge limit in W: the BDC rated power, else the battery's max power setting. */
const batteryLimits = (regs) => {
  const bdc = (U16(regs, 5628) || 0) * 100;
  const own = (register) => (H16(regs, register) || 0) * 10;
  const pick = (register) => (bdc > 0 ? bdc : own(register)) || undefined;
  return { chargeLimit: pick(33047), dischargeLimit: pick(33048) };
};

/** Modes run in External EMS, with their setpoint in W (> 0 charging). */
const REMOTE_MODES = {
  homey: (device) => device.getCapabilityValue('target_power') || 0,
  force_charge: (device) => device.detected.chargeLimit,
  force_discharge: (device) => -device.detected.dischargeLimit,
};

/** The REMOTE_MODES mode this app runs, false for none. */
const remoteMode = (device) => device.getStoreValue('remoteMode') || false;

/** This app runs the battery, and no other writer has taken over since. */
const remoteInControl = (device) => REMOTE_MODES[remoteMode(device)] !== undefined
  && !device.getStoreValue('controlOverridden');

/** Our last heartbeat is younger than its timeout, so the inverter still runs what we wrote. */
const heartbeatFresh = (device) => Date.now() - (device.writeTimes?.[HEARTBEAT] || 0) < HEARTBEAT_MS;

/** Command and power for a setpoint, clamped to the limits, in 10 W steps (SH5.0RS: sungrowd). */
const commandOf = (device, watts) => {
  const value = Number(watts) || 0;
  const limit = (value > 0 ? device.detected.chargeLimit : device.detected.dischargeLimit) || 0;
  const size = Math.round(Math.min(Math.abs(value), limit) / 10) * 10;
  const command = value > 0 ? CHARGE : DISCHARGE;
  return { [EMS_COMMAND]: size === 0 ? STOP : command, [EMS_POWER]: size };
};

/** Run `watts` in External EMS. While the heartbeat is fresh only what changed is written. */
const enterEms = async (client, device, watts, reason) => {
  const wanted = { [EMS_MODE]: EXTERNAL_EMS, ...commandOf(device, watts) };
  const written = device.getStoreValue('writtenRegisters') || {};
  const resume = !heartbeatFresh(device);
  // heartbeat first, so the watchdog runs before the mode; power and command before the mode
  await writeHolding(client, HEARTBEAT, HEARTBEAT_S);
  await device.noteWrites({ [HEARTBEAT]: HEARTBEAT_S });
  for (const register of [EMS_POWER, EMS_COMMAND, EMS_MODE]) {
    if (!resume && written[register]?.value === wanted[register]) continue;
    // eslint-disable-next-line no-await-in-loop
    await writeHolding(client, register, wanted[register]);
  }
  await device.noteWrites(wanted);
  device.log(`EMS ${reason}: ${describe(wanted)}, heartbeat ${HEARTBEAT_S} s`);
  if (!resume) return;
  device.emsEnteredAt = Date.now();
  // whether a WiNet-S forwards writes is not documented: shown in diagnostics reports. Only a
  // check: what was written stands when this read fails
  const ems = await readEms(client).catch((error) => {
    device.log(`EMS read back failed: ${error.message}`);
    return null;
  });
  if (!ems) return;
  const taken = EMS_REGISTERS.every((register) => ems[register] === wanted[register]);
  device.log(`EMS read back: ${describe(ems)}${taken ? '' : ' - NOT AS WRITTEN'}`);
  // in External EMS with another command or power (e.g. clamped): taken as ours, not as a takeover
  if (!taken && ems[EMS_MODE] === EXTERNAL_EMS) {
    const took = [EMS_COMMAND, EMS_POWER].filter((register) => ems[register] !== undefined);
    await device.noteWrites(Object.fromEntries(took.map((register) => [register, ems[register]])));
  }
};

/** Back to the inverter's own self-consumption mode. */
const leaveEms = async (client, device, reason) => {
  await writeHolding(client, EMS_MODE, SELF_CONSUMPTION);
  await writeHolding(client, EMS_COMMAND, STOP);
  await device.noteWrites({
    [EMS_MODE]: null, [EMS_COMMAND]: null, [EMS_POWER]: null, [HEARTBEAT]: null,
  });
  device.emsEnteredAt = 0;
  device.log(`EMS ${reason}: self-consumption`);
};

/** Another writer took over: alarm, timeline note, and no more heartbeats from us. */
const handOver = async (device, why) => {
  device.log(`EMS taken over by another writer: ${why}`);
  // taking control again then writes every register, not only what changed since ours
  if (device.writeTimes) delete device.writeTimes[HEARTBEAT];
  // the next poll shows the other writer's mode, not ours
  device.rereadBlocks([EMS_BLOCK]);
  await device.onControlOverridden();
};

/**
 * Another writer changed the EMS registers while ours run: the EMS block when read, else a running
 * state that is not External EMS, which makes the next poll read the EMS block.
 */
const emsOverridden = (regs, device) => {
  const latched = () => Boolean(device.getStoreValue('controlOverridden'));
  if (!remoteInControl(device) || !heartbeatFresh(device)) return latched();
  if (device.controlsRunning > 0 || device.controlEndedAt >= device.pollStartedAt) return latched();
  if (Date.now() - (device.emsEnteredAt || 0) < SETTLE_MS) return latched();
  const written = device.getStoreValue('writtenRegisters') || {};
  const changed = EMS_REGISTERS.filter((register) => {
    const value = H16(regs, register);
    return value !== undefined && written[register] && value !== written[register].value;
  });
  if (changed.length) {
    handOver(device, changed.map((register) => `${register}=${H16(regs, register)}`).join(', '))
      .catch((error) => device.error(error));
    return true;
  }
  const state = U16(regs, 13000);
  if (RUNNING_NOT_EMS.includes(state) && Date.now() - (device.emsSuspectedAt || 0) >= SUSPECT_EVERY_MS) {
    device.emsSuspectedAt = Date.now();
    device.log(`running state ${hex(state)} in External EMS: reading the EMS registers`);
    device.rereadBlocks([EMS_BLOCK]);
  }
  return latched();
};

/** The mode shown: ours, else what 13050 (and 13051 in compulsory mode) says. */
const emsModeShown = (regs, device) => {
  if (remoteInControl(device)) return remoteMode(device);
  const mode = H16(regs, EMS_MODE);
  if (mode === undefined) return undefined;
  if (mode === SELF_CONSUMPTION) return 'self_consumption';
  if (mode === COMPULSORY && H16(regs, EMS_COMMAND) === CHARGE) return 'force_charge';
  if (mode === COMPULSORY && H16(regs, EMS_COMMAND) === DISCHARGE) return 'force_discharge';
  return 'external';
};

/** SoC limit capabilities hold 0-1 (as dim); 13058/13059 are in 0.1 %. */
const socFraction = (register) => (regs) => per(H16(regs, register), 1000, 3);
const socPermille = (fraction) => (typeof fraction === 'number' ? Math.round(fraction * 1000) : fraction);

const batteryReadings = batteryDecoders({
  flow: (regs) => {
    const [ac, pv, battery] = [acPower(regs), dcPower(regs), batteryNet(regs)];
    return {
      ac, pv, battery, solar: battery === undefined ? undefined : hybridSolarAC(ac, pv, battery),
    };
  },
  charged: (regs, device) => dcReading(device, 'meter_power.charged', per(U32(regs, 13041), 10, 2)),
  discharged: (regs, device) => dcReading(device, 'meter_power.discharged', per(U32(regs, 13027), 10, 2)),
});

const CONTROL_CAPABILITIES = ['target_power', 'target_power_mode', 'alarm_generic.control'];
const SOC_CAPABILITIES = ['battery_min_soc', 'battery_max_soc'];

const battery = {
  ...common,
  unitStore: ['remoteMode'],
  identityBlocks: () => [...IDENTITY, BATTERY_BLOCK],
  pairable: (regs) => knownModel(regs) && hasBattery(regs) === true,
  identity: (regs) => ({ ...identity(regs), firmware: str(regs, R(13280), 15) }),
  detectBlocks: () => [...DETECT_BLOCKS, EMS_BLOCK, SOC_BLOCK, ...LIMIT_BLOCKS],
  detect: (regs, previous, base, refused) => {
    const facts = {
      ...batteryLimits(regs),
      emsControl: answered(regs, refused, EMS_BLOCK),
      socLimits: answered(regs, refused, SOC_BLOCK),
    };
    return {
      ...detect(regs),
      ...Object.fromEntries(Object.entries(facts).filter(([, value]) => value !== undefined)),
    };
  },
  // also when detection could not tell, as unsupported() then keeps their capabilities
  blocks: (base, detected) => [
    block(5017, 5018), // PV power, for the battery's AC side
    block(13000, 13042),
    block(5214, 5215, { optional: true }),
    ...(detected.emsControl !== false ? [EMS_BLOCK] : []),
    ...(detected.socLimits !== false ? [SOC_BLOCK] : []),
  ],
  capabilities: {
    measure_power: batteryReadings.measure_power,
    // owned by Homey: see `controls`
    target_power: null,
    target_power_mode: emsModeShown,
    'measure_power.dc_battery': batteryReadings['measure_power.dc_battery'],
    measure_battery: (regs) => per(U16(regs, 13023), 10),
    battery_charging_state: flowOf,
    battery_min_soc: socFraction(MIN_SOC),
    battery_max_soc: socFraction(MAX_SOC),
    measure_voltage: (regs) => per(U16(regs, 13020), 10),
    'meter_power.charged': batteryReadings['meter_power.charged'],
    'meter_power.discharged': batteryReadings['meter_power.discharged'],
    'meter_power.dc_charged': batteryReadings['meter_power.dc_charged'],
    'meter_power.dc_discharged': batteryReadings['meter_power.dc_discharged'],
    measure_temperature: (regs) => per(S16(regs, 13025), 10),
    // 0 while the BMS does not report it; SoH moves over months, so the last value stays
    measure_soh: (regs) => per(U16(regs, 13024), 10) || undefined,
    'alarm_generic.control': emsOverridden,
  },

  /** For diagnostics reports: running state and EMS registers, each time they change. */
  afterData: async (regs, device) => {
    logHardware(device);
    const state = U16(regs, 13000);
    if (state !== undefined && state !== device.runningState) {
      device.log(`running state ${device.runningState === undefined ? '' : `${hex(device.runningState)} -> `}${hex(state)}`);
      device.runningState = state;
    }
    if (H16(regs, EMS_MODE) === undefined) return;
    const ems = describe(emsOf(regs));
    if (ems !== device.emsLogged) device.log(`EMS registers: ${ems}`);
    device.emsLogged = ems;
  },

  capabilityOptions: (detected) => ({
    ...batteryTitles('ac'),
    ...(detected.chargeLimit > 0 && detected.dischargeLimit > 0
      ? { target_power: { min: -detected.dischargeLimit, max: detected.chargeLimit, step: 10 } } : {}),
  }),

  unsupported: (detected) => {
    const drop = [];
    if (detected.emsControl === false || !(detected.chargeLimit > 0 && detected.dischargeLimit > 0)) drop.push(...CONTROL_CAPABILITIES);
    if (detected.socLimits === false) drop.push(...SOC_CAPABILITIES);
    return drop;
  },

  controls: [
    {
      capabilities: ['target_power', 'target_power_mode'],
      rereads: [EMS_BLOCK],
      watched: true,
      keepAliveSeconds: BATTERY_KEEP_ALIVE_S,
      initial: { target_power: 0 },
      // not over another energy manager (an EMS, a VPP) or a compulsory mode set elsewhere
      guard: async ({ client, device, values }) => {
        if (!REMOTE_MODES[targetPowerMode(device, values)] || remoteInControl(device)) return null;
        const ems = await readEms(client);
        device.log(`EMS before taking control: ${describe(ems)}`);
        // still ours, e.g. after a write that failed halfway
        if (!device.getStoreValue('controlOverridden') && emsOurs(device, ems)) return null;
        return [COMPULSORY, EXTERNAL_EMS, VPP].includes(ems[EMS_MODE]) ? 'errors.otherEms' : null;
      },
      write: async ({ client, device, values }) => {
        const mode = targetPowerMode(device, values);
        if (REMOTE_MODES[mode]) {
          const watts = mode === 'homey' && values.target_power !== undefined ? values.target_power : REMOTE_MODES[mode](device);
          await enterEms(client, device, watts, mode);
          // after the write: a failed one leaves no heartbeat, so the inverter falls back
          await device.setStoreValue('remoteMode', mode);
          await showTargetPowerMode(device, mode);
          return;
        }
        if (mode !== 'self_consumption') throw Object.assign(Error(device.homey.__('errors.notSupported')), { refusal: true });
        await leaveEms(client, device, 'set by the user');
        await device.setStoreValue('remoteMode', false);
      },
      keepAlive: async ({ client, device }) => {
        if (!remoteInControl(device)) return;
        if (heartbeatFresh(device)) {
          await writeHolding(client, HEARTBEAT, HEARTBEAT_S);
          await device.noteWrites({ [HEARTBEAT]: HEARTBEAT_S });
          return;
        }
        // a gap (app restart, network): hand over when another writer took the battery meanwhile
        const ems = await readEms(client);
        const last = device.writeTimes?.[HEARTBEAT];
        device.log(`heartbeat gap${last ? ` of ${Math.round((Date.now() - last) / 1000)} s` : ' (app start)'}, running state ${hex(device.runningState)}, ${describe(ems)}`);
        if ([COMPULSORY, VPP].includes(ems[EMS_MODE]) || (ems[EMS_MODE] === EXTERNAL_EMS && !emsOurs(device, ems))) {
          await handOver(device, describe(ems));
          return;
        }
        await enterEms(client, device, REMOTE_MODES[remoteMode(device)](device), 'resume');
      },
      // the store keeps remoteMode, so keepAlive resumes after an app restart
      release: async ({ client, device, deleted }) => {
        if (!remoteInControl(device)) return;
        await leaveEms(client, device, deleted ? 'device deleted' : 'app stopped');
      },
    },
    {
      // Max SoC 50-100 %, min SoC 0-50 % (§2.2), so no write order can break the other
      capabilities: SOC_CAPABILITIES,
      rereads: [SOC_BLOCK],
      guard: ({ device, values }) => {
        const pick = (cap) => socPermille(values[cap] !== undefined ? values[cap] : device.getCapabilityValue(cap));
        const min = pick('battery_min_soc');
        const max = pick('battery_max_soc');
        const valid = Number.isInteger(min) && Number.isInteger(max) && min >= 0 && min <= 500 && max >= 500 && max <= 1000;
        return valid ? null : 'errors.socRange';
      },
      write: async ({ client, device, values }) => {
        for (const [cap, register] of [['battery_min_soc', MIN_SOC], ['battery_max_soc', MAX_SOC]]) {
          if (values[cap] === undefined) continue;
          const value = socPermille(values[cap]);
          // eslint-disable-next-line no-await-in-loop
          await writeHolding(client, register, value);
          device.log(`SoC limit ${register}: ${value / 10} %`);
        }
      },
    },
  ],
};

// --- meter --------------------------------------------------------------------------------

const PHASE_CAPABILITIES = ['measure_power.1', 'measure_power.2', 'measure_power.3'];

const meter = {
  ...common,
  sleepsWith: 'inverter_modbus',
  identityBlocks: () => [...IDENTITY, BATTERY_BLOCK, METER_BLOCK],
  pairable: (regs) => knownModel(regs) && hasMeter(regs) === true,
  blocks: () => [block(5601, 5608), block(13010, 13047)],
  capabilities: {
    // > 0 importing, as Homey. 5601 is not in V1.1.5 and older: then Export power 13010, < 0
    // importing (sign not documented: mkaiser)
    measure_power: (regs) => {
      const total = S32(regs, 5601);
      if (total) return total;
      const exported = S32(regs, 13010);
      return exported === undefined ? total : 0 - exported;
    },
    'measure_power.1': (regs) => S32(regs, 5603),
    'measure_power.2': (regs) => S32(regs, 5605),
    'measure_power.3': (regs) => S32(regs, 5607),
    'meter_power.imported': counter('meter_power.imported', 13037),
    'meter_power.exported': counter('meter_power.exported', 13046),
  },
  unsupported: (detected) => (detected.meterPhases === 1 ? PHASE_CAPABILITIES : []),
};

module.exports = {
  inverter, battery, meter, MODELS,
};
