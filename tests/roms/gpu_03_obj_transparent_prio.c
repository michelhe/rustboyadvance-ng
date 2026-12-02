/* GPU-03: Promote OBJ buffer priority on transparent pixels (#101 DBZ: Supersonic Warriors).
 *
 * Mode 0 + OBJ enabled (1D mapping).
 * At (64, 64):
 *   OAM #0: 8x8 prio 2 opaque red
 *   OAM #1: 8x8 prio 0 transparent tile (color index 0)
 *   OAM #2: 8x8 prio 0 opaque blue
 *   -> Pixel (64, 64) must remain RED (OAM #1 promoted priority 2->0, blocking OAM #2).
 *
 * At (96, 64):
 *   OAM #3: 8x8 prio 0 transparent tile
 *   OAM #4: 8x8 prio 2 opaque green
 *   -> Pixel (96, 64) must be GREEN (buffer color was still transparent when OAM #4 drew).
 */
#include "gba_test.h"

#define PALRAM_BG  ((volatile uint16_t *)0x05000000)
#define PALRAM_OBJ ((volatile uint16_t *)0x05000200)
#define OVRAM16    ((volatile uint16_t *)0x06010000)
#define OAM16      ((volatile uint16_t *)0x07000000)

static void wait_vblank(void) {
    while (REG_VCOUNT >= 160) {}
    while (REG_VCOUNT < 160) {}
}

static void set_oam(int idx, uint16_t attr0, uint16_t attr1, uint16_t attr2) {
    OAM16[idx * 4 + 0] = attr0;
    OAM16[idx * 4 + 1] = attr1;
    OAM16[idx * 4 + 2] = attr2;
}

int main(void) {
    REG_DISPCNT = 0x0080;

    /* Hide all 128 OAM entries (Attr0 bit 9 = hidden) */
    for (int i = 0; i < 128; i++) {
        set_oam(i, 0x0200, 0, 0);
    }

    PALRAM_BG[0] = 0x0000; /* black backdrop */
    PALRAM_OBJ[1] = 0x001F; /* red */
    PALRAM_OBJ[2] = 0x7C00; /* blue */
    PALRAM_OBJ[3] = 0x03E0; /* green */

    /* Tile 0: transparent (all index 0) */
    for (int i = 0; i < 16; i++) {
        OVRAM16[0 * 16 + i] = 0x0000;
        OVRAM16[1 * 16 + i] = 0x1111; /* Tile 1: solid red */
        OVRAM16[2 * 16 + i] = 0x2222; /* Tile 2: solid blue */
        OVRAM16[3 * 16 + i] = 0x3333; /* Tile 3: solid green */
    }

    /* Group 1 at (64, 64) */
    set_oam(0, 64, 64, (2 << 10) | 1); /* prio 2, red */
    set_oam(1, 64, 64, (0 << 10) | 0); /* prio 0, transparent */
    set_oam(2, 64, 64, (0 << 10) | 2); /* prio 0, blue */

    /* Group 2 at (96, 64) */
    set_oam(3, 64, 96, (0 << 10) | 0); /* prio 0, transparent */
    set_oam(4, 64, 96, (2 << 10) | 3); /* prio 2, green */

    /* Mode 0 + 1D OBJ + Enable OBJ */
    REG_DISPCNT = (1 << 6) | (1 << 12);

    wait_vblank();
    wait_vblank();

    TEST_MAILBOX_CODE = 0;
    TEST_MAILBOX_MAGIC = TEST_MAGIC_PASS;
    test_halt_forever();
    return 0;
}
