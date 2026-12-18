/* GPU-06: Fix OBJ 2D 8bpp bit-0 mask, 32KB OBJ VRAM wraparound, and 128px affine Y wrap.
 *
 * Mode 0 + 2D OBJ mapping (DISPCNT bit 6 = 0), backdrop black:
 * - Test A (x=16, y=16): 8x8 8bpp sprite with odd tile=3.
 *     Tile 2 is green, tile 3's upper half is red -> 2D 8bpp masks tile to 2 -> (16, 16) = green.
 * - Test B (x=48, y=16): 16x8 4bpp sprite at tile=1023.
 *     Tile 1023 is green, tile 0 is blue -> right half at (56, 16) wraps to tile 0 -> blue.
 * - Test C (x=80, y=140): 64x64 double-size affine sprite (PA=0x100, PD=0x080) solid red.
 *     128px bbox wraps past Y=255 onto top scanlines -> (112, 4) = red.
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

static void set_affine(int aff_idx, int16_t pa, int16_t pb, int16_t pc, int16_t pd) {
    int base = aff_idx * 16;
    OAM16[base + 3] = (uint16_t)pa;
    OAM16[base + 7] = (uint16_t)pb;
    OAM16[base + 11] = (uint16_t)pc;
    OAM16[base + 15] = (uint16_t)pd;
}

int main(void) {
    REG_DISPCNT = 0x0080;

    for (int i = 0; i < 128; i++) {
        set_oam(i, 0x0200, 0, 0);
    }

    PALRAM_BG[0] = 0x0000;  /* black backdrop */
    PALRAM_OBJ[1] = 0x001F; /* red */
    PALRAM_OBJ[2] = 0x03E0; /* green */
    PALRAM_OBJ[3] = 0x7C00; /* blue */

    /* Tile 0 (4bpp, 16 halfwords at offset 0): solid blue (index 3) */
    for (int i = 0; i < 16; i++) {
        OVRAM16[0 * 16 + i] = 0x3333;
    }

    /* Tile 2..3 (8bpp tile starting at tile 2 = halfword offset 32):
     * First 32 bytes (tile 2, rows 0..3 of 8bpp tile): green (index 2 -> 0x0202)
     * Next 32 bytes (tile 3, rows 4..7 of 8bpp tile): red (index 1 -> 0x0101)
     * If tile=3 is NOT masked to tile=2, row 0 reads tile 3 = red!
     * If tile=3 IS masked to tile=2, row 0 reads tile 2 = green!
     */
    for (int i = 0; i < 16; i++) {
        OVRAM16[2 * 16 + i] = 0x0202;
        OVRAM16[3 * 16 + i] = 0x0101;
    }

    /* Tile 1023 (4bpp, halfword offset 1023*16): solid green (index 2) */
    for (int i = 0; i < 16; i++) {
        OVRAM16[1023 * 16 + i] = 0x2222;
    }

    /* Solid red 64x64 4bpp block for Test C in 2D mapping:
     * Starting at tile 32 (row 1, col 0), 8x8 tiles in 2D (stride 32 tiles per row)
     */
    for (int ty = 0; ty < 8; ty++) {
        for (int tx = 0; tx < 8; tx++) {
            int tile = 32 + ty * 32 + tx;
            for (int i = 0; i < 16; i++) {
                OVRAM16[tile * 16 + i] = 0x1111;
            }
        }
    }

    /* Test A: OAM #0 at (16, 16), 8x8 square, 8bpp (bit 13), odd tile = 3 */
    set_oam(0, 16 | (1 << 13), 16, 3);

    /* Test B: OAM #1 at (48, 16), 16x8 wide (shape=1, size=0), 4bpp, tile = 1023 */
    set_oam(1, 16 | (1 << 14), 48, 1023);

    /* Test C: OAM #2 at (80, 140), 64x64 square (shape=0, size=3), AffineDoubleSize (bits 8-9 = 3),
     * affine matrix 0: PA=0x100, PB=0, PC=0, PD=0x080 (2x vertical stretch -> fills full 128px bbox)
     */
    set_affine(0, 0x0100, 0, 0, 0x0080);
    set_oam(2, 140 | (3 << 8), 80 | (3 << 14), 32);

    /* Mode 0 + 2D OBJ mapping (bit 6 = 0) + Enable OBJ (bit 12) */
    REG_DISPCNT = (1 << 12);

    wait_vblank();
    wait_vblank();

    TEST_MAILBOX_CODE = 0;
    TEST_MAILBOX_MAGIC = TEST_MAGIC_PASS;
    test_halt_forever();
    return 0;
}
