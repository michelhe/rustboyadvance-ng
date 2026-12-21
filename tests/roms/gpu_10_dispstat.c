/* GPU-10: Clear DISPSTAT VBlank flag on line 227 and re-evaluate VCount match on DISPSTAT write.
 *
 * 1. Wait for REG_VCOUNT == 227, verify (REG_DISPSTAT & 1) == 0 (VBlank flag cleared on line 227).
 * 2. Wait for REG_VCOUNT == 50, clear REG_IF = 0xFFFF, write REG_DISPSTAT = (50 << 8) | (1 << 5),
 *    verify (REG_DISPSTAT & 4) != 0 (VCount match flag set) and (REG_IF & 4) != 0 (VCount IRQ).
 */
#include "gba_test.h"

int main(void) {
    REG_IME = 0;
    REG_IE = 0;
    REG_DISPSTAT = 0;

    /* Test 1: VBlank flag must be 1 on line 160 and 0 on line 227 */
    while (REG_VCOUNT != 160) {}
    CHECK_EQ(1, REG_DISPSTAT & 1, 1);

    while (REG_VCOUNT != 227) {}
    CHECK_EQ(2, REG_DISPSTAT & 1, 0);

    /* Test 2: Writing DISPSTAT with LYC == current VCOUNT sets vcount_flag and signals IRQ */
    while (REG_VCOUNT != 50) {}
    REG_IF = 0xFFFF;
    REG_DISPSTAT = (50 << 8) | (1 << 5);
    uint16_t stat = REG_DISPSTAT;
    uint16_t if_val = REG_IF;
    CHECK_EQ(3, (stat >> 2) & 1, 1);
    CHECK_EQ(4, (if_val >> 2) & 1, 1);

    test_pass();
    return 0;
}
