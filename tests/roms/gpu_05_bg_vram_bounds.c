/* GPU-05: Prevent BG tile/screenblock fetches from reading OBJ VRAM (>= 0x10000).
 *
 * Fill OBJ VRAM 0x06010000..0x06010100 with solid palette index 1 (blue).
 * Backdrop = red (PRAM[0] = 0x001F), PRAM[1] = blue (0x7C00).
 * Mode 0, BG0 with char_base = 3 (0xC000), 8bpp, screenblock 0 pointing to tile 256
 * (0xC000 + 256 * 64 = 0x10000, which lands in OBJ VRAM).
 * Pixel (4, 4) must be red (backdrop), NOT blue.
 */
#include "gba_test.h"

#define PALRAM  ((volatile uint16_t *)0x05000000)
#define VRAM16  ((volatile uint16_t *)0x06000000)
#define OVRAM16 ((volatile uint16_t *)0x06010000)

static void wait_vblank(void) {
    while (REG_VCOUNT >= 160) {}
    while (REG_VCOUNT < 160) {}
}

int main(void) {
    REG_DISPCNT = 0x0080;

    PALRAM[0] = 0x001F; /* red backdrop */
    PALRAM[1] = 0x7C00; /* blue */

    /* Fill OBJ VRAM 0x06010000..0x06010100 with color index 1 (0x0101 per halfword) */
    for (int i = 0; i < 0x80; i++) {
        OVRAM16[i] = 0x0101;
    }

    /* Screenblock 0 (0x06000000): point all tiles to tile index 256 */
    for (int i = 0; i < 32 * 32; i++) {
        VRAM16[i] = 256;
    }

    /* BG0: CBB=3 (bits 2-3), 8bpp (bit 7), SBB=0 (bits 8-12) */
    REG_BG0CNT = (3 << 2) | (1 << 7) | (0 << 8);

    /* Mode 0 + BG0 */
    REG_DISPCNT = (1 << 8);

    wait_vblank();
    wait_vblank();

    TEST_MAILBOX_CODE = 0;
    TEST_MAILBOX_MAGIC = TEST_MAGIC_PASS;
    test_halt_forever();
    return 0;
}
