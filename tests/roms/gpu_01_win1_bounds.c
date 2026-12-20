/* GPU-01: Window 1 must use WIN1H horizontal bounds, not WIN0H.
 *
 * Mode 0, BG0 solid green, backdrop red.
 * WIN0 disabled (WIN0H = 0), WIN1 enabled at x=80..160, y=40..120
 * with BG0 enabled in WIN1 and disabled in WINOUT.
 */
#include "gba_test.h"

#define REG_WIN0H  (*(volatile uint16_t *)0x04000040)
#define REG_WIN1H  (*(volatile uint16_t *)0x04000042)
#define REG_WIN0V  (*(volatile uint16_t *)0x04000044)
#define REG_WIN1V  (*(volatile uint16_t *)0x04000046)
#define REG_WININ  (*(volatile uint16_t *)0x04000048)
#define REG_WINOUT (*(volatile uint16_t *)0x0400004A)

#define PALRAM     ((volatile uint16_t *)0x05000000)
#define VRAM16     ((volatile uint16_t *)0x06000000)

static void wait_vblank(void) {
    while (REG_VCOUNT >= 160) {}
    while (REG_VCOUNT < 160) {}
}

int main(void) {
    /* Force blank while setting up */
    REG_DISPCNT = 0x0080;

    /* Palette: backdrop (0) = red, color 1 = green */
    PALRAM[0] = 0x001F; /* red */
    PALRAM[1] = 0x03E0; /* green */

    /* BG0: char block 0 (0x06000000), screen block 8 (0x06004000), 4bpp, 256x256 */
    /* Tile 1: all pixels = color index 1 (0x1111 per halfword) */
    for (int i = 0; i < 16; i++) {
        VRAM16[16 + i] = 0x1111;
    }

    /* Screen block 8 = byte offset 0x4000 = halfword offset 0x2000; fill 32x32 with tile 1 */
    for (int i = 0; i < 32 * 32; i++) {
        VRAM16[0x2000 + i] = 1;
    }

    REG_BG0CNT = (8 << 8); /* SBB=8, CBB=0, 4bpp, prio=0 */

    /* WIN0 disabled (bounds = 0), WIN1 = x:80..160, y:40..120 */
    REG_WIN0H = 0;
    REG_WIN0V = 0;
    REG_WIN1H = (80 << 8) | 160;
    REG_WIN1V = (40 << 8) | 120;

    /* WININ: WIN1 (bits 8..13) enables BG0 (bit 8); WIN0 = 0 */
    REG_WININ = (1 << 8);
    /* WINOUT: BG0 disabled */
    REG_WINOUT = 0;

    /* Mode 0 + BG0 (bit 8) + WIN1 (bit 14) */
    REG_DISPCNT = (1 << 8) | (1 << 14);

    wait_vblank();
    wait_vblank();

    TEST_MAILBOX_CODE = 0;
    TEST_MAILBOX_MAGIC = TEST_MAGIC_PASS;
    test_halt_forever();
    return 0;
}
