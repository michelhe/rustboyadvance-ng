/* Smoke test ROM verifying the devkitPro C test harness + IWRAM result mailbox. */
#include "gba_test.h"

int main(void) {
    volatile uint32_t a = 0x12340000u;
    volatile uint32_t b = 0x00005678u;
    CHECK_EQ(1, a + b, 0x12345678u);
    test_pass();
    return 0;
}
