/* CPU-10: ARM MULS/MLAS and Thumb MUL must preserve CPSR.V (bit 28). */
#include "gba_test.h"

static ARM_CODE uint32_t test_arm_muls_preserves_v(uint32_t a, uint32_t b, uint32_t *out_res) {
    uint32_t res = 0;
    uint32_t cpsr = 0;
    __asm__ volatile(
        "mvn r3, #0x80000000\n"    /* 0x7FFFFFFF */
        "adds r3, r3, #1\n"        /* V = 1 (signed overflow) */
        "muls %[res], %[a], %[b]\n"
        "mrs %[cpsr], cpsr\n"
        : [res] "=&r" (res), [cpsr] "=&r" (cpsr)
        : [a] "r" (a), [b] "r" (b)
        : "r3", "cc"
    );
    *out_res = res;
    return cpsr;
}

static ARM_CODE uint32_t test_arm_mlas_preserves_v(uint32_t a, uint32_t b, uint32_t acc, uint32_t *out_res) {
    uint32_t res = 0;
    uint32_t cpsr = 0;
    __asm__ volatile(
        "mvn r3, #0x80000000\n"    /* 0x7FFFFFFF */
        "adds r3, r3, #1\n"        /* V = 1 */
        "mlas %[res], %[a], %[b], %[acc]\n"
        "mrs %[cpsr], cpsr\n"
        : [res] "=&r" (res), [cpsr] "=&r" (cpsr)
        : [a] "r" (a), [b] "r" (b), [acc] "r" (acc)
        : "r3", "cc"
    );
    *out_res = res;
    return cpsr;
}

static THUMB_CODE uint32_t test_thumb_mul_preserves_v(uint32_t a, uint32_t b, uint32_t *out_res) {
    uint32_t v_preserved = 0;
    register uint32_t r0 __asm__("r0") = a;
    register uint32_t r1 __asm__("r1") = b;
    __asm__ volatile(
        "mov r2, #1\n"
        "lsl r2, r2, #31\n"        /* 0x80000000 */
        "sub r2, r2, #1\n"         /* 0x7FFFFFFF */
        "add r2, r2, #1\n"         /* V = 1 */
        "mul r0, r1\n"             /* Thumb MUL: must preserve V = 1! */
        "bvc 1f\n"
        "mov %[vp], #1\n"
        "b 2f\n"
        "1:\n"
        "mov %[vp], #0\n"
        "2:\n"
        : "+l" (r0), [vp] "=&l" (v_preserved)
        : "l" (r1)
        : "r2", "cc"
    );
    *out_res = r0;
    return v_preserved;
}

int main(void) {
    uint32_t res = 0;

    /* 1. ARM MULS preserves V = 1 */
    uint32_t cpsr = test_arm_muls_preserves_v(7u, 6u, &res);
    CHECK_EQ(1, res, 42u);
    CHECK_EQ(2, (cpsr >> 28) & 1u, 1u);

    /* 2. ARM MLAS preserves V = 1 */
    cpsr = test_arm_mlas_preserves_v(7u, 6u, 100u, &res);
    CHECK_EQ(3, res, 142u);
    CHECK_EQ(4, (cpsr >> 28) & 1u, 1u);

    /* 3. Thumb MUL preserves V = 1 */
    uint32_t vp = test_thumb_mul_preserves_v(9u, 8u, &res);
    CHECK_EQ(5, res, 72u);
    CHECK_EQ(6, vp, 1u);

    test_pass();
    return 0;
}
