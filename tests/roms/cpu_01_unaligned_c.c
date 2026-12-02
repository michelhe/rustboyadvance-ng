/* CPU-01: Unaligned LDR, LDRH, and SWP must not corrupt CPSR.C. */
#include "gba_test.h"

static ARM_CODE void test_unaligned_ldr(const void *addr, uint32_t *out_val, uint32_t *out_cpsr) {
    uint32_t val = 0;
    uint32_t cpsr = 0;
    __asm__ volatile(
        "mov r3, #0x80000000\n"
        "adds r3, r3, r3\n"        /* C = 1 */
        "ldr %[val], [%[addr]]\n"
        "mrs %[cpsr], cpsr\n"
        : [val] "=&r" (val), [cpsr] "=&r" (cpsr)
        : [addr] "r" (addr)
        : "r3", "cc", "memory"
    );
    *out_val = val;
    *out_cpsr = cpsr;
}

static ARM_CODE void test_unaligned_ldrh(const void *addr, uint32_t *out_val, uint32_t *out_cpsr) {
    uint32_t val = 0;
    uint32_t cpsr = 0;
    __asm__ volatile(
        "mov r3, #0x80000000\n"
        "adds r3, r3, r3\n"        /* C = 1 */
        "ldrh %[val], [%[addr]]\n"
        "mrs %[cpsr], cpsr\n"
        : [val] "=&r" (val), [cpsr] "=&r" (cpsr)
        : [addr] "r" (addr)
        : "r3", "cc", "memory"
    );
    *out_val = val;
    *out_cpsr = cpsr;
}

static ARM_CODE void test_unaligned_swp(void *addr, uint32_t new_val, uint32_t *out_val, uint32_t *out_cpsr) {
    uint32_t val = 0;
    uint32_t cpsr = 0;
    __asm__ volatile(
        "mov r3, #0x80000000\n"
        "adds r3, r3, r3\n"        /* C = 1 */
        "swp %[val], %[nval], [%[addr]]\n"
        "mrs %[cpsr], cpsr\n"
        : [val] "=&r" (val), [cpsr] "=&r" (cpsr)
        : [nval] "r" (new_val), [addr] "r" (addr)
        : "r3", "cc", "memory"
    );
    *out_val = val;
    *out_cpsr = cpsr;
}

int main(void) {
    volatile uint32_t word __attribute__((aligned(4))) = 0x04030201u;
    const uint8_t *base = (const uint8_t *)&word;
    uint32_t val = 0, cpsr = 0;

    /* LDR +1: rotated right by 8 -> 0x01040302 (bit 31 = 0) */
    test_unaligned_ldr(base + 1, &val, &cpsr);
    CHECK_EQ(1, val, 0x01040302u);
    CHECK_EQ(2, (cpsr >> 29) & 1u, 1u);

    /* LDR +2: rotated right by 16 -> 0x02010403 (bit 31 = 0) */
    test_unaligned_ldr(base + 2, &val, &cpsr);
    CHECK_EQ(3, val, 0x02010403u);
    CHECK_EQ(4, (cpsr >> 29) & 1u, 1u);

    /* LDR +3: rotated right by 24 -> 0x03020104 (bit 31 = 0) */
    test_unaligned_ldr(base + 3, &val, &cpsr);
    CHECK_EQ(5, val, 0x03020104u);
    CHECK_EQ(6, (cpsr >> 29) & 1u, 1u);

    /* LDRH +1: halfword at +0 is 0x0201, rotated right by 8 -> 0x01000002 (bit 31 = 0) */
    test_unaligned_ldrh(base + 1, &val, &cpsr);
    CHECK_EQ(7, val, 0x01000002u);
    CHECK_EQ(8, (cpsr >> 29) & 1u, 1u);

    /* SWP +1: reads 0x04030201 rotated by 8 -> 0x01040302 (bit 31 = 0), stores 0x11223344 */
    test_unaligned_swp((uint8_t *)&word + 1, 0x11223344u, &val, &cpsr);
    CHECK_EQ(9, val, 0x01040302u);
    CHECK_EQ(10, (cpsr >> 29) & 1u, 1u);
    CHECK_EQ(11, word, 0x11223344u);

    test_pass();
    return 0;
}
