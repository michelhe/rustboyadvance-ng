/* CPU-09: Undefined ARM/Thumb instructions, HS=0 encoding, Thumb 0xDExx, and
 * over-matched MRS/MSR must raise UndefinedInstruction instead of panicking. */
#include "gba_test.h"

#define UNDF_MAGIC 0x554E4446u /* "UNDF" written by regression BIOS undef handler */

static ARM_CODE void exec_arm_undef_word(void) {
    __asm__ volatile(
        ".word 0xE7F000F0\n"   /* architectural ARM Undefined instruction */
        ::: "memory"
    );
}

static ARM_CODE void exec_arm_hs0_undef(void) {
    __asm__ volatile(
        ".word 0xE1800090\n"   /* bits[27:25]=000, bit7=1, bit4=1, HS=00 (non-mul/swp) */
        ::: "memory"
    );
}

static ARM_CODE void exec_arm_mrs_imm_undef(void) {
    __asm__ volatile(
        ".word 0xE30F0000\n"   /* IMM=1, bits[24:20]=10000 (bit 21 = 0 -> NOT MSR, Undefined!) */
        ::: "memory"
    );
}

static THUMB_CODE void exec_thumb_de00_undef(void) {
    __asm__ volatile(
        ".hword 0xDE00\n"      /* Thumb cond=1110 Undefined instruction */
        ::: "memory"
    );
}

int main(void) {
    /* 1. Architectural ARM Undefined (0xE7F000F0) */
    TEST_MAILBOX_EXTRA = 0;
    exec_arm_undef_word();
    CHECK_EQ(1, TEST_MAILBOX_EXTRA, UNDF_MAGIC);

    /* 2. ARM HS=0 non-mul/swp encoding (0xE1800090) */
    TEST_MAILBOX_EXTRA = 0;
    exec_arm_hs0_undef();
    CHECK_EQ(2, TEST_MAILBOX_EXTRA, UNDF_MAGIC);

    /* 3. ARM IMM=1, bit(21)=0 over-matched MRS encoding (0xE30F0000) */
    TEST_MAILBOX_EXTRA = 0;
    exec_arm_mrs_imm_undef();
    CHECK_EQ(3, TEST_MAILBOX_EXTRA, UNDF_MAGIC);

    /* 4. Thumb 0xDE00 (cond=1110 Undefined) */
    TEST_MAILBOX_EXTRA = 0;
    exec_thumb_de00_undef();
    CHECK_EQ(4, TEST_MAILBOX_EXTRA, UNDF_MAGIC);

    test_pass();
    return 0;
}
