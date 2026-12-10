/* GPU-13: Enabling a BG layer mid-frame in DISPCNT takes 3 scanlines to warm up.
 *
 * Mode 0, BG0 solid green, backdrop red.
 * Start the frame with BG0 disabled, then enable BG0 during HBlank of scanline 40.
 * Scanlines 40, 41, and 42 must remain backdrop red; scanline 43 onward must render
 * BG0 green.
 */
#include "gba_test.h"

#define PALRAM ((volatile uint16_t *)0x05000000)
#define VRAM16 ((volatile uint16_t *)0x06000000)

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

    /* BG0: char block 0, screen block 8, 4bpp, 256x256 */
    /* Tile 1: all pixels = color index 1 */
    for (int i = 0; i < 16; i++) {
        VRAM16[16 + i] = 0x1111;
    }
    /* Fill screen block 8 (byte offset 0x4000 = halfword offset 0x2000) with tile 1 */
    for (int i = 0; i < 32 * 32; i++) {
        VRAM16[0x2000 + i] = 1;
    }

    REG_BG0CNT = (8 << 8); /* SBB=8, CBB=0, 4bpp, prio=0 */

    /* Start a clean frame from VBlank with Mode 0 and BG0 disabled */
    wait_vblank();
    REG_DISPCNT = 0x0000;

    /* Wait for HBlank of scanline 40, then enable BG0 mid-frame */
    while (REG_VCOUNT != 40) {}
    while ((REG_DISPSTAT & 0x0002) == 0) {}
    REG_DISPCNT = (1 << 8);

    /* Wait for VBlank so the entire test frame has been rendered */
    while (REG_VCOUNT < 160) {}

    TEST_MAILBOX_CODE = 0;
    TEST_MAILBOX_MAGIC = TEST_MAGIC_PASS;
    test_halt_forever();
    return 0;
}
