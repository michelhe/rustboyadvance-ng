/* GPU-09: Wrap inverted Window bounds when X1 > X2 or Y1 > Y2.
 *
 * Mode 0, BG0 solid green, backdrop red.
 * WIN0 enabled with WIN0H = (200 << 8) | 40 (X1=200 > X2=40)
 * and WIN0V = (120 << 8) | 40 (Y1=120 > Y2=40).
 * BG0 enabled in WIN0, disabled in WINOUT.
 * (10, 10) -> green, (220, 140) -> green, (120, 80) -> red.
 */
#include "gba_test.h"

#define REG_WIN0H  (*(volatile uint16_t *)0x04000040)
#define REG_WIN0V  (*(volatile uint16_t *)0x04000044)
#define REG_WININ  (*(volatile uint16_t *)0x04000048)
#define REG_WINOUT (*(volatile uint16_t *)0x0400004A)

#define PALRAM     ((volatile uint16_t *)0x05000000)
#define VRAM16     ((volatile uint16_t *)0x06000000)

static void wait_vblank(void) {
    while (REG_VCOUNT >= 160) {}
    while (REG_VCOUNT < 160) {}
}

int main(void) {
    REG_DISPCNT = 0x0080;

    PALRAM[0] = 0x001F; /* red backdrop */
    PALRAM[1] = 0x03E0; /* green */

    for (int i = 0; i < 16; i++) {
        VRAM16[16 + i] = 0x1111;
    }
    for (int i = 0; i < 32 * 32; i++) {
        VRAM16[0x2000 + i] = 1;
    }

    REG_BG0CNT = (8 << 8);

    /* Inverted WIN0 bounds: X1=200 > X2=40, Y1=120 > Y2=40 */
    REG_WIN0H = (200 << 8) | 40;
    REG_WIN0V = (120 << 8) | 40;
    REG_WININ = 0x0001; /* BG0 enabled in WIN0 */
    REG_WINOUT = 0x0000;

    /* Mode 0 + BG0 + WIN0 (bit 13) */
    REG_DISPCNT = (1 << 8) | (1 << 13);

    wait_vblank();
    wait_vblank();

    TEST_MAILBOX_CODE = 0;
    TEST_MAILBOX_MAGIC = TEST_MAGIC_PASS;
    test_halt_forever();
    return 0;
}
