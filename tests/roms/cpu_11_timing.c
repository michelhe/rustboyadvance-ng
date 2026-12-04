/* CPU-11: Signed multiplier early-termination (-1 takes 1m cycle vs 4m cycles for 0x12345678)
 * and Thumb MUL timing using incoming Rd MSBs. */
#include "gba_test.h"

static IWRAM_ARM uint32_t time_arm_mul(uint32_t rs_val) {
    uint32_t t0 = 0, t1 = 0;
    volatile uint16_t *tm0_l = (volatile uint16_t *)0x04000100u;
    volatile uint16_t *tm0_h = (volatile uint16_t *)0x04000102u;

    *tm0_h = 0;
    *tm0_l = 0;
    *tm0_h = 0x0080u; /* enable Timer 0, prescaler 1 */

    __asm__ volatile(
        "mov r1, #3\n"
        "mov r2, %[rs]\n"
        "ldrh %[t0], [%[tm0]]\n"
        "mul r0, r1, r2\n"
        "mul r0, r1, r2\n"
        "mul r0, r1, r2\n"
        "mul r0, r1, r2\n"
        "ldrh %[t1], [%[tm0]]\n"
        : [t0] "=&r" (t0), [t1] "=&r" (t1)
        : [rs] "r" (rs_val), [tm0] "r" (tm0_l)
        : "r0", "r1", "r2", "memory"
    );

    *tm0_h = 0;
    return (t1 - t0) & 0xFFFFu;
}

static __attribute__((section(".iwram"), target("thumb"), long_call, noinline))
uint32_t time_thumb_mul(uint32_t rd_init) {
    uint32_t t0 = 0, t1 = 0;
    volatile uint16_t *tm0_l = (volatile uint16_t *)0x04000100u;
    volatile uint16_t *tm0_h = (volatile uint16_t *)0x04000102u;

    *tm0_h = 0;
    *tm0_l = 0;
    *tm0_h = 0x0080u; /* enable Timer 0, prescaler 1 */

    __asm__ volatile(
        "mov r1, #1\n"             /* Rs = 1 (so mul preserves Rd = rd_init across iterations!) */
        "mov r0, %[rd]\n"
        "ldrh %[t0], [%[tm0]]\n"
        "mul r0, r1\n"
        "mul r0, r1\n"
        "mul r0, r1\n"
        "mul r0, r1\n"
        "ldrh %[t1], [%[tm0]]\n"
        : [t0] "=&l" (t0), [t1] "=&l" (t1)
        : [rd] "l" (rd_init), [tm0] "l" (tm0_l)
        : "r0", "r1", "cc", "memory"
    );

    *tm0_h = 0;
    return (t1 - t0) & 0xFFFFu;
}

int main(void) {
    /* 1. ARM MUL: 4x MUL with Rs=-1 (1m each) vs Rs=0x12345678 (4m each) -> diff == 12 cycles */
    uint32_t t_arm_neg1 = time_arm_mul(0xFFFFFFFFu);
    uint32_t t_arm_full = time_arm_mul(0x12345678u);
    CHECK_EQ(1, t_arm_full - t_arm_neg1, 12u);

    /* 2. Thumb MUL: depends on incoming Rd MSBs, not Rs (=1)!
     *    4x MUL with Rd=-1 (1m each) vs Rd=0x12345678 (4m each) -> diff == 12 cycles */
    uint32_t t_thumb_neg1 = time_thumb_mul(0xFFFFFFFFu);
    uint32_t t_thumb_full = time_thumb_mul(0x12345678u);
    CHECK_EQ(2, t_thumb_full - t_thumb_neg1, 12u);

    test_pass();
    return 0;
}
