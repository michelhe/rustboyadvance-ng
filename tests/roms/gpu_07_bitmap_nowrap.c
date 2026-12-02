/* GPU-07: Ignore BG2CNT wraparound bit 13 in Bitmap Modes 3, 4, and 5.
 *
 * Mode 5 (160x128), BG2CNT = (1 << 13) (affine_wraparound set),
 * backdrop red (PRAM[0] = 0x001F), Mode 5 VRAM filled blue (0x7C00).
 * Pixel (10, 10) must be blue, and (200, 10) outside 160x128 must be red (backdrop).
 */
#include "gba_test.h"

#define PALRAM    ((volatile uint16_t *)0x05000000)
#define VRAM16    ((volatile uint16_t *)0x06000000)
#define REG_BG2PA (*(volatile uint16_t *)0x04000020)
#define REG_BG2PB (*(volatile uint16_t *)0x04000022)
#define REG_BG2PC (*(volatile uint16_t *)0x04000024)
#define REG_BG2PD (*(volatile uint16_t *)0x04000026)
#define REG_BG2X  (*(volatile uint32_t *)0x04000028)
#define REG_BG2Y  (*(volatile uint32_t *)0x0400002C)

static void wait_vblank(void) {
    while (REG_VCOUNT >= 160) {}
    while (REG_VCOUNT < 160) {}
}

int main(void) {
    REG_DISPCNT = 0x0080;

    PALRAM[0] = 0x001F; /* red backdrop */

    REG_BG2PA = 0x0100;
    REG_BG2PB = 0x0000;
    REG_BG2PC = 0x0000;
    REG_BG2PD = 0x0100;
    REG_BG2X = 0;
    REG_BG2Y = 0;

    /* Set BG2CNT wraparound bit 13 (must be ignored in bitmap modes) */
    REG_BG2CNT = (1 << 13);

    /* Fill Mode 5 frame 0 (160x128) with blue (0x7C00) */
    for (int i = 0; i < 160 * 128; i++) {
        VRAM16[i] = 0x7C00;
    }

    /* Mode 5 + BG2 */
    REG_DISPCNT = 0x0405;

    wait_vblank();
    wait_vblank();

    TEST_MAILBOX_CODE = 0;
    TEST_MAILBOX_MAGIC = TEST_MAGIC_PASS;
    test_halt_forever();
    return 0;
}
