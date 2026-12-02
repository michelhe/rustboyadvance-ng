/* GPU-12: Implement BG and OBJ mosaic (#15).
 *
 * Mode 0 + BG0 (mosaic=1) + OBJ #0 (mosaic=1), REG_MOSAIC = 0x3333 (4x4 BG & OBJ blocks).
 * Draw 1px alternating red/blue checkerboard tile on BG0 at (0..16, 0..16)
 * and on OBJ #0 at (64..80, 0..16).
 * Assert (0..4, 0..4) are ALL red (matching (0,0)) and (64..68, 0..4) are ALL red (matching (64,0)).
 */
#include "gba_test.h"

#define REG_MOSAIC (*(volatile uint16_t *)0x0400004C)

#define PALRAM_BG  ((volatile uint16_t *)0x05000000)
#define PALRAM_OBJ ((volatile uint16_t *)0x05000200)
#define VRAM16     ((volatile uint16_t *)0x06000000)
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

static void fill_checker_tile_4bpp(volatile uint16_t *dst) {
    /* 1px alternating red (index 1) / blue (index 2) checkerboard:
     * Even rows: 1,2,1,2,1,2,1,2 -> halfwords 0x2121, 0x2121
     * Odd  rows: 2,1,2,1,2,1,2,1 -> halfwords 0x1212, 0x1212
     */
    for (int row = 0; row < 8; row++) {
        uint16_t val = (row & 1) ? 0x1212 : 0x2121;
        dst[row * 2 + 0] = val;
        dst[row * 2 + 1] = val;
    }
}

int main(void) {
    REG_DISPCNT = 0x0080;

    for (int i = 0; i < 128; i++) {
        set_oam(i, 0x0200, 0, 0);
    }

    PALRAM_BG[0] = 0x0000;  /* black backdrop */
    PALRAM_BG[1] = 0x001F;  /* red */
    PALRAM_BG[2] = 0x7C00;  /* blue */

    PALRAM_OBJ[1] = 0x001F; /* red */
    PALRAM_OBJ[2] = 0x7C00; /* blue */

    /* BG0 tile 0 transparent, tile 1 = 1px red/blue checkerboard */
    for (int i = 0; i < 16; i++) {
        VRAM16[i] = 0;
    }
    fill_checker_tile_4bpp(&VRAM16[16]);

    /* Clear screenblock 8 and place tile 1 at top-left 2x2 tiles (0..16, 0..16) */
    for (int i = 0; i < 32 * 32; i++) {
        VRAM16[0x2000 + i] = 0;
    }
    VRAM16[0x2000 + 0 * 32 + 0] = 1;
    VRAM16[0x2000 + 0 * 32 + 1] = 1;
    VRAM16[0x2000 + 1 * 32 + 0] = 1;
    VRAM16[0x2000 + 1 * 32 + 1] = 1;

    /* OBJ tiles 1..4 = 16x16 (1D mapping) checkerboard */
    for (int t = 1; t <= 4; t++) {
        fill_checker_tile_4bpp(&OVRAM16[t * 16]);
    }

    /* BG0: mosaic=1 (bit 6), SBB=8 (bits 8-12) */
    REG_BG0CNT = (1 << 6) | (8 << 8);

    /* OBJ #0: 16x16 square (size=1 in Attr1 bits 14-15), mosaic=1 (Attr0 bit 12), at (64, 0), tile 1 */
    set_oam(0, 0 | (1 << 12), 64 | (1 << 14), 1);

    /* REG_MOSAIC = 0x3333 -> bg_hsize=4, bg_vsize=4, obj_hsize=4, obj_vsize=4 */
    REG_MOSAIC = 0x3333;

    /* Mode 0 + 1D OBJ (bit 6) + BG0 (bit 8) + OBJ (bit 12) */
    REG_DISPCNT = (1 << 6) | (1 << 8) | (1 << 12);

    wait_vblank();
    wait_vblank();

    TEST_MAILBOX_CODE = 0;
    TEST_MAILBOX_MAGIC = TEST_MAGIC_PASS;
    test_halt_forever();
    return 0;
}
