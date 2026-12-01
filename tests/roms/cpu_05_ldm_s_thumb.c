/* CPU-05: LDM sp!, {..., pc}^ writeback order, Thumb halfword alignment,
 * and Thumb pipeline reload (#104 Madden NFL 2002). */
#include "gba_test.h"

static __attribute__((naked, target("arm"), noinline)) void arm_ldm_s_return(
    uint32_t target_thumb_pc,
    uint32_t *out_svc_sp_before
) {
    (void)target_thumb_pc;
    (void)out_svc_sp_before;
    __asm__ volatile(
        "mov r12, r0\n"             /* target_thumb_pc (bit 1 = 1) */
        "mrs r2, cpsr\n"
        "orr r3, r2, #0x20\n"       /* SPSR_svc = SYS mode + T=1 (Thumb) */
        "bic r0, r2, #0x1f\n"
        "orr r0, r0, #0x13\n"       /* SVC mode (ARM) */
        "msr cpsr_c, r0\n"
        "msr spsr_fc, r3\n"
        "str sp, [r1]\n"            /* save SP_svc before push */
        "mov r0, #0x11\n"
        "mov r1, #0x22\n"
        "mov r2, #0x33\n"
        "mov r3, #0x44\n"
        "stmfd sp!, {r0-r3, r12}\n"
        "ldmfd sp!, {r0-r3, pc}^\n" /* restore SYS+Thumb, pop SP_svc, jump to target_thumb_pc */
    );
}

static ARM_CODE uint32_t read_svc_sp(void) {
    uint32_t sp_val = 0;
    __asm__ volatile(
        "mrs r2, cpsr\n"
        "bic r3, r2, #0x1f\n"
        "orr r3, r3, #0x13\n"
        "msr cpsr_c, r3\n"
        "mov %[sp_val], sp\n"
        "msr cpsr_c, r2\n"
        : [sp_val] "=&r" (sp_val)
        :
        : "r2", "r3", "lr", "cc", "memory"
    );
    return sp_val;
}

typedef struct {
    uint32_t sp_sys_before; /* +0  */
    uint32_t sp_sys_after;  /* +4  */
    uint32_t sp_svc_before; /* +8  */
    uint32_t sp_svc_after;  /* +12 */
    uint32_t marker;        /* +16 */
    uint32_t r0;            /* +20 */
    uint32_t r1;            /* +24 */
    uint32_t r2;            /* +28 */
    uint32_t r3;            /* +32 */
    uint32_t arm_fn;        /* +36 */
} LdmResult;

static THUMB_CODE void run_thumb_test(LdmResult *res) {
    res->arm_fn = (uint32_t)(uintptr_t)arm_ldm_s_return;

    __asm__ volatile(
        "mov r4, sp\n"              /* save SP_sys in r4 */
        "ldr r5, [%[res], #36]\n"   /* arm_ldm_s_return */
        "mov r1, %[res]\n"
        "add r1, r1, #8\n"          /* &res->sp_svc_before */
        "adr r0, 0f\n"              /* 0f is 4-byte aligned */
        "add r0, r0, #2\n"          /* 1f is at +2 -> bit 1 = 1! */
        "bx r5\n"                   /* branch to ARM naked trampoline */
        ".balign 4\n"
        "0:\n"
        "b 2f\n"                    /* +0 (2 bytes): hit if PC bit 1 was stripped! */
        "1:\n"                      /* +2 (2 bytes): exact Thumb return target! */
        "mov r5, #0x77\n"
        "b 3f\n"
        "2:\n"
        "mov r5, #0xEE\n"
        "3:\n"
        "str r0, [%[res], #20]\n"
        "str r1, [%[res], #24]\n"
        "str r2, [%[res], #28]\n"
        "str r3, [%[res], #32]\n"
        "mov r0, sp\n"              /* capture SP_sys after LDM^ */
        "mov sp, r4\n"              /* restore SP_sys so C stack stays valid */
        "str r4, [%[res], #0]\n"
        "str r0, [%[res], #4]\n"
        "str r5, [%[res], #16]\n"
        :
        : [res] "l" (res)
        : "r0", "r1", "r2", "r3", "r4", "r5", "r12", "cc", "memory"
    );

    res->sp_svc_after = read_svc_sp();
}

int main(void) {
    LdmResult res = {0};
    run_thumb_test(&res);

    CHECK_EQ(1, res.marker, 0x77u);
    CHECK_EQ(2, res.sp_sys_after, res.sp_sys_before);
    CHECK_EQ(3, res.sp_svc_after, res.sp_svc_before);
    CHECK_EQ(4, res.r0, 0x11u);
    CHECK_EQ(5, res.r1, 0x22u);
    CHECK_EQ(6, res.r2, 0x33u);
    CHECK_EQ(7, res.r3, 0x44u);

    test_pass();
    return 0;
}
