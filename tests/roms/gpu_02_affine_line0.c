/* GPU-02: Render scanline at end of HDraw and advance affine ref points after line 0.
 *
 * Mode 3 bitmap: row 0 = pure red (0x001F), row 1 = pure green (0x03E0),
 * row 2 = pure blue (0x7C00), identity affine matrix.
 */
#include "gba_test.h"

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

    REG_BG2PA = 0x0100;
    REG_BG2PB = 0x0000;
    REG_BG2PC = 0x0000;
    REG_BG2PD = 0x0100;
    REG_BG2X = 0;
    REG_BG2Y = 0;

    for (int x = 0; x < 240; x++) {
        VRAM_MODE3[0 * 240 + x] = 0x001F; /* row 0: red */
        VRAM_MODE3[1 * 240 + x] = 0x03E0; /* row 1: green */
        VRAM_MODE3[2 * 240 + x] = 0x7C00; /* row 2: blue */
    }

    /* Mode 3 + BG2 */
    REG_DISPCNT = 0x0403;

    wait_vblank();
    wait_vblank();

    TEST_MAILBOX_CODE = 0;
    TEST_MAILBOX_MAGIC = TEST_MAGIC_PASS;
    test_halt_forever();
    return 0;
}
