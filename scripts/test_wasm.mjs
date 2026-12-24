#!/usr/bin/env node
/**
 * End-to-end test runner for the compiled `rustboyadvance-wasm` (--release) binary in Node.js.
 *
 * Exercises the actual `wasm-pack build --target nodejs --release` output (including wasm-opt):
 *   1. Synthetic BIOS IRQ-return & BIOS read-protection ROM (boots from reset without skip_bios,
 *      triggers VBlank IRQ through 0x0000_0128 -> IWRAM handler -> BX lr -> 0x0000_0138,
 *      and verifies restored registers + BIOS read protection via rendered Mode 3 pixels).
 *   2. Synthetic color ramp ROM drawing all 32,768 RGB555 colors: live and rewind frames must
 *      match in every color profile, and the raw framebuffer must never change.
 *   3. Open-source jsmolka/gba-tests ROMs (when --bios and --gba-tests-dir are provided).
 *   4. Built-in core regression ROMs (when --bios and --regression-roms-dir are provided).
 */

import crypto from 'crypto';
import fs from 'fs';
import { createRequire } from 'module';
import path from 'path';

function parseArgs(argv) {
  const opts = {
    pkgDir: null,
    bios: null,
    suite: null,
    gbaTestsDir: null,
    regressionRomsDir: null,
    dumpSynthetic: null,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--pkg-dir') opts.pkgDir = argv[++i];
    else if (a === '--bios') opts.bios = argv[++i];
    else if (a === '--suite') opts.suite = argv[++i];
    else if (a === '--gba-tests-dir') opts.gbaTestsDir = argv[++i];
    else if (a === '--regression-roms-dir') opts.regressionRomsDir = argv[++i];
    else if (a === '--dump-synthetic') opts.dumpSynthetic = argv[++i];
    else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}

function writeU32LE(buf, offset, val) {
  buf[offset] = val & 0xff;
  buf[offset + 1] = (val >>> 8) & 0xff;
  buf[offset + 2] = (val >>> 16) & 0xff;
  buf[offset + 3] = (val >>> 24) & 0xff;
}

/**
 * Builds a minimal 16 KiB synthetic GBA BIOS implementing:
 *  - Reset vector (0x0000): sets IRQ/SYS stacks, enables IRQs, jumps to 0x0800_0000.
 *  - IRQ vector (0x0018 -> 0x0128): standard GBA BIOS IRQ wrapper:
 *      0x0128: STMDB sp!, {r0-r3, r12, lr}
 *      0x012c: MOV r0, #0x04000000
 *      0x0130: ADD lr, pc, #0           ; lr = 0x0138
 *      0x0134: LDR pc, [r0, #-4]        ; jump to [0x0300_7ffc]
 *      0x0138: LDMIA sp!, {r0-r3, r12, lr}
 *      0x013c: SUBS pc, lr, #4
 */
export function buildSyntheticBios() {
  const bios = new Uint8Array(0x4000);
  // Vectors
  writeU32LE(bios, 0x0000, 0xea00_0006); // B 0x0020
  writeU32LE(bios, 0x0018, 0xea00_0042); // B 0x0128

  // Reset routine at 0x0020
  writeU32LE(bios, 0x0020, 0xe321_f092); // MSR cpsr_c, #0x92 (IRQ mode, IRQ masked)
  writeU32LE(bios, 0x0024, 0xe59f_d014); // LDR sp, [pc, #0x14] -> [0x0040] = 0x0300_7fa0
  writeU32LE(bios, 0x0028, 0xe321_f01f); // MSR cpsr_c, #0x1f (SYS mode, IRQ unmasked)
  writeU32LE(bios, 0x002c, 0xe59f_d010); // LDR sp, [pc, #0x10] -> [0x0044] = 0x0300_7f00
  writeU32LE(bios, 0x0030, 0xe59f_f010); // LDR pc, [pc, #0x10] -> [0x0048] = 0x0800_0000
  // Literal pool
  writeU32LE(bios, 0x0040, 0x0300_7fa0);
  writeU32LE(bios, 0x0044, 0x0300_7f00);
  writeU32LE(bios, 0x0048, 0x0800_0000);

  // Standard GBA BIOS IRQ wrapper at 0x0128..0x0140
  writeU32LE(bios, 0x0128, 0xe92d_500f); // STMDB sp!, {r0-r3, r12, lr}
  writeU32LE(bios, 0x012c, 0xe3a0_0301); // MOV r0, #0x04000000
  writeU32LE(bios, 0x0130, 0xe28f_e000); // ADD lr, pc, #0 (lr = 0x0138)
  writeU32LE(bios, 0x0134, 0xe510_f004); // LDR pc, [r0, #-4]
  writeU32LE(bios, 0x0138, 0xe8bd_500f); // LDMIA sp!, {r0-r3, r12, lr}
  writeU32LE(bios, 0x013c, 0xe25e_f004); // SUBS pc, lr, #4

  return bios;
}

/**
 * Minimal 16 KiB regression BIOS matching `core/tests/common/mod.rs::make_regression_bios()`
 * (supports Reset halt, UndefinedInstruction -> 0x03007010 "UNDF", SWI 0x02 Halt, and IRQ trampoline).
 */
export function buildRegressionBios() {
  const bios = new Uint8Array(0x4000);
  const b = (from, to) => (0xea00_0000 | (((to - from - 8) >> 2) & 0x00ff_ffff)) >>> 0;

  writeU32LE(bios, 0x0000, b(0x0000, 0x0090)); // reset -> halt
  writeU32LE(bios, 0x0004, b(0x0004, 0x0040)); // undef
  writeU32LE(bios, 0x0008, b(0x0008, 0x0060)); // SWI
  writeU32LE(bios, 0x000c, b(0x000c, 0x0090)); // pabt
  writeU32LE(bios, 0x0010, b(0x0010, 0x0090)); // dabt
  writeU32LE(bios, 0x0014, 0xe1a0_0000); // NOP
  writeU32LE(bios, 0x0018, b(0x0018, 0x0020)); // IRQ
  writeU32LE(bios, 0x001c, 0xe25e_f004); // FIQ

  const irqHandler = [0xe92d_500f, 0xe3a0_0301, 0xe28f_e000, 0xe510_f004, 0xe8bd_500f, 0xe25e_f004];
  irqHandler.forEach((w, i) => writeU32LE(bios, 0x0020 + i * 4, w));

  const undefHandler = [
    0xe92d_0003, 0xe59f_000c, 0xe59f_100c, 0xe580_1000, 0xe8bd_0003, 0xe1b0_f00e, 0x0300_7010,
    0x554e_4446,
  ];
  undefHandler.forEach((w, i) => writeU32LE(bios, 0x0040 + i * 4, w));

  const swiHandler = [
    0xe92d_0003, 0xe14f_0000, 0xe310_0020, 0x155e_0002, 0x055e_0002, 0xe350_0002, 0x03a0_0301,
    0x03a0_1000, 0x05c0_1301, 0xe8bd_0003, 0xe1b0_f00e,
  ];
  swiHandler.forEach((w, i) => writeU32LE(bios, 0x0060 + i * 4, w));

  writeU32LE(bios, 0x0090, 0xeaff_fffe);
  return bios;
}

/**
 * Builds a minimal 4 KiB synthetic GBA ROM that:
 *  1. Copies an ARM IRQ handler into IWRAM (0x0300_0100, pc >= 0x4000).
 *  2. Enables VBlank IRQ (DISPSTAT, IE, IME) and waits with sentinel values in r0, r1, r12.
 *  3. Inside the IWRAM IRQ handler:
 *       - Clobbers r0, r1, r2, r3
 *       - Acknowledges VBlank IRQ (IF = 1)
 *       - Reads BIOS 0x0138 while pc >= 0x4000 -> stores result at [0x0300_0200]
 *         (must equal last_opcode 0xe25ef004, verifying BIOS read protection)
 *       - Sets flag [0x0300_0204] = 1
 *       - Returns to BIOS 0x0138 via BX lr
 *  4. Back in main: verifies r0, r1, r12 were restored by BIOS LDMIA at 0x0138
 *     AND [0x0300_0200] == 0xe25ef004.
 *     Fills VRAM row 0 with RGB555 green (0x03e0) on PASS, red (0x001f) on FAIL.
 */
export function buildSyntheticIrqRom() {
  const rom = new Uint8Array(0x1000);
  // Entry branch at 0x000 -> 0x100
  writeU32LE(rom, 0x0000, 0xea00_003e); // B 0x0100
  // Header title + valid complement checksum at 0xBD
  const title = 'WASMBIOSIRQ';
  for (let i = 0; i < title.length; i++) rom[0xa0 + i] = title.charCodeAt(i);
  let chk = 0;
  for (let i = 0xa0; i <= 0xbc; i++) chk = (chk - rom[i]) & 0xff;
  rom[0xbd] = (chk - 0x19) & 0xff;

  // User IRQ handler template at 0x0200 (10 words, copied to IWRAM 0x0300_0100)
  const handlerWords = [
    0xe3a0_0301, // MOV r0, #0x04000000       (clobbers r0)
    0xe280_0c02, // ADD r0, r0, #0x200        (r0 = 0x04000200)
    0xe3a0_1001, // MOV r1, #1                (clobbers r1)
    0xe1c0_10b2, // STRH r1, [r0, #2]         (IF = 1, ack VBlank)
    0xe3a0_2f4e, // MOV r2, #0x138            (BIOS addr 0x0138)
    0xe592_2000, // LDR r2, [r2]              (must read last_opcode = 0xe25ef004)
    0xe3a0_3403, // MOV r3, #0x03000000
    0xe583_2200, // STR r2, [r3, #0x200]      ([0x0300_0200] = protected read)
    0xe583_1204, // STR r1, [r3, #0x204]      ([0x0300_0204] = 1, IRQ ran)
    0xe12f_ff1e, // BX lr                     (return to BIOS 0x0138)
  ];
  for (let i = 0; i < handlerWords.length; i++) {
    writeU32LE(rom, 0x0200 + i * 4, handlerWords[i]);
  }

  // Main code at 0x0100
  const main = [];
  const emit = (w) => main.push(w >>> 0);

  // Copy handlerWords from 0x0800_0200 -> 0x0300_0100
  emit(0xe3a0_0408); // 0x100: MOV r0, #0x08000000
  emit(0xe280_0c02); // 0x104: ADD r0, r0, #0x200
  emit(0xe3a0_1403); // 0x108: MOV r1, #0x03000000
  emit(0xe281_1c01); // 0x10c: ADD r1, r1, #0x100
  emit(0xe3a0_200a); // 0x110: MOV r2, #10
  // copy_loop (0x114):
  emit(0xe490_3004); // 0x114: LDR r3, [r0], #4
  emit(0xe481_3004); // 0x118: STR r3, [r1], #4
  emit(0xe252_2001); // 0x11c: SUBS r2, r2, #1
  emit(0x1aff_fffb); // 0x120: BNE 0x114  ((0x114 - 0x128)/4 = -5 = 0xfffffb)

  // Clear [0x0300_0200] and [0x0300_0204], install IRQ vector [0x0300_7ffc] = 0x0300_0100
  emit(0xe3a0_4403); // 0x124: MOV r4, #0x03000000
  emit(0xe3a0_5000); // 0x128: MOV r5, #0
  emit(0xe584_5200); // 0x12c: STR r5, [r4, #0x200]
  emit(0xe584_5204); // 0x130: STR r5, [r4, #0x204]
  emit(0xe284_5c01); // 0x134: ADD r5, r4, #0x100  (0x0300_0100)
  emit(0xe3a0_6301); // 0x138: MOV r6, #0x04000000
  emit(0xe506_5004); // 0x13c: STR r5, [r6, #-4]   ([0x03fffffc] -> [0x0300_7ffc])

  // Configure Mode 3 + BG2 (DISPCNT = 0x0403), DISPSTAT = 0x0008 (VBlank IRQ)
  emit(0xe3a0_5c04); // 0x140: MOV r5, #0x400
  emit(0xe385_5003); // 0x144: ORR r5, r5, #3
  emit(0xe1c6_50b0); // 0x148: STRH r5, [r6, #0]   (DISPCNT)
  emit(0xe3a0_5008); // 0x14c: MOV r5, #8
  emit(0xe1c6_50b4); // 0x150: STRH r5, [r6, #4]   (DISPSTAT)

  // Enable VBlank IRQ: IE = 1, IME = 1
  emit(0xe286_7c02); // 0x154: ADD r7, r6, #0x200  (0x0400_0200)
  emit(0xe3a0_5001); // 0x158: MOV r5, #1
  emit(0xe1c7_50b0); // 0x15c: STRH r5, [r7, #0]   (IE = 1)
  emit(0xe1c7_50b8); // 0x160: STRH r5, [r7, #8]   (IME = 1)

  // Load sentinel values into r0, r1, r12 from literal pool at 0x01e0..0x01f0
  // PC at 0x164 is 0x16c; 0x1e0 - 0x16c = 0x74
  emit(0xe59f_0074); // 0x164: LDR r0, [pc, #0x74]  ([0x1e0] = 0x11223344)
  emit(0xe59f_1074); // 0x168: LDR r1, [pc, #0x74]  ([0x1e4] = 0x55667788)
  emit(0xe59f_c074); // 0x16c: LDR r12, [pc, #0x74] ([0x1e8] = 0xdeadbeef)

  // Wait for IRQ flag [0x0300_0204] != 0 (touching only r5)
  // wait_loop (0x170):
  emit(0xe594_5204); // 0x170: LDR r5, [r4, #0x204]
  emit(0xe355_0000); // 0x174: CMP r5, #0
  emit(0x0aff_fffc); // 0x178: BEQ 0x170 ((0x170 - 0x180)/4 = -4 = 0xfffffc)

  // Disable IME
  emit(0xe3a0_5000); // 0x17c: MOV r5, #0
  emit(0xe1c7_50b8); // 0x180: STRH r5, [r7, #8]   (IME = 0)

  // Verify r0 == [0x1e0], r1 == [0x1e4], r12 == [0x1e8], [0x0300_0200] == [0x1ec]
  // fail label will be at 0x1b4
  emit(0xe59f_5054); // 0x184: LDR r5, [pc, #0x54] ([0x1e0] = 0x11223344)
  emit(0xe150_0005); // 0x188: CMP r0, r5
  emit(0x1a00_0008); // 0x18c: BNE 0x1b4 ((0x1b4 - 0x194)/4 = 8)

  emit(0xe59f_504c); // 0x190: LDR r5, [pc, #0x4c] ([0x1e4] = 0x55667788)
  emit(0xe151_0005); // 0x194: CMP r1, r5
  emit(0x1a00_0005); // 0x198: BNE 0x1b4 ((0x1b4 - 0x1a0)/4 = 5)

  emit(0xe59f_5044); // 0x19c: LDR r5, [pc, #0x44] ([0x1e8] = 0xdeadbeef)
  emit(0xe15c_0005); // 0x1a0: CMP r12, r5
  emit(0x1a00_0002); // 0x1a4: BNE 0x1b4 ((0x1b4 - 0x1ac)/4 = 2)

  emit(0xe594_6200); // 0x1a8: LDR r6, [r4, #0x200]
  emit(0xe59f_5038); // 0x1ac: LDR r5, [pc, #0x38] ([0x1ec] = 0xe25ef004)
  emit(0xe156_0005); // 0x1b0: CMP r6, r5

  // 0x1b4 (fail/pass select):
  // If Z==1 (EQ -> all matched): green 0x03e0; else red 0x001f
  emit(0x03a0_7e3e); // 0x1b4: MOVEQ r7, #0x03e0 (RGB555 green)
  emit(0x13a0_701f); // 0x1b8: MOVNE r7, #0x001f (RGB555 red)

  // Fill first 240 pixels of Mode 3 VRAM (0x0600_0000) with r7
  emit(0xe3a0_8406); // 0x1bc: MOV r8, #0x06000000
  emit(0xe3a0_90f0); // 0x1c0: MOV r9, #240
  // fill_loop (0x1c4):
  emit(0xe0c8_70b2); // 0x1c4: STRH r7, [r8], #2
  emit(0xe259_9001); // 0x1c8: SUBS r9, r9, #1
  emit(0x1aff_fffc); // 0x1cc: BNE 0x1c4 ((0x1c4 - 0x1d4)/4 = -4 = 0xfffffc)

  // Halt in infinite loop
  emit(0xeaff_fffe); // 0x1d0: B .

  for (let i = 0; i < main.length; i++) {
    writeU32LE(rom, 0x0100 + i * 4, main[i]);
  }

  // Literal pool at 0x01e0
  writeU32LE(rom, 0x01e0, 0x1122_3344);
  writeU32LE(rom, 0x01e4, 0x5566_7788);
  writeU32LE(rom, 0x01e8, 0xdead_beef);
  writeU32LE(rom, 0x01ec, 0xe25e_f004);

  return rom;
}

/**
 * Builds a minimal 4 KiB synthetic GBA ROM that:
 *  - Enables Mode 3 + VBlank IRQ and increments [0x0300_0200] every VBlank,
 *    writing a changing RGB555 color into Mode 3 VRAM pixel (0, 0).
 *  - On VBlank #6 (right below the 2^32 cycle boundary), enables Timer 0
 *    (TM0CNT_L = 0, TM0CNT_H = 0x00C0: /1 prescaler + IRQ), counting Timer 0
 *    overflow IRQs at [0x0300_0204] and reading live TM0CNT_L into [0x0300_0208].
 */
export function buildSchedulerWrapRom() {
  const rom = new Uint8Array(0x1000);
  writeU32LE(rom, 0x0000, 0xea00_003e); // B 0x0100
  const title = 'SCHED64WRAP';
  for (let i = 0; i < title.length; i++) rom[0xa0 + i] = title.charCodeAt(i);
  let chk = 0;
  for (let i = 0xa0; i <= 0xbc; i++) chk = (chk - rom[i]) & 0xff;
  rom[0xbd] = (chk - 0x19) & 0xff;

  const handler = [
    0xe3a0_0301, // 0x200: MOV  r0, #0x04000000
    0xe280_0c02, // 0x204: ADD  r0, r0, #0x200       (0x0400_0200)
    0xe1d0_10b2, // 0x208: LDRH r1, [r0, #2]         (IF)
    0xe1c0_10b2, // 0x20c: STRH r1, [r0, #2]         (ack all)
    0xe3a0_2403, // 0x210: MOV  r2, #0x03000000
    // VBlank (bit 0)
    0xe311_0001, // 0x214: TST  r1, #1
    0x0a00_000c, // 0x218: BEQ  0x250
    0xe592_3200, // 0x21c: LDR  r3, [r2, #0x200]
    0xe283_3001, // 0x220: ADD  r3, r3, #1
    0xe582_3200, // 0x224: STR  r3, [r2, #0x200]
    0xe3a0_c406, // 0x228: MOV  r12, #0x06000000     (VRAM pixel 0,0)
    0xe1cc_30b0, // 0x22c: STRH r3, [r12, #0]        (visible color changes each VBlank)
    0xe353_0006, // 0x230: CMP  r3, #6               (enable Timer 0 on VBlank #6)
    0x1a00_0005, // 0x234: BNE  0x250
    0xe240_cc01, // 0x238: SUB  r12, r0, #0x100      (0x0400_0100)
    0xe3a0_3000, // 0x23c: MOV  r3, #0
    0xe1cc_30b0, // 0x240: STRH r3, [r12, #0]        (TM0CNT_L = 0)
    0xe3a0_30c0, // 0x244: MOV  r3, #0xC0            (enable + IRQ, /1)
    0xe1cc_30b2, // 0x248: STRH r3, [r12, #2]        (TM0CNT_H = 0x00C0)
    0xe1a0_0000, // 0x24c: NOP
    // Timer 0 (bit 3) at 0x250
    0xe311_0008, // 0x250: TST  r1, #8
    0x0a00_0005, // 0x254: BEQ  0x270
    0xe592_3204, // 0x258: LDR  r3, [r2, #0x204]
    0xe283_3001, // 0x25c: ADD  r3, r3, #1
    0xe582_3204, // 0x260: STR  r3, [r2, #0x204]
    0xe240_cc01, // 0x264: SUB  r12, r0, #0x100
    0xe1dc_30b0, // 0x268: LDRH r3, [r12, #0]        (live TM0CNT_L read)
    0xe582_3208, // 0x26c: STR  r3, [r2, #0x208]
    // 0x270
    0xe12f_ff1e, // 0x270: BX   lr
  ];
  handler.forEach((w, i) => writeU32LE(rom, 0x0200 + i * 4, w));

  const main = [
    0xe3a0_0408, // MOV  r0, #0x08000000
    0xe280_0c02, // ADD  r0, r0, #0x200
    0xe3a0_1301, // MOV  r1, #0x04000000
    0xe501_0004, // STR  r0, [r1, #-4]               ([0x0300_7ffc] = handler)
    0xe3a0_2c04, // MOV  r2, #0x400
    0xe382_2003, // ORR  r2, r2, #3                  (DISPCNT = Mode 3 + BG2)
    0xe1c1_20b0, // STRH r2, [r1, #0]
    0xe3a0_2008, // MOV  r2, #8
    0xe1c1_20b4, // STRH r2, [r1, #4]                (DISPSTAT = VBlank IRQ)
    0xe281_3c02, // ADD  r3, r1, #0x200
    0xe3a0_2009, // MOV  r2, #9                      (IE = VBlank | Timer0)
    0xe1c3_20b0, // STRH r2, [r3, #0]
    0xe3a0_2001, // MOV  r2, #1
    0xe1c3_20b8, // STRH r2, [r3, #8]                (IME = 1)
    0xeaff_fffe, // B .
  ];
  main.forEach((w, i) => writeU32LE(rom, 0x0100 + i * 4, w));
  return rom;
}

/** Draws every RGB555 color in Mode 3, where pixel `i` holds color `i & 0x7fff`. */
export function buildColorRampRom() {
  const rom = new Uint8Array(0x1000);
  writeU32LE(rom, 0x0000, 0xea00_003e); // B 0x0100
  const title = 'COLORRAMP';
  for (let i = 0; i < title.length; i++) rom[0xa0 + i] = title.charCodeAt(i);
  let chk = 0;
  for (let i = 0xa0; i <= 0xbc; i++) chk = (chk - rom[i]) & 0xff;
  rom[0xbd] = (chk - 0x19) & 0xff;

  const main = [
    0xe3a0_1301, // MOV  r1, #0x04000000
    0xe3a0_2c04, // MOV  r2, #0x400
    0xe382_2003, // ORR  r2, r2, #3                  (DISPCNT = Mode 3 + BG2)
    0xe1c1_20b0, // STRH r2, [r1, #0]
    0xe3a0_0406, // MOV  r0, #0x06000000             (Mode 3 VRAM)
    0xe3a0_3000, // MOV  r3, #0
    0xe0c0_30b2, // STRH r3, [r0], #2
    0xe283_3001, // ADD  r3, r3, #1
    0xe353_0c96, // CMP  r3, #0x9600                 (240 * 160 pixels)
    0x1aff_fffb, // BNE  (back to STRH)
    0xeaff_fffe, // B .
  ];
  main.forEach((w, i) => writeU32LE(rom, 0x0100 + i * 4, w));
  return rom;
}

function shiftSavestateSchedulerCycles(stateBytes, deltaCycles) {
  const dv = new DataView(stateBytes.buffer, stateBytes.byteOffset, stateBytes.byteLength);
  dv.setBigUint64(0, dv.getBigUint64(0, true) + deltaCycles, true);
  const evCount = Number(dv.getBigUint64(8, true));
  let off = 16;
  for (let i = 0; i < evCount; i++) {
    const variant = dv.getUint32(off, true);
    off += 4;
    if (variant === 1 || variant === 2) off += 4;
    else if (variant === 3 || variant === 4) off += 8;
    else if (variant !== 0) throw new Error(`Unexpected EventType discriminant ${variant}`);
    dv.setBigUint64(off, dv.getBigUint64(off, true) + deltaCycles, true);
    off += 8;
  }
}

function installBrowserMocks() {
  if (typeof globalThis.AudioContext === 'undefined') {
    globalThis.AudioContext = class AudioContext {
      get sampleRate() {
        return 48000;
      }
    };
  }
  if (typeof globalThis.ImageData === 'undefined') {
    globalThis.ImageData = class ImageData {
      constructor(data, width, height) {
        this.data = new Uint8ClampedArray(data);
        this.width = width;
        this.height = height;
      }
    };
  }
}

function makeMockCanvasCtx() {
  const state = { lastImg: null, calls: 0 };
  const ctx = {
    putImageData(img, x, y) {
      if (x !== 0 || y !== 0) {
        throw new Error(`Unexpected putImageData coords (${x}, ${y})`);
      }
      if (img.width !== 240 || img.height !== 160 || img.data.length !== 240 * 160 * 4) {
        throw new Error(`Unexpected ImageData dimensions ${img.width}x${img.height} (${img.data.length} bytes)`);
      }
      state.lastImg = img;
      state.calls += 1;
    },
  };
  return { ctx, state };
}

function frameStats(rgba) {
  let black = 0;
  let white = 0;
  let colored = 0;
  const total = rgba.length / 4;
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i];
    const g = rgba[i + 1];
    const b = rgba[i + 2];
    if (r === 0 && g === 0 && b === 0) black++;
    else if (r >= 248 && g >= 248 && b >= 248) white++;
    else colored++;
  }
  const hash = crypto.createHash('sha256').update(rgba).digest('hex').slice(0, 12);
  return { hash, black, white, colored, total };
}

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`ASSERTION FAILED: ${msg}`);
  }
}

export function runSuite({ Emulator, ColorProfile }, opts) {
  let passed = 0;
  let failed = 0;

  function runCase(name, fn) {
    const t0 = performance.now();
    try {
      const detail = fn();
      const ms = (performance.now() - t0).toFixed(1);
      console.log(`PASS [${ms}ms] ${name}${detail ? ` — ${detail}` : ''}`);
      passed++;
    } catch (err) {
      const ms = (performance.now() - t0).toFixed(1);
      console.error(`FAIL [${ms}ms] ${name}: ${err?.stack || err}`);
      failed++;
    }
  }

  // 1. Synthetic BIOS IRQ-return + BIOS read-protection test (NO skip_bios!)
  runCase('synthetic/bios-irq-return (no skip_bios)', () => {
    const bios = buildSyntheticBios();
    const rom = buildSyntheticIrqRom();
    const { ctx, state } = makeMockCanvasCtx();
    const emu = new Emulator(bios, rom, 48000);
    let totalSamples = 0;
    try {
      for (let f = 0; f < 4; f++) {
        emu.run_frame(ctx);
        const samples = emu.collect_audio_samples();
        totalSamples += samples.length;
      }
      assert(state.lastImg !== null, 'no frame rendered');
      const d = state.lastImg.data;
      const r = d[0];
      const g = d[1];
      const b = d[2];
      const a = d[3];
      assert(
        r === 0 && g === 248 && b === 0 && a === 255,
        `expected green pass pixel (0,248,0,255), got (${r},${g},${b},${a}) — BIOS IRQ return or protection failed`
      );
      assert(totalSamples > 0, `expected audio samples > 0, got ${totalSamples}`);
      return `pixel=(${r},${g},${b}) samples=${totalSamples}`;
    } finally {
      emu.free();
    }
  });

  // 1b. 32-bit scheduler/timer wraparound regression test on wasm32 (crosses u32::MAX -> 0 at frame 15,290)
  runCase('synthetic/scheduler-u32-wraparound (crosses 2^32 cycles)', () => {
    const CYCLES_FULL_REFRESH = 280896;
    const bios = buildRegressionBios();
    const rom = buildSchedulerWrapRom();
    const { ctx, state } = makeMockCanvasCtx();
    const emu = new Emulator(bios, rom, 48000);
    try {
      emu.skip_bios();
      for (let f = 0; f < 5; f++) {
        emu.step_frame();
        emu.discard_audio_samples();
      }

      // Advance serialized scheduler cleanly to frame 15,288 (2 frames below u32::MAX)
      const stateBytes = new Uint8Array(emu.save_state());
      shiftSavestateSchedulerCycles(stateBytes, BigInt(15283) * BigInt(CYCLES_FULL_REFRESH));
      emu.restore_snapshot(stateBytes);

      let prevTs = JSON.parse(emu.dump_cpu_registers_json()).scheduler_timestamp;
      let prevVblanks = 5;
      let prevTm0 = 0;
      let prevPixel0 = -1;
      let wrapped = false;

      for (let step = 1; step <= 8; step++) {
        emu.run_frame(ctx);
        const samples = emu.collect_audio_samples().length;
        const cpu = JSON.parse(emu.dump_cpu_registers_json());
        const iwram = emu.dump_iwram();
        const dv = new DataView(iwram.buffer, iwram.byteOffset, iwram.byteLength);
        const vblanks = dv.getUint32(0x200, true);
        const tm0 = dv.getUint32(0x204, true);
        const pixel0 = state.lastImg.data[0];
        const elapsed = (cpu.scheduler_timestamp - prevTs) >>> 0;

        if (cpu.scheduler_timestamp < prevTs) {
          wrapped = true;
        }

        assert(
          elapsed >= CYCLES_FULL_REFRESH - 64 && elapsed <= CYCLES_FULL_REFRESH + 64,
          `step ${step}: scheduler stalled/miscalculated across wrap (prev=${prevTs}, cur=${cpu.scheduler_timestamp}, elapsed=${elapsed})`
        );
        assert(
          vblanks === prevVblanks + 1,
          `step ${step}: VBlank IRQ stopped firing (prev=${prevVblanks}, cur=${vblanks})`
        );
        assert(samples > 0, `step ${step}: audio stopped generating samples across u32::MAX wrap`);
        assert(pixel0 !== prevPixel0, `step ${step}: framebuffer froze across u32::MAX wrap`);
        if (step >= 2) {
          assert(
            tm0 >= prevTm0 + 4,
            `step ${step}: Timer 0 IRQs stopped firing (prev=${prevTm0}, cur=${tm0})`
          );
        }

        prevTs = cpu.scheduler_timestamp;
        prevVblanks = vblanks;
        prevTm0 = tm0;
        prevPixel0 = pixel0;
      }

      assert(wrapped, `expected 32-bit scheduler_timestamp to wrap across u32::MAX -> 0 (final=${prevTs})`);

      // Verify save/restore after wrapping past 0 continues running cleanly on wasm32
      const postWrapState = new Uint8Array(emu.save_state());
      emu.restore_snapshot(postWrapState);
      emu.run_frame(ctx);
      const afterRestoreTs = JSON.parse(emu.dump_cpu_registers_json()).scheduler_timestamp;
      const afterRestoreElapsed = (afterRestoreTs - prevTs) >>> 0;
      const afterRestoreSamples = emu.collect_audio_samples().length;
      assert(
        afterRestoreElapsed >= CYCLES_FULL_REFRESH - 64 &&
          afterRestoreElapsed <= CYCLES_FULL_REFRESH + 64,
        `post-wrap restore stalled (prev=${prevTs}, cur=${afterRestoreTs}, elapsed=${afterRestoreElapsed})`
      );
      assert(afterRestoreSamples > 0, 'post-wrap restore produced 0 audio samples');

      return `wrapped_ts=${afterRestoreTs} vblanks=${prevVblanks + 1} tm0_irqs=${prevTm0}`;
    } finally {
      emu.free();
    }
  });

  // 2. Color profiles recolor the canvas only, identically for live and rewind frames
  runCase('synthetic/color-profiles (live = rewind, framebuffer stays raw)', () => {
    const { ctx, state } = makeMockCanvasCtx();
    const emu = new Emulator(buildRegressionBios(), buildColorRampRom(), 48000);
    try {
      emu.skip_bios();
      for (let f = 0; f < 10; f++) emu.step_frame();

      const rawHash = emu.framebuffer_sha256();
      const rawRgb24 = Buffer.from(emu.get_framebuffer_rgb24());
      const rgb565 = emu.get_framebuffer_rgb565();
      const colors = new Set(rgb565).size;
      assert(colors === 1 << 15, `expected all 32768 RGB555 colors on screen, got ${colors}`);

      const canvasHashes = [];
      for (const profile of [ColorProfile.Agb001, ColorProfile.Ags101, ColorProfile.Raw]) {
        const name = ColorProfile[profile];
        emu.set_color_profile(profile);
        emu.render_frame(ctx);

        const live = new Uint32Array(state.lastImg.data.buffer);
        const lut = emu.get_color_lut();
        // Same lookup as Rgb565CanvasRenderer in the PWA's rewindController.ts
        const rewind = Uint32Array.from(
          rgb565,
          (px) => lut[(px >>> 11) | (((px >>> 6) & 0x1f) << 5) | ((px & 0x1f) << 10)]
        );
        const mismatches = live.filter((px, i) => px !== rewind[i]).length;
        assert(mismatches === 0, `${name}: ${mismatches} pixels differ between live and rewind`);
        assert(emu.framebuffer_sha256() === rawHash, `${name}: framebuffer hash changed`);
        assert(rawRgb24.equals(emu.get_framebuffer_rgb24()), `${name}: RGB24 output changed`);

        if (profile === ColorProfile.Raw) {
          const canvasRgb = Uint8Array.from(state.lastImg.data).filter((_, i) => i % 4 !== 3);
          assert(rawRgb24.equals(canvasRgb), 'Raw: canvas differs from the framebuffer');
        }
        canvasHashes.push(frameStats(state.lastImg.data).hash);
      }
      assert(new Set(canvasHashes).size === 3, 'expected each profile to draw different colors');
      return `colors=${colors} framebuffer=${rawHash.slice(0, 12)} canvas=${canvasHashes.join('/')}`;
    } finally {
      emu.free();
    }
  });

  // 3. Open-source jsmolka/gba-tests ROMs (if provided)
  if (opts.bios && opts.gbaTestsDir) {
    const bios = new Uint8Array(fs.readFileSync(opts.bios));
    const romSpecs = [
      { rel: 'arm/arm.gba', frames: 12, skipBios: true, passGroup: true },
      { rel: 'thumb/thumb.gba', frames: 8, skipBios: true, passGroup: true },
      { rel: 'memory/memory.gba', frames: 12, skipBios: true, passGroup: true },
      { rel: 'bios/bios.gba', frames: 12, skipBios: false, passGroup: false },
      { rel: 'save/sram.gba', frames: 12, skipBios: true, passGroup: false },
      { rel: 'nes/nes.gba', frames: 60, skipBios: false, passGroup: true },
    ];
    let passScreenHash = null;
    for (const spec of romSpecs) {
      const fullPath = path.join(opts.gbaTestsDir, spec.rel);
      if (!fs.existsSync(fullPath)) {
        throw new Error(`Expected gba-tests ROM missing: ${fullPath}`);
      }
      runCase(`gba-tests/${spec.rel} (${spec.frames}f, skipBios=${spec.skipBios})`, () => {
        const rom = new Uint8Array(fs.readFileSync(fullPath));
        const { ctx, state } = makeMockCanvasCtx();
        const emu = new Emulator(bios, rom, 48000);
        try {
          if (spec.skipBios) emu.skip_bios();
          for (let f = 0; f < spec.frames; f++) {
            emu.run_frame(ctx);
            emu.collect_audio_samples();
          }
          const st = frameStats(state.lastImg.data);
          assert(
            st.black < st.total && st.white < st.total,
            `expected non-uniform rendered output, got black=${st.black}/${st.total} white=${st.white}/${st.total}`
          );
          if (spec.passGroup) {
            if (passScreenHash === null) {
              passScreenHash = st.hash;
            } else {
              assert(
                st.hash === passScreenHash,
                `expected identical pass-screen hash ${passScreenHash}, got ${st.hash}`
              );
            }
          }
          return `hash=${st.hash} nonblack=${(((st.total - st.black) * 100) / st.total).toFixed(1)}%`;
        } finally {
          emu.free();
        }
      });
    }
  }

  // 4. Open-source mGBA Test Suite boot check (if provided)
  if (opts.bios && opts.suite && fs.existsSync(opts.suite)) {
    const bios = new Uint8Array(fs.readFileSync(opts.bios));
    runCase('mgba-suite/boot (30f, no skip_bios)', () => {
      const rom = new Uint8Array(fs.readFileSync(opts.suite));
      const { ctx, state } = makeMockCanvasCtx();
      const emu = new Emulator(bios, rom, 48000);
      let totalSamples = 0;
      try {
        for (let f = 0; f < 30; f++) {
          emu.run_frame(ctx);
          totalSamples += emu.collect_audio_samples().length;
        }
        const st = frameStats(state.lastImg.data);
        assert(
          st.black < st.total && st.white < st.total,
          `expected non-uniform mGBA suite menu, got black=${st.black}/${st.total} white=${st.white}/${st.total}`
        );
        assert(totalSamples > 0, `expected audio samples > 0, got ${totalSamples}`);
        return `hash=${st.hash} colored=${((st.colored * 100) / st.total).toFixed(1)}% samples=${totalSamples}`;
      } finally {
        emu.free();
      }
    });
  }

  // 5. Built-in regression ROMs (if provided)
  if (opts.regressionRomsDir && fs.existsSync(opts.regressionRomsDir)) {
    const regBios = buildRegressionBios();
    const romFiles = fs
      .readdirSync(opts.regressionRomsDir)
      .filter((f) => f.endsWith('.gba'))
      .sort();
    for (const romFile of romFiles) {
      const fullPath = path.join(opts.regressionRomsDir, romFile);
      runCase(`regression/${romFile} (10f)`, () => {
        const rom = new Uint8Array(fs.readFileSync(fullPath));
        const { ctx, state } = makeMockCanvasCtx();
        const emu = new Emulator(regBios, rom, 48000);
        try {
          emu.skip_bios();
          for (let f = 0; f < 10; f++) {
            emu.run_frame(ctx);
            emu.collect_audio_samples();
          }
          const d = state.lastImg.data;
          const r = d[0];
          const g = d[1];
          const b = d[2];
          if (romFile === 'smoke.gba' || romFile.startsWith('cpu_')) {
            assert(
              r === 0 && g === 248 && b === 0,
              `expected green PASS pixel (0,248,0), got (${r},${g},${b})`
            );
          }
          const st = frameStats(d);
          return `pixel=(${r},${g},${b}) hash=${st.hash}`;
        } finally {
          emu.free();
        }
      });
    }
  }

  console.log(`\nWASM test summary: ${passed} passed, ${failed} failed`);
  return { passed, failed };
}

async function main() {
  const opts = parseArgs(process.argv);

  if (opts.dumpSynthetic) {
    fs.mkdirSync(opts.dumpSynthetic, { recursive: true });
    fs.writeFileSync(path.join(opts.dumpSynthetic, 'bios.bin'), buildSyntheticBios());
    fs.writeFileSync(path.join(opts.dumpSynthetic, 'irq_return.gba'), buildSyntheticIrqRom());
    console.log(`Wrote synthetic BIOS and ROM to ${opts.dumpSynthetic}`);
    if (!opts.pkgDir) return;
  }

  if (!opts.pkgDir) {
    console.error('Usage: node scripts/test_wasm.mjs --pkg-dir <wasm-pack-nodejs-dir> [--bios <bios.bin>] [--gba-tests-dir <dir>] [--regression-roms-dir <dir>]');
    process.exit(2);
  }

  installBrowserMocks();

  const pkgEntry = path.resolve(opts.pkgDir, 'rustboyadvance_wasm.js');
  const require = createRequire(import.meta.url);
  const wasmPkg = require(pkgEntry);
  if (typeof wasmPkg.init === 'function') {
    wasmPkg.init();
  }
  for (const name of ['Emulator', 'ColorProfile']) {
    if (!wasmPkg[name]) {
      throw new Error(`${name} export not found in ${pkgEntry}`);
    }
  }

  const { failed } = runSuite(wasmPkg, opts);
  if (failed > 0) {
    process.exit(1);
  }
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
if (isMain) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
