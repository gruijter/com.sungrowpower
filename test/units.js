'use strict';

/* Fake Sungrow units for the fake Modbus server, laid out as the hybrid protocol V1.1.17
   documents them: input and holding registers set by documented number (address = number - 1). */

const ascii = (text) => Array.from({ length: text.length / 2 }, (_, i) => text.charCodeAt(2 * i) * 256 + text.charCodeAt(2 * i + 1));
// low word first; negative values as two's complement
const s32 = (value) => {
  const raw = value < 0 ? value + 0x100000000 : value;
  return [raw % 0x10000, Math.floor(raw / 0x10000)];
};
const s16 = (value) => (value < 0 ? value + 0x10000 : value);

/** A unit with input registers, and optionally holding registers, set by documented number. */
const unit = (registers, holdingRegisters = {}) => {
  const input = {};
  for (const [first, last] of [[4990, 5040], [5115, 5116], [5214, 5215], [5601, 5608], [5628, 5628], [13000, 13047], [13250, 13294]]) {
    for (let r = first; r <= last; r += 1) input[r - 1] = 0;
  }
  for (const [register, words] of Object.entries(registers)) {
    words.forEach((word, i) => {
      input[Number(register) - 1 + i] = word;
    });
  }
  const holding = {};
  for (const [register, words] of Object.entries(holdingRegisters)) {
    words.forEach((word, i) => {
      holding[Number(register) - 1 + i] = word;
    });
  }
  return { input, holding };
};

const SH10RT_INPUT = {
  4990: ascii('A2212345678 '.padEnd(20, '\0')),
  5000: [0xE03, 100, 1], // SH10RT, 10.0 kW, 3P4L
  5004: s32(123456), // 12345.6 kWh output
  5008: [s16(452)],
  5011: [3500, 45, 3400, 41],
  5017: s32(3000),
  5019: [2301, 2302, 2303],
  5036: [500],
  5214: s32(-450), // sign not documented: the flow bits decide
  5601: s32(-300), // exporting
  5603: s32(-100),
  5605: s32(-100),
  5607: s32(-100),
  13000: [0x0000, 0b10011], // running; PV, charging, feed-in
  13002: [150], // 15.0 kWh today
  13003: s32(51234),
  13020: [5230, 0, 0, 671, 985, s16(251)], // 523.0 V, SoC 67.1 %, SoH 98.5 %, 25.1 °C
  13027: s32(3210), // discharged 321.0 kWh
  13031: [s16(30), s16(31), s16(32)],
  13034: s32(2500),
  13037: s32(9876),
  13041: s32(3456),
  13046: s32(5432),
  13250: ascii('SAPPHIRE-H_01011.95.21'.padEnd(30, '\0')),
};
const SH10RT = unit(SH10RT_INPUT);

// no battery, a single-phase meter, an unknown model is not offered
const SH5RS = unit({
  4990: ascii('B1900000001 '.padEnd(20, '\0')),
  5000: [0xD0F, 50, 0],
  5017: s32(2000),
  5601: s32(250),
  13034: s32(1950),
  13037: s32(100),
});

module.exports = {
  ascii, s32, s16, unit, SH10RT_INPUT, SH10RT, SH5RS,
};
