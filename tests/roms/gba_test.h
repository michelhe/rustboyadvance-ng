#ifndef GBA_TEST_H
#define GBA_TEST_H

#include <stdint.h>

/* Memory-mapped GBA I/O registers */
#define REG_DISPCNT    (*(volatile uint16_t *)0x04000000)
#define REG_DISPSTAT   (*(volatile uint16_t *)0x04000004)
#define REG_VCOUNT     (*(volatile uint16_t *)0x04000006)

#define REG_BG0CNT     (*(volatile uint16_t *)0x04000008)
#define REG_BG1CNT     (*(volatile uint16_t *)0x0400000A)
#define REG_BG2CNT     (*(volatile uint16_t *)0x0400000C)
#define REG_BG3CNT     (*(volatile uint16_t *)0x0400000E)

#define REG_SOUND1CNT_L (*(volatile uint16_t *)0x04000060)
#define REG_SOUND1CNT_H (*(volatile uint16_t *)0x04000062)
#define REG_SOUND1CNT_X (*(volatile uint16_t *)0x04000064)
#define REG_SOUND2CNT_L (*(volatile uint16_t *)0x04000068)
#define REG_SOUND2CNT_H (*(volatile uint16_t *)0x0400006C)
#define REG_SOUND3CNT_L (*(volatile uint16_t *)0x04000070)
#define REG_SOUND3CNT_H (*(volatile uint16_t *)0x04000072)
#define REG_SOUND3CNT_X (*(volatile uint16_t *)0x04000074)
#define REG_SOUND4CNT_L (*(volatile uint16_t *)0x04000078)
#define REG_SOUND4CNT_H (*(volatile uint16_t *)0x0400007C)
#define REG_SOUNDCNT_L  (*(volatile uint16_t *)0x04000080)
#define REG_SOUNDCNT_H  (*(volatile uint16_t *)0x04000082)
#define REG_SOUNDCNT_X  (*(volatile uint16_t *)0x04000084)
#define REG_SOUNDBIAS   (*(volatile uint16_t *)0x04000088)
#define REG_WAVE_RAM    ((volatile uint16_t *)0x04000090)
#define REG_WAVE_RAM32  ((volatile uint32_t *)0x04000090)

#define REG_DMA0SAD    (*(volatile uint32_t *)0x040000B0)
#define REG_DMA0DAD    (*(volatile uint32_t *)0x040000B4)
#define REG_DMA0CNT    (*(volatile uint32_t *)0x040000B8)
#define REG_DMA3SAD    (*(volatile uint32_t *)0x040000D4)
#define REG_DMA3DAD    (*(volatile uint32_t *)0x040000D8)
#define REG_DMA3CNT    (*(volatile uint32_t *)0x040000DC)

#define REG_TM0CNT_L   (*(volatile uint16_t *)0x04000100)
#define REG_TM0CNT_H   (*(volatile uint16_t *)0x04000102)
#define REG_TM1CNT_L   (*(volatile uint16_t *)0x04000104)
#define REG_TM1CNT_H   (*(volatile uint16_t *)0x04000106)
#define REG_TM2CNT_L   (*(volatile uint16_t *)0x04000108)
#define REG_TM2CNT_H   (*(volatile uint16_t *)0x0400010A)
#define REG_TM3CNT_L   (*(volatile uint16_t *)0x0400010C)
#define REG_TM3CNT_H   (*(volatile uint16_t *)0x0400010E)

#define REG_KEYINPUT   (*(volatile uint16_t *)0x04000130)
#define REG_KEYCNT     (*(volatile uint16_t *)0x04000132)

#define REG_IE         (*(volatile uint16_t *)0x04000200)
#define REG_IF         (*(volatile uint16_t *)0x04000202)
#define REG_WAITCNT    (*(volatile uint16_t *)0x04000204)
#define REG_IME        (*(volatile uint16_t *)0x04000208)

/* BIOS IRQ callback pointer (mirrored at 0x03FFFFFC) */
#define REG_IRQ_HANDLER (*(volatile uint32_t *)0x03007FFC)

/* VRAM (Mode 3 240x160 15-bit framebuffer) */
#define VRAM_MODE3     ((volatile uint16_t *)0x06000000)

/* Standard IWRAM result mailbox (above .bss, safely below SP_sys=0x03007F00) */
#define TEST_MAILBOX_MAGIC    (*(volatile uint32_t *)0x03007000)
#define TEST_MAILBOX_CODE     (*(volatile uint32_t *)0x03007004)
#define TEST_MAILBOX_GOT      (*(volatile uint32_t *)0x03007008)
#define TEST_MAILBOX_EXPECTED (*(volatile uint32_t *)0x0300700C)
#define TEST_MAILBOX_EXTRA    (*(volatile uint32_t *)0x03007010)

#define TEST_MAGIC_PASS 0x50415353u /* "PASS" */
#define TEST_MAGIC_FAIL 0x4641494Cu /* "FAIL" */

/* Compiler placement & ISA helpers */
#define ARM_CODE   __attribute__((target("arm"), noinline))
#define THUMB_CODE __attribute__((target("thumb"), noinline))
#define IWRAM_ARM  __attribute__((section(".iwram"), target("arm"), long_call, noinline))

/* Minimal mGBA debug logger */
static inline void mgba_puts(const char *s) {
    *(volatile uint16_t *)0x04FFF780 = 0xC0DE;
    volatile char *dst = (volatile char *)0x04FFF600;
    int i = 0;
    while (s[i] && i < 255) {
        dst[i] = s[i];
        i++;
    }
    dst[i] = '\0';
    *(volatile uint16_t *)0x04FFF700 = 0x0102; /* info level */
}

static inline void test_fill_mode3(uint16_t color) {
    REG_DISPCNT = 0x0403; /* Mode 3 + BG2 */
    for (int i = 0; i < 240 * 160; i++) {
        VRAM_MODE3[i] = color;
    }
}

static inline void test_halt_forever(void) {
    while (1) {
        __asm__ volatile("" ::: "memory");
    }
}

static inline void test_pass(void) {
    TEST_MAILBOX_CODE = 0;
    TEST_MAILBOX_GOT = 0;
    TEST_MAILBOX_EXPECTED = 0;
    test_fill_mode3(0x03E0); /* Green */
    mgba_puts("PASS");
    TEST_MAILBOX_MAGIC = TEST_MAGIC_PASS;
    test_halt_forever();
}

static inline void test_fail(uint32_t code, uint32_t got, uint32_t expected) {
    TEST_MAILBOX_CODE = code;
    TEST_MAILBOX_GOT = got;
    TEST_MAILBOX_EXPECTED = expected;
    test_fill_mode3(0x001F); /* Red */
    mgba_puts("FAIL");
    TEST_MAILBOX_MAGIC = TEST_MAGIC_FAIL;
    test_halt_forever();
}

#define CHECK_EQ(code, got, expected) do { \
    uint32_t _g = (uint32_t)(got); \
    uint32_t _e = (uint32_t)(expected); \
    if (_g != _e) { test_fail((code), _g, _e); } \
} while (0)

#define CHECK_TRUE(code, cond) do { \
    if (!(cond)) { test_fail((code), 0, 1); } \
} while (0)

#endif /* GBA_TEST_H */
