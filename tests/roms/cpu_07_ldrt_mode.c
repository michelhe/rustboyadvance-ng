/* CPU-07: LDRT/STRT and halfword P=0,W=1 must not switch CPU mode to User. */
#include "gba_test.h"

static ARM_CODE void test_ldrh_p0_w1(const uint16_t *ptr, uint32_t *out_val, uint32_t *out_ptr, uint32_t *out_mode) {
    register uint32_t r0 __asm__("r0") = (uint32_t)(uintptr_t)ptr;
    register uint32_t r1 __asm__("r1") = 0;
    uint32_t cpsr = 0;
    __asm__ volatile(
        ".word 0xE0F010B2\n"   /* ldrht-like: P=0, U=1, I=1, W=1, L=1, Rn=r0, Rd=r1, off=2 */
        "mrs %[cpsr], cpsr\n"
        : "+r" (r0), "=r" (r1), [cpsr] "=&r" (cpsr)
        :
        : "memory"
    );
    *out_val = r1;
    *out_ptr = r0;
    *out_mode = cpsr & 0x1Fu;
}

static ARM_CODE void test_strt_ldrt_in_svc(
    uint32_t *dst_buf,
    const uint32_t *src_buf,
    uint32_t *out_lr_svc_after_ldrt
) {
    uint32_t lr_svc_loaded = 0;
    __asm__ volatile(
        "mrs r2, cpsr\n"
        "bic r3, r2, #0x1f\n"
        "orr r3, r3, #0x13\n"          /* SVC mode */
        "msr cpsr_c, r3\n"
        /* STRT lr, [dst_buf], #4: must store LR_svc (0xCAFEBABE), NOT LR_sys! */
        "ldr lr, =0xCAFEBABE\n"
        "mov r12, %[dst]\n"
        "strt lr, [r12], #4\n"
        /* LDRT lr, [src_buf], #4: must load into LR_svc (NOT LR_sys)! */
        "mov r12, %[src]\n"
        "ldrt lr, [r12], #4\n"
        "mov %[loaded], lr\n"
        /* Restore SYS mode */
        "msr cpsr_c, r2\n"
        : [loaded] "=&r" (lr_svc_loaded)
        : [dst] "r" (dst_buf), [src] "r" (src_buf)
        : "r2", "r3", "r12", "lr", "cc", "memory"
    );
    *out_lr_svc_after_ldrt = lr_svc_loaded;
}

static ARM_CODE void test_ldrh_p0_w1_in_svc(const uint16_t *ptr, uint32_t *out_mode) {
    uint32_t mode = 0;
    __asm__ volatile(
        "mrs r2, cpsr\n"
        "bic r3, r2, #0x1f\n"
        "orr r3, r3, #0x13\n"          /* SVC mode */
        "msr cpsr_c, r3\n"
        "mov r0, %[ptr]\n"
        ".word 0xE0F010B2\n"           /* P=0, W=1 halfword load: must stay in SVC (0x13)! */
        "mrs %[mode], cpsr\n"
        "msr cpsr_c, r2\n"             /* restore SYS mode (only works if still privileged!) */
        : [mode] "=&r" (mode)
        : [ptr] "r" (ptr)
        : "r0", "r1", "r2", "r3", "lr", "cc", "memory"
    );
    *out_mode = mode & 0x1Fu;
}

int main(void) {
    /* 1. Halfword P=0, W=1 in System mode must NOT drop CPU into User mode */
    volatile uint16_t hbuf[2] __attribute__((aligned(4))) = { 0xABCDu, 0x1234u };
    uint32_t hval = 0, hptr = 0, hmode = 0;
    test_ldrh_p0_w1((const uint16_t *)hbuf, &hval, &hptr, &hmode);
    CHECK_EQ(1, hval, 0xABCDu);
    CHECK_EQ(2, hptr, (uint32_t)(uintptr_t)&hbuf[1]);
    CHECK_EQ(3, hmode, 0x1Fu); /* Must still be System mode (0x1F)! */

    /* 2. STRT/LDRT in SVC mode must access LR_svc, not banked User/Sys LR */
    volatile uint32_t dst[2] = { 0, 0 };
    volatile uint32_t src[2] = { 0x12345678u, 0x9ABCDEF0u };
    uint32_t loaded_lr_svc = 0;
    test_strt_ldrt_in_svc((uint32_t *)dst, (const uint32_t *)src, &loaded_lr_svc);
    CHECK_EQ(4, dst[0], 0xCAFEBABEu);
    CHECK_EQ(5, loaded_lr_svc, 0x12345678u);

    /* 3. Halfword P=0, W=1 in SVC mode must stay in SVC mode (not drop permanently to User!) */
    uint32_t svc_mode = 0;
    test_ldrh_p0_w1_in_svc((const uint16_t *)hbuf, &svc_mode);
    CHECK_EQ(6, svc_mode, 0x13u);

    test_pass();
    return 0;
}
