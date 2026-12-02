/* CPU-03: CPSR bit 4 hardwired to 1, MSR/MRS masks, User/System SPSR behavior (#104 Banjo-Kazooie). */
#include "gba_test.h"

static ARM_CODE void test_sys_mrs_spsr(uint32_t *out_cpsr, uint32_t *out_spsr) {
    uint32_t cpsr = 0, spsr = 0;
    __asm__ volatile(
        "mrs %[cpsr], cpsr\n"
        "mrs %[spsr], spsr\n"
        : [cpsr] "=&r" (cpsr), [spsr] "=&r" (spsr)
        :
        : "memory"
    );
    *out_cpsr = cpsr;
    *out_spsr = spsr;
}

static ARM_CODE void test_svc_spsr_mask_and_t_bit(uint32_t *out_spsr, uint32_t *out_cpsr_t) {
    uint32_t spsr = 0;
    uint32_t cpsr_after = 0;
    __asm__ volatile(
        "mrs r2, cpsr\n"
        "bic r3, r2, #0x1f\n"
        "orr r3, r3, #0x13\n"         /* SVC mode */
        "msr cpsr_c, r3\n"
        /* Write full SPSR_fc = 0xA000005F, then overwrite only _f with 0x50000000 */
        "ldr r3, =0xA000005F\n"
        "msr spsr_fc, r3\n"
        "msr spsr_f, #0x50000000\n"
        "mrs %[spsr], spsr\n"
        /* Attempt to set T bit (bit 5) via MSR CPSR_c: must be ignored */
        "mrs r3, cpsr\n"
        "orr r3, r3, #0x20\n"
        "msr cpsr_c, r3\n"
        "mrs %[cpsr_after], cpsr\n"
        /* Restore SYS mode */
        "msr cpsr_c, r2\n"
        : [spsr] "=&r" (spsr), [cpsr_after] "=&r" (cpsr_after)
        :
        : "r2", "r3", "lr", "cc", "memory"
    );
    *out_spsr = spsr;
    *out_cpsr_t = (cpsr_after >> 5) & 1u;
}

static ARM_CODE void test_banjo_user_mode(
    uint32_t *out_after_banjo,
    uint32_t *out_after_usr_c,
    uint32_t *out_after_usr_f,
    uint32_t *out_usr_mrs_spsr
) {
    uint32_t a1 = 0, a2 = 0, a3 = 0, a4 = 0;
    __asm__ volatile(
        /* Exact Banjo-Kazooie pattern: msr cpsr_fc, #0x40000000 (mode bits = 0x00 -> User 0x10!) */
        "msr cpsr_fc, #0x40000000\n"
        "mrs %[a1], cpsr\n"
        /* In User mode, MSR CPSR_c must ignore both control bits AND flags (f == 0) */
        "ldr r3, =0xF00000DF\n"
        "msr cpsr_c, r3\n"
        "mrs %[a2], cpsr\n"
        /* In User mode, MSR SPSR_fc must be a no-op (no panic) */
        "msr spsr_fc, r3\n"
        /* In User mode, MSR CPSR_f updates flags only */
        "msr cpsr_f, #0xA0000000\n"
        "mrs %[a3], cpsr\n"
        /* In User mode, MRS Rd, SPSR returns CPSR */
        "mrs %[a4], spsr\n"
        : [a1] "=&r" (a1), [a2] "=&r" (a2), [a3] "=&r" (a3), [a4] "=&r" (a4)
        :
        : "r3", "cc", "memory"
    );
    *out_after_banjo = a1;
    *out_after_usr_c = a2;
    *out_after_usr_f = a3;
    *out_usr_mrs_spsr = a4;
}

int main(void) {
    /* 1. In System mode, MRS Rd, SPSR must return CPSR */
    uint32_t sys_cpsr = 0, sys_spsr = 0;
    test_sys_mrs_spsr(&sys_cpsr, &sys_spsr);
    CHECK_EQ(1, sys_spsr, sys_cpsr);

    /* 2. In SVC mode, MSR SPSR_f must preserve SPSR[7:0], and MSR CPSR_c must preserve T bit */
    uint32_t svc_spsr = 0, cpsr_t = 1;
    test_svc_spsr_mask_and_t_bit(&svc_spsr, &cpsr_t);
    CHECK_EQ(2, svc_spsr, 0x5000005Fu);
    CHECK_EQ(3, cpsr_t, 0u);

    /* 3. Banjo-Kazooie pattern + User mode MSR/MRS checks (stay in User mode until test_pass) */
    uint32_t a1 = 0, a2 = 0, a3 = 0, a4 = 0;
    test_banjo_user_mode(&a1, &a2, &a3, &a4);
    CHECK_EQ(4, a1, 0x40000010u);
    CHECK_EQ(5, a2, 0x40000010u);
    CHECK_EQ(6, a3, 0xA0000010u);
    CHECK_EQ(7, a4, 0xA0000010u);

    test_pass();
    return 0;
}
