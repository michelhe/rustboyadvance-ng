/* CPU-08: ARM STM W=0, Thumb STMIA Rb alignment/value, LDM^/STM^ in User/Sys & !ascending+W,
 * and empty PUSH/POP. */
#include "gba_test.h"

/* 1. ARM STMIA r4, {r0, r4} (W=0): r4 is NOT first, but W=0 so must store original r4! */
static ARM_CODE void test_arm_stm_w0(uint32_t *buf) {
    register uint32_t r0 __asm__("r0") = 0x11223344u;
    register uint32_t r4 __asm__("r4") = (uint32_t)(uintptr_t)buf;
    __asm__ volatile(
        "stmia r4, {r0, r4}\n"
        : "+r" (r4)
        : "r" (r0)
        : "memory"
    );
}

/* 2. Thumb STMIA r2!, {r0, r1, r2} with r2 = buf | 1:
 *    r2 is NOT first -> must store old_r2 + 12 (preserving low bit 1!) and update r2 = old_r2 + 12. */
static THUMB_CODE uint32_t test_thumb_stmia_rb_not_first(uint32_t *buf) {
    register uint32_t r0 __asm__("r0") = 0xAAAAAAAAu;
    register uint32_t r1 __asm__("r1") = 0xBBBBBBBBu;
    register uint32_t r2 __asm__("r2") = ((uint32_t)(uintptr_t)buf) | 1u;
    __asm__ volatile(
        "stmia r2!, {r0, r1, r2}\n"
        : "+l" (r2)
        : "l" (r0), "l" (r1)
        : "memory"
    );
    return r2;
}

/* 3. Thumb STMIA r0!, {r0, r1} with r0 = buf | 2:
 *    r0 IS first -> must store old_r0 (preserving low bit 2!) and update r0 = old_r0 + 8. */
static THUMB_CODE uint32_t test_thumb_stmia_rb_first(uint32_t *buf) {
    register uint32_t r0 __asm__("r0") = ((uint32_t)(uintptr_t)buf) | 2u;
    register uint32_t r1 __asm__("r1") = 0xCCCCCCCCu;
    __asm__ volatile(
        "stmia r0!, {r0, r1}\n"
        : "+l" (r0)
        : "l" (r1)
        : "memory"
    );
    return r0;
}

/* 4. ARM STM^ in System mode must NOT panic; and STMDB sp!, {r0, sp}^ in SVC mode
 *    must NOT corrupt User/System SP! */
static ARM_CODE void test_arm_stm_s_user_bank(uint32_t *sys_sp_before, uint32_t *sys_sp_after) {
    uint32_t buf[4];
    uint32_t before = 0, after = 0;
    __asm__ volatile(
        /* First: STMIA r0, {r1}^ in System mode (must not panic) */
        "mov r0, %[buf]\n"
        "mov r1, #0x5A\n"
        "stmia r0, {r1}^\n"
        /* Record SP_sys before entering SVC */
        "mov %[before], sp\n"
        /* Switch to SVC mode, run STMDB sp!, {r0, r1}^ (user_bank_transfer + !ascending + W=1) */
        "mrs r2, cpsr\n"
        "bic r3, r2, #0x1f\n"
        "orr r3, r3, #0x13\n"
        "msr cpsr_c, r3\n"
        "stmdb sp!, {r0, r1}^\n"
        "add sp, sp, #8\n"         /* clean up SP_svc */
        "msr cpsr_c, r2\n"         /* back to SYS mode */
        "mov %[after], sp\n"
        : [before] "=&r" (before), [after] "=&r" (after)
        : [buf] "r" (buf)
        : "r0", "r1", "r2", "r3", "lr", "cc", "memory"
    );
    *sys_sp_before = before;
    *sys_sp_after = after;
}

int main(void) {
    volatile uint32_t buf[4] __attribute__((aligned(4))) = {0, 0, 0, 0};
    uint32_t buf_addr = (uint32_t)(uintptr_t)buf;

    /* 1. ARM STMIA r4, {r0, r4} (W=0) */
    test_arm_stm_w0((uint32_t *)buf);
    CHECK_EQ(1, buf[0], 0x11223344u);
    CHECK_EQ(2, buf[1], buf_addr);

    /* 2. Thumb STMIA r2!, {r0, r1, r2} with r2 = buf | 1 */
    buf[0] = buf[1] = buf[2] = 0;
    uint32_t r2_after = test_thumb_stmia_rb_not_first((uint32_t *)buf);
    uint32_t expected_r2 = (buf_addr | 1u) + 12u;
    CHECK_EQ(3, buf[0], 0xAAAAAAAAu);
    CHECK_EQ(4, buf[1], 0xBBBBBBBBu);
    CHECK_EQ(5, buf[2], expected_r2);
    CHECK_EQ(6, r2_after, expected_r2);

    /* 3. Thumb STMIA r0!, {r0, r1} with r0 = buf | 2 */
    buf[0] = buf[1] = buf[2] = 0;
    uint32_t r0_after = test_thumb_stmia_rb_first((uint32_t *)buf);
    CHECK_EQ(7, buf[0], buf_addr | 2u);
    CHECK_EQ(8, buf[1], 0xCCCCCCCCu);
    CHECK_EQ(9, r0_after, (buf_addr | 2u) + 8u);

    /* 4. ARM STM^ in System mode & STMDB sp!, {...}^ in SVC mode */
    uint32_t sp_before = 0, sp_after = 0;
    test_arm_stm_s_user_bank(&sp_before, &sp_after);
    CHECK_EQ(10, sp_after, sp_before);

    test_pass();
    return 0;
}
