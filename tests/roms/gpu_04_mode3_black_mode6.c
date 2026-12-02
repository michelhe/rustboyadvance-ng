/* GPU-04: Mask bit 15 on Mode 3/5 & backdrop, handle BG modes 6/7 without panic.
 *
 * 1. Switch DISPCNT to Mode 6 (with green backdrop) for 2 frames (must not panic).
 * 2. Switch to Mode 3 with green backdrop (PRAM[0]=0x03E0) and paint pixel (10, 10)
 *    to 0x8000 (bit 15 set black). Pixel (10, 10) must render as black, not backdrop green.
 */
#include "gba_test.h"

#define PALRAM    ((volatile uint16_t *)0x05000000)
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

    /* Green backdrop */
    PALRAM[0] = 0x03E0;

    /* Phase 1: Mode 6 for 2 frames (must not panic) */
    REG_DISPCNT = 6;
    wait_vblank();
    wait_vblank();

    /* Phase 2: Mode 3 + BG2, identity affine, pixel (10, 10) = 0x8000 (opaque black) */
    REG_DISPCNT = 0x0080;
    REG_BG2PA = 0x0100;
    REG_BG2PB = 0x0000;
    REG_BG2PC = 0x0000;
    REG_BG2PD = 0x0100;
    REG_BG2X = 0;
    REG_BG2Y = 0;

    VRAM_MODE3[10 * 240 + 10] = 0x8000;
    VRAM_MODE3[10 * 240 + 11] = 0x801F; /* red with bit 15 set */

    REG_DISPCNT = 0x0403;

    wait_vblank();
    wait_vblank();

    TEST_MAILBOX_CODE = 0;
    TEST_MAILBOX_MAGIC = TEST_MAGIC_PASS;
    test_halt_forever();
    return 0;
}
