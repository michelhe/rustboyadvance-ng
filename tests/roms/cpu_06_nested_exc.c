/* CPU-06: Same-mode exceptions (SWI in SVC, nested IRQ in IRQ) must update active SPSR and LR. */
#include "gba_test.h"

static volatile uint32_t g_outer_count = 0;
static volatile uint32_t g_inner_count = 0;
static volatile uint32_t g_inner_spsr = 0;
static volatile uint32_t g_outer_done = 0;

/* Test 1: Execute SWI #0 while already in SVC mode.
 * Pre-load LR_svc with a fail label and SPSR_svc with SYS mode.
 * If exception() fails to update active LR_svc/SPSR_svc on same-mode SWI,
 * BIOS's MOVS PC, LR will jump to the fail label instead of the instruction after SWI! */
static ARM_CODE uint32_t test_same_mode_swi_in_svc(void) {
    uint32_t marker = 0;
    __asm__ volatile(
        "mrs r2, cpsr\n"
        "bic r3, r2, #0x1f\n"
        "orr r3, r3, #0x13\n"       /* SVC mode */
        "msr cpsr_c, r3\n"
        "msr spsr_fc, r2\n"         /* stale SPSR_svc = SYS */
        "adr lr, 1f\n"              /* stale LR_svc = fail label 1f */
        "swi #0\n"                  /* same-mode exception in SVC! */
        "mov %[marker], #0x55\n"    /* expected return target */
        "b 2f\n"
        "1:\n"
        "mov %[marker], #0xEE\n"    /* hit if active LR_svc wasn't updated! */
        "2:\n"
        "msr cpsr_c, r2\n"          /* restore SYS mode */
        : [marker] "=&r" (marker)
        :
        : "r0", "r1", "r2", "r3", "lr", "cc", "memory"
    );
    return marker;
}

static ARM_CODE void trigger_nested_timer1_in_irq(void) {
    /* Currently in IRQ mode (called by BIOS IRQ trampoline).
     * Save LR_irq and SPSR_irq on SP_irq, clear I bit while staying in IRQ mode,
     * trigger Timer 1 IRQ, wait for inner IRQ to run and return, then restore. */
    __asm__ volatile(
        "mrs r2, spsr\n"
        "stmfd sp!, {r2, lr}\n"     /* save outer SPSR_irq & LR_irq on SP_irq */
        "mrs r0, cpsr\n"
        "bic r1, r0, #0x80\n"       /* clear I bit, stay in IRQ mode (0x12) */
        "msr cpsr_c, r1\n"
        /* Start Timer 1: reload = 0xFFC0, control = 0x00C0 (enable + IRQ, prescaler 1) */
        "ldr r2, =0x04000104\n"     /* REG_TM1CNT_L */
        "ldr r3, =0x00C0FFC0\n"     /* low16=0xFFC0, high16=0x00C0 */
        "str r3, [r2]\n"
        /* Spin waiting for inner IRQ (Timer 1) to set g_inner_count != 0 */
        "ldr r2, =g_inner_count\n"
        "mov r3, #0x1000\n"
        "1:\n"
        "ldr r1, [r2]\n"
        "cmp r1, #0\n"
        "bne 2f\n"
        "subs r3, r3, #1\n"
        "bne 1b\n"
        "2:\n"
        /* Disable IRQs again (I=1, stay in IRQ mode) and restore outer SPSR_irq & LR_irq */
        "msr cpsr_c, r0\n"
        "ldmfd sp!, {r2, lr}\n"
        "msr spsr_fc, r2\n"
        :
        :
        : "r0", "r1", "r2", "r3", "cc", "memory"
    );
}

static ARM_CODE void irq_handler(void) {
    uint16_t flags = REG_IF;

    if (flags & (1u << 4)) {
        /* Inner Timer 1 IRQ (nested while already in IRQ mode!) */
        REG_TM1CNT_H = 0;
        REG_IE &= (uint16_t)~(1u << 4);
        REG_IF = (uint16_t)(1u << 4);
        uint32_t spsr = 0;
        __asm__ volatile("mrs %0, spsr" : "=r" (spsr));
        g_inner_spsr = spsr;
        g_inner_count++;
        return;
    }

    if (flags & (1u << 3)) {
        /* Outer Timer 0 IRQ */
        REG_TM0CNT_H = 0;
        REG_IE &= (uint16_t)~(1u << 3);
        REG_IF = (uint16_t)(1u << 3);
        g_outer_count++;
        trigger_nested_timer1_in_irq();
        g_outer_done = 1;
        return;
    }

    REG_IF = flags;
}

int main(void) {
    /* 1. Same-mode SWI in SVC mode */
    CHECK_EQ(1, test_same_mode_swi_in_svc(), 0x55u);

    /* 2. Nested IRQ while already in IRQ mode */
    REG_IME = 0;
    REG_TM0CNT_H = 0;
    REG_TM1CNT_H = 0;
    REG_IRQ_HANDLER = (uint32_t)(uintptr_t)irq_handler;
    REG_IF = 0xFFFFu;
    REG_IE = (uint16_t)((1u << 3) | (1u << 4)); /* Timer 0 + Timer 1 */
    REG_IME = 1;

    /* Trigger Timer 0 (overflows in ~128 cycles) */
    REG_TM0CNT_L = 0xFF80u;
    REG_TM0CNT_H = 0x00C0u;

    for (volatile uint32_t spin = 0; spin < 200000u && !g_outer_done; spin++) {
        __asm__ volatile("" ::: "memory");
    }

    REG_IME = 0;
    REG_TM0CNT_H = 0;
    REG_TM1CNT_H = 0;

    CHECK_EQ(2, g_outer_done, 1u);
    CHECK_EQ(3, g_outer_count, 1u);
    CHECK_EQ(4, g_inner_count, 1u);
    CHECK_EQ(5, g_inner_spsr & 0x1Fu, 0x12u); /* Inner IRQ saw IRQ mode in SPSR! */

    test_pass();
    return 0;
}
