/* CPU-04: ADC/SBC/RSC must use pre-instruction CPSR.C (not barrel-shifter carry),
 * and Rd=15 with S=1 must restore SPSR after ALU computation. */
#include "gba_test.h"

static ARM_CODE uint32_t test_adc_rot_imm(uint32_t a) {
    uint32_t res = 0;
    __asm__ volatile(
        "mov r3, #0x80000000\n"
        "adds r3, r3, r3\n"          /* CPSR.C = 1 */
        "adc %[res], %[a], #0x100\n" /* rotated imm (rot=24, shifter carry = 0!), S=0 */
        : [res] "=&r" (res)
        : [a] "r" (a)
        : "r3", "cc"
    );
    return res;
}

static ARM_CODE uint32_t test_sbc_shift_reg(uint32_t a, uint32_t b) {
    uint32_t res = 0;
    __asm__ volatile(
        "mov r3, #0x80000000\n"
        "adds r3, r3, r3\n"                 /* CPSR.C = 1 (no borrow) */
        "sbc %[res], %[a], %[b], lsr #1\n"  /* b is even -> shifter carry = 0, S=0 */
        : [res] "=&r" (res)
        : [a] "r" (a), [b] "r" (b)
        : "r3", "cc"
    );
    return res;
}

static ARM_CODE uint32_t test_rsc_shift_reg(uint32_t a, uint32_t b) {
    uint32_t res = 0;
    __asm__ volatile(
        "mov r3, #0x80000000\n"
        "adds r3, r3, r3\n"                 /* CPSR.C = 1 (no borrow) */
        "rsc %[res], %[a], %[b], lsr #1\n"  /* (b >> 1) - a - (1 - C) = (b >> 1) - a */
        : [res] "=&r" (res)
        : [a] "r" (a), [b] "r" (b)
        : "r3", "cc"
    );
    return res;
}

static ARM_CODE uint32_t test_adc_c0_shifter_c1(uint32_t a, uint32_t b) {
    uint32_t res = 0;
    __asm__ volatile(
        "mov r3, #0\n"
        "adds r3, r3, #0\n"                 /* CPSR.C = 0 */
        "adc %[res], %[a], %[b], lsr #1\n"  /* b is odd -> shifter carry = 1, must still use CPSR.C = 0 */
        : [res] "=&r" (res)
        : [a] "r" (a), [b] "r" (b)
        : "r3", "cc"
    );
    return res;
}

/* Test ADCS PC, ... where pre-instruction CPSR.C=1 and SPSR.C=0:
 * ALU must compute using pre-instruction CPSR.C=1, then restore CPSR=SPSR! */
static ARM_CODE uint32_t test_adcs_pc_spsr(void) {
    uint32_t result = 0;
    __asm__ volatile(
        "mrs r2, cpsr\n"
        "bic r3, r2, #0x1f\n"
        "orr r3, r3, #0x13\n"          /* Switch to SVC mode */
        "msr cpsr_c, r3\n"
        "bic r3, r2, #0xf0000000\n"    /* SPSR_svc = SYS mode with C=0 */
        "msr spsr_fc, r3\n"
        "mov r3, #0x80000000\n"
        "adds r3, r3, r3\n"            /* CPSR.C = 1 */
        "adr r1, 1f\n"
        "sub r1, r1, #1\n"             /* r1 = target - 1; with C=1, r1 + 0 + 1 = target! */
        "adcs pc, r1, #0\n"            /* If SPSR restored BEFORE ALU (C=0), PC = (target-1) & ~3 = target-4 */
        "b 2f\n"                       /* at target - 4 -> lands here if C=0 was wrongly used! */
        "1:\n"
        "mov %[res], #0x42\n"
        "b 3f\n"
        "2:\n"
        "mov %[res], #0xFF\n"
        "3:\n"
        : [res] "=&r" (result)
        :
        : "r1", "r2", "r3", "lr", "cc", "memory"
    );
    return result;
}

int main(void) {
    /* 1. ADC with rotated imm (shifter carry=0) and CPSR.C=1: 10 + 0x100 + 1 = 0x10B */
    CHECK_EQ(1, test_adc_rot_imm(10u), 0x10Bu);

    /* 2. SBC with LSR #1 on even value (shifter carry=0) and CPSR.C=1: 100 - (20>>1) - 0 = 90 */
    CHECK_EQ(2, test_sbc_shift_reg(100u, 20u), 90u);

    /* 3. RSC with LSR #1 on even value (shifter carry=0) and CPSR.C=1: (40>>1) - 5 - 0 = 15 */
    CHECK_EQ(3, test_rsc_shift_reg(5u, 40u), 15u);

    /* 4. ADC with LSR #1 on odd value (shifter carry=1) and CPSR.C=0: 10 + (7>>1) + 0 = 13 */
    CHECK_EQ(4, test_adc_c0_shifter_c1(10u, 7u), 13u);

    /* 5. ADCS PC with CPSR.C=1 and SPSR.C=0 */
    CHECK_EQ(5, test_adcs_pc_spsr(), 0x42u);

    test_pass();
    return 0;
}
