/*
 * PSG Sound Verification ROM (Channels 1-4).
 *
 * Part A: Verifies GBATEK sound register masks, 8/16/32-bit writes, SOUNDCNT_X
 *         master enable power-off reset, Channel 1 sweep quirks, length expiry,
 *         and Channel 3 Wave RAM dual-bank access directly from ARM7TDMI code.
 * Part B: Plays 7 frame-locked 15-frame (~0.25s) audio test segments for
 *         automated spectral/stereo verification and mGBA WAV diffing:
 *           1: Ch1 Square 50% duty, ~440 Hz, LEFT only
 *           2: Ch2 Square 25% duty, ~880 Hz, RIGHT only
 *           3: Ch1 Upward sweep, L+R
 *           4: Ch2 Envelope decay (15 -> 0), L+R
 *           5: Ch3 Wave 32-step triangle, ~524 Hz, 100% vol, L+R
 *           6: Ch4 Noise 7-bit periodic mode, L+R
 *           7: SOUNDCNT_X off (silence)
 */
#include "gba_test.h"

static void wait_vblank(void) {
    while (REG_VCOUNT >= 160) {
        __asm__ volatile("" ::: "memory");
    }
    while (REG_VCOUNT < 160) {
        __asm__ volatile("" ::: "memory");
    }
}

static void wait_frames(int n) {
    for (int i = 0; i < n; i++) {
        wait_vblank();
    }
}

static void verify_registers_and_quirks(void) {
    /* 1. Start with Master Sound Enable OFF (SOUNDCNT_X bit 7 = 0). */
    REG_SOUNDCNT_X = 0x0000;
    CHECK_EQ(1, REG_SOUNDCNT_X, 0x0000);

    /* Writes to 0x4000060..=0x4000081 must be ignored while MSE is off. */
    REG_SOUND1CNT_L = 0x007F;
    REG_SOUND1CNT_H = 0xF080;
    REG_SOUND1CNT_X = 0x8400;
    REG_SOUNDCNT_L = 0xFF77;
    CHECK_EQ(2, REG_SOUND1CNT_L, 0x0000);
    CHECK_EQ(3, REG_SOUND1CNT_H, 0x0000);
    CHECK_EQ(4, REG_SOUND1CNT_X, 0x0000);
    CHECK_EQ(5, REG_SOUNDCNT_L, 0x0000);
    CHECK_EQ(6, REG_SOUNDCNT_X, 0x0000);

    /* SOUNDCNT_H, SOUNDBIAS, and WAVE_RAM remain writable while MSE is off. */
    REG_SOUNDCNT_H = 0x0302;
    REG_SOUNDBIAS = 0x0200;
    REG_WAVE_RAM[0] = 0xBEEF;
    CHECK_EQ(7, REG_SOUNDCNT_H, 0x0302);
    CHECK_EQ(8, REG_SOUNDBIAS, 0x0200);
    CHECK_EQ(9, REG_WAVE_RAM[0], 0xBEEF);

    /* 2. Enable MSE and verify exact GBATEK 16-bit read masks. */
    REG_SOUNDCNT_X = 0x0080;
    CHECK_EQ(10, REG_SOUNDCNT_X, 0x0080);

    REG_SOUND1CNT_L = 0xFFFF;
    CHECK_EQ(11, REG_SOUND1CNT_L, 0x007F);
    REG_SOUND1CNT_H = 0xFFFF;
    CHECK_EQ(12, REG_SOUND1CNT_H, 0xFFC0);
    REG_SOUND1CNT_X = 0x7FFF;
    CHECK_EQ(13, REG_SOUND1CNT_X, 0x4000);

    REG_SOUND2CNT_L = 0xFFFF;
    CHECK_EQ(14, REG_SOUND2CNT_L, 0xFFC0);
    REG_SOUND2CNT_H = 0x7FFF;
    CHECK_EQ(15, REG_SOUND2CNT_H, 0x4000);

    REG_SOUND3CNT_L = 0xFFFF;
    CHECK_EQ(16, REG_SOUND3CNT_L, 0x00E0);
    REG_SOUND3CNT_H = 0xFFFF;
    CHECK_EQ(17, REG_SOUND3CNT_H, 0xE000);
    REG_SOUND3CNT_X = 0x7FFF;
    CHECK_EQ(18, REG_SOUND3CNT_X, 0x4000);

    REG_SOUND4CNT_L = 0xFFFF;
    CHECK_EQ(19, REG_SOUND4CNT_L, 0xFF00);
    REG_SOUND4CNT_H = 0x7FFF;
    CHECK_EQ(20, REG_SOUND4CNT_H, 0x40FF);

    REG_SOUNDCNT_L = 0xFFFF;
    CHECK_EQ(21, REG_SOUNDCNT_L, 0xFF77);
    REG_SOUNDCNT_H = 0xFFFF;
    CHECK_EQ(22, REG_SOUNDCNT_H, 0x770F);
    REG_SOUNDBIAS = 0xFFFF;
    CHECK_EQ(23, REG_SOUNDBIAS, 0xC3FE);
    /* Restore standard 9-bit 32768 Hz bias. */
    REG_SOUNDBIAS = 0x0200;

    /* 3. Reset cleanly via MSE toggle and verify all PSG regs cleared while Wave RAM survives. */
    REG_SOUNDCNT_X = 0x0000;
    CHECK_EQ(24, REG_SOUND1CNT_L, 0x0000);
    CHECK_EQ(25, REG_SOUND2CNT_L, 0x0000);
    CHECK_EQ(26, REG_SOUND3CNT_L, 0x0000);
    CHECK_EQ(27, REG_SOUND4CNT_L, 0x0000);
    CHECK_EQ(28, REG_SOUNDCNT_L, 0x0000);
    /* High byte of SOUNDCNT_H (DMA control) is preserved across MSE=0 on both GBATEK and mGBA. */
    CHECK_EQ(29, REG_SOUNDCNT_H & 0xFF00, 0x7700);
    CHECK_EQ(30, REG_WAVE_RAM[0], 0xBEEF);

    REG_SOUNDCNT_X = 0x0080;

    /* 4. 8-bit writes: NR11 length must not be clobbered by writing NR12,
     *    and NR13/NR14 must keep SOUND1CNT_X read mask at 0x4000. */
    volatile uint8_t *nr11 = (volatile uint8_t *)0x04000062;
    volatile uint8_t *nr12 = (volatile uint8_t *)0x04000063;
    volatile uint8_t *nr13 = (volatile uint8_t *)0x04000064;
    volatile uint8_t *nr14 = (volatile uint8_t *)0x04000065;

    *nr11 = 0x80 | 63; /* 50% duty, length counter = 1 */
    *nr12 = 0xF0;      /* vol=15, DAC on (must NOT reload length!) */
    *nr13 = 0x40;
    *nr14 = 0xC4;      /* length enable + trigger */
    CHECK_EQ(31, REG_SOUND1CNT_X, 0x4000);
    CHECK_EQ(32, REG_SOUNDCNT_X & 0x0F, 0x01);

    /* Wait 2 VBlanks (~33 ms > 4 ms for length=1): Ch1 must expire cleanly. */
    wait_frames(2);
    CHECK_EQ(33, REG_SOUNDCNT_X & 0x0F, 0x00);

    /* 5. Ch1 DAC off must prevent trigger. */
    REG_SOUND1CNT_L = 0x0000;
    REG_SOUND1CNT_H = 0x0080; /* vol=0, decrease => DAC off */
    REG_SOUND1CNT_X = 0x8400;
    CHECK_EQ(34, REG_SOUNDCNT_X & 0x01, 0x00);

    /* 6. Ch1 sweep immediate overflow on trigger must disable Ch1. */
    REG_SOUND1CNT_L = 0x0011; /* period=1, add, shift=1 */
    REG_SOUND1CNT_H = 0xF080;
    REG_SOUND1CNT_X = 0x8000 | 1500; /* 1500 + 750 = 2250 > 2047 */
    CHECK_EQ(35, REG_SOUNDCNT_X & 0x01, 0x00);

    /* 7. Ch1 sweep negate-to-positive quirk after subtraction calculation. */
    REG_SOUND1CNT_L = 0x0009; /* period=0, negate=1, shift=1 */
    REG_SOUND1CNT_H = 0xF080;
    REG_SOUND1CNT_X = 0x8400; /* trigger performs negate calc */
    CHECK_EQ(36, REG_SOUNDCNT_X & 0x01, 0x01);
    REG_SOUND1CNT_L = 0x0001; /* switch to positive => immediate disable */
    CHECK_EQ(37, REG_SOUNDCNT_X & 0x01, 0x00);

    /* 8. Ch3 Wave RAM CPU always accesses inactive bank (both dim=0 and dim=1). */
    REG_SOUND3CNT_L = 0x0040; /* dim=0, bank_select=1 => CPU accesses Bank 0 */
    REG_WAVE_RAM32[0] = 0x11223344u;
    REG_SOUND3CNT_L = 0x0000; /* dim=0, bank_select=0 => CPU accesses Bank 1 */
    REG_WAVE_RAM32[0] = 0x55667788u;

    CHECK_EQ(38, REG_WAVE_RAM32[0], 0x55667788u);
    REG_SOUND3CNT_L = 0x0040; /* dim=0, bank_select=1 => Bank 0 */
    CHECK_EQ(39, REG_WAVE_RAM32[0], 0x11223344u);
    REG_SOUND3CNT_L = 0x0020; /* dim=1, bank_select=0 => Bank 1 */
    CHECK_EQ(40, REG_WAVE_RAM32[0], 0x55667788u);
    REG_SOUND3CNT_L = 0x0060; /* dim=1, bank_select=1 => Bank 0 */
    CHECK_EQ(41, REG_WAVE_RAM32[0], 0x11223344u);
}

static void play_audio_showcase(void) {
    /* Clean reset before starting audio segments. */
    REG_SOUNDCNT_X = 0x0000;
    REG_SOUNDBIAS = 0x0200;
    REG_SOUNDCNT_H = 0x0002; /* PSG 100%, DMA off */
    REG_SOUNDCNT_X = 0x0080;

    /* Preload a 32-sample triangle wave into Wave RAM Bank 0 (bank_select=1). */
    REG_SOUND3CNT_L = 0x0040;
    static const uint16_t tri_wave[8] = {
        0x2301, 0x6745, 0xAB89, 0xEFCD,
        0xDCFE, 0x98BA, 0x5476, 0x1032,
    };
    for (int i = 0; i < 8; i++) {
        REG_WAVE_RAM[i] = tri_wave[i];
    }
    REG_SOUND3CNT_L = 0x0000;

    wait_vblank();

    /* Segment 1 (15 frames): Ch1 Square 50% duty, ~440 Hz (freq=1750), LEFT only. */
    TEST_MAILBOX_EXTRA = 1;
    REG_SOUNDCNT_L = 0x1070; /* Ch1 Left only, Left master=7, Right master=0 */
    REG_SOUND1CNT_L = 0x0000;
    REG_SOUND1CNT_H = 0xF080; /* vol=15, 50% duty */
    REG_SOUND1CNT_X = 0x8000 | 1750; /* 131072 / (2048 - 1750) = 439.84 Hz */
    wait_frames(15);

    /* Segment 2 (15 frames): Ch2 Square 25% duty, ~880 Hz (freq=1899), RIGHT only. */
    TEST_MAILBOX_EXTRA = 2;
    REG_SOUND1CNT_H = 0x0000; /* silence Ch1 (DAC off) */
    REG_SOUNDCNT_L = 0x0207; /* Ch2 Right only, Right master=7, Left master=0 */
    REG_SOUND2CNT_L = 0xF040; /* vol=15, 25% duty */
    REG_SOUND2CNT_H = 0x8000 | 1899; /* 131072 / (2048 - 1899) = 879.68 Hz */
    wait_frames(15);

    /* Segment 3 (15 frames): Ch1 Upward Sweep (128 Hz -> ~350 Hz), L+R. */
    TEST_MAILBOX_EXTRA = 3;
    REG_SOUND2CNT_L = 0x0000; /* silence Ch2 */
    REG_SOUNDCNT_L = 0x1177; /* Ch1 L+R, master=7 */
    REG_SOUND1CNT_L = 0x0025; /* period=2 (64 Hz), add, shift=5 */
    REG_SOUND1CNT_H = 0xF080; /* vol=15, 50% duty */
    REG_SOUND1CNT_X = 0x8000 | 1024; /* 128 Hz gliding smoothly upward */
    wait_frames(15);

    /* Segment 4 (15 frames): Ch2 Envelope Decay (15 -> 0), L+R. */
    TEST_MAILBOX_EXTRA = 4;
    REG_SOUND1CNT_H = 0x0000; /* silence Ch1 */
    REG_SOUNDCNT_L = 0x2277; /* Ch2 L+R, master=7 */
    REG_SOUND2CNT_L = 0xF180; /* vol=15, decrease, period=1 (64 Hz), 50% duty */
    REG_SOUND2CNT_H = 0x8000 | 1750; /* ~440 Hz */
    wait_frames(15);

    /* Segment 5 (15 frames): Ch3 Wave 32-step triangle, ~524 Hz (freq=1923), L+R. */
    TEST_MAILBOX_EXTRA = 5;
    REG_SOUND2CNT_L = 0x0000; /* silence Ch2 */
    REG_SOUNDCNT_L = 0x4477; /* Ch3 L+R, master=7 */
    REG_SOUND3CNT_L = 0x0080; /* dim=0, play Bank 0, DAC on */
    REG_SOUND3CNT_H = 0x2000; /* 100% volume */
    REG_SOUND3CNT_X = 0x8000 | 1923; /* 65536 / (2048 - 1923) = 524.29 Hz */
    wait_frames(15);

    /* Segment 6 (15 frames): Ch4 Noise 7-bit metallic buzz, L+R. */
    TEST_MAILBOX_EXTRA = 6;
    REG_SOUND3CNT_L = 0x0000; /* silence Ch3 */
    REG_SOUNDCNT_L = 0x8877; /* Ch4 L+R, master=7 */
    REG_SOUND4CNT_L = 0xF000; /* vol=15, no envelope */
    REG_SOUND4CNT_H = 0x803A; /* s=3, 7-bit width=1, r=2, trigger */
    wait_frames(15);

    /* Segment 7 (15 frames): Master Sound Enable OFF (exact silence). */
    TEST_MAILBOX_EXTRA = 7;
    REG_SOUNDCNT_X = 0x0000;
    wait_frames(15);

    TEST_MAILBOX_EXTRA = 0;
}

int main(void) {
    verify_registers_and_quirks();
    play_audio_showcase();
    test_pass();
    return 0;
}
