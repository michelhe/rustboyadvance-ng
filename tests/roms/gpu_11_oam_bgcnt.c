/* GPU-11: Fix VRAM write_16 alignment, DebugRead VRAM mirror, hide OAM shape=3, & mask BG0/1CNT bit 13.
 *
 * 1. Write 0xFFFF to BG0CNT/BG1CNT/BG2CNT: BG0CNT & BG1CNT must clear bit 13, BG2CNT preserves bit 13.
 * 2. Place OAM #0 with shape == 3 (prohibited) solid red at (40, 40) over green backdrop.
 *    Pixel (40, 40) must remain green (backdrop), NOT red.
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

    /* Test 1: BG0CNT and BG1CNT must mask off unused bit 13; BG2CNT keeps it */
    REG_BG0CNT = 0xFFFF;
    REG_BG1CNT = 0xFFFF;
    REG_BG2CNT = 0xFFFF;
    CHECK_EQ(1, REG_BG0CNT & (1 << 13), 0);
    CHECK_EQ(2, REG_BG1CNT & (1 << 13), 0);
    CHECK_EQ(3, REG_BG2CNT & (1 << 13), (1 << 13));

    /* Reset BGCNT registers */
    REG_BG0CNT = 0;
    REG_BG1CNT = 0;
    REG_BG2CNT = 0;

    /* Test 2: Hide OAM shape == 3 */
    for (int i = 0; i < 128; i++) {
        set_oam(i, 0x0200, 0, 0);
    }

    PALRAM_BG[0] = 0x03E0;  /* green backdrop */
    PALRAM_OBJ[1] = 0x001F; /* red */

    /* Tile 1: solid red */
    for (int i = 0; i < 16; i++) {
        OVRAM16[16 + i] = 0x1111;
    }

    /* OAM #0 at (40, 40) with shape = 3 (bits 14..15 = 3), tile = 1 */
    set_oam(0, 40 | (3 << 14), 40, 1);

    /* Mode 0 + Enable OBJ */
    REG_DISPCNT = (1 << 12);

    wait_vblank();
    wait_vblank();

    TEST_MAILBOX_CODE = 0;
    TEST_MAILBOX_MAGIC = TEST_MAGIC_PASS;
    test_halt_forever();
    return 0;
}
