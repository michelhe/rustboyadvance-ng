/* GPU-08: Clamp BLDALPHA EVA/EVB to 16, prevent backdrop self-blending, and fix do_darken rounding.
 *
 * Uses VCOUNT raster splits in Mode 0 + BG0 to verify all 3 behaviors in one frame:
 * - Band 1 (y=0..47):   EVA=31, EVB=0 on BG0 RGB(10,0,0) over BD -> clamps to 16 -> RGB(10,0,0)
 * - Band 2 (y=64..111): EVA=8, EVB=0 with BD in target1+target2 -> no self-blend -> RGB(20,0,0)
 * - Band 3 (y=120..159): BldBlack BLDY=1 on BG0 RGB(31,31,31) -> 31 - ((31*1)>>4) = RGB(30,30,30)
 */
#include "gba_test.h"

#define REG_BLDCNT   (*(volatile uint16_t *)0x04000050)
#define REG_BLDALPHA (*(volatile uint16_t *)0x04000052)
#define REG_BLDY     (*(volatile uint16_t *)0x04000054)

#define PALRAM       ((volatile uint16_t *)0x05000000)
#define VRAM16       ((volatile uint16_t *)0x06000000)

int main(void) {
    REG_DISPCNT = 0x0080;

    PALRAM[0] = 20;     /* backdrop: RGB(20, 0, 0) */
    PALRAM[1] = 10;     /* index 1:  RGB(10, 0, 0) */
    PALRAM[2] = 0x7FFF; /* index 2:  RGB(31, 31, 31) */

    /* Tile 0: transparent (0), Tile 1: index 1, Tile 2: index 2 */
    for (int i = 0; i < 16; i++) {
        VRAM16[0 * 16 + i] = 0x0000;
        VRAM16[1 * 16 + i] = 0x1111;
        VRAM16[2 * 16 + i] = 0x2222;
    }

    /* Screenblock 8 (halfword offset 0x2000):
     * Rows 0..6   (y=0..55):   tile 1 (RGB(10,0,0))
     * Rows 7..14  (y=56..119): tile 0 (transparent -> backdrop RGB(20,0,0))
     * Rows 15..19 (y=120..159): tile 2 (RGB(31,31,31))
     */
    for (int row = 0; row < 32; row++) {
        uint16_t tile = 0;
        if (row < 7) {
            tile = 1;
        } else if (row >= 15 && row < 20) {
            tile = 2;
        }
        for (int col = 0; col < 32; col++) {
            VRAM16[0x2000 + row * 32 + col] = tile;
        }
    }

    REG_BG0CNT = (8 << 8);
    REG_DISPCNT = (1 << 8); /* Mode 0 + BG0 */

    /* Synchronize to VBlank first */
    while (REG_VCOUNT >= 160) {}
    while (REG_VCOUNT < 160) {}

    int frames = 0;
    while (1) {
        /* Band 1 setup (during VBlank before line 0): BG0 target1, BldAlpha, BD target2, EVA=31, EVB=0 */
        REG_BLDCNT = (1 << 0) | (1 << 6) | (1 << 13);
        REG_BLDALPHA = 31 | (0 << 8);
        REG_BLDY = 0;

        /* Wait until scanline 50 (between Band 1 and Band 2) */
        while (REG_VCOUNT >= 160) {}
        while (REG_VCOUNT < 50) {}

        /* Band 2 setup: BD target1 + BD target2, BldAlpha, EVA=8, EVB=0 */
        REG_BLDCNT = (1 << 5) | (1 << 6) | (1 << 13);
        REG_BLDALPHA = 8 | (0 << 8);

        /* Wait until scanline 114 (between Band 2 and Band 3) */
        while (REG_VCOUNT < 114) {}

        /* Band 3 setup: BG0 target1, BldBlack, BLDY=1 */
        REG_BLDCNT = (1 << 0) | (3 << 6);
        REG_BLDY = 1;

        /* Wait for VBlank (line 160) after Band 3 finishes */
        while (REG_VCOUNT < 160) {}

        frames++;
        if (frames == 2) {
            TEST_MAILBOX_CODE = 0;
            TEST_MAILBOX_MAGIC = TEST_MAGIC_PASS;
        }
    }

    return 0;
}
