/* CPU-02: Immediate MSR must not corrupt CPSR.C via barrel-shifter carry. */
#include "gba_test.h"

static ARM_CODE uint32_t test_msr_cpsr_x_imm(void) {
    uint32_t cpsr = 0;
    __asm__ volatile(
        "mov r3, #0x80000000\n"
        "adds r3, r3, r3\n"          /* CPSR.C = 1 */
        "msr cpsr_x, #0x100\n"       /* rotated imm (rot=24, bit31=0), x-field only */
        "mrs %[cpsr], cpsr\n"
        : [cpsr] "=&r" (cpsr)
        :
        : "r3", "cc", "memory"
    );
    return cpsr;
}

static ARM_CODE uint32_t test_msr_spsr_f_imm(uint32_t *out_spsr) {
    uint32_t cpsr = 0;
    uint32_t spsr = 0;
    __asm__ volatile(
        "mrs r2, cpsr\n"             /* save SYS CPSR */
        "bic r3, r2, #0x1f\n"
        "orr r3, r3, #0x13\n"        /* SVC mode */
        "msr cpsr_c, r3\n"
        "mov r3, #0x80000000\n"
        "adds r3, r3, r3\n"          /* CPSR.C = 1 */
        "msr spsr_f, #0x10000000\n"  /* rotated imm (rot=4, bit31=0) -> V=1 in SPSR */
        "mrs %[cpsr], cpsr\n"
        "mrs %[spsr], spsr\n"
        "msr cpsr_c, r2\n"           /* restore SYS mode */
        : [cpsr] "=&r" (cpsr), [spsr] "=&r" (spsr)
        :
        : "r2", "r3", "cc", "memory"
    );
    *out_spsr = spsr;
    return cpsr;
}

static ARM_CODE uint32_t test_msr_spsr_x_imm(void) {
    uint32_t cpsr = 0;
    __asm__ volatile(
        "mrs r2, cpsr\n"             /* save SYS CPSR */
        "bic r3, r2, #0x1f\n"
        "orr r3, r3, #0x12\n"        /* IRQ mode */
        "msr cpsr_c, r3\n"
        "mov r3, #0x80000000\n"
        "adds r3, r3, r3\n"          /* CPSR.C = 1 */
        "msr spsr_f, #0x100\n"       /* rotated imm (rot=24, bit31=0) */
        "mrs %[cpsr], cpsr\n"
        "msr cpsr_c, r2\n"           /* restore SYS mode */
        : [cpsr] "=&r" (cpsr)
        :
        : "r2", "r3", "cc", "memory"
    );
    return cpsr;
}

int main(void) {
    uint32_t cpsr = test_msr_cpsr_x_imm();
    CHECK_EQ(1, (cpsr >> 29) & 1u, 1u);

    uint32_t spsr = 0;
    cpsr = test_msr_spsr_f_imm(&spsr);
    CHECK_EQ(2, (cpsr >> 29) & 1u, 1u);
    CHECK_EQ(3, (spsr >> 28) & 0xFu, 0x1u);

    cpsr = test_msr_spsr_x_imm();
    CHECK_EQ(4, (cpsr >> 29) & 1u, 1u);

    test_pass();
    return 0;
}
